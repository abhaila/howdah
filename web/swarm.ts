/**
 * HOW-146 (docs/designs/mac-app.md, eng review R1, R2, R3, R8, R13): what the menu-bar swarm
 * and the /panel page need to know about a run, computed on the server so that neither the
 * browser nor the Mac app works any of it out for itself. Three things live here and nowhere
 * else:
 *
 *   1. THE STAGE TABLE (R1). A run's stage — plan | build | review | publish | done — is its
 *      current step's, and the current step is the latest `node-started`. The table is keyed by
 *      step id alone because a step id means the same thing in every built-in graph; a step it
 *      does not name (every local graph's) is `build`. swarm.test.ts fails when a built-in
 *      graph has a step the table lacks. Stages declared on each graph step are a later ticket.
 *
 *   2. THE ENDING RULE (R2). merged | finished | closed | failed | aborted, or null while the
 *      run is live. `merged` and `closed` are read from the last `pr.state` that probe:pr
 *      wrote (the latest `node-finished.writes["pr.state"]`), never from the terminal step:
 *      a graph's merged and closed paths are told apart by nothing else the log says in one
 *      vocabulary (implement-ticket's `closed` terminal is `aborted`, another graph's need
 *      not be). The rule is a pure function of (status, outcome, last pr.state), so an ending
 *      is never stored and "cleared when the run leaves a failed status" holds by
 *      construction.
 *
 *   3. THE REPLAY FOLD (R3, R8, R13). For a window of time, each run's timestamped changes of
 *      { stage, status, ending }. Nothing is recorded for it: it is the same derivation as the
 *      live summary, evaluated at each event in the window. A run whose log was not modified
 *      since the window opened, or which started after it closed, is skipped on a stat and a
 *      first line — its log is never folded. The rest come through the server's BoardCache
 *      (injected as `deps.events`), never a cold read of every log.
 *
 * The log stays the only storage: no event type, no sidecar. The replay's status is the LOG's —
 * `harness-dead` is a probe of a live process (server.ts withRunnerLiveness) and cannot be
 * known for the past, so a replay never reports it.
 */
import type { LoggedEvent } from "../log/events";
import { deriveStatus, type RunStatus, type RunSummary } from "./derive";

export type Stage = "plan" | "build" | "review" | "publish" | "done";
export type Ending = "merged" | "finished" | "closed" | "failed" | "aborted";

export const STAGES: readonly Stage[] = ["plan", "build", "review", "publish", "done"];

const stages = (stage: Stage, steps: string[]): Array<[string, Stage]> => steps.map((s) => [s, stage]);

/** every step id of every built-in graph → its stage (swarm.test.ts holds it complete) */
export const STEP_STAGE: Readonly<Record<string, Stage>> = Object.fromEntries([
  ...stages("plan", [
    "create_worktree", "deps.await", "deps.probe", "deps.wait", "discover", "idle_wait",
    "implementation.criteria", "implementation.plan", "implementation.plan_review",
    "slice.propose", "slice.approve", "map.extract", "plan.propose", "plan.approve",
    "feature.check_claim", "feature.scene", "doc.outline", "research.plan", "graphs.catalog",
    "checkout.pull_pr",
  ]),
  ...stages("build", [
    "implementation.reproduce", "implementation.implement", "implementation.evidence",
    "verify.run", "qa.replay", "qa.run", "map.reextract", "map.drift", "doc.draft", "doc.revise",
    "research.investigate", "research.synthesize", "quick-task.work", "graph.draft",
    "copilot.turn", "tickets.create",
  ]),
  ...stages("review", [
    "implementation.implement_review", "implementation.local_review", "implementation.report",
    "doc.review", "research.review", "review.seq_review", "review.sonarqube", "review.uncle_bob",
  ]),
  ...stages("publish", [
    "delivery.publish", "delivery.auto_merge", "delivery.probe_pr", "delivery.wait",
    "delivery.verify", "delivery.repair_check", "delivery.resolve_conflicts", "delivery.fix_ci",
    "delivery.address_reviews", "delivery.review_repairs", "delivery.revise_repairs",
    "delivery.restack", "delivery.resolve_restack", "delivery.drift", "delivery.drift_revision",
    "delivery.reextract", "delivery.reextract_revision", "report.compile", "runs.launch",
    "cleanup_closed", "cleanup_wait", "closed", "cleanup_pending",
  ]),
  ...stages("done", ["complete_ticket", "cleanup_merged", "cleanup", "complete", "done", "launched"]),
]);

/** a step's stage: the table's; `build` for a step it does not name; `plan` before any step */
export function stageOf(step: string | null): Stage {
  if (step === null) return "plan";
  return Object.hasOwn(STEP_STAGE, step) ? STEP_STAGE[step] ?? "build" : "build";
}

/** the last `pr.state` a step published — probe:pr's latest word on the pull request */
export function lastPrState(events: readonly LoggedEvent[]): string | null {
  for (let i = events.length - 1; i >= 0; i--) {
    const e = events[i];
    if (e?.type !== "node-finished") continue;
    const state = e.writes?.["pr.state"];
    if (typeof state === "string") return state;
  }
  return null;
}

/**
 * HOW-161: when a merged run LANDED — the `ts` of the probe that first saw MERGED, i.e. the first
 * of the last unbroken stretch of `pr.state === "MERGED"` writes (a run that re-polled MERGED is
 * dated by its first sighting), else its `run-finished`. Null unless the run's ending is merged.
 * Derived from the log, like the ending; the swarm's done lane dims a landed dot by its age.
 */
export function landedAt(events: readonly LoggedEvent[], ending: Ending | null): string | null {
  if (ending !== "merged") return null;
  let first: string | null = null;
  for (let i = events.length - 1; i >= 0; i--) {
    const e = events[i];
    if (e?.type !== "node-finished") continue;
    const state = e.writes?.["pr.state"];
    if (typeof state !== "string") continue;
    if (state !== "MERGED") break;
    first = e.ts;
  }
  return first ?? events.findLast((e) => e.type === "run-finished")?.ts ?? null;
}

/**
 * How a run ended, or null while it is live. In order: an outcome of `failed` is `failed`
 * whatever the pull request says; a run that ended any other way with its PR MERGED is
 * `merged`, CLOSED is `closed`; otherwise success is `finished` and aborted is `aborted`. A run
 * with no outcome has an ending only while its status is a failed one (a failed attempt not yet
 * retried, or a runner that died) — the moment it runs again the ending is null again.
 */
export function endingOf(run: { status: RunStatus; outcome: RunSummary["outcome"]; prState: string | null }): Ending | null {
  if (run.outcome === "failed") return "failed";
  if (run.outcome !== null) {
    if (run.prState === "MERGED") return "merged";
    if (run.prState === "CLOSED") return "closed";
    return run.outcome === "success" ? "finished" : "aborted";
  }
  return run.status === "failed-recoverable" || run.status === "harness-dead" ? "failed" : null;
}

/**
 * A run's stage and ending from its log, given the status and outcome `deriveStatus` already
 * worked out. A terminal step logs no `node-started` (the engine appends only `run-finished`),
 * so a run that ended well is `done` by its ending, not by its last step.
 */
export function swarmOf(events: readonly LoggedEvent[], status: RunStatus, outcome: RunSummary["outcome"]): { stage: Stage; ending: Ending | null } {
  const ending = endingOf({ status, outcome, prState: lastPrState(events) });
  if (ending === "merged" || ending === "finished") return { stage: "done", ending };
  let step: string | null = null;
  for (let i = events.length - 1; i >= 0; i--) {
    const e = events[i];
    if (e?.type === "node-started") { step = e.node; break; }
  }
  return { stage: stageOf(step), ending };
}

/** `landed_at` (HOW-161) is present only while the ending is merged */
export interface SwarmState { stage: Stage; status: RunStatus; ending: Ending | null; landed_at?: string }
export interface SwarmChange extends SwarmState { at: string }
export interface ReplayRun {
  id: string;
  graph: string;
  name: string | null;
  /** the run's state when the window opened; null when it had not started yet */
  initial: SwarmState | null;
  changes: SwarmChange[];
}
export interface Replay { since: string; until: string; runs: ReplayRun[] }

export interface ReplayDeps {
  /** the log's last-modified time, or null when it cannot be read */
  mtimeMs(path: string): number | null;
  /** the timestamp of the log's FIRST line, or null when there is none */
  firstTs(path: string): string | null;
  /** the log's events without chunks — the server passes BoardCache.eventsWithoutChunks */
  events(path: string): LoggedEvent[];
}

const stateAt = (events: LoggedEvent[], end: number): SwarmState => {
  const prefix = events.slice(0, end);
  const { status, outcome } = deriveStatus(prefix);
  const swarm = swarmOf(prefix, status, outcome);
  const landed = landedAt(prefix, swarm.ending);
  return { status, ...swarm, ...(landed !== null ? { landed_at: landed } : {}) };
};

const same = (a: SwarmState | null, b: SwarmState): boolean =>
  a !== null && a.stage === b.stage && a.status === b.status && a.ending === b.ending;

/**
 * One run's replay. The state is re-derived at EVERY event in the window — the same functions
 * as the live summary, so the replay cannot disagree with what the board showed. Measured over
 * the operator's home (68 runs, 83 MB, 9,381 non-chunk events) the whole history takes about
 * 0.1 s, so nothing is skipped and no list of "events that matter" has to be kept true.
 */
function replayRun(events: LoggedEvent[], window: { since: Date; until: Date }): Pick<ReplayRun, "initial" | "changes"> {
  const since = window.since.getTime();
  const until = window.until.getTime();
  let before = 0; // how many events are at or before `since`
  while (before < events.length && Date.parse(events[before]!.ts) <= since) before++;
  const initial = before > 0 ? stateAt(events, before) : null;
  const changes: SwarmChange[] = [];
  let last = initial;
  for (let i = before; i < events.length; i++) {
    const e = events[i]!;
    if (Date.parse(e.ts) > until) break;
    const now = stateAt(events, i + 1);
    if (same(last, now)) continue;
    changes.push({ at: e.ts, ...now });
    last = now;
  }
  return { initial, changes };
}

/**
 * The replay of a window. A run is skipped WITHOUT folding its log when the log was last
 * modified before `since` (nothing of it is in the window) or its first line is after `until`
 * (it had not started); a run that was there but silent the whole window is left out too.
 */
export function replayFold(runs: ReadonlyArray<{ id: string; path: string }>, window: { since: Date; until: Date }, deps: ReplayDeps): Replay {
  const out: ReplayRun[] = [];
  for (const run of runs) {
    const mtime = deps.mtimeMs(run.path);
    if (mtime === null || mtime < window.since.getTime()) continue;
    const first = deps.firstTs(run.path);
    if (first === null || !(Date.parse(first) <= window.until.getTime())) continue;
    const events = deps.events(run.path);
    const { initial, changes } = replayRun(events, window);
    if (initial === null && changes.length === 0) continue;
    const started = events.find((e) => e.type === "run-started");
    out.push({
      id: run.id,
      graph: started?.type === "run-started" ? started.graph : "?",
      name: started?.type === "run-started" ? started.name ?? null : null,
      initial,
      changes,
    });
  }
  return { since: window.since.toISOString(), until: window.until.toISOString(), runs: out };
}

/** the replay route's query: `since` is required, `until` defaults to now */
export function parseReplayWindow(params: URLSearchParams, now: Date): { since: Date; until: Date } | { error: string } {
  const rawSince = params.get("since");
  if (!rawSince) return { error: "since is required: an ISO date-time, for example since=2026-12-14T00:00:00Z" };
  const since = new Date(rawSince);
  if (Number.isNaN(since.getTime())) return { error: `since is not a date-time: ${rawSince}` };
  const rawUntil = params.get("until");
  if (rawUntil === null || rawUntil === "") return { since, until: now };
  const until = new Date(rawUntil);
  if (Number.isNaN(until.getTime())) return { error: `until is not a date-time: ${rawUntil}` };
  if (until.getTime() < since.getTime()) return { error: "until is before since" };
  return { since, until };
}
