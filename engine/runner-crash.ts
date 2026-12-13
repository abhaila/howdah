/**
 * HOW-91: a runner that crashes is a fact on the record, and a runner that keeps crashing is a
 * park — never an infinite restart loop nobody sees.
 *
 * `howdah up` resumes every unfinished, unparked run whose runner is dead, every 5 seconds. A
 * resume that THREW — a local graph that no longer loads, a log-lock timeout, a reconcile hook
 * that throws before `node-started` (outside the engine's own `executor-threw` handling) — used
 * to exit 1 having written nothing to run.jsonl, with its stderr discarded by the spawn. The
 * run still looked resumable, so `up` started it again five seconds later, forever, and each
 * restart could spend an agent turn.
 *
 * The rule is Temporal's workflow-task-failure semantics: a failure of the WORKER (not of the
 * workflow's own code) is retried automatically, with backoff, and surfaced — here, after
 * `MAX_RUNNER_CRASHES` consecutive ones, as an `engine-error` park a human answers. Everything
 * is derived from the log (the load-bearing invariant: no sidecar counter):
 *   - `guardRunner` wraps a runner body; a throw appends `runner-crashed` and rethrows, so the
 *     process still exits 1 with the message on stderr (now captured in `resume.stderr.log`).
 *   - `consecutiveRunnerCrashes` counts them back to the last real progress (`node-finished`),
 *     the last `engine-error` park (an operator's resume after it starts a fresh budget) or the
 *     last operator jump (the operator owns the run from there).
 *   - `crashBackoffUntil` is when `up` may try again; the crash that reaches the budget parks
 *     in the SAME locked write as its `runner-crashed`, so no supervisor tick can slip between.
 */
import { join } from "node:path";
import type { LoggedEvent, RunEvent } from "../log/events";
import { EventLog } from "../log/write";
import { replayState } from "./replay";
import { AttentionCenter, type Notifier } from "./attention";

/** crashes in a row before the run parks `engine-error` */
export const MAX_RUNNER_CRASHES = 3;
/** how long `up` waits after crash 1, crash 2 (the last entry repeats past the end) */
export const RUNNER_CRASH_BACKOFF_MS: readonly number[] = [30_000, 120_000];

/** where the run's latest budget began: after the last progress, engine-error park or jump */
function budgetCrashes(events: readonly LoggedEvent[]): Extract<LoggedEvent, { type: "runner-crashed" }>[] {
  const crashes: Extract<LoggedEvent, { type: "runner-crashed" }>[] = [];
  for (let i = events.length - 1; i >= 0; i--) {
    const e = events[i]!;
    if (e.type === "node-finished" || e.type === "operator-jump") break;
    if (e.type === "attention-raised" && e.code === "engine-error") break;
    if (e.type === "runner-crashed") crashes.push(e);
  }
  return crashes.reverse();
}

/** consecutive runner crashes since the run last made progress (or was last parked for them) */
export function consecutiveRunnerCrashes(events: readonly LoggedEvent[]): number {
  return budgetCrashes(events).length;
}

/** epoch ms before which the supervisor must not restart this run; null = no crash to wait out */
export function crashBackoffUntil(events: readonly LoggedEvent[]): number | null {
  const crashes = budgetCrashes(events);
  const last = crashes.at(-1);
  if (!last) return null;
  const wait = RUNNER_CRASH_BACKOFF_MS[Math.min(crashes.length, RUNNER_CRASH_BACKOFF_MS.length) - 1] ?? 0;
  return new Date(last.ts).getTime() + wait;
}

function message(err: unknown): { error: string; stack?: string } {
  if (err instanceof Error) return { error: err.message || err.name, ...(err.stack ? { stack: err.stack } : {}) };
  return { error: String(err) };
}

export interface CrashRecord {
  parked: boolean;
  /** the park's node, visit and reason — set iff `parked` */
  park?: { node: string; visit: number; reason: string };
}

/**
 * Append `runner-crashed` for `err`, and — when it is crash number MAX in a row on a run that is
 * neither parked nor finished — the `engine-error` park, in one locked write. Never throws: a
 * log that cannot be written (corrupt, lock timeout) is reported by the caller's own rethrow.
 */
export function recordRunnerCrash(runDir: string, err: unknown, runId = runDir.split("/").at(-1) ?? "run"): CrashRecord {
  const { error, stack } = message(err);
  let park: CrashRecord["park"];
  try {
    new EventLog(join(runDir, "run.jsonl")).appendAllIf((events) => {
      const replayed = replayState(events);
      if (!replayed.started) return []; // nothing to attach a crash to
      const node = replayed.position?.node ?? events.findLast((e) => e.type === "node-started")?.node ?? "runner";
      const crash: RunEvent = { type: "runner-crashed", error, ...(stack ? { stack } : {}), node };
      const count = consecutiveRunnerCrashes(events) + 1;
      if (count < MAX_RUNNER_CRASHES || replayed.parked || replayed.finished) return [crash];
      const visit = replayed.visits[node] ?? 0;
      const reason =
        `the runner crashed ${count} times in a row; last error: ${error} — ` +
        `fix the cause, then Retry this step (\`resume ${runId}\`), or \`abort ${runId}\``;
      park = { node, visit, reason };
      return [crash, { type: "attention-raised", node, visit, code: "engine-error", reason }];
    });
  } catch {
    return { parked: false };
  }
  return park ? { parked: true, park } : { parked: false };
}

export interface GuardOpts {
  runId: string;
  attentionDir: string;
  notifiers: Notifier[];
}

/**
 * Run a runner body; on a throw, record the crash (and park + ring after the last one), then
 * rethrow the ORIGINAL error so the process's exit code and stderr are unchanged.
 */
export async function guardRunner<T>(runDir: string, opts: GuardOpts, body: () => Promise<T>): Promise<T> {
  try {
    return await body();
  } catch (err) {
    const rec = recordRunnerCrash(runDir, err, opts.runId);
    if (rec.parked && rec.park) {
      // durable before delivered, like every other park (engine/attention.ts)
      await new AttentionCenter(opts.attentionDir, opts.notifiers)
        .raise({ run: opts.runId, node: rec.park.node, visit: rec.park.visit, reason: rec.park.reason })
        .catch(() => {});
    }
    throw err;
  }
}
