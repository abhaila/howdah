/**
 * `verify:run` (HOW-12) — the command built-in that RUNS the code before it is reviewed.
 *
 * Drift is structural: a `verified` ghost proves the code parses the way it was designed to,
 * not that it works. This built-in runs the workspace's configured test command
 * (`RepoWorkspace.verifyCommand`, config/config.ts) in the run's worktree and publishes one
 * fact, `verify.result` (core/verify.ts VerifyResult):
 *
 *   exit 0                          → pass
 *   non-zero exit, or a timeout     → fail — and the ATTEMPT STILL SUCCEEDS. A failing suite is
 *                                     evidence about the code, not an executor error: it must
 *                                     reach the reviewer (who rejects on it), not park the run.
 *   no command, no worktree/repo    → not-checked, with a reason that says how to configure one.
 *                                     Never a silent pass; never a park either, or every
 *                                     implement-slice run would stop until HOW-15's environment
 *                                     contract exists.
 *
 * The full output streams into the log as `chunk` events, exactly as a general command's does;
 * context carries only a bounded tail (VERIFY_OUTPUT_TAIL_CHARS). If the command's final stdout
 * line is a JSON object it rides along as `facts` — the "facts from the final JSON line"
 * contract, optional here. `commit` (+ `dirty`) ties the verdict to the code it ran against.
 *
 * Refused BEFORE anything is spawned: a node declaring a write other than `verify.result`
 * (the graph is wrong, and declaredWrites() would only notice after the suite ran).
 *
 * HOW-83: the suite runs in a worktree the author edits, so "green" alone could be a suite that
 * was made smaller. After the HEAD run the same command runs at the BASE — the merge-base with
 * the branch's recorded base (worktree.json `base`, HOW-57), checked out in a throwaway DETACHED
 * worktree outside the run's, removed in `finally` — and `base` records its outcome next to
 * HEAD's. It is informational and never blocks: a base that fails for environment reasons (no
 * node_modules in a fresh checkout) is recorded as what happened. Then core/test-integrity.ts
 * checks base..working tree (uncommitted edits count, as they do for the suite itself) and
 * `integrity` carries its findings; while there are any, core/acceptance.ts lets no tests row
 * flip. No base resolvable (no record, no remote) or a git call that fails degrades to
 * `not-checked` with a reason — never a throw, never a silent clean bill.
 *
 * HOW-85: when the node reads a required `repro` (core/repro.ts — the reproduction test the
 * reproduce step committed before the build), its command runs twice more: at HEAD in the
 * worktree, and at the base in the SAME throwaway worktree, after the suite, with HEAD's copy of
 * every reproduction file written over the checkout first (SWE-bench's "apply the test patch to
 * base"). The same command string runs at both, so only the code under test can make the two
 * outcomes differ. `repro.fail_to_pass` is a real non-zero exit at base and a pass at HEAD; a
 * timeout, a signal or not-checked is not a reproduction. Base is HEAD → the base result IS the
 * HEAD one, so the pair cannot hold. The suite's `base` stays the suite's: the copied files are
 * written only after it ran. `required: false` is recorded as the step's decision and reason
 * and runs nothing; a node that reads no `repro` (or a malformed one) publishes no `repro` field.
 */
import { execFileSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { AttemptResult, Executor } from "../run";
import { probeGit } from "../reconcile";
import { readWorktreeRecord, effectiveCwd, type WorktreeRecord } from "./worktree-record";
import { declaredWrites } from "./map";
import { runShell, type ShellResult } from "./shell";
import {
  VERIFY_BUILTIN, VERIFY_PRODUCES, VERIFY_RESULT_KEY, integritySummary, tail,
  type TestIntegrity, type VerifyBaseResult, type VerifyResult,
} from "../../core/verify";
import { checkTestIntegrity, type DiffFile } from "../../core/test-integrity";
import { trackedBaseRef } from "./git";
import { REPRO_KEY, asReproSpec, failToPass, type ReproNotRequired, type ReproResult, type ReproRun } from "../../core/repro";

type RequiredRepro = { files: string[]; command: string };

export { VERIFY_BUILTIN, VERIFY_PRODUCES } from "../../core/verify";

export function isVerifyBuiltin(run: string): boolean {
  return run.trim().split(/\s+/)[0] === VERIFY_BUILTIN;
}

export interface VerifyBuiltinOpts {
  /**
   * The workspace's verify command for a repo path, or undefined when none is configured.
   * Injected (cli/main.ts reads config.json), so the engine stays free of config loading —
   * the same seam as the worktree executor's `repoName`.
   */
  commandFor?: (repoPath: string) => string | undefined;
  /** a node's own `timeoutMs` wins; default 10 minutes, the general command's default */
  defaultTimeoutMs?: number;
  /** injectable for tests; default ./shell.ts runShell */
  run?: typeof runShell;
}

const HOW_TO_CONFIGURE =
  'register one with `howdah workspace add <name> <path> --verify "<cmd>"`, or set ' +
  '"verifyCommand" on the repo in $HOWDAH_HOME/config.json';

export function verifyBuiltinExecutor(opts: VerifyBuiltinOpts = {}): Executor {
  return async (args) => {
    const { def, nodeId, visit, log, cwd } = args;
    if (def.kind !== "command") throw new Error("verify built-in on a non-command node");
    const extra = def.run.trim().split(/\s+/).slice(1);
    if (extra.length) return failed(`${VERIFY_BUILTIN} takes no arguments (got "${extra.join(" ")}") — the command comes from the workspace`);
    const producible = VERIFY_PRODUCES as readonly string[];
    const unproducible = Object.keys(def.writes ?? {}).filter((k) => !producible.includes(k));
    if (unproducible.length)
      return failed(`${VERIFY_BUILTIN} cannot produce ${unproducible.join(", ")} — it publishes only ${producible.join(", ")}. Nothing was run.`);

    const publish = (result: VerifyResult): AttemptResult => ({
      status: "succeeded",
      writes: declaredWrites(VERIFY_BUILTIN, def, { [VERIFY_RESULT_KEY]: result }),
    });
    let index = 0;
    const chunk = (kind: "tool_call" | "tool_result" | "text", content: string) =>
      log.append({ type: "chunk", node: nodeId, visit, turn: 1, index: index++, kind, content });
    // HOW-85: the reproduction this run must show failing at base and passing at HEAD, if any
    const spec = asReproSpec(args.reads?.[REPRO_KEY]);
    const repro: RequiredRepro | null = spec?.required ? { files: spec.files, command: spec.command } : null;
    // …and when the step decided none was needed, its decision rides along for the reviewer
    const notRequired: { repro: ReproNotRequired } | {} = spec && !spec.required ? { repro: { required: false, reason: spec.reason } } : {};
    const notChecked = (reason: string) => {
      chunk("tool_result", `not-checked: ${reason}`);
      const run: ReproRun = { outcome: "not-checked", reason };
      return publish({
        outcome: "not-checked",
        output_tail: "",
        reason,
        ...notRequired,
        ...(repro ? { repro: { required: true, ...repro, head: run, base: run, fail_to_pass: false, reason } } : {}),
      });
    };

    const record = readWorktreeRecord(dirname(log.path));
    const repo = record?.repo ?? cwd;
    const workDir = effectiveCwd(log.path, cwd);
    if (!repo || !workDir) return notChecked("the run has no repo or worktree to run tests in, so the code was never run");
    const command = opts.commandFor?.(repo)?.trim();
    if (!command) return notChecked(`no verify command is configured for the workspace at ${repo}, so the code was never run — ${HOW_TO_CONFIGURE}`);

    const git = probeGit(workDir);
    chunk("tool_call", command);
    const timeoutMs = def.timeoutMs ?? opts.defaultTimeoutMs ?? 600_000;
    const r = await (opts.run ?? runShell)(command, { cwd: workDir, timeoutMs, onStdout: (text) => chunk("text", text) });
    if (r.stderr) chunk("text", r.stderr);

    const passed = r.exitCode === 0 && !r.timedOut;
    const facts = finalJsonLine(r.stdout);

    // HOW-85: the reproduction command at HEAD, in the worktree
    let reproHead: ReproRun | undefined;
    if (repro) {
      chunk("tool_call", `repro @ HEAD: ${repro.command}`);
      reproHead = await runRepro(workDir, repro, timeoutMs, opts.run ?? runShell, (t) => chunk("text", t));
      chunk("tool_result", `repro @ HEAD: ${reproHead.outcome}${reproHead.reason ? ` (${reproHead.reason})` : ""}`);
    }

    // HOW-83: the same command at the merge-base, then the integrity check over base..tree
    const resolved = resolveBase(workDir, record);
    let base: VerifyBaseResult;
    let reproBase: ReproRun | undefined;
    let integrity: TestIntegrity;
    if ("reason" in resolved) {
      base = { outcome: "not-checked", commit: null, reason: resolved.reason };
      reproBase = { outcome: "not-checked", reason: resolved.reason };
      integrity = { checked: false, reason: resolved.reason, findings: [] };
    } else {
      if (resolved.sha === git.head && git.uncommitted === 0) {
        base = { outcome: passed ? "pass" : "fail", commit: resolved.sha, ref: resolved.ref, reason: "base is HEAD" };
        if (reproHead) reproBase = { ...reproHead, reason: "base is HEAD" };
      } else {
        chunk("tool_call", `base @ ${resolved.sha.slice(0, 12)}: ${command}${repro ? ` · then repro: ${repro.command}` : ""}`);
        const atBase = await runAtBase(workDir, resolved, command, timeoutMs, opts.run ?? runShell, (t) => chunk("text", t), repro);
        base = atBase.suite;
        reproBase = atBase.repro;
        chunk("tool_result", `base: ${base.outcome}${base.reason ? ` (${base.reason})` : ""}${reproBase ? ` · repro @ base: ${reproBase.outcome}${reproBase.reason ? ` (${reproBase.reason})` : ""}` : ""}`);
      }
      integrity = integrityOver(workDir, resolved.sha);
    }
    const reproResult: ReproResult | undefined =
      repro && reproHead
        ? (() => {
            const b = reproBase ?? { outcome: "not-checked" as const, reason: "the base run did not happen" };
            return { required: true, ...repro, head: reproHead, base: b, fail_to_pass: failToPass(b, reproHead) };
          })()
        : undefined;
    const result: VerifyResult = {
      outcome: passed ? "pass" : "fail",
      command,
      exit_code: r.exitCode,
      duration_ms: r.durationMs,
      timed_out: r.timedOut,
      output_tail: tail(combined(r)),
      commit: git.head,
      dirty: git.uncommitted > 0,
      ...(facts ? { facts } : {}),
      ...(passed ? {} : { reason: failReason(r, timeoutMs) }),
      base,
      integrity,
      ...notRequired,
      ...(reproResult ? { repro: reproResult } : {}),
    };
    const integrityLine = !integrity.checked
      ? `integrity: not-checked (${integrity.reason})`
      : integrity.findings.length
        ? `integrity: ${integrity.findings.length} finding${integrity.findings.length === 1 ? "" : "s"} — ${integritySummary(integrity.findings)}`
        : "integrity: 0 findings";
    const reproLine = reproResult
      ? ` · repro: ${reproResult.fail_to_pass ? "fails at base, passes at HEAD" : `NOT fail-to-pass (base ${reproResult.base.outcome}, HEAD ${reproResult.head.outcome})`}`
      : "";
    chunk("tool_result", `${passed ? `pass (exit 0, ${r.durationMs}ms)` : `fail: ${result.reason}`} · base: ${base.outcome} · ${integrityLine}${reproLine}`);
    return publish(result);
  };
}

type Failed = AttemptResult & { status: "failed" };
const failed = (reason: string): Failed => ({ status: "failed", writes: {}, reason });

/** stdout then stderr — the tail is what the reviewer sees, and runners print failures last */
function combined(r: ShellResult): string {
  if (!r.stderr) return r.stdout;
  if (!r.stdout) return r.stderr;
  return `${r.stdout}${r.stdout.endsWith("\n") ? "" : "\n"}${r.stderr}`;
}

function failReason(r: ShellResult, timeoutMs: number): string {
  if (r.timedOut) return `timed out after ${timeoutMs}ms and was killed`;
  return r.exitCode === null ? "ended on a signal" : `exited ${r.exitCode}`;
}

// ── HOW-83: the base run and the integrity check ─────────────────────────────────────────────

const GIT_TIMEOUT_MS = 60_000;

/** git's stdout, or null when it failed — every caller degrades to not-checked on null */
function gitOut(cwd: string, args: string[]): string | null {
  try {
    return execFileSync("git", ["-C", cwd, "-c", "core.quotePath=false", ...args], {
      encoding: "utf8",
      timeout: GIT_TIMEOUT_MS,
      maxBuffer: 256 * 1024 * 1024,
      stdio: ["ignore", "pipe", "pipe"],
    });
  } catch {
    return null;
  }
}

type ResolvedBase = { sha: string; ref: string } | { reason: string };

/**
 * The merge-base of HEAD with the branch's recorded base ref (HOW-57: `origin/<default>` or the
 * stack base), else with the recorded base sha (a record made with no remote says `HEAD` as its
 * ref, which would be HEAD now), else with `origin/HEAD`.
 */
export function resolveBase(workDir: string, record: WorktreeRecord | null): ResolvedBase {
  const refs = [
    ...(record?.base && record.base !== "HEAD" ? [trackedBaseRef(workDir, record.base)] : []),
    ...(record?.base_sha ? [record.base_sha] : []),
    "origin/HEAD",
  ];
  for (const ref of refs) {
    const sha = gitOut(workDir, ["merge-base", "HEAD", ref])?.trim();
    if (sha) return { sha, ref };
  }
  return { reason: `no base commit could be resolved (tried merge-base with ${refs.join(", ")}), so the suite was run at HEAD only and its integrity was not checked` };
}

/**
 * HOW-85: the reproduction command in `dir`. A reproduction file missing there is a FAIL with a
 * reason, never a run — a command naming a file that is not present proves nothing.
 */
async function runRepro(dir: string, repro: RequiredRepro, timeoutMs: number, run: typeof runShell, onText: (t: string) => void): Promise<ReproRun> {
  const missing = repro.files.filter((f) => !existsSync(join(dir, f)));
  if (missing.length) return { outcome: "fail", reason: `reproduction test ${missing.join(", ")} is not in the worktree` };
  try {
    const r = await run(repro.command, { cwd: dir, timeoutMs, onStdout: onText });
    if (r.stderr) onText(r.stderr);
    const passed = r.exitCode === 0 && !r.timedOut;
    return {
      outcome: passed ? "pass" : "fail",
      exit_code: r.exitCode,
      timed_out: r.timedOut,
      output_tail: tail(combined(r)),
      ...(passed ? {} : { reason: failReason(r, timeoutMs) }),
    };
  } catch (e) {
    return { outcome: "not-checked", reason: `the reproduction run could not start: ${(e as Error).message}` };
  }
}

async function runAtBase(
  workDir: string,
  base: { sha: string; ref: string },
  command: string,
  timeoutMs: number,
  run: typeof runShell,
  onText: (t: string) => void,
  repro?: RequiredRepro | null,
): Promise<{ suite: VerifyBaseResult; repro?: ReproRun }> {
  const parent = mkdtempSync(join(tmpdir(), "howdah-verify-base-"));
  const dir = join(parent, "base");
  const reproNotChecked = (reason: string) => (repro ? { repro: { outcome: "not-checked" as const, reason } } : {});
  try {
    if (gitOut(workDir, ["worktree", "add", "--detach", dir, base.sha]) === null) {
      const reason = `could not check out the base ${base.sha} in a temporary worktree`;
      return { suite: { outcome: "not-checked", commit: base.sha, ref: base.ref, reason }, ...reproNotChecked(reason) };
    }
    const r = await run(command, { cwd: dir, timeoutMs, onStdout: onText });
    if (r.stderr) onText(r.stderr);
    const passed = r.exitCode === 0 && !r.timedOut;
    const suite: VerifyBaseResult = {
      outcome: passed ? "pass" : "fail",
      commit: base.sha,
      ref: base.ref,
      exit_code: r.exitCode,
      duration_ms: r.durationMs,
      timed_out: r.timedOut,
      output_tail: tail(combined(r)),
      ...(passed ? {} : { reason: failReason(r, timeoutMs) }),
    };
    if (!repro) return { suite };
    // HOW-85: apply the test patch to base — HEAD's copy of each reproduction file, AFTER the
    // suite ran, so the suite's base outcome is the base's own
    const missing = repro.files.filter((f) => !existsSync(join(workDir, f)));
    if (missing.length) return { suite, repro: { outcome: "not-checked", reason: `reproduction test ${missing.join(", ")} is not in the worktree to copy to base` } };
    try {
      for (const f of repro.files) {
        mkdirSync(dirname(join(dir, f)), { recursive: true });
        copyFileSync(join(workDir, f), join(dir, f));
      }
    } catch (e) {
      return { suite, repro: { outcome: "not-checked", reason: `could not copy the reproduction test to base: ${(e as Error).message}` } };
    }
    return { suite, repro: await runRepro(dir, repro, timeoutMs, run, onText) };
  } catch (e) {
    const reason = `the base run could not start: ${(e as Error).message}`;
    return { suite: { outcome: "not-checked", commit: base.sha, ref: base.ref, reason }, ...reproNotChecked(reason) };
  } finally {
    gitOut(workDir, ["worktree", "remove", "--force", dir]);
    rmSync(parent, { recursive: true, force: true });
    gitOut(workDir, ["worktree", "prune"]);
  }
}

/** an untracked file's whole text as added lines (it is part of what the suite ran against) */
const UNTRACKED_MAX_BYTES = 1024 * 1024;

/** core/test-integrity.ts over base..working tree, with the facts it needs gathered from git */
export function integrityOver(workDir: string, baseSha: string): TestIntegrity {
  const notChecked = (reason: string): TestIntegrity => ({ checked: false, reason, findings: [] });
  const names = gitOut(workDir, ["diff", "-M", "--name-status", "--no-ext-diff", baseSha]);
  const patch = gitOut(workDir, ["diff", "-M", "-U0", "--no-color", "--no-ext-diff", baseSha]);
  const untracked = gitOut(workDir, ["ls-files", "--others", "--exclude-standard"]);
  if (names === null || patch === null || untracked === null) return notChecked(`git could not diff the worktree against the base ${baseSha}`);

  const files: DiffFile[] = [];
  for (const line of names.split("\n")) {
    const [code, a, b] = line.split("\t");
    if (!code || !a) continue;
    if (code.startsWith("R") && b) files.push({ status: "R", path: b, oldPath: a });
    else if (code.startsWith("C") && b) files.push({ status: "A", path: b });
    else if (code === "A" || code === "D") files.push({ status: code, path: a });
    else files.push({ status: "M", path: a });
  }
  const extra: string[] = [];
  for (const path of untracked.split("\n").filter(Boolean)) {
    files.push({ status: "A", path });
    const full = join(workDir, path);
    let body = "";
    try {
      if (statSync(full).size <= UNTRACKED_MAX_BYTES) body = readFileSync(full, "utf8");
    } catch {}
    const lines = body.split("\n");
    extra.push(`diff --git a/${path} b/${path}`, "--- /dev/null", `+++ b/${path}`, `@@ -0,0 +1,${lines.length} @@`, ...lines.map((l) => `+${l}`));
  }

  const configSections = files
    .filter((f) => f.path.endsWith("bunfig.toml"))
    .map((f) => {
      const full = join(workDir, f.path);
      const before = f.status === "A" ? "" : (gitOut(workDir, ["show", `${baseSha}:${f.oldPath ?? f.path}`]) ?? "");
      const after = f.status === "D" || !existsSync(full) ? "" : readFileSync(full, "utf8");
      return { file: f.path, before, after };
    });

  return { checked: true, base_commit: baseSha, findings: checkTestIntegrity({ files, patch: [patch, ...extra].join("\n"), configSections }) };
}

/** The final non-empty stdout line, when it is a JSON OBJECT — anything else is just output. */
export function finalJsonLine(stdout: string): Record<string, unknown> | undefined {
  const last = stdout.trim().split("\n").at(-1)?.trim() ?? "";
  if (!last.startsWith("{")) return undefined;
  try {
    const v: unknown = JSON.parse(last);
    return v !== null && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined;
  } catch {
    return undefined;
  }
}
