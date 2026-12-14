#!/usr/bin/env bun
/**
 * HOW-100 (Fix step 1): mine a GOLDEN eval set from real failed or parked runs, with a held-out
 * split.
 *
 *   bun reviser/eval/mine.ts --workspace howdah [--home $HOWDAH_HOME] [--out reviser/eval/cases/golden]
 *                            [--heldout 0.6] [--main origin/main] [--dry-run]
 *
 * WHICH RUNS. Only runs whose `run-started.cwd` is the named workspace's path (config.json
 * `repos.<name>.path`). Every other run is counted as "other workspace, not read" and is never
 * opened past its first line, so nothing from another workspace can reach the output. The repo
 * is public: every string written is `scrub`bed (reviser/eval/scrub.ts) with names read from this
 * machine at mine time, a patch that scrubbing would change is skipped rather than edited, and
 * the whole output is checked with `findPersonal` before anything is written.
 *
 * WHAT IS A FAILURE POINT. A local review that rejected, a step that failed, a probe that said
 * CI_FAILED / CONFLICTS / CHANGES_REQUIRED, a park that was not a designed-in gate
 * (log/intervention.ts PARK_CLASS), an operator jump, steer or soft stop.
 *
 * TWO FAMILIES, each a directory ab.ts runs as one case set, with its graph under `_shared/`
 * (copied from the hand-made sets, so a variant prompt reaches every case in the directory):
 *
 *   implement/      implementation.implement under test. One case per run with a failure point
 *                   whose PR MERGED: the repo is the main-line commit the squash was applied onto
 *                   (`repo.sha` = squash^), the inputs are the run's goal and work, and the oracle
 *                   is the HUMAN-MERGED change's own tests (`fromCommit` = the squash), run with
 *                   the suite's stub settings. Nothing the reviser could read is in the oracle.
 *   local-review/   ticket.local_review under test. One case per REJECTING review whose head the
 *                   run then changed, and one clean control per merged run (its last PASSING
 *                   review). The repo is the merge-base on main plus the reviewed change as a
 *                   committed `change.diff` (the run's own commits were never pushed under that
 *                   head), the plan and summary are what the run had published before that
 *                   review, and the oracle is the verdict alone (`verdict_only`) — patterns built
 *                   from the reviewer's own findings would be the leakage this set exists to avoid.
 *
 * THE SPLIT is by RUN, so every case from one run lands on the same side: sha256(run id) below
 * the held-out fraction holds it out, and if a side would be empty the run nearest the boundary
 * moves — deterministic either way, and STABLE as runs accumulate: a run's side depends on its
 * own id alone, so a run never crosses from train (where the reviser may have read it) to held
 * out. The default fraction is 0.6, more than half, on purpose: the reviser learns from a train
 * run's FEEDBACK and trajectories, not from its case, so holding out is cheap, while the held-out
 * side is the one every stamp is judged on and needs the cases. `split.json` lists both sides; the reviser never reads a
 * held-out run's feedback or trajectories (reviser/eval/split.ts), and ab.ts stamps on held-out.
 *
 * `MINED.md` lists every candidate, kept or skipped with the reason.
 */
import { createHash } from "node:crypto";
import { closeSync, cpSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { dirname, join, resolve } from "node:path";
import type { LoggedEvent } from "../../log/events";
import { readLog } from "../../log/write";
import { PARK_CLASS } from "../../log/intervention";
import type { ParkCode } from "../../log/events";
import { findPersonal, localNames, scrub, type ScrubContext } from "./scrub";
import type { GoldenSplit } from "./split";

const ROOT = resolve(import.meta.dir, "..", "..");

export const REVIEW_NODE = "implementation.local_review";
export const REVIEW_PROMPT = "ticket.local_review";
export const IMPLEMENT_NODE = "implementation.implement";
/** a reviewed change bigger than this is skipped — a golden case should not be a megabyte */
export const MAX_PATCH_BYTES = 300_000;

export type Family = "implement" | "local-review";

export interface MinedCase {
  family: Family;
  name: string;
  run: string;
  case: Record<string, unknown>;
  /** extra files in the case dir, by name */
  files: Record<string, string>;
}

export interface Candidate {
  run: string;
  what: string;
  kept: boolean;
  why: string;
}

export interface MineResult {
  cases: MinedCase[];
  candidates: Candidate[];
  /** runs in the workspace that were read */
  runsRead: number;
  /** runs of other workspaces — counted from their first line, never read further */
  otherWorkspace: number;
  split: GoldenSplit;
}

export interface MineOptions {
  /** $HOWDAH_HOME: runs/ and config.json */
  home: string;
  workspace: string;
  /** the git repo to read commits from (default: the workspace's path) */
  repo?: string;
  /** the main line merged PRs land on (default origin/main) */
  mainRef?: string;
  /** the held-out fraction (default 0.6) */
  heldout?: number;
  scrub: ScrubContext;
  maxPatchBytes?: number;
}

// ---- reading -------------------------------------------------------------------------------------

/** the first line of a file, read without loading the rest (another workspace's log stays unread) */
export function firstLine(path: string): string {
  const fd = openSync(path, "r");
  try {
    const buf = Buffer.alloc(64 * 1024);
    let out = "";
    for (;;) {
      const n = readSync(fd, buf, 0, buf.length, null);
      if (n <= 0) return out;
      const chunk = buf.subarray(0, n).toString("utf8");
      const nl = chunk.indexOf("\n");
      if (nl >= 0) return out + chunk.slice(0, nl);
      out += chunk;
    }
  } finally {
    closeSync(fd);
  }
}

function real(p: string): string {
  try {
    return realpathSync(p);
  } catch {
    return resolve(p);
  }
}

function gitIn(repo: string, args: string[]): { ok: boolean; out: string } {
  const r = spawnSync("git", args, { cwd: repo, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  return { ok: r.status === 0, out: r.status === 0 ? r.stdout : r.stderr };
}

const asText = (v: unknown): string => (typeof v === "string" ? v : JSON.stringify(v, null, 2) ?? "");

type Finished = Extract<LoggedEvent, { type: "node-finished" }>;

/** the latest value of `key` published before `seq` */
function publishedBefore(events: readonly LoggedEvent[], key: string, seq: number): unknown {
  let v: unknown;
  for (const e of events) {
    if (e.seq >= seq) break;
    if (e.type === "node-finished" && e.status === "succeeded" && key in e.writes) v = e.writes[key];
  }
  return v;
}

/** every failure point of a run, as short codes — never free text, which could carry anything */
export function failurePoints(events: readonly LoggedEvent[]): string[] {
  const out: string[] = [];
  for (const e of events) {
    if (e.type === "node-finished") {
      if (e.status === "failed") out.push(`failed ${e.node}@${e.visit}`);
      else if (e.node === REVIEW_NODE && e.writes.review_verdict === "reject") out.push(`review rejected @${e.visit}`);
      else if (typeof e.writes["pr.state"] === "string" && ["CI_FAILED", "CONFLICTS", "CHANGES_REQUIRED"].includes(e.writes["pr.state"] as string))
        out.push(`${e.writes["pr.state"]} @${e.visit}`);
    } else if (e.type === "attention-raised" && e.code !== undefined) {
      const cls = Object.prototype.hasOwnProperty.call(PARK_CLASS, e.code) ? PARK_CLASS[e.code as ParkCode] : "prompt";
      if (cls !== "gate") out.push(`parked ${e.code} @${e.node}`);
    } else if (e.type === "operator-jump") out.push(`operator jump to ${e.to}`);
    else if (e.type === "operator-steered" || e.type === "soft-stop-requested") out.push(`operator ${e.type === "operator-steered" ? "steer" : "soft stop"} @${e.node}`);
  }
  return out;
}

function prNumber(events: readonly LoggedEvent[]): number | null {
  for (const e of [...events].reverse()) {
    if (e.type !== "node-finished" || e.status !== "succeeded") continue;
    const pub = e.writes.publication_summary as Record<string, unknown> | undefined;
    if (!pub || typeof pub !== "object") continue;
    const url = String(pub.primary_pr_url ?? pub.pr_url ?? "");
    const m = url.match(/\/pull\/(\d+)/);
    if (m?.[1]) return Number(m[1]);
  }
  return null;
}

const merged = (events: readonly LoggedEvent[]) => events.some((e) => e.type === "node-finished" && e.writes["pr.state"] === "MERGED");

interface Review {
  visit: number;
  verdict: "pass" | "reject";
  head: string | null;
  uncommitted: number | null;
  startSeq: number;
  finishSeq: number;
}

/** every finished local review, with the head the reconcile probe saw just before it started */
function reviews(events: readonly LoggedEvent[]): Review[] {
  const out: Review[] = [];
  let probe: Extract<LoggedEvent, { type: "reconciled" }> | null = null;
  const starts = new Map<number, { seq: number; head: string | null; uncommitted: number | null }>();
  for (const e of events) {
    if (e.type === "reconciled" && e.node === REVIEW_NODE) probe = e;
    if (e.type === "node-started" && e.node === REVIEW_NODE) {
      const g = (probe as { git?: { head?: string | null; uncommitted?: number | null } } | null)?.git;
      starts.set(e.visit, { seq: e.seq, head: g?.head ?? null, uncommitted: g?.uncommitted ?? null });
      probe = null;
    }
    if (e.type === "node-finished" && e.node === REVIEW_NODE && e.status === "succeeded") {
      const v = e.writes.review_verdict;
      if (v !== "pass" && v !== "reject") continue;
      const s = starts.get(e.visit);
      out.push({ visit: e.visit, verdict: v, head: s?.head ?? null, uncommitted: s?.uncommitted ?? null, startSeq: s?.seq ?? e.seq, finishSeq: e.seq });
    }
  }
  return out;
}

/** every head the reconcile probe saw after `seq` */
function headsAfter(events: readonly LoggedEvent[], seq: number): Set<string> {
  const out = new Set<string>();
  for (const e of events) {
    if (e.seq <= seq || e.type !== "reconciled") continue;
    const h = (e as { git?: { head?: string | null } }).git?.head;
    if (h) out.add(h);
  }
  return out;
}

// ---- the split -----------------------------------------------------------------------------------

/** a run's position in [0, 1), from its id alone */
export function splitPosition(run: string): number {
  return parseInt(createHash("sha256").update(run).digest("hex").slice(0, 8), 16) / 2 ** 32;
}

/** by RUN, deterministic; a side that would be empty takes the run nearest the boundary */
export function splitRuns(runs: readonly string[], heldout: number): GoldenSplit {
  const sorted = [...new Set(runs)].sort((a, b) => splitPosition(a) - splitPosition(b) || a.localeCompare(b));
  let held = sorted.filter((r) => splitPosition(r) < heldout);
  let train = sorted.filter((r) => splitPosition(r) >= heldout);
  if (sorted.length >= 2 && held.length === 0) {
    held = [train[0]!];
    train = train.slice(1);
  } else if (sorted.length >= 2 && train.length === 0) {
    train = [held.at(-1)!];
    held = held.slice(0, -1);
  }
  return {
    heldout: held.sort(),
    train: train.sort(),
    rule: `by run: sha256(run id) read as a fraction in [0, 1) below ${heldout} is held out; a side that would be empty takes the run nearest the boundary. Every case from one run is on the same side.`,
  };
}

// ---- mining --------------------------------------------------------------------------------------

export function mine(opts: MineOptions): MineResult {
  const config = JSON.parse(readFileSync(join(opts.home, "config.json"), "utf8")) as { repos?: Record<string, { path?: string; verifyCommand?: string }> };
  const ws = config.repos?.[opts.workspace];
  if (!ws?.path) throw new Error(`workspace "${opts.workspace}" is not in ${join(opts.home, "config.json")}`);
  const wsPath = real(ws.path);
  const repo = opts.repo ?? ws.path;
  const mainRef = opts.mainRef ?? "origin/main";
  const maxPatch = opts.maxPatchBytes ?? MAX_PATCH_BYTES;
  const s = (t: string) => scrub(t, opts.scrub);
  const verifyCommand = ws.verifyCommand ? s(ws.verifyCommand) : undefined;

  const runsDir = join(opts.home, "runs");
  const candidates: Candidate[] = [];
  const cases: MinedCase[] = [];
  let runsRead = 0;
  let otherWorkspace = 0;
  for (const run of existsSync(runsDir) ? readdirSync(runsDir).sort() : []) {
    const logPath = join(runsDir, run, "run.jsonl");
    if (!existsSync(logPath)) continue;
    let started: { type?: string; cwd?: string } = {};
    try {
      started = JSON.parse(firstLine(logPath)) as typeof started;
    } catch {
      continue;
    }
    if (started.type !== "run-started" || !started.cwd || real(started.cwd) !== wsPath) {
      otherWorkspace++;
      continue; // never read past the first line
    }
    runsRead++;
    let events: LoggedEvent[];
    try {
      events = readLog(logPath);
    } catch {
      candidates.push({ run, what: "run", kept: false, why: "the log does not read" });
      continue;
    }
    const first = events[0];
    if (first?.type !== "run-started") continue;
    const failures = failurePoints(events);
    if (!failures.length) {
      candidates.push({ run, what: "run", kept: false, why: "no failure point" });
      continue;
    }
    const goal = s(asText(first.inputs.goal ?? ""));
    const work = s(asText(first.inputs.work ?? ""));
    const isMerged = merged(events);
    const short = run.replace(/^implement-ticket-/, "");

    // ---- builder case
    const pr = prNumber(events);
    const builderWhy = (() => {
      if (!isMerged) return "the PR never merged, so there is no human-merged oracle";
      if (pr === null) return "no PR number in the publish step's writes";
      const log = gitIn(repo, ["log", mainRef, "--format=%H", "--fixed-strings", `--grep=(#${pr})`]);
      const shas = log.ok ? log.out.split("\n").filter(Boolean) : [];
      if (shas.length !== 1) return shas.length ? `${shas.length} commits on ${mainRef} name (#${pr}) — ambiguous` : `no commit on ${mainRef} names (#${pr})`;
      const squash = shas[0]!;
      const parent = gitIn(repo, ["rev-parse", `${squash}^`]);
      if (!parent.ok) return `${squash} has no parent`;
      const changed = gitIn(repo, ["diff-tree", "-r", "--no-commit-id", "--name-only", "--diff-filter=AM", squash]);
      const tests = changed.out.split("\n").filter((p) => /\.test\.tsx?$/.test(p)).sort();
      if (!tests.length) return "the merged change added or changed no test file";
      if (tests.some((p) => /[^A-Za-z0-9._/-]/.test(p))) return "a test path has characters the oracle command would need quoting for";
      cases.push({
        family: "implement",
        name: short,
        run,
        case: {
          graph: "eval-implement",
          inputs: { goal, work },
          repo: { sha: parent.out.trim(), ...(verifyCommand ? { verifyCommand } : {}) },
          graphFile: "../_shared/graph.ts.tmpl",
          oracle: {
            kind: "command",
            run: `bun install --frozen-lockfile >/dev/null 2>&1; HOWDAH_STUB=1 HOWDAH_HOME=$(mktemp -d) bun test ${tests.map((p) => `./${p}`).join(" ")}`,
            fromCommit: { sha: squash, paths: tests },
            timeoutMs: 20 * 60_000,
          },
          source: { run, node: IMPLEMENT_NODE, visit: 1, failure: s(failures.join("; ")) },
          oracle_source: `the tests of the human-merged change (PR #${pr}, commit ${squash.slice(0, 12)}), run against the agent's tree`,
        },
        files: {},
      });
      return null;
    })();
    candidates.push({ run, what: "builder case", kept: builderWhy === null, why: builderWhy ?? `PR #${pr} merged; failures: ${failures.join("; ")}` });

    // ---- reviewer cases
    const reviewPrompt = events.find((e) => e.type === "prompt-rendered" && e.node === REVIEW_NODE);
    if (reviewPrompt?.type === "prompt-rendered" && reviewPrompt.prompt !== REVIEW_PROMPT) {
      candidates.push({ run, what: "review cases", kept: false, why: `the review step ran ${reviewPrompt.prompt}, not ${REVIEW_PROMPT}` });
      continue;
    }
    const all = reviews(events);
    const lastPass = isMerged ? all.filter((r) => r.verdict === "pass").at(-1) : undefined;
    const chosen = [...all.filter((r) => r.verdict === "reject"), ...(lastPass ? [lastPass] : [])];
    if (!isMerged && !all.some((r) => r.verdict === "reject")) candidates.push({ run, what: "review control", kept: false, why: "the PR never merged, so no review is known good" });
    for (const r of chosen) {
      const what = `review @${r.visit} (${r.verdict})`;
      const skip = (why: string) => candidates.push({ run, what, kept: false, why });
      if (!r.head) { skip("no reconcile probe recorded the reviewed head"); continue; }
      if (r.uncommitted !== 0) { skip("the reviewed tree had uncommitted changes, so no commit is what was reviewed"); continue; }
      if (r.verdict === "reject" && ![...headsAfter(events, r.finishSeq)].some((h) => h !== r.head)) { skip("nothing changed the code after the reject, so it is not known to have been right"); continue; }
      if (!gitIn(repo, ["cat-file", "-e", `${r.head}^{commit}`]).ok) { skip("the reviewed commit is not in this clone"); continue; }
      const base = gitIn(repo, ["merge-base", r.head, mainRef]);
      if (!base.ok) { skip(`no merge-base with ${mainRef}`); continue; }
      const baseSha = base.out.trim();
      const diff = gitIn(repo, ["diff", "--binary", baseSha, r.head]);
      if (!diff.ok || !diff.out.trim()) { skip("the reviewed change is empty"); continue; }
      if (diff.out.length > maxPatch) { skip(`the reviewed change is ${diff.out.length} bytes, over ${maxPatch}`); continue; }
      if (s(diff.out) !== diff.out) { skip("the reviewed change carries a personal detail, and a patch is never edited"); continue; }
      const plan = publishedBefore(events, "implementation_plan", r.startSeq);
      const summary = publishedBefore(events, "implementation_summary", r.startSeq);
      if (plan === undefined || summary === undefined) { skip("no plan or summary was published before the review"); continue; }
      const name = `${short}-v${r.visit}-${r.verdict}`;
      cases.push({
        family: "local-review",
        name,
        run,
        case: {
          graph: "eval-review",
          inputs: { goal, work, implementation_plan: s(asText(plan)), implementation_summary: s(asText(summary)) },
          repo: { sha: baseSha, ...(verifyCommand ? { verifyCommand } : {}), branch: { name: "ticket", patch: "change.diff", message: s(`the change under review (${goal})`.slice(0, 200)) } },
          graphFile: "../_shared/graph.ts.tmpl",
          oracle: { kind: "review", node: REVIEW_NODE, expect: r.verdict, verdict_only: true },
          source: { run, node: REVIEW_NODE, visit: r.visit, failure: r.verdict === "reject" ? "review rejected" : "control: the last passing review before the PR merged" },
          oracle_source:
            r.verdict === "reject"
              ? "the run's own reviewer rejected this head and the code changed before the run went on — the verdict, not its findings, is the label"
              : "the run's last passing review, on a PR a human then merged",
        },
        files: { "change.diff": diff.out },
      });
      candidates.push({ run, what, kept: true, why: r.verdict === "reject" ? "rejected, then the code changed" : "last passing review of a merged PR" });
    }
  }

  const split = splitRuns(cases.map((c) => c.run), opts.heldout ?? 0.6);
  const held = new Set(split.heldout);
  for (const c of cases) c.case = { ...c.case, split: held.has(c.run) ? "heldout" : "train" };
  return { cases, candidates, runsRead, otherWorkspace, split };
}

// ---- writing -------------------------------------------------------------------------------------

/** what will be committed, as path → content (relative to the golden dir) */
export function renderGolden(result: MineResult, workspace: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const c of result.cases) {
    out[`${c.family}/${c.name}/case.json`] = JSON.stringify(c.case, null, 2) + "\n";
    for (const [f, content] of Object.entries(c.files)) out[`${c.family}/${c.name}/${f}`] = content;
  }
  out["split.json"] = JSON.stringify(result.split, null, 2) + "\n";
  const kept = result.cases;
  const fam = (f: Family) => kept.filter((c) => c.family === f);
  const side = (f: Family, s: string) => fam(f).filter((c) => (c.case as { split?: string }).split === s).length;
  const lines = [
    "# Mined golden cases",
    "",
    `Generated by \`bun reviser/eval/mine.ts --workspace ${workspace}\`. Do not edit by hand: mine again.`,
    "",
    `- Runs in the workspace read: ${result.runsRead}`,
    `- Runs of other workspaces (counted from their first line, never read): ${result.otherWorkspace}`,
    `- Cases kept: ${kept.length} — implement ${fam("implement").length} (held out ${side("implement", "heldout")}, train ${side("implement", "train")}), local-review ${fam("local-review").length} (held out ${side("local-review", "heldout")}, train ${side("local-review", "train")}; ${fam("local-review").filter((c) => (c.case as any).oracle.expect === "reject").length} reject, ${fam("local-review").filter((c) => (c.case as any).oracle.expect === "pass").length} control)`,
    `- Runs held out: ${result.split.heldout.length}; train: ${result.split.train.length}`,
    "",
    "| run | candidate | kept | why |",
    "|---|---|---|---|",
    ...result.candidates.map((c) => `| ${c.run} | ${c.what} | ${c.kept ? "yes" : "no"} | ${c.why.replace(/\|/g, "\\|")} |`),
    "",
  ];
  out["MINED.md"] = lines.join("\n");
  return out;
}

/** refuse to write anything personal — the last line of defence after scrub */
export function personalProblems(files: Record<string, string>, ctx: ScrubContext): string[] {
  const problems: string[] = [];
  for (const [path, content] of Object.entries(files)) {
    const found = findPersonal(content, ctx);
    if (found.length) problems.push(`${path}: ${found.length} personal detail${found.length === 1 ? "" : "s"}`);
  }
  return problems;
}

export function writeGolden(outDir: string, files: Record<string, string>): void {
  // a re-mine replaces every mined case; _shared/ and README.md are kept
  for (const fam of ["implement", "local-review"] as Family[]) {
    const dir = join(outDir, fam);
    if (!existsSync(dir)) continue;
    for (const d of readdirSync(dir)) if (d !== "_shared" && existsSync(join(dir, d, "case.json"))) rmSync(join(dir, d), { recursive: true });
  }
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(outDir, path)), { recursive: true });
    writeFileSync(join(outDir, path), content);
  }
  const templates: Record<Family, string> = {
    implement: join(ROOT, "reviser", "eval", "cases", "implement-ticket", "_shared", "graph.ts.tmpl"),
    "local-review": join(ROOT, "reviser", "eval", "cases", "local-review", "_shared", "graph.ts.tmpl"),
  };
  for (const [fam, src] of Object.entries(templates)) {
    mkdirSync(join(outDir, fam, "_shared"), { recursive: true });
    cpSync(src, join(outDir, fam, "_shared", "graph.ts.tmpl"));
  }
}

// ---- CLI -----------------------------------------------------------------------------------------

if (import.meta.main) {
  const argv = process.argv.slice(2);
  const get = (flag: string) => {
    const i = argv.indexOf(flag);
    return i >= 0 ? argv[i + 1] : undefined;
  };
  const workspace = get("--workspace");
  if (!workspace) {
    console.error("usage: bun reviser/eval/mine.ts --workspace <name> [--home <dir>] [--out <dir>] [--heldout 0.6] [--main origin/main] [--dry-run]");
    process.exit(2);
  }
  const home = get("--home") ?? process.env.HOWDAH_HOME ?? join(process.env.HOME ?? "", ".howdah");
  const out = get("--out") ?? join(ROOT, "reviser", "eval", "cases", "golden");
  const ctx: ScrubContext = { names: localNames(ROOT) };
  const result = mine({ home, workspace, repo: ROOT, mainRef: get("--main") ?? "origin/main", heldout: Number(get("--heldout") ?? 0.6), scrub: ctx });
  const files = renderGolden(result, workspace);
  const problems = personalProblems(files, ctx);
  if (problems.length) {
    console.error(`refusing to write: personal details survived scrubbing\n${problems.join("\n")}`);
    process.exit(1);
  }
  console.error(`${result.runsRead} runs read, ${result.otherWorkspace} of other workspaces not read; ${result.cases.length} cases (${result.split.heldout.length} runs held out, ${result.split.train.length} train)`);
  if (argv.includes("--dry-run")) process.exit(0);
  writeGolden(out, files);
  console.error(`written to ${out}`);
}
