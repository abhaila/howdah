/**
 * HOW-155: the morning recap, the part with no React in it. The recap is the live panel's own
 * field fed from the past for a moment — GET /api/swarm/replay (HOW-146) since the operator
 * last looked — beside one sentence that says in text everything the picture shows: how many
 * runs moved, merged, failed and waited.
 *
 * LAST LOOKED is the page's own, in localStorage: written when the live panel becomes shown
 * (after the previous value is read), when it stops being shown and on pagehide. The app's web
 * view keeps a persistent store, so the Mac panel and a browser tab each remember their own.
 *
 * THE WINDOW. One read per open, from `recapSince`: the earlier of last looked and twelve hours
 * ago, never more than a day back. `recapPlan` then chooses what is told: when a run changed
 * after last looked the recap starts THERE ("Since 23:10"); when none did it is the whole span
 * that was read ("In the last 12 hours"), so Play always has the night to show.
 *
 * THE NUMBERS ARE FINAL for the window, never a counter that ticks up as the picture plays.
 *
 * NEVER IN THE SCREENSAVER, never in `?replay=`. The screensaver (mac/…/Saver.swift) marks the
 * page with `document.documentElement.dataset.saver` at document start; `recapDisabled` reads
 * it, and a test in mac/ holds that this file does. Nobody is in front of a screensaver, so it
 * must neither move "last looked" nor spend the day's one automatic recap.
 *
 * It acknowledges nothing: this module and recap.tsx make one GET and no write.
 */
import type { Replay, SwarmState } from "../../swarm";

export const LAST_LOOKED_KEY = "howdah-panel-last-looked";
export const RECAP_DAY_KEY = "howdah-panel-recap-day";

const HOUR_MS = 3600_000;
/** with nothing new since last looked, and with no stored time, the recap is this much */
export const RECAP_DEFAULT_MS = 12 * HOUR_MS;
/** however long ago last looked was, never read further back than this */
export const RECAP_MAX_MS = 24 * HOUR_MS;
/** replayed time shown before the first change, so the picture is seen before it moves (half a second at 600x) */
export const RECAP_LEAD_MS = 5 * 60_000;

/** the screensaver marks the page; a marked page never recaps and never writes either key */
export function recapDisabled(): boolean {
  return typeof document === "undefined" || document.documentElement.dataset.saver !== undefined;
}

function read(key: string): string | null {
  try { return localStorage.getItem(key); } catch { return null; }
}
function write(key: string, value: string): void {
  try { localStorage.setItem(key, value); } catch { /* storage refused: the recap falls back to twelve hours */ }
}

/** when the panel was last in front of someone, or null: never, or a value that is not a time */
export function readLastLooked(): number | null {
  const raw = read(LAST_LOOKED_KEY);
  if (raw === null) return null;
  const ms = Date.parse(raw);
  return Number.isNaN(ms) ? null : ms;
}
export function writeLastLooked(nowMs: number): void {
  if (recapDisabled()) return;
  write(LAST_LOOKED_KEY, new Date(nowMs).toISOString());
}

/** the LOCAL calendar day, which is what "the first open of the day" means to the person */
export function localDay(nowMs: number): string {
  const d = new Date(nowMs);
  const two = (n: number): string => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())}`;
}
export const readRecapDay = (): string | null => read(RECAP_DAY_KEY);
export function writeRecapDay(day: string): void {
  if (recapDisabled()) return;
  write(RECAP_DAY_KEY, day);
}

/** The `since` of the one read: the earlier of last looked and twelve hours ago, at most a day back. Pure. */
export function recapSince(lastLookedMs: number | null, nowMs: number): string {
  const fallback = nowMs - RECAP_DEFAULT_MS;
  const from = lastLookedMs === null ? fallback : Math.min(lastLookedMs, fallback);
  return new Date(Math.max(from, nowMs - RECAP_MAX_MS)).toISOString();
}

export interface RecapSummary {
  /** runs with at least one change in the window */
  moved: number;
  /** merged at the end and not at the start */
  merged: number;
  /** failed at the end, having moved */
  failed: number;
  /** waiting on the operator at any moment of the window, its start included */
  waited: number;
  /** of those, still waiting at the end */
  stillWaiting: number;
  /** ended finished, closed or aborted in the window */
  endedOtherwise: number;
}

/** how the window is named: from last looked, or the span that was read */
export type RecapLabel = { kind: "since"; atMs: number } | { kind: "hours"; hours: number };

export interface RecapPlan {
  /** where the told window opens */
  fromMs: number;
  /** where playback starts: just before the first change, so dead time is not played */
  startMs: number;
  untilMs: number;
  label: RecapLabel;
  summary: RecapSummary;
}

/**
 * What the recap tells and plays, from the one replay that was read. Pure. A reply whose times
 * do not parse gives null, which draws nothing.
 */
export function recapPlan(replay: Replay, lastLookedMs: number | null): RecapPlan | null {
  const sinceMs = Date.parse(replay.since);
  const untilMs = Date.parse(replay.until);
  if (Number.isNaN(sinceMs) || Number.isNaN(untilMs) || !Array.isArray(replay.runs)) return null;
  const changedAfter = (ms: number): boolean => replay.runs.some((r) => r.changes.some((c) => Date.parse(c.at) > ms));
  // a last-looked time inside the span that something happened after: the recap is "since then"
  const fromLooked = lastLookedMs !== null && lastLookedMs >= sinceMs && lastLookedMs <= untilMs && changedAfter(lastLookedMs);
  const fromMs = fromLooked ? lastLookedMs : sinceMs;
  const label: RecapLabel = fromLooked
    ? { kind: "since", atMs: fromMs }
    : { kind: "hours", hours: Math.max(1, Math.round((untilMs - sinceMs) / HOUR_MS)) };

  const summary: RecapSummary = { moved: 0, merged: 0, failed: 0, waited: 0, stillWaiting: 0, endedOtherwise: 0 };
  let first = Number.POSITIVE_INFINITY;
  for (const run of replay.runs) {
    let start: SwarmState | null = run.initial;
    let end: SwarmState | null = run.initial;
    let moved = false;
    let waited = false;
    for (const change of run.changes) {
      const at = Date.parse(change.at);
      if (at > untilMs) break;
      end = change;
      if (at <= fromMs) { start = change; continue; }
      moved = true;
      first = Math.min(first, at);
      if (change.status === "needs-input") waited = true;
    }
    if (start?.status === "needs-input") waited = true;
    if (moved) summary.moved++;
    if (waited) summary.waited++;
    if (waited && end?.status === "needs-input") summary.stillWaiting++;
    if (!moved || end === null) continue;
    if (end.ending === "merged") { if (start?.ending !== "merged") summary.merged++; }
    else if (end.ending === "failed") summary.failed++;
    else if (end.ending !== null && start?.ending !== end.ending) summary.endedOtherwise++;
  }
  const startMs = Number.isFinite(first) ? Math.max(fromMs, first - RECAP_LEAD_MS) : untilMs;
  return { fromMs, startMs, untilMs, label, summary };
}

/** The replayed moment after `wallElapsedMs` of playing, held at the window's end. Pure. */
export function recapClock(plan: Pick<RecapPlan, "startMs" | "untilMs">, wallElapsedMs: number, speed: number): number {
  return Math.min(plan.untilMs, plan.startMs + Math.max(0, wallElapsedMs) * speed);
}

const CLOCK = new Intl.DateTimeFormat(undefined, { hour: "2-digit", minute: "2-digit" });
const DAY_CLOCK = new Intl.DateTimeFormat(undefined, { weekday: "short", hour: "2-digit", minute: "2-digit" });

/** "Since 23:10" (with the weekday once it is more than a day ago), or "In the last 12 hours" */
export function recapLabelText(label: RecapLabel, nowMs: number, clock: (ms: number) => string = (ms) => (nowMs - ms >= RECAP_MAX_MS ? DAY_CLOCK : CLOCK).format(ms)): string {
  return label.kind === "since" ? `Since ${clock(label.atMs)}` : `In the last ${label.hours} ${label.hours === 1 ? "hour" : "hours"}`;
}

/**
 * The sentence beside the picture. Zero counts are printed: "0 failed" is the news. Pure.
 * "Since 23:10: 6 runs moved. 3 merged, 1 failed, 2 waited on you (1 still waiting)."
 */
export function recapSentence(s: RecapSummary, label: string): string {
  const waited = `${s.waited} waited on you${s.waited > 0 ? ` (${s.stillWaiting} still waiting)` : ""}`;
  const other = s.endedOtherwise > 0 ? `, ${s.endedOtherwise} ended another way` : "";
  return `${label}: ${s.moved} ${s.moved === 1 ? "run" : "runs"} moved. ${s.merged} merged, ${s.failed} failed, ${waited}${other}.`;
}

/**
 * The first open of the day: does the recap play by itself, and is the day spent. Pure.
 * An ask outranks the recap and leaves the day unspent, so the next open tries again. Nothing to
 * play, and reduced motion (the text is there, and Play still works), both spend it.
 */
export function shouldAutoPlay(q: { day: string | null; today: string; moved: number; askStanding: boolean; reducedMotion: boolean }): { play: boolean; markDay: boolean } {
  if (q.day === q.today) return { play: false, markDay: false };
  if (q.moved === 0) return { play: false, markDay: true };
  if (q.askStanding) return { play: false, markDay: false };
  if (q.reducedMotion) return { play: false, markDay: true };
  return { play: true, markDay: true };
}
