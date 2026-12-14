/**
 * Which runs the swarm draws and which the run rows list, and how a row names a run — pure,
 * shared by the panel (panel/main.tsx) and the Runs screen's live well (swarm/live-well.tsx).
 * It lives here, not in panel/main.tsx, because that module mounts the panel when imported.
 */
import type { RunStatus } from "../../derive";
import type { Stage } from "../../swarm";
import type { SwarmRun } from "./engine";

export const MAX_ROWS = 4;
/** a run that failed and was left: after a day it is history, not part of the live picture */
const FAILED_LINGER_MS = 24 * 3600_000;

/** what a row and the field need of a run — a live summary and a replayed state both have it */
export interface PanelRun extends SwarmRun { name: string | null; last_event_at: string | null; started_at?: string | null }

const RANK: Record<RunStatus, number> = {
  "needs-input": 0, "failed-recoverable": 1, "harness-dead": 1, running: 2, queued: 3, waiting: 3, "failed-terminal": 4, done: 5,
};

/** The rows: waiting on you first, then failed, then running, then the rest — newest first within each. Pure. */
export function panelRows<R extends Pick<PanelRun, "status" | "last_event_at">>(runs: readonly R[], max = MAX_ROWS): R[] {
  const when = (r: R): number => (r.last_event_at ? Date.parse(r.last_event_at) : 0);
  return [...runs].sort((a, b) => RANK[a.status] - RANK[b.status] || when(b) - when(a)).slice(0, max);
}

/** The runs the field draws: everything live, and a failed run only while it is recent. Pure. */
export function fieldRuns<R extends PanelRun>(runs: readonly R[], nowMs: number): R[] {
  return runs.filter((r) => r.ending !== "failed" || r.last_event_at === null || nowMs - Date.parse(r.last_event_at) < FAILED_LINGER_MS);
}

/**
 * A run id without its graph's name — `implement-ticket-mxnrsj0l-sscuo` → `mxnrsj0l-sscuo`,
 * `implement-ticket-mxmfc027` → `mxmfc027`: from the first segment with a digit in it, which
 * is where the stamp that tells runs apart begins. An id with no such segment is kept whole.
 */
export function shortRunId(id: string): string {
  const parts = id.split("-");
  const at = parts.findIndex((p) => /\d/.test(p));
  return at <= 0 ? id : parts.slice(at).join("-");
}
export const STAGE_WORD: Record<Stage, string> = { plan: "Plan", build: "Build", review: "Review", publish: "Publish", done: "Done" };

/** how long a run has been going (or went): "1:42:05" over an hour, else "42:05"; null when it has no start */
export function runDuration(r: Pick<PanelRun, "started_at" | "last_event_at" | "ending">, nowMs: number): string | null {
  if (!r.started_at) return null;
  const end = r.ending !== null && r.last_event_at ? Date.parse(r.last_event_at) : nowMs;
  const s = Math.max(0, Math.floor((end - Date.parse(r.started_at)) / 1000));
  const two = (n: number): string => String(n).padStart(2, "0");
  const hh = Math.floor(s / 3600);
  return hh > 0 ? `${hh}:${two(Math.floor(s / 60) % 60)}:${two(s % 60)}` : `${Math.floor(s / 60)}:${two(s % 60)}`;
}

