/**
 * HOW-155 — the recap's pure half: which window is read, what it tells, and when it plays by
 * itself. The numbers in the sentence are the ticket's "everything the picture shows is also in
 * the text", so each is checked against a hand-made replay.
 */
import { afterEach, describe, expect, test } from "bun:test";
import type { Replay, ReplayRun, SwarmState } from "../../swarm";
import {
  LAST_LOOKED_KEY, RECAP_DAY_KEY, RECAP_LEAD_MS, localDay, readLastLooked, recapClock, recapDisabled, recapLabelText,
  recapPlan, recapSentence, recapSince, shouldAutoPlay, writeLastLooked, writeRecapDay,
} from "./recap-plan";

const T = (hhmm: string, day = 15): string => `2026-12-${day}T${hhmm}:00.000Z`;
const ms = (hhmm: string, day = 15): number => Date.parse(T(hhmm, day));
const st = (status: SwarmState["status"], stage: SwarmState["stage"] = "build", ending: SwarmState["ending"] = null): SwarmState => ({ status, stage, ending });
const run = (id: string, initial: SwarmState | null, changes: Array<[string, SwarmState]>): ReplayRun => ({
  id, graph: "implement-ticket", name: null, initial, changes: changes.map(([at, s]) => ({ at, ...s })),
});

/** a night: read from 20:00 the day before to 08:00 */
const night = (runs: ReplayRun[]): Replay => ({ since: T("20:00", 14), until: T("08:00"), runs });

const NIGHT = night([
  run("merged-1", st("running"), [[T("01:00"), st("running", "publish")], [T("02:00"), st("done", "done", "merged")]]),
  run("merged-2", null, [[T("00:10"), st("running", "plan")], [T("03:00"), st("done", "done", "merged")]]),
  run("failed", st("running"), [[T("04:00"), st("failed-recoverable", "build", "failed")]]),
  run("asked-answered", st("running"), [[T("01:30"), st("needs-input")], [T("02:30"), st("running")]]),
  run("asking", st("running"), [[T("05:00"), st("needs-input", "review")]]),
  run("aborted", st("running"), [[T("06:00"), st("failed-terminal", "build", "aborted")]]),
  // merged before last looked and silent since: not news
  run("old-merge", st("running"), [[T("21:00", 14), st("done", "done", "merged")]]),
  // was already waiting when last looked, and nothing happened to it
  run("waiting-all-night", st("running"), [[T("22:00", 14), st("needs-input")]]),
]);

afterEach(() => {
  localStorage.clear();
  delete document.documentElement.dataset.saver;
});

describe("the window that is read", () => {
  const now = ms("08:00");
  test("no stored time: the last twelve hours", () => {
    expect(recapSince(null, now)).toBe(T("20:00", 14));
  });
  test("last looked earlier than twelve hours ago: from there", () => {
    expect(recapSince(ms("17:30", 14), now)).toBe(T("17:30", 14));
  });
  test("last looked a moment ago: still twelve hours, so Play has a night to show", () => {
    expect(recapSince(ms("07:55"), now)).toBe(T("20:00", 14));
  });
  test("never more than a day back", () => {
    expect(recapSince(ms("09:00", 10), now)).toBe(T("08:00", 14));
  });
  test("a time in the future is not believed", () => {
    expect(recapSince(ms("09:00", 16), now)).toBe(T("20:00", 14));
  });
});

describe("the plan", () => {
  test("something changed after last looked: the recap starts there, and counts only what came after", () => {
    const plan = recapPlan(NIGHT, ms("23:10", 14))!;
    expect(plan.label).toEqual({ kind: "since", atMs: ms("23:10", 14) });
    expect(plan.fromMs).toBe(ms("23:10", 14));
    expect(plan.untilMs).toBe(ms("08:00"));
    expect(plan.summary).toEqual({ moved: 6, merged: 2, failed: 1, waited: 3, stillWaiting: 2, endedOtherwise: 1 });
    // playback opens just before the first change (00:10), not at 23:10
    expect(plan.startMs).toBe(ms("00:10") - RECAP_LEAD_MS);
  });

  test("the sentence says all of it, in the picture's words", () => {
    const plan = recapPlan(NIGHT, ms("23:10", 14))!;
    expect(recapSentence(plan.summary, recapLabelText(plan.label, ms("08:00"), () => "23:10")))
      .toBe("Since 23:10: 6 runs moved. 2 merged, 1 failed, 3 waited on you (2 still waiting), 1 ended another way.");
  });

  test("nothing changed after last looked: the whole span that was read, named by its length", () => {
    const plan = recapPlan(NIGHT, ms("07:00"))!;
    expect(plan.label).toEqual({ kind: "hours", hours: 12 });
    expect(plan.fromMs).toBe(ms("20:00", 14));
    // the old merge and the ask at 22:00 are in this window
    expect(plan.summary).toEqual({ moved: 8, merged: 3, failed: 1, waited: 3, stillWaiting: 2, endedOtherwise: 1 });
    expect(plan.startMs).toBe(ms("21:00", 14) - RECAP_LEAD_MS);
  });

  test("no stored time, and a last-looked time before the span, both tell the span", () => {
    expect(recapPlan(NIGHT, null)!.label).toEqual({ kind: "hours", hours: 12 });
    const day: Replay = { ...NIGHT, since: T("08:00", 14) };
    expect(recapPlan(day, ms("09:00", 10))!.label).toEqual({ kind: "hours", hours: 24 });
  });

  test("a quiet window moves nothing, prints its zeros, and has nothing to play", () => {
    const plan = recapPlan(night([run("idle", st("running"), [])]), ms("23:10", 14))!;
    expect(plan.summary).toEqual({ moved: 0, merged: 0, failed: 0, waited: 0, stillWaiting: 0, endedOtherwise: 0 });
    expect(plan.startMs).toBe(plan.untilMs);
    expect(recapSentence(plan.summary, recapLabelText(plan.label, ms("08:00")))).toBe("In the last 12 hours: 0 runs moved. 0 merged, 0 failed, 0 waited on you.");
  });

  test("one run is 'run', and a run that failed and was retried to a merge is a merge, not a failure", () => {
    const plan = recapPlan(night([run("a", st("running"), [[T("01:00"), st("failed-recoverable", "build", "failed")], [T("02:00"), st("running")], [T("03:00"), st("done", "done", "merged")]])]), null)!;
    expect(recapSentence(plan.summary, "Since 23:10")).toBe("Since 23:10: 1 run moved. 1 merged, 0 failed, 0 waited on you.");
  });

  test("the lead never reaches back before the window", () => {
    const plan = recapPlan(night([run("a", st("running"), [[T("23:11", 14), st("needs-input")]])]), ms("23:10", 14))!;
    expect(plan.startMs).toBe(ms("23:10", 14));
  });

  test("a reply that is not a replay plans nothing", () => {
    expect(recapPlan({ since: "soon", until: T("08:00"), runs: [] }, null)).toBeNull();
    expect(recapPlan({ since: T("20:00", 14), until: T("08:00") } as unknown as Replay, null)).toBeNull();
  });

  test("the clock runs from the start at the dial's speed and holds at the end", () => {
    const plan = { startMs: 1000, untilMs: 61_000 };
    expect(recapClock(plan, 0, 600)).toBe(1000);
    expect(recapClock(plan, 50, 600)).toBe(31_000);
    expect(recapClock(plan, 100, 600)).toBe(61_000);
    expect(recapClock(plan, 5000, 600)).toBe(61_000);
    expect(recapClock(plan, -5, 600)).toBe(1000);
  });

  test("the label names one hour as one hour", () => {
    expect(recapLabelText({ kind: "hours", hours: 1 }, 0)).toBe("In the last 1 hour");
  });
});

describe("the first open of the day", () => {
  const base = { day: "2026-12-14", today: "2026-12-15", moved: 3, askStanding: false, reducedMotion: false };
  test("a new day with something to show plays, and the day is spent", () => {
    expect(shouldAutoPlay(base)).toEqual({ play: true, markDay: true });
    expect(shouldAutoPlay({ ...base, day: null })).toEqual({ play: true, markDay: true });
  });
  test("the same day does nothing", () => {
    expect(shouldAutoPlay({ ...base, day: "2026-12-15" })).toEqual({ play: false, markDay: false });
  });
  test("an ask outranks the recap and leaves the day unspent", () => {
    expect(shouldAutoPlay({ ...base, askStanding: true })).toEqual({ play: false, markDay: false });
    expect(shouldAutoPlay({ ...base, askStanding: true, reducedMotion: true })).toEqual({ play: false, markDay: false });
  });
  test("nothing moved: nothing plays, and the day is spent", () => {
    expect(shouldAutoPlay({ ...base, moved: 0 })).toEqual({ play: false, markDay: true });
    expect(shouldAutoPlay({ ...base, moved: 0, askStanding: true })).toEqual({ play: false, markDay: true });
  });
  test("reduced motion: the text only, and the day is spent", () => {
    expect(shouldAutoPlay({ ...base, reducedMotion: true })).toEqual({ play: false, markDay: true });
  });
  test("the day is the local calendar day", () => {
    const d = new Date(2026, 11, 5, 0, 30);
    expect(localDay(d.getTime())).toBe("2026-12-05");
  });
});

describe("storage", () => {
  test("last looked round-trips, and a missing or broken value is null", () => {
    expect(readLastLooked()).toBeNull();
    writeLastLooked(ms("07:00"));
    expect(localStorage.getItem(LAST_LOOKED_KEY)).toBe(T("07:00"));
    expect(readLastLooked()).toBe(ms("07:00"));
    localStorage.setItem(LAST_LOOKED_KEY, "yesterday-ish");
    expect(readLastLooked()).toBeNull();
  });

  test("the screensaver's page is disabled and writes neither key", () => {
    expect(recapDisabled()).toBe(false);
    document.documentElement.dataset.saver = "live";
    expect(recapDisabled()).toBe(true);
    writeLastLooked(ms("07:00"));
    writeRecapDay("2026-12-15");
    expect(localStorage.getItem(LAST_LOOKED_KEY)).toBeNull();
    expect(localStorage.getItem(RECAP_DAY_KEY)).toBeNull();
  });
});
