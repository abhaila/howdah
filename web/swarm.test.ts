/**
 * HOW-146: the stage table, the ending rule and the replay fold (web/swarm.ts).
 */
import { describe, expect, test } from "bun:test";
import { GRAPHS } from "../graphs/index";
import type { LoggedEvent } from "../log/events";
import { deriveStatus, deriveSummary } from "./derive";
import { endingOf, landedAt, lastPrState, parseReplayWindow, replayFold, stageOf, STAGES, STEP_STAGE, swarmOf, type ReplayDeps } from "./swarm";

const T0 = Date.parse("2026-12-14T00:00:00.000Z");
const at = (min: number) => new Date(T0 + min * 60_000);

/** a log from bare event bodies, one minute apart (or at an explicit minute) */
function log(...bodies: Array<Record<string, unknown> & { type: string; min?: number }>): LoggedEvent[] {
  let clock = 0;
  return bodies.map(({ min, ...body }, i) => {
    clock = min ?? clock + 1;
    return { seq: i + 1, ts: at(clock).toISOString(), ...body } as unknown as LoggedEvent;
  });
}

const start = { type: "run-started", graph: "implement-ticket", inputs: { goal: "g" }, pinned_prompts: {} };
const started = (node: string, visit = 1) => ({ type: "node-started", node, visit, attempt_id: `${node}#${visit}` });
const finished = (node: string, writes: Record<string, unknown> = {}, status = "succeeded", visit = 1) => ({ type: "node-finished", node, visit, status, writes });
const probe = (state: string, visit = 1) => [started("delivery.probe_pr", visit), finished("delivery.probe_pr", { "pr.state": state }, "succeeded", visit)];
const end = (outcome: string) => ({ type: "run-finished", outcome });

const swarm = (events: LoggedEvent[]) => {
  const { status, outcome } = deriveStatus(events);
  return swarmOf(events, status, outcome);
};

describe("stageOf", () => {
  test.each([
    ["implementation.plan", "plan"],
    ["implementation.implement", "build"],
    ["implementation.local_review", "review"],
    ["delivery.publish", "publish"],
    ["complete_ticket", "done"],
    ["my-own-graph.some_step", "build"], // a local graph's step is not in the table
    ["constructor", "build"], // never an inherited property
    [null, "plan"], // no step has started yet
  ] as const)("%p is %s", (step, stage) => {
    expect(stageOf(step)).toBe(stage);
  });

  test("every step of every built-in graph is in the table", () => {
    const missing: string[] = [];
    for (const [name, graph] of Object.entries(GRAPHS))
      for (const step of Object.keys(graph.def.nodes))
        if (!Object.hasOwn(STEP_STAGE, step)) missing.push(`${name}: ${step}`);
    // a new built-in step needs a stage in web/swarm.ts STEP_STAGE
    expect(missing).toEqual([]);
    for (const stage of Object.values(STEP_STAGE)) expect(STAGES).toContain(stage);
  });
});

describe("endingOf", () => {
  test.each([
    [{ status: "done", outcome: "success", prState: "MERGED" }, "merged"],
    [{ status: "failed-terminal", outcome: "aborted", prState: "CLOSED" }, "closed"],
    [{ status: "done", outcome: "success", prState: "CLOSED" }, "closed"],
    [{ status: "done", outcome: "success", prState: null }, "finished"],
    [{ status: "done", outcome: "success", prState: "REVIEW_WAIT" }, "finished"],
    [{ status: "failed-terminal", outcome: "failed", prState: null }, "failed"],
    [{ status: "failed-terminal", outcome: "failed", prState: "MERGED" }, "failed"],
    [{ status: "failed-terminal", outcome: "aborted", prState: null }, "aborted"],
    [{ status: "failed-recoverable", outcome: null, prState: null }, "failed"],
    [{ status: "harness-dead", outcome: null, prState: "MERGED" }, "failed"],
    [{ status: "running", outcome: null, prState: "MERGED" }, null],
    [{ status: "needs-input", outcome: null, prState: null }, null],
    [{ status: "waiting", outcome: null, prState: null }, null],
    [{ status: "queued", outcome: null, prState: null }, null],
  ] as const)("%j is %p", (run, ending) => {
    expect(endingOf(run)).toBe(ending);
  });
});

describe("swarmOf", () => {
  test("a live run has its current step's stage and no ending", () => {
    expect(swarm(log(start))).toEqual({ stage: "plan", ending: null });
    expect(swarm(log(start, started("implementation.plan")))).toEqual({ stage: "plan", ending: null });
    expect(swarm(log(start, started("implementation.plan"), finished("implementation.plan"), started("implementation.implement")))).toEqual({ stage: "build", ending: null });
    expect(swarm(log(start, started("local.step")))).toEqual({ stage: "build", ending: null });
  });

  test("merged: success after the last probe said MERGED, and the stage is done", () => {
    const events = log(start, ...probe("MERGED"), started("cleanup_merged"), finished("cleanup_merged"), end("success"));
    expect(swarm(events)).toEqual({ stage: "done", ending: "merged" });
  });

  test("closed: the closed path, whichever outcome its terminal declares", () => {
    for (const outcome of ["aborted", "success"])
      expect(swarm(log(start, ...probe("CLOSED"), started("cleanup_closed"), finished("cleanup_closed"), end(outcome)))).toEqual({ stage: "publish", ending: "closed" });
  });

  test("finished: a success with no pull request is done, though its terminal step logged no start", () => {
    const events = log({ ...start, graph: "write-doc" }, started("doc.review"), finished("doc.review"), end("success"));
    expect(swarm(events)).toEqual({ stage: "done", ending: "finished" });
  });

  test("failed: an outcome of failed, even after the PR merged; the stage stays where it stopped", () => {
    expect(swarm(log(start, started("implementation.implement"), end("failed")))).toEqual({ stage: "build", ending: "failed" });
    expect(swarm(log(start, ...probe("MERGED"), started("cleanup_merged"), end("failed")))).toEqual({ stage: "done", ending: "failed" });
  });

  test("aborted: an operator's abort with no pull request", () => {
    expect(swarm(log(start, started("implementation.plan"), end("aborted")))).toEqual({ stage: "plan", ending: "aborted" });
  });

  test("failed, then running again: the ending is cleared", () => {
    const failedOnce = log(start, started("implementation.implement"), finished("implementation.implement", {}, "failed"));
    expect(deriveStatus(failedOnce).status).toBe("failed-recoverable");
    expect(swarm(failedOnce)).toEqual({ stage: "build", ending: "failed" });
    const again = log(start, started("implementation.implement"), finished("implementation.implement", {}, "failed"), started("implementation.implement", 2));
    expect(deriveStatus(again).status).toBe("running");
    expect(swarm(again)).toEqual({ stage: "build", ending: null });
  });

  test("only the LAST pr.state counts: an earlier MERGED a later probe superseded is not merged", () => {
    const events = log(start, ...probe("MERGED"), ...probe("REVIEW_WAIT", 2), end("success"));
    expect(lastPrState(events)).toBe("REVIEW_WAIT");
    expect(swarm(events).ending).toBe("finished");
  });

  test("deriveSummary carries both", () => {
    const s = deriveSummary("r", log(start, ...probe("MERGED"), end("success")));
    expect(s.stage).toBe("done");
    expect(s.ending).toBe("merged");
    expect(deriveSummary("r", log(start, started("delivery.publish")))).toMatchObject({ stage: "publish", ending: null });
  });
});

describe("landedAt (HOW-161)", () => {
  const ending = (events: LoggedEvent[]) => swarm(events).ending;
  test("a merged run landed when the probe first saw MERGED", () => {
    const events = log(start, ...probe("REVIEW_WAIT"), ...probe("MERGED", 2), started("cleanup_merged"), end("success"));
    expect(landedAt(events, ending(events))).toBe(events[4]!.ts);
  });
  test("re-polled MERGED: the first of the last unbroken stretch wins", () => {
    const events = log(start, ...probe("MERGED"), ...probe("MERGED", 2), ...probe("MERGED", 3), end("success"));
    expect(landedAt(events, ending(events))).toBe(events[2]!.ts);
  });
  test("one probe is its own date; a merged ending with no MERGED write is dated by run-finished", () => {
    const events = log(start, ...probe("MERGED"), end("success"));
    expect(landedAt(events, "merged")).toBe(events[2]!.ts);
    const bare = log(start, end("success"));
    expect(landedAt(bare, "merged")).toBe(bare[1]!.ts);
  });
  test("null unless the ending is merged: an open, a closed and a live run", () => {
    const open = log(start, ...probe("OPEN"), end("success"));
    const closed = log(start, ...probe("CLOSED"), end("aborted"));
    const live = log(start, ...probe("MERGED"));
    for (const events of [open, closed, live]) expect(landedAt(events, ending(events))).toBeNull();
  });
  test("deriveSummary carries it", () => {
    const events = log(start, ...probe("MERGED"), end("success"));
    expect(deriveSummary("r", events).landed_at).toBe(events[2]!.ts);
    expect(deriveSummary("r", log(start, started("delivery.publish"))).landed_at).toBeNull();
  });
});

/** fake deps over in-memory logs, counting every read */
function fakeDeps(logs: Record<string, { mtime: Date | null; events: LoggedEvent[] }>) {
  const calls = { mtimeMs: [] as string[], firstTs: [] as string[], events: [] as string[] };
  const deps: ReplayDeps = {
    mtimeMs: (p) => { calls.mtimeMs.push(p); return logs[p]?.mtime?.getTime() ?? null; },
    firstTs: (p) => { calls.firstTs.push(p); return logs[p]?.events[0]?.ts ?? null; },
    events: (p) => { calls.events.push(p); return logs[p]?.events ?? []; },
  };
  return { deps, calls };
}
const runsOf = (logs: Record<string, unknown>) => Object.keys(logs).map((id) => ({ id, path: id }));

describe("replayFold", () => {
  // plan at 1–3, build from 4, a failed attempt at 5, retried at 6, publish at 8, merged at 12
  const night = log(
    { ...start, name: "the night run", min: 1 },
    { ...started("implementation.plan"), min: 2 },
    { ...finished("implementation.plan"), min: 3 },
    { ...started("implementation.implement"), min: 4 },
    { ...finished("implementation.implement", {}, "failed"), min: 5 },
    { ...started("implementation.implement", 2), min: 6 },
    { ...finished("implementation.implement", {}, "succeeded", 2), min: 7 },
    { ...started("delivery.publish"), min: 8 },
    { ...finished("delivery.publish"), min: 9 },
    { ...started("delivery.probe_pr"), min: 10 },
    { ...finished("delivery.probe_pr", { "pr.state": "MERGED" }), min: 11 },
    { ...end("success"), min: 12 },
  );

  test("the changes inside the window carry their timestamps, and initial is the state before it", () => {
    const logs = { night: { mtime: at(12), events: night } };
    const { deps } = fakeDeps(logs);
    const replay = replayFold(runsOf(logs), { since: at(3.5), until: at(20) }, deps);
    expect(replay.since).toBe(at(3.5).toISOString());
    expect(replay.until).toBe(at(20).toISOString());
    expect(replay.runs).toEqual([{
      id: "night", graph: "implement-ticket", name: "the night run",
      initial: { stage: "plan", status: "running", ending: null },
      changes: [
        { at: at(4).toISOString(), stage: "build", status: "running", ending: null },
        { at: at(5).toISOString(), stage: "build", status: "failed-recoverable", ending: "failed" },
        { at: at(6).toISOString(), stage: "build", status: "running", ending: null },
        { at: at(8).toISOString(), stage: "publish", status: "running", ending: null },
        { at: at(12).toISOString(), stage: "done", status: "done", ending: "merged", landed_at: at(11).toISOString() },
      ],
    }]);
  });

  test("a run that starts inside the window has no initial; changes stop at until", () => {
    const logs = { night: { mtime: at(12), events: night } };
    const replay = replayFold(runsOf(logs), { since: at(0), until: at(4) }, fakeDeps(logs).deps);
    expect(replay.runs[0]!.initial).toBeNull();
    expect(replay.runs[0]!.changes.map((c) => [c.at, c.stage, c.status])).toEqual([
      [at(1).toISOString(), "plan", "running"],
      [at(4).toISOString(), "build", "running"],
    ]);
  });

  test("a run outside the window is not folded: its log is never read", () => {
    const logs = {
      "long-ago": { mtime: at(-60), events: log({ ...start, min: -90 }, { ...end("success"), min: -60 }) },
      "not-yet": { mtime: at(200), events: log({ ...start, min: 100 }, { ...started("implementation.plan"), min: 200 }) },
      gone: { mtime: null, events: [] },
      inside: { mtime: at(12), events: night },
    };
    const { deps, calls } = fakeDeps(logs);
    const replay = replayFold(runsOf(logs), { since: at(0), until: at(30) }, deps);
    expect(replay.runs.map((r) => r.id)).toEqual(["inside"]);
    expect(calls.events).toEqual(["inside"]);
    // the first line is read only for a log the stat let through
    expect(calls.firstTs.sort()).toEqual(["inside", "not-yet"]);
  });

  test("an empty window returns an empty result", () => {
    expect(replayFold([], { since: at(0), until: at(30) }, fakeDeps({}).deps).runs).toEqual([]);
    const logs = { "long-ago": { mtime: at(-60), events: log({ ...start, min: -90 }) } };
    const { deps, calls } = fakeDeps(logs);
    expect(replayFold(runsOf(logs), { since: at(0), until: at(30) }, deps)).toEqual({ since: at(0).toISOString(), until: at(30).toISOString(), runs: [] });
    expect(calls.events).toEqual([]);
  });

  test("a run touched after since whose first event is still to come within the window is left out", () => {
    // modified after `since`, started before `until`, yet nothing of it is at or before until
    const logs = { odd: { mtime: at(50), events: [] as LoggedEvent[] } };
    const deps: ReplayDeps = { mtimeMs: () => at(50).getTime(), firstTs: () => at(10).toISOString(), events: () => [] };
    expect(replayFold(runsOf(logs), { since: at(0), until: at(30) }, deps).runs).toEqual([]);
  });
});

describe("parseReplayWindow", () => {
  const now = at(999);
  const q = (s: string) => parseReplayWindow(new URLSearchParams(s), now);

  test("until defaults to now", () => {
    expect(q("since=2026-12-14T00:00:00Z")).toEqual({ since: at(0), until: now });
  });
  test("an explicit until is used", () => {
    expect(q("since=2026-12-14T00:00:00Z&until=2026-12-14T01:00:00Z")).toEqual({ since: at(0), until: at(60) });
  });
  test("a missing or bad since, a bad until, and until before since are errors", () => {
    for (const bad of ["", "since=", "since=nope", "since=2026-12-14T00:00:00Z&until=nope", "since=2026-12-14T01:00:00Z&until=2026-12-14T00:00:00Z"])
      expect(q(bad)).toHaveProperty("error");
  });
});
