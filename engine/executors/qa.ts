/**
 * HOW-117 (Feature Canvas 3a; FC-8, FC-9, R13, R14; docs/designs/feature-canvas-s2.md
 * "Recommendations for phase 3a"): the QA pair that runs before every local review.
 *
 *   qa:replay  (command built-in) reads `qa_case`. FC-9: an empty one publishes `qa.result`
 *              not-checked ("no QA case for this slice") and the graph routes straight on to the
 *              review; one it cannot read publishes not-checked with the parse error; a valid one
 *              publishes `pending` with the case's hash, and the graph routes to `qa.run`. It
 *              always runs, so `qa.result` has a writer on every path from entry. Replaying a
 *              saved set of browser actions is NOT done here (R2-12 questioned keeping it in 3a):
 *              every valid case goes to the agent.
 *
 *   qa.run     an AGENT step (prompt pinning, reconstruction, usage, stuck detection all apply)
 *              marked `browser: true`. `qaRunExecutor` wraps the agent executor for it and owns,
 *              for the WHOLE visit and in this order (R14, composed as tools/qa-spike/visit.ts
 *              proved it):
 *                1. the workspace's QA lock (qa-lock.ts), naming this run in its holder record —
 *                   a wait that STARTS is logged once as `qa-lock-waiting`;
 *                2. ONE preview of the worktree (preview.ts), started inside the lock and
 *                   stopped in this visit's `finally`, given `qaReadyTimeoutMs` (default 60s,
 *                   per workspace) to answer;
 *                3. `mcp.json` for the hand-written browser server (qa-browser-mcp.ts) with
 *                   `--out <runDir>/evidence/qa/<node>@<visit>` — the server picks screenshot
 *                   paths, the agent only names them — and `--base <preview url>`, so the agent
 *                   can open the preview and nothing else;
 *                4. claude with `--mcp-config <file> --strict-mcp-config --tools ""` (that server
 *                   is its only tools), through the resolved config's `mcpConfig`.
 *              Claude only until R2 is re-checked on a machine with codex: on any other resolved
 *              harness — an allowance hop to codex included — the step publishes not-checked with
 *              that reason and spawns nothing.
 *
 * HOW-118 (FC-10): the server is also given `--live <runDir>/qa-live/frame.jpg`, the screencast's
 * latest frame for the viewer's live view. It is liveness, not run state: this executor clears
 * `qa-live/` when it takes the lock (a frame a kill -9 left behind) and again in the visit's
 * `finally`, so the frame exists only while the step runs. No event is logged for it.
 *
 * After the turn the agent's `qa.result` is normalised (core/qa.ts asQaResult): the overall
 * status is re-derived from the steps, a step the agent did not report is not-checked, and a
 * `pass` whose named screenshot is not in the out dir is downgraded to not-checked — a pass is
 * never silent. A failed step is evidence for the reviewer, never a park: the attempt succeeds.
 */
import { internalCommand } from "../../install/assets";
import { existsSync, mkdirSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import type { AttemptResult, ExecArgs, Executor } from "../run";
import { effectiveCwd, readWorktreeRecord } from "./worktree-record";
import { declaredWrites } from "./map";
import { startPreview, type PreviewHandle } from "./preview";
import { withQaLock } from "./qa-lock";
import { findHeadlessBrowser } from "./cdp";
import type { PreviewContract } from "../../core/evidence";
import { defaultHarness } from "../../core/harnesses";
import {
  NO_CASE_REASON, QA_CLAUDE_ONLY_REASON, QA_LIVE_DIR, QA_LIVE_FRAME, QA_MCP_SERVER, QA_READY_TIMEOUT_MS, QA_REPLAY_BUILTIN, QA_REPLAY_PRODUCES, QA_RESULT_KEY,
  asQaResult, parseQaCaseInput, qaCaseHash, qaNotChecked, qaStatusOf, type QaCase, type QaResult, type QaStep,
} from "../../core/qa";

export { QA_REPLAY_BUILTIN } from "../../core/qa";

export function isQaReplayBuiltin(run: string): boolean {
  return run.trim().split(/\s+/)[0] === QA_REPLAY_BUILTIN;
}

type Failed = AttemptResult & { status: "failed" };
const failed = (reason: string): Failed => ({ status: "failed", writes: {}, reason });

/** `qa:replay`: no case → not-checked; an unreadable case → not-checked with why; a case → pending */
export function qaReplayExecutor(): Executor {
  return async ({ def, nodeId, visit, log, reads }) => {
    if (def.kind !== "command") throw new Error("qa:replay on a non-command node");
    const extra = def.run.trim().split(/\s+/).slice(1);
    if (extra.length) return failed(`${QA_REPLAY_BUILTIN} takes no arguments (got "${extra.join(" ")}") — the case comes from qa_case`);
    const producible = QA_REPLAY_PRODUCES as readonly string[];
    const unproducible = Object.keys(def.writes ?? {}).filter((k) => !producible.includes(k));
    if (unproducible.length)
      return failed(`${QA_REPLAY_BUILTIN} cannot produce ${unproducible.join(", ")} — it publishes only ${producible.join(", ")}. Nothing was run.`);
    const parsed = parseQaCaseInput(reads.qa_case);
    const result: QaResult = !parsed.ok
      ? qaNotChecked(parsed.reason)
      : parsed.qaCase === null
        ? qaNotChecked(NO_CASE_REASON)
        : { status: "pending", steps: [], case_hash: qaCaseHash(parsed.qaCase) };
    log.append({
      type: "chunk", node: nodeId, visit, turn: 1, index: 0, kind: "tool_result",
      content: result.status === "pending" ? `QA case with ${parsed.ok && parsed.qaCase ? parsed.qaCase.steps.length : 0} step(s) — handed to the QA agent` : `not-checked: ${result.reason}`,
    });
    return { status: "succeeded", writes: declaredWrites(QA_REPLAY_BUILTIN, def, { [QA_RESULT_KEY]: result }) };
  };
}

export interface QaRunOpts {
  /** $HOWDAH_HOME — where the workspace QA locks live */
  home: string;
  /** the workspace's preview contract for a repo path (config.json) */
  previewFor?: (repoPath: string) => PreviewContract | undefined;
  /** the registered workspace name for a repo path — what the lock is keyed on (default: the folder name) */
  workspaceFor?: (repoPath: string) => string;
  /** the headless browser binary; default findHeadlessBrowser() */
  browser?: () => string | null;
  /** the browser server script (default qa-browser-mcp.ts beside this file) */
  mcpScript?: string;
  /** the lock's first poll interval (tests) */
  lockPollMs?: number;
}

const HOW_TO_CONFIGURE =
  'register one with `howdah workspace preview <name> "<command>" --paths "/"`, or set ' +
  '"preview": { "command": … } on the repo in $HOWDAH_HOME/config.json';

/**
 * The agent executor for a `browser: true` step: lock → preview → browser server → claude, every
 * piece released in reverse in the visit's `finally`. Non-browser agent steps pass straight
 * through to `inner`.
 */
export function qaRunExecutor(inner: Executor, opts: QaRunOpts): Executor {
  return async (args) => {
    const { def, nodeId, visit, log, cwd, runId, reads } = args;
    if (def.kind !== "agent" || !def.browser) return inner(args);

    const runDir = dirname(log.path);
    const rel = `evidence/qa/${nodeId}@${visit}`;
    const outDir = join(runDir, rel);
    let index = -1000; // before the agent's own turn-1 chunks, which start at 0
    const say = (content: string) => log.append({ type: "chunk", node: nodeId, visit, turn: 1, index: index++, kind: "text", content: `${content}\n\n` });
    const publish = (result: QaResult): AttemptResult => {
      say(result.status === "not-checked" ? `QA not-checked: ${result.reason}` : `QA ${result.status}`);
      return { status: "succeeded", writes: qaWrites(def, result) };
    };

    const parsed = parseQaCaseInput(reads.qa_case);
    if (!parsed.ok) return publish(qaNotChecked(parsed.reason));
    if (!parsed.qaCase) return publish(qaNotChecked(NO_CASE_REASON));
    const qaCase = parsed.qaCase;
    const caseHash = qaCaseHash(qaCase);
    const notChecked = (reason: string, extra: Partial<QaResult> = {}) => publish(qaNotChecked(reason, { case_hash: caseHash, ...extra }));

    // R2: claude only — decided before anything is started, so nothing is spawned for codex
    const harness = args.agentConfig?.harness ?? defaultHarness();
    if (harness !== "claude") return notChecked(`${QA_CLAUDE_ONLY_REASON} (this step resolved to ${harness})`);

    const record = readWorktreeRecord(runDir);
    const repo = record?.repo ?? cwd;
    const workDir = effectiveCwd(log.path, cwd);
    if (!repo || !workDir) return notChecked("the run has no repo or worktree to start a preview from, so nothing was checked");
    const preview = opts.previewFor?.(repo);
    if (!preview?.command?.trim()) return notChecked(`no preview is configured for the workspace at ${repo}, so the QA case was not run — ${HOW_TO_CONFIGURE}`);
    const browser = (opts.browser ?? findHeadlessBrowser)();
    if (!browser) return notChecked("no headless browser on this machine (set $HOWDAH_BROWSER, or install Playwright's chromium-headless-shell), so the QA case was not run");

    const workspace = opts.workspaceFor?.(repo) ?? basename(repo);
    let waitLogged = false;
    let waited = false;
    return withQaLock(opts.home, workspace, {
      holder: { run: runId, node: nodeId, visit },
      ...(opts.lockPollMs !== undefined ? { pollMs: opts.lockPollMs } : {}),
      onWait: ({ holder, holderRun }) => {
        waited = true;
        if (waitLogged) return;
        waitLogged = true;
        log.append({ type: "qa-lock-waiting", node: nodeId, visit, workspace, ...(holderRun ? { holder_run: holderRun } : {}), ...(holder !== undefined ? { holder_pid: holder } : {}) });
      },
      onAcquired: ({ waitedMs }) => {
        // the event of this node@visit that ends a logged wait (web/derive.ts latestQaWait)
        say(waited ? `acquired the QA lock for workspace ${workspace} after ${(waitedMs / 1000).toFixed(1)}s` : `took the QA lock for workspace ${workspace}`);
      },
    }, async () => {
      mkdirSync(outDir, { recursive: true });
      const liveDir = join(runDir, QA_LIVE_DIR);
      rmSync(liveDir, { recursive: true, force: true }); // HOW-118: a frame a dead visit left is not live
      let owned: PreviewHandle | null = null;
      try {
        const readyTimeoutMs = preview.qaReadyTimeoutMs ?? QA_READY_TIMEOUT_MS;
        const start = await startPreview({
          command: preview.command, cwd: workDir, readyPath: preview.readyPath, logFile: join(outDir, "preview.log"), readyTimeoutMs,
          onSpawn: (s) => say(`starting the preview: ${s.command} (port ${s.port}, temp HOWDAH_HOME, ${Math.round(readyTimeoutMs / 1000)}s to answer)`),
        });
        if (!start.ok) return notChecked(`${start.reason} — see ${rel}/preview.log`);
        owned = start.preview;
        say(`preview up on ${owned.url} in ${owned.bootMs}ms`);

        // HOW-141: the script beside this file in a checkout, the binary itself when installed
        const mcpCommand = opts.mcpScript === undefined ? internalCommand("qa-browser-mcp") : [process.execPath, opts.mcpScript];
        const mcpConfig = join(outDir, "mcp.json");
        writeFileSync(mcpConfig, JSON.stringify({
          mcpServers: {
            [QA_MCP_SERVER]: {
              command: mcpCommand[0]!,
              args: [...mcpCommand.slice(1), "--out", outDir, "--base", owned.url, "--browser", browser, "--live", join(runDir, QA_LIVE_FRAME)],
            },
          },
        }, null, 2));

        const res = await inner({ ...args, agentConfig: { ...args.agentConfig, mcpConfig } } as ExecArgs);
        if (res.status !== "succeeded") return res;
        const result = normaliseQaResult(res.writes[QA_RESULT_KEY], qaCase, { outDir, rel, caseHash, url: owned.url });
        say(`QA ${result.status}: ${result.steps.map((s) => `step ${s.step} ${s.verdict}`).join(", ")}`);
        return { ...res, writes: { ...res.writes, ...qaWrites(def, result) } };
      } finally {
        await owned?.stop(); // R14: the preview dies with the visit that started it
        rmSync(liveDir, { recursive: true, force: true }); // HOW-118: the live frame dies with it
      }
    });
  };
}

/** what a QA step publishes: `qa.result`, the one key it may declare */
function qaWrites(def: ExecArgs["def"], result: QaResult): Record<string, unknown> {
  return declaredWrites("qa.run", def, { [QA_RESULT_KEY]: result });
}

/**
 * The agent's answer, made trustworthy: steps keyed to the case (one per case step, in order),
 * the do/expect filled from the case, each screenshot found in the out dir and made relative to
 * the run dir, a pass with no screenshot downgraded, and the overall status re-derived.
 */
export function normaliseQaResult(raw: unknown, qaCase: QaCase, at: { outDir: string; rel: string; caseHash: string; url?: string }): QaResult {
  const given = asQaResult(raw);
  const files = existsSync(at.outDir) ? readdirSync(at.outDir).filter((f) => f.endsWith(".png")) : [];
  const find = (name: string | undefined): string | undefined => {
    if (!name) return undefined;
    const b = basename(name).replace(/\.png$/i, "");
    const hit = files.find((f) => f === `${b}.png`) ?? files.find((f) => f.replace(/\.png$/, "").replace(/^\d+-/, "") === b);
    return hit ? `${at.rel}/${hit}` : undefined;
  };
  const steps: QaStep[] = qaCase.steps.map((c, i) => {
    const n = i + 1;
    const s = given?.steps.find((x) => x.step === n);
    if (!s) return { step: n, do: c.do, expect: c.expect, verdict: "not-checked", reason: "the QA agent did not report this step" };
    const screenshot = find(s.screenshot) ?? find(`step-${n}`);
    const base = { step: n, do: c.do, expect: c.expect, reason: s.reason || "(no reason given)", ...(screenshot ? { screenshot } : {}) };
    if (s.verdict === "pass" && !screenshot) return { ...base, verdict: "not-checked", reason: `reported as a pass, but no screenshot of it was saved — not counted as a pass (${s.reason || "no reason given"})` };
    return { ...base, verdict: s.verdict };
  });
  const status = qaStatusOf(steps);
  return {
    status, steps, case_hash: at.caseHash, ...(at.url ? { url: at.url } : {}),
    ...(given ? (given.reason ? { reason: given.reason } : {}) : { reason: "the QA agent published no readable qa.result" }),
  };
}
