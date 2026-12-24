/**
 * HOW-148: the replay as the engine's input. `GET /api/swarm/replay` (HOW-146, web/swarm.ts)
 * answers each run's timestamped changes of { stage, status, ending } over a window; this turns
 * that into "the runs as they were at time t", which is exactly what the live poll hands the
 * engine. So a replay is the SAME engine fed from the past — transitions keep their real
 * durations, only the data arrives about 600 times faster (`dials.replaySpeed`).
 *
 * Pure, and type-only imports of the server module, like engine.ts.
 */
import type { Replay } from "../../swarm";
import type { SwarmRun } from "./engine";

/** The runs at `tMs`: each run's initial state, then its last change at or before t. A run that had not started yet is absent. */
export function runsAt(replay: Replay, tMs: number): SwarmRun[] {
  const out: SwarmRun[] = [];
  for (const run of replay.runs) {
    let state = run.initial;
    for (const change of run.changes) {
      if (Date.parse(change.at) > tMs) break;
      state = change;
    }
    if (state === null) continue;
    const r: SwarmRun = { id: run.id, status: state.status, stage: state.stage, ending: state.ending };
    // HOW-161: when it landed, so the done lane ages the dot by the replayed moment
    if (state.landed_at !== undefined) r.landed_at = state.landed_at;
    out.push(r);
  }
  return out;
}

/** Wall time since the replay began → the replayed moment (ms since the epoch), held at `until`. */
export function replayClock(replay: Pick<Replay, "since" | "until">, wallElapsedMs: number, speed: number): number {
  const since = Date.parse(replay.since);
  const until = Date.parse(replay.until);
  return Math.min(until, since + Math.max(0, wallElapsedMs) * speed);
}

/** has the replay shown everything it has */
export function replayDone(replay: Pick<Replay, "since" | "until">, wallElapsedMs: number, speed: number): boolean {
  return replayClock(replay, wallElapsedMs, speed) >= Date.parse(replay.until);
}
