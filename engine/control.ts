/**
 * Run control file (T22): the operator's channel INTO a live runner. The engine reads it
 * at every node boundary — pause and abort therefore land between attempts, never
 * mid-write. The file also gates `howdah up`: a paused/aborted run is never auto-resumed.
 *
 * Replies (system-map 0.2): resolveReply() is the ONE place that decides what an operator
 * reply to a park does — `howdah reply` and the web reply route both call it (they used to
 * carry two copies of "find the ask, append a resolution"). The park's `code` picks the
 * rule in REPLY_RULES: a failed agent attempt accepts the reply and renders it into the
 * retry; every park a reply cannot fix is REFUSED with the verb that can, so the operator's
 * words are never silently dropped. The check and the append run inside one
 * EventLog.appendIf critical section, so two concurrent replies land exactly one.
 *
 * Approval decisions (system-map 1a, D5/4A, D15, D17, D22): approve(), sendFeedback(),
 * pinComment() and redesign() are the ONE implementation behind the CLI verbs and the web
 * routes. Each decision is written with EventLog.appendIf, deciding under the log lock:
 * the proposal must be the CURRENT round of the approval node the run is at; no decision
 * yet → append it; the SAME decision already → idempotent success, nothing appended; a
 * DIFFERENT decision → refused ("already approved at 14:02"). Reading the round and its
 * decisions goes through engine/slice-decision.ts, never a copy of its rules.
 *
 * Waking the runner (D17): afterDecision() wakes the runner, then clears the attention of
 * the asks the decided round raised. wakeRunner() does not trust a live PID blindly: a runner
 * that exits within a short grace without consuming the decision (it checked just before
 * the decision landed, then parked) is resumed. An idempotent repeat wakes nothing — the
 * first decision already did. Even if every step after the append is lost, replay counts
 * the decision as answering the park, so `howdah up` resumes the run on its next tick.
 *
 * Ambiguous effects (HOW-3): resolveEffect() is the ONE implementation behind
 * `howdah resolve-effect` and POST /api/runs/:id/effects. An `ambiguous-effect` park (an
 * intent with no done that the resume probe could not decide) had no exit but hand-editing
 * run.jsonl; the operator now attests to the outside world with an additive
 * `side-effect-resolved`, which replay honours both ways — `happened` counts as done,
 * `not-happened` clears the intent so the retry claims it again. Decided and appended under
 * the same appendIf lock as a decision: one resolution per ambiguous intent, a repeat of the
 * same verdict is idempotent, and the opposite verdict is refused naming the first.
 *
 * One runner per run (system-map 1a review): `up`, a decision route, a reply and a manual
 * resume can all try to resume the same run at once. claimRunner() takes `runner.pid` as
 * an O_EXCL lockfile (log/lockfile.ts, stale-PID recovery) for the whole engine run —
 * Engine.start/resume take it, and a loser returns `busy` without touching the log.
 */
import { answersToReplyText, askQuestions, validateAnswers, type AskAnswer } from "../core/ask";
import { ANSWER_KINDS, answerReplyText, parseOperatorAnswer, type OperatorAnswer } from "../core/answer";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { inputKeys, nodeReads, seededInputs, type Graph } from "../core/graph";
import { ContextStore } from "../core/context";
import type { LoggedEvent, ParkCode, RunEvent, RunOutcome } from "../log/events";
import { EventLog, readLog } from "../log/write";
import { rendersReply, replayState, type ReplayedState } from "./replay";
import { expectedGraphHash, graphHash, graphHashVersion, pinnedGraph, resumeGraph } from "./graph-pin";
import { AttentionCenter, type Notifier } from "./attention";
import { inspectLock, pidAlive as lockPidAlive, processCommand, processStart, releaseHeld, tryAcquireLock, unlinkQuiet, type Holder } from "../log/lockfile";
import { asksOfRound, clockTime, currentProposal, decisionKind, findDecision, nextSeq, roundComments } from "./slice-decision";

export type ControlCommand = "pause" | "abort";

export function controlPath(runDir: string): string {
  return join(runDir, "control.json");
}

export function readControl(runDir: string): ControlCommand | null {
  const p = controlPath(runDir);
  if (!existsSync(p)) return null;
  try {
    const c = (JSON.parse(readFileSync(p, "utf8")) as { command?: string }).command;
    return c === "pause" || c === "abort" ? c : null;
  } catch {
    return null;
  }
}

export function writeControl(runDir: string, command: ControlCommand): void {
  writeFileSync(controlPath(runDir), JSON.stringify({ command, at: new Date().toISOString() }));
}

export function clearControl(runDir: string): void {
  rmSync(controlPath(runDir), { force: true });
}

export function runnerPidPath(runDir: string): string {
  return join(runDir, "runner.pid");
}

/** a lock file with no readable PID yet is a runner between create and write for this long */
const RUNNER_LOCK_STALE_MS = 2_000;

/** Who holds a run's runner lock, and how sure we are it is that run's runner. */
export interface RunnerHolder {
  pid: number | undefined;
  /** the holder's command line, when ps can tell */
  command: string | null;
  /**
   * decided from EVIDENCE: the PID still has the start time recorded in the lock, or (legacy
   * PID-only lock) its argv is `… cli/main.ts … <this run id> …`. The only basis on which
   * anything may SIGNAL the holder (the viewer's abort route).
   */
  proven: boolean;
  /**
   * proven, or its identity cannot be checked at all (ps unavailable) — treated as the
   * runner for WAITING purposes (busy, never broken on a guess), never for killing
   */
  genuine: boolean;
  /**
   * a legacy lock whose holder runs `cli/main.ts` without naming this run — possibly an
   * old-code runner started as `run <graph>` without `--id`: `--force` refuses it too
   */
  legacyCli: boolean;
}

function describeHolder(runDir: string, h: Holder | undefined): RunnerHolder {
  // mid-create: a runner starting up — wait for it, never signal it
  if (!h) return { pid: undefined, command: null, proven: false, genuine: true, legacyCli: false };
  const command = processCommand(h.pid);
  if (!lockPidAlive(h.pid)) return { pid: h.pid, command, proven: false, genuine: false, legacyCli: false };
  if (h.start !== undefined) {
    const now = processStart(h.pid);
    const proven = now !== null && now === h.start;
    return { pid: h.pid, command, proven, genuine: proven || now === null, legacyCli: false };
  }
  const argv = command?.split(/\s+/) ?? [];
  const legacyCli = argv.some((a) => a.endsWith("cli/main.ts"));
  const proven = legacyCli && argv.includes(basename(runDir));
  return { pid: h.pid, command, proven, genuine: proven || command === null, legacyCli: legacyCli && !proven };
}

/** The live holder of a run's runner lock, or null when nobody (live) holds it. */
export function runnerHolder(runDir: string): RunnerHolder | null {
  const state = inspectLock(runnerPidPath(runDir), RUNNER_LOCK_STALE_MS);
  return state.kind === "held" && !state.stale ? describeHolder(runDir, state.holder) : null;
}

/** Why a run's lock needs the operator, naming what to do — the runner-lock attention text. */
export function runnerLockReason(run: string, holder: RunnerHolder): string {
  const who = `pid ${holder.pid ?? "?"}${holder.command ? ` (${holder.command})` : ""}`;
  return holder.legacyCli
    ? `run ${run} is locked by ${who}, which runs cli/main.ts but does not name this run — it may be an older runner of it; ` +
        `pause or abort it, then \`resume ${run}\``
    : `run ${run} is locked by ${who}, which is not its runner — \`resume ${run} --force\` breaks the lock`;
}

/**
 * Raise the durable runner-lock attention (once: a pending record is not re-notified, so
 * `howdah up` can call this every tick).
 */
export async function raiseRunnerLock(attentionDir: string, notifiers: Notifier[], run: string, holder: RunnerHolder): Promise<string> {
  const reason = runnerLockReason(run, holder);
  const center = new AttentionCenter(attentionDir, notifiers);
  if (!center.pending().some((r) => r.id === `${run}:runner-lock:0`))
    await center.raise({ run, node: "runner-lock", visit: 0, reason }).catch(() => {});
  return reason;
}

/**
 * HOW-91: a run log corrupt in its MIDDLE (log/write.ts CorruptLogError — never a torn tail,
 * which readLog tolerates) will not heal by waiting, so the supervisor says so once instead of
 * skipping the run every tick forever. Keyed like raiseRunnerLock: rung once while pending.
 */
export async function raiseCorruptLog(attentionDir: string, notifiers: Notifier[], run: string, err: Error): Promise<string> {
  const reason = `${err.message} — the supervisor cannot read this run; repair or move the log`;
  const center = new AttentionCenter(attentionDir, notifiers);
  if (!center.pending().some((r) => r.id === `${run}:log-corrupt:0`))
    await center.raise({ run, node: "log-corrupt", visit: 0, reason }).catch(() => {});
  return reason;
}

/**
 * Become the run's one runner: take `runner.pid` exclusively. A lock whose holder is dead —
 * or whose PID now belongs to another process (log/lockfile.ts identity check) — is broken.
 * Returns null on success, else who holds it. Release with releaseRunner().
 */
export function claimRunner(runDir: string): RunnerHolder | null {
  const r = tryAcquireLock(runnerPidPath(runDir), RUNNER_LOCK_STALE_MS, { durable: true });
  if (r.ok) return null;
  const state = inspectLock(runnerPidPath(runDir), RUNNER_LOCK_STALE_MS);
  return describeHolder(runDir, state.kind === "held" ? state.holder : undefined);
}

export function releaseRunner(runDir: string): void {
  releaseHeld(runnerPidPath(runDir));
}

/**
 * `resume <run> --force`: break a runner lock whose holder is NOT this run's live runner (a
 * legacy lock naming some other bun process, say). Refused for a genuine live runner AND for
 * any legacy holder running cli/main.ts (an old-code `run <graph>` without --id cannot be
 * told apart from this run's runner) — the refusal says to pause or abort it. Returns null
 * once the lock is gone.
 */
export function forceReleaseRunner(runDir: string): { refused: string } | null {
  const path = runnerPidPath(runDir);
  const state = inspectLock(path, RUNNER_LOCK_STALE_MS);
  if (state.kind === "gone") return null;
  const holder = describeHolder(runDir, state.holder);
  if (holder.genuine || holder.legacyCli)
    return {
      refused:
        `pid ${holder.pid ?? "?"} ${holder.legacyCli ? "runs cli/main.ts and may be this run's (older) runner" : "is this run's live runner"}` +
        `${holder.command ? ` (${holder.command})` : ""} — pause or abort it instead of forcing`,
    };
  // unlink only the lock we judged: if a real runner claimed it meanwhile, leave theirs
  let now: string | null = null;
  try {
    now = readFileSync(path, "utf8");
  } catch {
    return null;
  }
  if (state.holder && now.trim().startsWith(String(state.holder.pid))) unlinkQuiet(path);
  return null;
}

/** Is the run's runner lock held by a live runner? (the same inspect path the lock itself uses) */
export function runnerAlive(runDir: string): boolean {
  const state = inspectLock(runnerPidPath(runDir), RUNNER_LOCK_STALE_MS);
  return state.kind === "held" && !state.stale;
}

/**
 * `howdah up`'s predicate, shared with wakeRunner: a run with no live runner should be
 * resumed iff it started, has not finished, is not parked (a decided awaiting-approval park
 * is not parked — D17), and the operator is not holding it (paused, or a control command).
 */
export function supervisorShouldResume(replayed: ReplayedState, control: ControlCommand | null): boolean {
  return !!replayed.started && !replayed.finished && !replayed.parked && !replayed.paused && control === null;
}

/**
 * The jump precheck, shared by `jump` and `redesign`: the target's declared reads must be
 * readable in the replayed context, otherwise the jump is refused with the missing keys
 * named — never a runtime surprise. Returns the missing keys ([] = the jump may proceed).
 */
export function jumpMissingReads(graph: Graph<any>, replayed: ReplayedState, node: string): string[] {
  const def = graph.def.nodes[node];
  if (!def || !replayed.started) return [];
  const declared = graph.declarations() as Record<string, { scope: any; writer: string[] }>;
  for (const k of inputKeys(graph.def)) {
    if (declared[k]) declared[k]!.writer.push("__inputs__");
    else declared[k] = { scope: "sticky", writer: ["__inputs__"] };
  }
  const ctx = new ContextStore<any>(declared);
  ctx.beginAttempt("__inputs__", 0);
  for (const [k, v] of Object.entries(seededInputs(graph.def, replayed.started.inputs))) ctx.set(k, v);
  ctx.endAttempt("succeeded");
  for (const f of replayed.finishes) {
    ctx.beginAttempt(f.node, f.visit);
    for (const [k, v] of Object.entries(f.writes)) ctx.set(k, v);
    ctx.endAttempt(f.status);
  }
  return nodeReads(def).filter((k) => !ctx.has(k));
}

/**
 * The whole jump precheck, shared by `howdah jump` and the viewer's jump route: the viewer
 * spawns the jump detached (f8c8d96 — `jump` resumes the run, so waiting on it would hold the
 * request for the whole run), so it must refuse in-process first, or every refusal below
 * would vanish silently. The CLI re-checks when the spawned jump runs. HOW-90: a jump never
 * answers a graph-changed question (it is refused until a `--graph` choice is on record), and
 * its target is validated against the graph the resume will run.
 */
export function jumpRefusal(
  runDir: string,
  node: string,
  graphs: Record<string, Graph<any>>,
  /** the instruction the jump carries, if any — refused on a parallel step, which has no prompt (HOW-73) */
  message?: string,
): { ok: false; message: string } | { ok: true; replayed: ReplayedState; graph: Graph<any> } {
  const path = join(runDir, "run.jsonl");
  if (!existsSync(path)) return { ok: false, message: `unknown run: ${basename(runDir)}` };
  if (runnerAlive(runDir)) return { ok: false, message: "runner is live — pause or abort first, then jump" };
  const events = readLog(path);
  const replayed = replayState(events);
  if (!replayed.started) return { ok: false, message: "empty run" };
  if (replayed.finished) return { ok: false, message: `run already finished (${replayed.finished.outcome})` };
  const current = graphs[replayed.started.graph];
  if (!current) return { ok: false, message: `unknown graph ${replayed.started.graph}` };
  // HOW-90: a jump resumes, and resume parks graph-changed before it applies the jump — so while
  // the graph differs from the run's pin and no --graph choice answers it, a jump would be an
  // operator-jump appended for nothing. Refuse it, whatever the run is parked on. Past this
  // point the target is checked against the graph the resume will RUN (the pinned one after
  // `--graph pinned`), not merely the registry's.
  const graph = resumeGraph(runDir, events, current);
  const expected = expectedGraphHash(events);
  if (expected !== null && expected !== graphHash(graph, graphHashVersion(events))) {
    const run = basename(runDir);
    const choices = [
      ...(pinnedGraph(runDir, events) ? [`\`resume ${run} --graph pinned\``] : []),
      `\`resume ${run} --graph current\``,
    ];
    return {
      ok: false,
      message: `the graph "${current.def.name}" changed since this run started — choose first: ${choices.join(" or ")}, then jump`,
    };
  }
  const def = graph.def.nodes[node];
  if (!def) return { ok: false, message: `unknown node "${node}" — have: ${Object.keys(graph.def.nodes).join(", ")}` };
  if (def.kind === "terminal") return { ok: false, message: "cannot jump to a terminal node" };
  // HOW-73: a branch runs only inside its parallel step's visit, beside its siblings
  const owner = graph.parallelOf(node);
  if (owner) return { ok: false, message: `"${node}" is one of the steps "${owner}" runs at once — jump to "${owner}" instead` };
  if (def.kind === "parallel" && message?.trim())
    return { ok: false, message: `"${node}" runs steps at once and has no prompt of its own to carry an instruction — jump without one` };
  // the target's declared reads must be satisfiable from the replayed context, otherwise the
  // jump is refused with the missing keys named — never a runtime surprise
  const missing = jumpMissingReads(graph, replayed, node);
  if (missing.length)
    return { ok: false, message: `cannot jump to "${node}": context missing ${missing.join(", ")} — those writers have not run` };
  return { ok: true, replayed, graph };
}

/**
 * Pause's interrupt (f8c8d96): stop a live runner and every harness it is running mid-turn;
 * the event log remains resumable. Signals ONLY a holder PROVEN to be this run's runner
 * (runnerHolder: start time matched, or a legacy lock whose argv is cli/main.ts … <run>) —
 * a runner.pid can name any process once its PID is reused, and an unknown identity is
 * never a licence to kill. Returns true iff a proven runner was signalled; otherwise the
 * control file still stops a real runner at its next boundary. Shared by pause and abort.
 *
 * HOW-98: a harness is spawned `detached`, so it leads a process group of its own, and the
 * dev server, watcher or MCP server it started lives in THAT group. `pkill -P` reached the
 * harness alone and left all of those running. So the runner's direct children are listed
 * FIRST (once the runner dies they are reparented and cannot be found by parent any more),
 * each one's GROUP is signalled — a child that leads none is signalled by itself — and after
 * the grace every one of them, and the runner, is SIGKILLed if it is still there.
 */
export async function interruptRunner(runDir: string, graceMs = 500): Promise<boolean> {
  const holder = runnerHolder(runDir);
  if (!holder?.proven || holder.pid === undefined) return false;
  const pid = holder.pid;
  const children = childPids(pid);
  const signalChild = (c: number, signal: NodeJS.Signals) => {
    try { process.kill(-c, signal); return; } catch { /* leads no group (or it is gone) */ }
    try { process.kill(c, signal); } catch { /* already gone */ }
  };
  try {
    for (const c of children) signalChild(c, "SIGTERM");
    process.kill(pid, "SIGTERM");
  } catch {
    return false; // already gone
  }
  await Bun.sleep(graceMs);
  try { if (lockPidAlive(pid)) process.kill(pid, "SIGKILL"); } catch { /* it left during the grace */ }
  for (const c of children) signalChild(c, "SIGKILL");
  return true;
}

/** the direct children of `pid`, read before it dies (after, they belong to init) */
function childPids(pid: number): number[] {
  const out = Bun.spawnSync(["pgrep", "-P", String(pid)]).stdout.toString();
  return out.split(/\s+/).map(Number).filter((n) => Number.isInteger(n) && n > 1);
}

/**
 * Record an operator pause in the log (f8c8d96) — once, and never on a finished run. The
 * "already paused / finished?" check and the append share one appendIf critical section, so
 * the CLI and the viewer pausing together land one run-paused. Returns whether it appended.
 */
export function markPaused(runDir: string): boolean {
  const path = join(runDir, "run.jsonl");
  if (!existsSync(path)) return false;
  const appended = new EventLog(path).appendIf((events) => {
    if (events.some((e) => e.type === "run-finished")) return null;
    const last = events.findLast((e) => e.type === "run-paused" || e.type === "run-resumed");
    return last?.type === "run-paused" ? null : { type: "run-paused", by: "operator" };
  });
  return appended !== null;
}

export type AbortResult =
  /** `appended` false: the run had already finished, as `outcome` says, and nothing was written */
  | { ok: true; interrupted: boolean; appended: boolean; outcome: RunOutcome }
  | { ok: false; unknown: true };

/**
 * Abort a run, parked or live (HOW-121). The ONE implementation behind `howdah abort` and
 * POST /api/runs/:id/abort. The CLI used to write control.json alone, which only a live runner
 * reads, at its next node boundary: a parked run has no runner, so it stayed unfinished for
 * ever, and a live one went on until its turn ended.
 *
 * In this order: control.json first, so a real runner this process cannot PROVE (below) still
 * stops at its next boundary. Then interruptRunner, which signals ONLY a holder proven to be
 * this run's runner (start time matched, or a legacy lock whose argv is cli/main.ts … <this
 * run>): a legacy runner.pid can name any bun process — the supervisor, a test run, another
 * run's runner — and an unknown identity is never a licence to kill. The interrupt comes
 * BEFORE the seal, so a killed runner cannot write after it. Last, `run-finished {aborted}`,
 * decided and appended in one appendIf critical section, so a racing runner or a second abort
 * lands exactly one (the engine's own finishAborted honours the same rule).
 */
export async function abortRun(runDir: string): Promise<AbortResult> {
  const path = join(runDir, "run.jsonl");
  if (!existsSync(path)) return { ok: false, unknown: true };
  const already = readLog(path).find((e) => e.type === "run-finished");
  if (already) return { ok: true, interrupted: false, appended: false, outcome: already.outcome };
  writeControl(runDir, "abort");
  const interrupted = await interruptRunner(runDir);
  let outcome: RunOutcome = "aborted";
  const appended = new EventLog(path).appendIf((events) => {
    const finished = events.find((e) => e.type === "run-finished");
    if (finished) { outcome = finished.outcome; return null; }
    return { type: "run-finished", outcome: "aborted" };
  });
  return { ok: true, interrupted, appended: appended !== null, outcome };
}

// ---- replies (system-map 0.2) ------------------------------------------------------

export type ReplyResult =
  /** the resolution landed; `rendered` = the retried prompt will carry the reply */
  | { ok: true; node: string; visit: number; code?: ParkCode; rendered: boolean }
  /**
   * nothing was appended; `message` names what to do instead. `malformed` marks the one
   * refusal that is the CALLER's fault rather than the park's state (HOW-25: an answer set
   * that does not fit the questions), so the web route can answer 400 instead of 409 without
   * validating the body a second time somewhere else.
   */
  | { ok: false; message: string; code?: ParkCode; malformed?: true };

interface AskContext {
  node: string;
  run: string;
  /** the node's kind from the registered graph; undefined = graph or node not registered */
  kind: string | undefined;
  /** the node's maxVisits when the retry would exceed it (budget counted above the jump floor) */
  retryOverBudget: number | undefined;
  /** system-map 1a: the approval node this node `requires`, when it has one */
  requires: string | undefined;
  /**
   * HOW-72: whether the CURRENT graph still gates this node on its acceptance criteria;
   * undefined = graph or node not registered. A run parked at the gate before HOW-72 resumes
   * on the current graph, where no built-in sets it, so a plain resume publishes.
   */
  gatedOnAcceptance?: boolean;
}

/**
 * What an ask resolves to: accepted, or refused naming the verb that CAN move the run.
 * HOW-69: `retry` marks a refusal whose remedy is a plain resume of the parked step ("fix the
 * cause, then resume"), so the viewer can offer that action in place of a reply box it knows
 * will be refused. It is set only by the rules whose own message says `resume`.
 */
type Rule = (ask: AskContext) => { accept: true } | { accept: false; message: string; retry?: true };

const jumpVerb = (run: string) => `\`jump ${run} <node> <msg>\``;

/**
 * A failure the agent can act on: accept only when the retry will actually happen on an
 * agent node. A command/worktree node has no prompt; an unregistered graph cannot even be
 * resumed; and a retry past maxVisits parks before the node starts, stranding the reply.
 */
const retryWithReply: Rule = ({ node, run, kind, retryOverBudget }) => {
  if (kind === undefined)
    return {
      accept: false,
      message: `the run's graph (or its node "${node}") is not registered in graphs/index.ts, so the run cannot move until it is`,
    };
  if (kind !== "agent")
    return { accept: false, retry: true, message: `"${node}" is a ${kind} node, so there is no prompt to carry it; fix the cause, then \`resume ${run}\`` };
  if (retryOverBudget !== undefined)
    return { accept: false, message: `the retry would exceed maxVisits (${retryOverBudget}); use ${jumpVerb(run)}` };
  return { accept: true };
};

/**
 * An auth failure is not the agent's to answer: the fix is a human logging the CLI in, and
 * only then does a retry mean anything. Replying is still ACCEPTED — the retry is exactly
 * what the operator wants next, and a reply that arrives while still logged out simply fails
 * the same way with the same message, which is honest. The wording leads with the login step
 * so the operator does the thing that actually unblocks the run.
 */
const loginThenRetry: Rule = (ask) => {
  const r = retryWithReply(ask);
  if (r.accept) return r;
  return { ...r, message: `log the harness in first, then ${r.message}` };
};

/**
 * HOW-125: an asking step's question. The answer is not a retry — routing, not maxVisits,
 * decides the next visit — so only a node with a prompt to carry it may be answered.
 */
const answerQuestion: Rule = (ask) => retryWithReply({ ...ask, retryOverBudget: undefined });

const useJump: Rule = ({ run }) => ({
  accept: false,
  message: `a reply cannot change where the graph routes; use ${jumpVerb(run)} to restart at a node with your instruction`,
});

/**
 * One rule per code — a Record, so adding a ParkCode without deciding its reply rule is a
 * compile error. The slice 1 codes (awaiting-approval, approval-missing, stale-base) are
 * raised by the approval flow, which owns the verbs these messages name.
 */
export const REPLY_RULES: Readonly<Record<ParkCode, Rule>> = {
  "attempt-failed": retryWithReply,
  "harness-unauthenticated": loginThenRetry,
  "context-exhausted": retryWithReply, // HOW-14: the retry is briefed to re-enter; a reply steers it
  "stuck": retryWithReply, // HOW-38: the reply and the stuck call reach the retry's prompt
  "turn-timeout": retryWithReply, // HOW-38: the retry is a fresh turn; a reply can narrow it
  // HOW-41: words cannot give a harness a tool flag — change the node's harness or tools, then resume
  "tools-unsupported": ({ run }) => ({
    accept: false,
    retry: true,
    message: `this harness cannot restrict tools; change the node's harness or its tools in tuning, then \`resume ${run}\``,
  }),
  // HOW-48: the agent stopped where the operator asked; a reply (or resume) retries the step,
  // briefed with the agent's own last words about where it stood
  "paused-by-operator": retryWithReply,
  // HOW-54: the repair changed nothing; a reply tells its next attempt what to do differently
  "no-progress": retryWithReply,
  // HOW-75: the PR is waiting on somebody else; act there, then retry the probe — or jump/abort
  "repair-stalled": ({ run }) => ({
    accept: false,
    retry: true,
    message:
      `the PR still asks for the repair that just changed nothing, and nothing new has arrived on it; ` +
      `reply on the PR, re-request review or dismiss the stale review (or re-run the check), then Retry this step ` +
      `(\`resume ${run}\`); or \`jump ${run} <repair-step> "<what to change>"\` to make a change; or \`abort ${run}\``,
  }),
  // HOW-90: words cannot pick a graph — the operator chooses one explicitly, on the record
  "graph-changed": ({ run }) => ({
    accept: false,
    message:
      `the graph changed since this run started; \`resume ${run} --graph pinned\` to continue on the graph it started on, ` +
      `or \`resume ${run} --graph current\` to migrate to the current one; or \`abort ${run}\``,
  }),
  // HOW-115 (R18): only the feature's own launcher may start its plan; a resume parks again
  "feature-unclaimed": ({ run }) => ({
    accept: false,
    message:
      `this plan was given a feature but was not launched from it; start the feature's plan with ` +
      `\`bun cli/main.ts feature launch <feature-id>\` (the message above names the feature), then \`abort ${run}\``,
  }),
  // HOW-91: the runner process kept crashing; words cannot fix the code or the graph that threw
  "engine-error": ({ run }) => ({
    accept: false,
    retry: true,
    message:
      `the runner crashed repeatedly; fix the cause in the error, then Retry this step (\`resume ${run}\`), ` +
      `or \`abort ${run}\``,
  }),
  // HOW-51: a reply cannot meet a criterion; a waiver (a decision) or a re-review can
  "acceptance-unmet": ({ run, gatedOnAcceptance }) => (gatedOnAcceptance === false ? {
    // HOW-72: parked at a gate the graph no longer has — resuming publishes and discloses
    accept: false,
    retry: true,
    message:
      `this step is no longer held on its acceptance criteria — the unmet ones are disclosed in the PR instead; ` +
      `Retry this step (\`resume ${run}\`) to publish. No waiver is needed`,
  } : {
    accept: false,
    message:
      `delivery is held until every acceptance criterion passes or is waived; waive one with ` +
      `\`waive ${run} <criterion-id> <reason>\`, every one this run cannot prove with \`waive ${run} --unprovable <reason>\` ` +
      `(or in the Acceptance card), or \`jump ${run} implementation.local_review\` to review again`,
  }),
  "executor-threw": retryWithReply,
  // HOW-125: the answer routes on from the finished step and reaches its next visit (suffix v12)
  "awaiting-answer": answerQuestion,
  "max-visits": useJump,
  "no-edge": useJump,
  "max-steps": useJump,
  "ambiguous-effect": ({ run }) => ({
    accept: false,
    message:
      `a side effect may or may not have happened; \`resolve-effect ${run} <effect> happened|not-happened\`, ` +
      `then \`resume ${run}\``,
  }),
  "awaiting-approval": ({ run }) => ({
    accept: false,
    message:
      `the run is waiting on a decision about the current proposal; use \`approve ${run}\`, ` +
      `\`comment ${run} <entity-id> <text>\` then \`send-feedback ${run}\`, or \`redesign ${run} <msg>\``,
  }),
  "approval-missing": ({ run, node, requires }) => ({
    accept: false,
    message:
      `"${node}" needs an approved proposal${requires ? ` from "${requires}"` : ""}; use ` +
      `\`jump ${run} ${requires ?? "<approval-node>"}\` to return to the approval step (then \`approve ${run}\`), ` +
      `or \`redesign ${run} <msg>\``,
  }),
  "stale-base": ({ run }) => ({
    accept: false,
    message:
      `the worktree changed since the design was approved; undo the change and \`resume ${run}\`, ` +
      `or \`redesign ${run} <msg>\` to re-extract and redraw`,
  }),
};

export const NOTHING_AWAITING = "nothing awaiting a reply";

export interface ReplyOpts {
  /**
   * graph registry used to tell a node's kind and budget — passed in (the CLI and server
   * hand over graphs/index.ts GRAPHS) so the engine layer never imports the graphs
   */
  graphs: Record<string, Graph<any>>;
}

/**
 * HOW-25: what an operator sent to answer a park. `text` alone is the old shape and still the
 * whole story for every park that is not a question; `answers` is the question card's
 * structured pick, validated HERE (core/ask.ts) against the questions the ask itself carries,
 * so a malformed body is refused by name rather than reaching an executor as nonsense.
 */
export interface ReplyInput {
  text: string;
  answers?: unknown;
  /**
   * HOW-125 (R6b): the structured answer to an `awaiting-answer` park — `{kind, typed, drawn}`
   * (core/answer.ts), validated here. Absent: the text is the typed part of an `answer`.
   */
  answer?: unknown;
}

/**
 * HOW-69: may a reply answer this run's standing ask? `null` = nothing is awaiting one.
 * A refusal carries the exact text the reply route answers 409 with, so the viewer (which
 * reads this through web/derive.ts, computed with the SAME graph registry the route uses)
 * never offers a reply box the route will refuse, and never words the refusal differently.
 */
export type ReplyVerdict =
  | { accept: true }
  | { accept: false; message: string; code: ParkCode; retry: boolean };

export function replyVerdict(
  events: LoggedEvent[],
  run: string,
  graphs: Record<string, Graph<any>>,
): ReplyVerdict | null {
  return verdictOf(replayState(events), run, graphs);
}

function verdictOf(replayed: ReplayedState, run: string, graphs: Record<string, Graph<any>>): ReplyVerdict | null {
  // replay's `parked` already drops asks a jump superseded; a finished run awaits nothing
  const ask = replayed.finished ? null : replayed.parked;
  if (!ask) return null;
  if (ask.code === undefined) return { accept: true };
  const graph = replayed.started ? graphs[replayed.started.graph] : undefined;
  const def = graph?.def.nodes[ask.node];
  // the engine's own check (run.ts loop): visit - floor > maxVisits parks before node-started
  const maxVisits = def && "maxVisits" in def ? def.maxVisits : undefined;
  const retryVisit = (replayed.visits[ask.node] ?? 0) + 1;
  const overBudget = maxVisits !== undefined && retryVisit - (replayed.floors[ask.node] ?? 0) > maxVisits;
  const requires = def?.kind === "agent" ? def.requires?.approvalOf : undefined;
  const gatedOnAcceptance = def ? def.kind === "agent" && def.requiresAcceptance === true : undefined;
  const verdict = REPLY_RULES[ask.code]({ node: ask.node, run, kind: def?.kind, retryOverBudget: overBudget ? maxVisits : undefined, requires, gatedOnAcceptance });
  if (verdict.accept) return verdict;
  return { accept: false, message: `reply refused (${ask.code}): ${verdict.message}`, code: ask.code, retry: verdict.retry === true };
}

/** The pure decision: the resolution to append, or why not. Runs inside appendIf. */
export function decideReply(
  events: LoggedEvent[],
  run: string,
  input: ReplyInput,
  graphs: Record<string, Graph<any>>,
): { event: RunEvent; result: ReplyResult } | { event: null; result: ReplyResult } {
  const { text } = input;
  const replayed = replayState(events);
  // replay's `parked` already drops asks a jump superseded; a finished run awaits nothing
  const ask = replayed.finished ? null : replayed.parked;
  if (!ask) return { event: null, result: { ok: false, message: NOTHING_AWAITING } };

  const verdict = verdictOf(replayed, run, graphs);
  if (verdict && !verdict.accept)
    return { event: null, result: { ok: false, message: verdict.message, code: verdict.code } };
  // HOW-25: a question park takes a structured answer. It is validated against the very
  // questions this ask raised, so "pick an option that was never offered" is a refusal here
  // rather than a surprise inside the executor. `reply` is then written as the same answer in
  // prose, which is why nothing downstream of `reply` had to learn a new shape.
  const questions = askQuestions(ask);
  let answers: AskAnswer[] | undefined;
  let reply = text;
  if (input.answers !== undefined) {
    if (!questions)
      return { event: null, result: { ok: false, malformed: true, code: ask.code,
        message: "this park is not asking a question — reply with text" } };
    const validated = validateAnswers(questions, input.answers);
    if (!validated)
      return { event: null, result: { ok: false, malformed: true, code: ask.code,
        message: "answers do not match the questions being asked" } };
    answers = validated;
    reply = answersToReplyText(questions, validated);
  }
  // HOW-125 (R6b): an asking step's question takes a structured answer — or the text, as a
  // typed answer. A kind-only reply (Skip with blank text) is an answer; a blank `answer` is not.
  let answer: OperatorAnswer | undefined;
  if (input.answer !== undefined && ask.code !== "awaiting-answer")
    return { event: null, result: { ok: false, malformed: true, code: ask.code,
      message: "this park is not waiting for an answer to a question — reply with text" } };
  if (ask.code === "awaiting-answer") {
    const parsed = input.answer !== undefined ? parseOperatorAnswer(input.answer) : parseOperatorAnswer({ kind: "answer", typed: text });
    if (!parsed)
      return { event: null, result: { ok: false, malformed: true, code: ask.code,
        message: input.answer !== undefined
          ? `the answer is not one this question takes — kind must be one of ${ANSWER_KINDS.join(", ")}, typed and drawn must be text, and an "answer" must say something`
          : "an answer must say something — or skip the question" } };
    answer = parsed;
    reply = answerReplyText(parsed);
  }

  // no code: a legacy park, or a live mid-node harness permission ask (claude.ts / codex.ts
  // poll the log for this very event) — both keep their pre-0.2 meaning: logged, not rendered
  const event = {
    type: "attention-resolved", node: ask.node, visit: ask.visit, reply, source: "operator",
    ...(answers ? { answers } : {}),
    ...(answer ? { answer } : {}),
  } as const;
  return {
    event,
    result: { ok: true, node: ask.node, visit: ask.visit, code: ask.code, rendered: rendersReply(ask, event) !== null },
  };
}

/**
 * Answer the run's standing ask. Atomic: the "is there an unresolved ask, and may a reply
 * answer it?" check and the append happen under the log lock, so of two racing replies one
 * lands and the other reads the first's resolution and gets NOTHING_AWAITING. The caller
 * clears the attention record and kicks a resume when `ok`.
 */
export function resolveReply(runDir: string, input: string | ReplyInput, opts: ReplyOpts): ReplyResult {
  const path = join(runDir, "run.jsonl");
  const run = basename(runDir);
  if (!existsSync(path)) return { ok: false, message: `unknown run: ${run}` };
  const reply: ReplyInput = typeof input === "string" ? { text: input } : input;
  let result: ReplyResult = { ok: false, message: NOTHING_AWAITING };
  new EventLog(path).appendIf((events) => {
    const decision = decideReply(events, run, reply, opts.graphs);
    result = decision.result;
    return decision.event;
  });
  return result;
}

// ---- approval decisions (system-map 1a) ----------------------------------------------

export type DecisionRefusal =
  | "unknown-run"
  | "not-started"
  | "finished"
  | "no-proposal"
  | "not-awaiting"
  | "superseded"
  | "already-decided"
  | "no-comments"
  | "runner-live"
  | "unknown-graph"
  | "no-approval-node"
  | "cannot-jump"
  | "bad-request";

/** an awaiting-approval ask, by the key its attention record uses */
export interface AskRef {
  node: string;
  visit: number;
}

export type DecisionResult =
  | {
      ok: true;
      /** the round decided / commented on (redesign: null) */
      proposal_id: number | null;
      /** the same decision was already recorded — nothing was appended */
      idempotent: boolean;
      /** comment-pinned: the new comment's id */
      comment_id?: string;
      /** redesign: the node the run jumped to */
      jumped_to?: string;
      /** asks this action answered — their attention records can be cleared */
      asks: AskRef[];
    }
  | { ok: false; code: DecisionRefusal; message: string };

type RoundAction = { kind: "approve" } | { kind: "feedback" } | { kind: "comment"; entityId: string; text: string };

const refuse = (code: DecisionRefusal, message: string): { event: null; result: DecisionResult } => ({
  event: null,
  result: { ok: false, code, message },
});

/**
 * The pure decision over one log snapshot: the event to append (or null) and the answer.
 * Runs inside appendIf, so the snapshot IS the log at the moment of the append.
 */
export function decideRound(
  events: LoggedEvent[],
  run: string,
  action: RoundAction,
  proposalId?: number,
): { event: RunEvent | null; result: DecisionResult } {
  const replayed = replayState(events);
  if (!replayed.started) return refuse("not-started", `run ${run} has not started`);
  if (replayed.finished) return refuse("finished", `run ${run} already finished (${replayed.finished.outcome})`);

  const latest = currentProposal(events);
  if (!latest) return refuse("no-proposal", `nothing has been proposed in run ${run} yet`);
  if (proposalId !== undefined && proposalId !== latest.proposal_id) {
    const known = events.some((e) => e.type === "ghost-proposed" && e.proposal_id === proposalId);
    return refuse(
      "superseded",
      known
        ? `proposal #${proposalId} was superseded by #${latest.proposal_id}; decide on the current proposal`
        : `proposal #${proposalId} is not a proposal of run ${run} (the current one is #${latest.proposal_id})`,
    );
  }
  // the run must be at (or parked on) the approval node that decides this round
  const at = replayed.position?.node;
  if (at !== latest.approval)
    return refuse(
      "not-awaiting",
      `run ${run} is at "${at ?? "(start)"}", not at the approval step "${latest.approval}" — nothing is awaiting a decision`,
    );

  const round = latest;
  const decision = findDecision(events, round.proposal_id);
  const decidedAs = decision
    ? decisionKind(decision) === "approved"
      ? `already approved at ${clockTime(decision.ts)}`
      : `already sent feedback at ${clockTime(decision.ts)}`
    : "";

  if (action.kind === "comment") {
    if (decision)
      return refuse("already-decided", `proposal #${round.proposal_id} was ${decidedAs}; comment on the next proposal`);
    const id = `c${nextSeq(events)}`;
    return {
      event: { type: "comment-pinned", id, entity_id: action.entityId, proposal_id: round.proposal_id, text: action.text },
      result: { ok: true, proposal_id: round.proposal_id, idempotent: false, comment_id: id, asks: [] },
    };
  }

  const want = action.kind === "approve" ? "approved" : "feedback";
  if (decision) {
    if (decisionKind(decision) === want)
      return { event: null, result: { ok: true, proposal_id: round.proposal_id, idempotent: true, asks: [] } };
    return refuse("already-decided", `proposal #${round.proposal_id} was ${decidedAs}`);
  }
  const bound = { proposal_id: round.proposal_id, proposal_hash: round.proposal_hash, manifest_hash: round.manifest_hash };
  if (want === "approved")
    return { event: { type: "slice-approved", ...bound }, result: { ok: true, proposal_id: round.proposal_id, idempotent: false, asks: [] } };
  const comments = roundComments(events, round.proposal_id);
  if (comments.length === 0)
    return refuse(
      "no-comments",
      `no comments are pinned to proposal #${round.proposal_id}; pin one with \`comment ${run} <entity-id> <text>\` first, or use \`redesign ${run} <msg>\``,
    );
  return {
    event: { type: "slice-feedback-sent", ...bound, comment_ids: comments.map((c) => c.id) },
    result: { ok: true, proposal_id: round.proposal_id, idempotent: false, asks: [] },
  };
}

function logPathOf(runDir: string): string {
  return join(runDir, "run.jsonl");
}

function decide(runDir: string, action: RoundAction, proposalId?: number): DecisionResult {
  const path = logPathOf(runDir);
  const run = basename(runDir);
  if (!existsSync(path)) return { ok: false, code: "unknown-run", message: `unknown run: ${run}` };
  // `as`: assigned inside the appendIf callback, which TS's narrowing cannot see
  let result = { ok: false, code: "no-proposal", message: "nothing decided" } as DecisionResult;
  const log = new EventLog(path);
  const stamped = log.appendIf((events) => {
    const d = decideRound(events, run, action, proposalId);
    result = d.result;
    return d.event;
  });
  if (stamped?.type === "comment-pinned" && stamped.id !== `c${stamped.seq}`)
    throw new Error(`comment-pinned was stamped seq ${stamped.seq} but carries id ${stamped.id}`);
  if (!result.ok || action.kind === "comment") return result;

  // close the park this decision answers, if the runner already parked (D17 makes this
  // bookkeeping — replay counts the decision alone — but the log should read as answered)
  const reply = action.kind === "approve" ? "approved" : "feedback sent";
  log.appendIf((events) => {
    const ask = replayState(events).answeredPark;
    return ask ? { type: "attention-resolved", node: ask.node, visit: ask.visit, reply, source: "operator" } : null;
  });
  return { ...result, asks: result.proposal_id === null ? [] : asksOfRound(log.read(), result.proposal_id) };
}

/** Approve the current proposal round (optionally: only if it is still `proposalId`). */
export function approve(runDir: string, opts: { proposalId?: number } = {}): DecisionResult {
  return decide(runDir, { kind: "approve" }, opts.proposalId);
}

/** Send the current round's pinned comments back to the proposer. */
export function sendFeedback(runDir: string, opts: { proposalId?: number } = {}): DecisionResult {
  return decide(runDir, { kind: "feedback" }, opts.proposalId);
}

/** Pin a comment to an entity of the current (undecided) round. */
export function pinComment(runDir: string, entityId: string, text: string, opts: { proposalId?: number } = {}): DecisionResult {
  if (entityId.trim() === "") return { ok: false, code: "bad-request", message: "a comment needs an entity id" };
  if (text.trim() === "") return { ok: false, code: "bad-request", message: "a comment needs text" };
  return decide(runDir, { kind: "comment", entityId, text }, opts.proposalId);
}

/**
 * `redesign <run> <msg>` (D22): append slice-redesign-requested, then an operator-jump
 * (budgets reset) to the approval node's redesignTo. Works whether or not the run is
 * parked; refused while a runner is live, exactly like `jump`. The message reaches the
 * proposer through the feedback key (engine/slice-decision.ts pendingRedesigns). The
 * caller clears control and resumes, as jump does.
 */
export function redesign(runDir: string, message: string, opts: { graphs: Record<string, Graph<any>> }): DecisionResult {
  const path = logPathOf(runDir);
  const run = basename(runDir);
  if (!existsSync(path)) return { ok: false, code: "unknown-run", message: `unknown run: ${run}` };
  if (message.trim() === "") return { ok: false, code: "bad-request", message: "a redesign needs a message for the proposer" };
  if (runnerAlive(runDir)) return { ok: false, code: "runner-live", message: "runner is live — pause or abort first, then redesign" };

  let result = { ok: false, code: "not-started", message: `run ${run} has not started` } as DecisionResult;
  // ONE append for the request and its jump: no crash can leave a request without its jump
  new EventLog(path).appendAllIf((events): RunEvent[] => {
    const replayed = replayState(events);
    if (!replayed.started) return [];
    if (replayed.finished) {
      result = { ok: false, code: "finished", message: `run ${run} already finished (${replayed.finished.outcome})` };
      return [];
    }
    const graph = opts.graphs[replayed.started.graph];
    if (!graph) {
      result = { ok: false, code: "unknown-graph", message: `run ${run} uses graph "${replayed.started.graph}", which is not registered in graphs/index.ts` };
      return [];
    }
    const approvals = graph.approvalNodes();
    const at = replayed.position?.node;
    const approval = approvals.find(([id]) => id === at) ?? (approvals.length === 1 ? approvals[0] : undefined);
    if (!approval) {
      result = {
        ok: false,
        code: "no-approval-node",
        message: approvals.length
          ? `graph "${graph.def.name}" has several approval steps and the run is at none of them; use \`jump ${run} <node> <msg>\``
          : `graph "${graph.def.name}" has no approval step to redesign; use \`jump ${run} <node> <msg>\``,
      };
      return [];
    }
    const target = approval[1].redesignTo;
    const missing = jumpMissingReads(graph, replayed, target);
    if (missing.length) {
      result = { ok: false, code: "cannot-jump", message: `cannot redesign via "${target}": context missing ${missing.join(", ")}` };
      return [];
    }
    const asks = replayed.parked ? [{ node: replayed.parked.node, visit: replayed.parked.visit }] : [];
    result = { ok: true, proposal_id: null, idempotent: false, jumped_to: target, asks };
    return [
      { type: "slice-redesign-requested", approval: approval[0], message },
      { type: "operator-jump", to: target, reset_budgets: true },
    ];
  });
  return result;
}

// ---- ambiguous side effects (HOW-3) --------------------------------------------------

export type EffectVerdict = "happened" | "not-happened";

export const EFFECT_VERDICTS: readonly EffectVerdict[] = ["happened", "not-happened"];

/**
 * Why a resolution was refused. Built from the members of DecisionRefusal that genuinely
 * apply (DecisionRefusal itself is approval vocabulary and is not widened) plus the two
 * codes only this verb can raise.
 */
export type EffectRefusal =
  | Extract<DecisionRefusal, "unknown-run" | "not-started" | "finished" | "runner-live" | "bad-request">
  | "no-ambiguous-effect"
  | "already-resolved";

export type EffectResult =
  | {
      ok: true;
      /** copied from the intent this attestation answers */
      node: string;
      visit: number;
      effect: string;
      verdict: EffectVerdict;
      /** the SAME verdict was already recorded — nothing was appended */
      idempotent: boolean;
      /** the ambiguous-effect park this answers — its attention record can be cleared */
      asks: AskRef[];
    }
  | { ok: false; code: EffectRefusal; message: string };

const refuseEffect = (code: EffectRefusal, message: string): { event: null; result: EffectResult } => ({
  event: null,
  result: { ok: false, code, message },
});

const namesEffect = (e: { node: string; effect: string }, effect: string, node?: string): boolean =>
  e.effect === effect && (node === undefined || e.node === node);

const quoted = (xs: readonly string[]): string => [...new Set(xs)].map((x) => `"${x}"`).join(", ");

/**
 * The pure decision over one log snapshot: the event to append (or null) and the answer.
 * Runs inside appendIf, so the snapshot IS the log at the moment of the append.
 */
export function decideEffect(
  events: LoggedEvent[],
  run: string,
  effect: string,
  verdict: EffectVerdict,
  opts: { node?: string } = {},
): { event: RunEvent | null; result: EffectResult } {
  const replayed = replayState(events);
  if (!replayed.started) return refuseEffect("not-started", `run ${run} has not started`);
  if (replayed.finished) return refuseEffect("finished", `run ${run} already finished (${replayed.finished.outcome})`);

  const on = opts.node === undefined ? "" : ` on "${opts.node}"`;
  const candidates = replayed.pendingIntents.filter((i) => namesEffect(i, effect, opts.node));

  if (candidates.length === 0) {
    // nothing ambiguous by that name — say WHY, because "already done", "already resolved the
    // other way" and "you named the wrong effect" are three different operator mistakes
    const prior = events.filter((e) => e.type === "side-effect-resolved" && namesEffect(e, effect, opts.node)).at(-1);
    if (prior?.type === "side-effect-resolved") {
      if (prior.verdict === verdict)
        return {
          event: null,
          result: { ok: true, node: prior.node, visit: prior.visit, effect, verdict, idempotent: true, asks: answeredAsks(replayed) },
        };
      return refuseEffect("already-resolved", `"${effect}"${on} was already resolved as ${prior.verdict}`);
    }
    if (events.some((e) => e.type === "side-effect-done" && namesEffect(e, effect, opts.node)))
      return refuseEffect("already-resolved", `"${effect}"${on} completed; there is nothing to resolve`);
    const pending = replayed.pendingIntents;
    return refuseEffect(
      "no-ambiguous-effect",
      pending.length
        ? `run ${run} has no ambiguous effect "${effect}"${on}; ambiguous now: ${pending.map((i) => `"${i.effect}" on "${i.node}"`).join(", ")}`
        : `nothing is ambiguous in run ${run}`,
    );
  }

  if (candidates.length > 1)
    return refuseEffect(
      "bad-request",
      `"${effect}" is ambiguous on several nodes (${quoted(candidates.map((i) => i.node))}); name one with \`--node <node>\``,
    );

  const intent = candidates[0]!;
  return {
    event: {
      type: "side-effect-resolved",
      node: intent.node,
      visit: intent.visit,
      attempt_id: intent.attempt_id,
      effect: intent.effect,
      verdict,
      by: "operator",
    },
    result: {
      ok: true,
      node: intent.node,
      visit: intent.visit,
      effect: intent.effect,
      verdict,
      idempotent: false,
      asks: standingAsks(replayed),
    },
  };
}

/** the ambiguous-effect park still standing in this snapshot (pre-append) */
const standingAsks = (replayed: ReplayedState): AskRef[] =>
  replayed.parked?.code === "ambiguous-effect" ? [{ node: replayed.parked.node, visit: replayed.parked.visit }] : [];

/** the same park once a resolution has already answered it — an idempotent repeat still clears it */
const answeredAsks = (replayed: ReplayedState): AskRef[] =>
  replayed.answeredPark?.code === "ambiguous-effect"
    ? [{ node: replayed.answeredPark.node, visit: replayed.answeredPark.visit }]
    : standingAsks(replayed);

/**
 * `resolve-effect <run> <effect> happened|not-happened` (HOW-3): a human attests to the
 * outside world for an effect the resume probe could not decide, which is the only exit from
 * an `ambiguous-effect` park that is not hand-editing run.jsonl. Atomic: the "is this effect
 * still ambiguous, and was it already resolved?" check and the append happen inside ONE
 * EventLog.appendIf critical section, so two racing resolutions land exactly one event and
 * the loser reads the winner's (idempotent for the same verdict, refused for the opposite).
 *
 * Refused while a runner is live — it owns its own effects and may be mid-claim — exactly as
 * `jump` and `redesign` are. The caller clears the attention record (`asks`) and resumes.
 */
export function resolveEffect(
  runDir: string,
  effect: string,
  verdict: EffectVerdict,
  opts: { node?: string } = {},
): EffectResult {
  const path = logPathOf(runDir);
  const run = basename(runDir);
  if (!existsSync(path)) return { ok: false, code: "unknown-run", message: `unknown run: ${run}` };
  if (effect.trim() === "") return { ok: false, code: "bad-request", message: "name the effect to resolve" };
  if (!EFFECT_VERDICTS.includes(verdict))
    return { ok: false, code: "bad-request", message: `verdict must be ${EFFECT_VERDICTS.join(" or ")}, not "${verdict}"` };
  // a filesystem fact, not a log fact, so it is checked outside the critical section
  if (runnerAlive(runDir))
    return { ok: false, code: "runner-live", message: "runner is live — pause or abort first, then resolve-effect" };

  // `as`: assigned inside the appendIf callback, which TS's narrowing cannot see
  let result = { ok: false, code: "no-ambiguous-effect", message: `nothing is ambiguous in run ${run}` } as EffectResult;
  new EventLog(path).appendIf((events) => {
    const d = decideEffect(events, run, effect, verdict, opts);
    result = d.result;
    return d.event;
  });
  return result;
}

/**
 * Make sure a runner picks the decision up. Dead runner → spawn one if the run needs it
 * (supervisorShouldResume). Live runner → watch it for `graceMs`: if it exits in that
 * window and the run still needs a runner (it checked for a decision just before ours
 * landed, then parked), spawn one. A runner still alive after the grace owns the run.
 */
export async function wakeRunner(
  runDir: string,
  spawn: () => void,
  opts: {
    graceMs?: number;
    pollMs?: number;
    /** injectable for deterministic tests: liveness probe, wait, clock */
    alive?: () => boolean;
    sleep?: (ms: number) => Promise<void>;
    now?: () => number;
  } = {},
): Promise<"spawned" | "live" | "idle"> {
  const alive = opts.alive ?? (() => runnerAlive(runDir));
  const sleep = opts.sleep ?? ((ms: number) => Bun.sleep(ms));
  const now = opts.now ?? Date.now;
  const needsRunner = () => supervisorShouldResume(replayState(readLog(logPathOf(runDir))), readControl(runDir));
  const settle = (): "spawned" | "idle" => {
    if (!needsRunner()) return "idle";
    spawn();
    return "spawned";
  };
  if (!alive()) return settle();
  const deadline = now() + (opts.graceMs ?? 3000);
  while (now() < deadline) {
    await sleep(opts.pollMs ?? 100);
    if (!alive()) return settle();
  }
  return "live";
}

/** Clear the durable attention records of asks an operator action answered. */
export function clearAsks(attentionDir: string, runDir: string, asks: readonly AskRef[]): void {
  const center = new AttentionCenter(attentionDir, []);
  for (const a of asks) center.resolve(`${basename(runDir)}:${a.node}:${a.visit}`);
}

/**
 * After an accepted decision: wake the runner (not for an idempotent repeat — the first
 * decision already did, and a second wake is a second runner racing for the lock), THEN
 * clear the attention records of the decided round's asks (after, so an ask the runner
 * raised during the grace window is cleared too — otherwise the watchdog would ring for a
 * decided round). A newer round's ask is never cleared.
 */
export async function afterDecision(
  runDir: string,
  result: Extract<DecisionResult, { ok: true }>,
  deps: { attentionDir: string; spawn: () => void; graceMs?: number; pollMs?: number },
): Promise<"spawned" | "live" | "idle" | "already-woken"> {
  const woke = result.idempotent ? "already-woken" : await wakeRunner(runDir, deps.spawn, deps);
  const later = result.proposal_id === null ? [] : asksOfRound(readLog(logPathOf(runDir)), result.proposal_id);
  clearAsks(deps.attentionDir, runDir, [...result.asks, ...later]);
  return woke;
}
