/**
 * HOW-148: the swarm engine is a function, so the picture is tested as one. The three the
 * ticket names (the attention transition, the cluster, reduced motion) and the endings, plus
 * the replay source that feeds it.
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { RunStatus } from "../../derive";
import type { Ending, Stage } from "../../swarm";
import type { Replay } from "../../swarm";
import { ATTENTION, DEFAULT_DIALS as D, advance, frame, landedStrength, parseDials, type EngineState, type SwarmRun } from "./engine";
import { replayClock, replayDone, runsAt } from "./replay";

/** the wall time engine time 0 stands for (HOW-161); a merge with no `landed_at` landed then */
const WALL0 = Date.parse("2026-12-24T12:00:00Z");
const MOTION = { reducedMotion: false, wallNow: WALL0 };
const STILL = { reducedMotion: true, wallNow: WALL0 };
const run = (id: string, status: RunStatus = "running", stage: Stage = "build", ending: Ending | null = null): SwarmRun => ({ id, status, stage, ending });
const dot = (state: EngineState, now: number, id: string, opts = MOTION) => {
  const d = frame(state, now, D, opts).dots.find((x) => x.id === id);
  if (!d) throw new Error(`no dot ${id}`);
  return d;
};

describe("dials", () => {
  test("swarm.json is the defaults, and holds the ticket's numbers", () => {
    const file = JSON.parse(readFileSync(join(import.meta.dir, "..", "..", "public", "motion", "swarm.json"), "utf8"));
    expect(parseDials(file)).toEqual(D);
    expect(D).toMatchObject({ maxDots: 8, attentionScale: 1.4, attentionMs: 320, breathPeriodMs: 2400, dimAlpha: 0.6, dimSpeed: 0.4, burstMs: 600, laneSpringMs: 900, replaySpeed: 600 });
    expect(D).toMatchObject({ landedHours: 12, landedFaint: 0.25, landedDots: 6, landedScale: 0.7 });
  });
  test("the dials file holds numbers only: a colour is a token's, never a dial", () => {
    for (const v of Object.values(D)) expect(typeof v).toBe("number");
  });
  test("parseDials falls back per key and never throws", () => {
    expect(parseDials(null)).toEqual(D);
    expect(parseDials("x")).toEqual(D);
    expect(parseDials({ maxDots: 3, dimAlpha: "no", burstMs: -1, extra: 9 })).toEqual({ ...D, maxDots: 3 });
  });
});

describe("the attention transition", () => {
  const before = [run("a"), run("b"), run("c")];
  const during = [run("a"), run("b", "needs-input"), run("c")];
  const s0 = advance(null, before, 0, D, MOTION);
  const s1 = advance(s0, during, 1000, D, MOTION);

  test("before: every lane drifts at full speed, undimmed", () => {
    const f = frame(s0, 500, D, MOTION);
    expect(f.dimmed).toBe(false);
    for (const d of f.dots) expect(d).toMatchObject({ alpha: 1, speed: 1, scale: 1, colour: "--status-running", breathing: false });
  });

  test("halfway, every value is between where it was and where it is going", () => {
    const at = 1000 + D.attentionMs / 2;
    const b = dot(s1, at, "b");
    expect(b.scale).toBeGreaterThan(1);
    expect(b.scale).toBeLessThan(D.attentionScale);
    expect(b.speed).toBeGreaterThan(0);
    expect(b.speed).toBeLessThan(1);
    const a = dot(s1, at, "a");
    expect(a.alpha).toBeGreaterThan(D.dimAlpha);
    expect(a.alpha).toBeLessThan(1);
    expect(a.speed).toBeGreaterThan(D.dimSpeed);
    expect(a.speed).toBeLessThan(1);
  });

  test("after 320ms: the asking head is stopped, 1.4x, --attention and breathing; the others are at 60% and 40%", () => {
    const at = 1000 + D.attentionMs;
    const f = frame(s1, at, D, MOTION);
    expect(f.dimmed).toBe(true);
    const b = dot(s1, at, "b");
    expect(b.speed).toBe(0);
    expect(b.scale).toBeCloseTo(1.4, 5);
    expect(b.colour).toBe(ATTENTION);
    expect(b.colourMix).toBe(1);
    expect(b.alpha).toBe(1);
    expect(b.breathing).toBe(true);
    for (const id of ["a", "c"]) {
      const d = dot(s1, at, id);
      expect(d.alpha).toBeCloseTo(0.6, 5);
      expect(d.speed).toBeCloseTo(0.4, 5);
      expect(d.colour).toBe("--status-running");
      expect(d.breathing).toBe(false);
    }
  });

  test("the breath has a 2.4s period", () => {
    const quarter = dot(s1, 1000 + D.breathPeriodMs / 4, "b").breath;
    expect(quarter).toBeCloseTo(1, 5);
    expect(dot(s1, 1000 + D.breathPeriodMs, "b").breath).toBeCloseTo(0, 5);
    expect(dot(s1, 1000 + (3 * D.breathPeriodMs) / 4, "b").breath).toBeCloseTo(-1, 5);
  });

  test("answered: the dot cools back and the others undim, over the same 320ms", () => {
    const s2 = advance(s1, before, 5000, D, MOTION);
    const mid = dot(s2, 5000 + D.attentionMs / 2, "a");
    expect(mid.alpha).toBeGreaterThan(D.dimAlpha);
    expect(mid.alpha).toBeLessThan(1);
    const at = 5000 + D.attentionMs;
    expect(frame(s2, at, D, MOTION).dimmed).toBe(false);
    for (const id of ["a", "b", "c"]) {
      expect(dot(s2, at, id)).toMatchObject({ alpha: 1, speed: 1, scale: 1, colour: "--status-running", breathing: false, breath: 0 });
    }
  });

  test("a stopped lane's particles do not move; a drifting lane's do, and trail", () => {
    const at = 1000 + D.attentionMs;
    const stopped = [dot(s1, at, "b").particles, dot(s1, at + 4000, "b").particles];
    expect(stopped[0]).toEqual(stopped[1]!);
    for (const p of stopped[0]!) expect(p.tail).toBe(p.x);
    const drifting = [dot(s1, at, "a").particles, dot(s1, at + 400, "a").particles];
    expect(drifting[0]).not.toEqual(drifting[1]!);
    expect(drifting[0]!.some((p) => p.tail < p.x)).toBe(true);
  });

  test("a frame is a function of (state, now)", () => {
    expect(frame(s1, 1100, D, MOTION)).toEqual(frame(s1, 1100, D, MOTION));
    const again = advance(advance(null, before, 0, D, MOTION), during, 1000, D, MOTION);
    expect(frame(again, 1234, D, MOTION)).toEqual(frame(s1, 1234, D, MOTION));
  });

  test("advance does not change the state it was given", () => {
    const copy = JSON.stringify(s0);
    advance(s0, during, 1000, D, MOTION);
    expect(JSON.stringify(s0)).toBe(copy);
  });
});

describe("the cluster", () => {
  const twenty = (asks: string[]): SwarmRun[] =>
    Array.from({ length: 20 }, (_, i) => run(`r${i}`, asks.includes(`r${i}`) ? "needs-input" : (["running", "queued", "waiting"] as const)[i % 3]!, (["plan", "build", "review"] as const)[i % 3]!));

  test("20 runs and 2 asks: one cluster of 18, and 2 separate amber dots", () => {
    const s = advance(null, twenty(["r4", "r11"]), 0, D, MOTION);
    const f = frame(s, D.attentionMs, D, MOTION);
    expect(f.dots).toHaveLength(3);
    const clusters = f.dots.filter((d) => d.kind === "cluster");
    expect(clusters).toHaveLength(1);
    expect(clusters[0]!.count).toBe(18);
    expect(clusters[0]!.colour).not.toBe(ATTENTION);
    const amber = f.dots.filter((d) => d.colour === ATTENTION);
    expect(amber.map((d) => d.id).sort()).toEqual(["r11", "r4"]);
    for (const d of amber) expect(d).toMatchObject({ kind: "run", count: 1, speed: 0, breathing: true });
    expect(new Set(f.dots.map((d) => d.y)).size).toBe(3);
  });

  test("at or under maxDots nothing is merged", () => {
    const s = advance(null, twenty([]).slice(0, D.maxDots), 0, D, MOTION);
    const f = frame(s, 0, D, MOTION);
    expect(f.dots).toHaveLength(D.maxDots);
    expect(f.dots.every((d) => d.kind === "run")).toBe(true);
  });

  test("a failed run is not merged either, and a member that starts asking leaves the cluster", () => {
    const runs = [...twenty([]).slice(0, 9), run("bad", "failed-recoverable", "build", "failed")];
    const s0 = advance(null, runs, 0, D, MOTION);
    expect(frame(s0, 0, D, MOTION).dots.map((d) => [d.id, d.count])).toEqual([["~cluster", 9], ["bad", 1]]);
    const s1 = advance(s0, runs.map((r) => (r.id === "r2" ? run("r2", "needs-input") : r)), 1000, D, MOTION);
    const f = frame(s1, 1000 + D.fadeMs, D, MOTION);
    expect(f.dots.find((d) => d.kind === "cluster")!.count).toBe(8);
    expect(f.dots.find((d) => d.id === "r2")).toMatchObject({ colour: ATTENTION, kind: "run" });
  });
});

describe("endings", () => {
  const live = [run("a"), run("m", "running", "publish"), run("z")];
  const s0 = advance(null, live, 0, D, MOTION);
  const end = (status: RunStatus, stage: Stage, ending: Ending) => advance(s0, [run("a"), run("m", status, stage, ending), run("z")], 1000, D, MOTION);

  test("merged runs into done and bursts for 600ms, then stays as a still landed dot (HOW-161)", () => {
    const s = end("done", "done", "merged");
    expect(frame(s, 1000 + D.laneSpringMs - 1, D, MOTION).bursts).toHaveLength(0);
    expect(dot(s, 1000 + D.laneSpringMs, "m").x).toBeCloseTo(0.9, 5);
    const mid = frame(s, 1000 + D.laneSpringMs + D.burstMs / 2, D, MOTION);
    expect(mid.bursts).toHaveLength(1);
    expect(mid.bursts[0]).toMatchObject({ id: "m", progress: 0.5 });
    const after = frame(s, 1000 + D.laneSpringMs + D.burstMs, D, MOTION);
    expect(after.bursts).toHaveLength(0);
    expect(after.dots.map((d) => d.id)).toEqual(["a", "m", "z"]);
    const m = dot(s, 10_000, "m");
    expect(m).toMatchObject({ kind: "landed", speed: 0, particles: [], breathing: false, breath: 0, scale: D.landedScale, colour: "--status-done" });
    expect(m.x).toBeCloseTo(0.9, 5);
    expect(frame(s, 10_000, D, MOTION).landed).toBe(1);
    // the live lanes close up around it, and its row never changes as runs come and go
    expect(frame(s, 1000 + D.laneSpringMs, D, MOTION).dots.filter((d) => d.kind !== "landed").map((d) => [d.id, d.y])).toEqual([["a", 0.25], ["z", 0.75]]);
    const s2 = advance(s, [run("a"), run("m", "done", "done", "merged"), run("z"), run("n")], 20_000, D, MOTION);
    const s3 = advance(s2, [run("m", "done", "done", "merged"), run("n")], 30_000, D, MOTION);
    for (const [st, t] of [[s, 10_000], [s2, 20_000], [s2, 25_000], [s3, 30_000], [s3, 40_000]] as const) expect(dot(st, t, "m").y).toBeCloseTo(0.5 / D.landedDots, 9);
  });

  test("finished settles in done with no burst, then leaves", () => {
    const s = end("done", "done", "finished");
    for (const t of [0, 200, 400, 800, 1200, 1500]) expect(frame(s, 1000 + t, D, MOTION).bursts).toHaveLength(0);
    expect(dot(s, 1000 + D.laneSpringMs + D.settleMs, "m")).toMatchObject({ alpha: 1 });
    expect(frame(s, 1000 + D.laneSpringMs + D.settleMs + D.fadeMs, D, MOTION).dots.map((d) => d.id)).toEqual(["a", "z"]);
  });

  test("closed and aborted fade where they are", () => {
    for (const ending of ["closed", "aborted"] as const) {
      const s = end("done", "publish", ending);
      const mid = dot(s, 1000 + D.fadeMs / 2, "m");
      expect(mid.alpha).toBeCloseTo(0.5, 5);
      expect(mid.x).toBeCloseTo(0.7, 5);
      expect(frame(s, 1000 + D.fadeMs / 2, D, MOTION).bursts).toHaveLength(0);
      expect(frame(s, 1000 + D.fadeMs, D, MOTION).dots.map((d) => d.id)).toEqual(["a", "z"]);
    }
  });

  test("failed stops where it is in its status colour, and stays", () => {
    for (const status of ["failed-recoverable", "harness-dead", "failed-terminal"] as const) {
      const s = end(status, "publish", "failed");
      for (const t of [1000 + D.attentionMs, 60_000, 3_600_000]) {
        expect(dot(s, t, "m")).toMatchObject({ speed: 0, colour: `--status-${status}`, alpha: 1, x: 0.7, breathing: false });
      }
    }
  });

  test("a failed run that comes back rejoins with the lane glide", () => {
    const failed = end("failed-recoverable", "publish", "failed");
    const back = advance(failed, live, 9000, D, MOTION);
    const mid = dot(back, 9000 + D.laneSpringMs / 2, "m");
    expect(mid.speed).toBeGreaterThan(0);
    expect(mid.speed).toBeLessThan(1);
    expect(dot(back, 9000 + D.laneSpringMs, "m")).toMatchObject({ speed: 1, colour: "--status-running", colourMix: 1 });
  });

  test("a run that had already ended when we first looked gets no lane; a failed one does, and so does one that merged today", () => {
    const old = { ...run("old", "done", "done", "merged"), landed_at: new Date(WALL0 - 13 * 3_600_000).toISOString() };
    const s = advance(null, [old, run("gone", "done", "publish", "aborted"), run("bad", "failed-terminal", "build", "failed"), run("a")], 0, D, MOTION);
    const f = frame(s, 0, D, MOTION);
    expect(f.dots.map((d) => d.id)).toEqual(["bad", "a"]);
    expect(f.bursts).toHaveLength(0);
  });

  test("a new run fades in; a run that vanishes from the list fades out", () => {
    const s1 = advance(s0, [...live, run("new")], 1000, D, MOTION);
    expect(dot(s1, 1000 + D.fadeMs / 2, "new").alpha).toBeCloseTo(0.5, 5);
    expect(dot(s1, 1000 + D.fadeMs, "new").alpha).toBe(1);
    const s2 = advance(s0, [run("a"), run("z")], 1000, D, MOTION);
    expect(dot(s2, 1000 + D.fadeMs / 2, "m").alpha).toBeCloseTo(0.5, 5);
    expect(frame(s2, 1000 + D.fadeMs, D, MOTION).dots.map((d) => d.id)).toEqual(["a", "z"]);
  });

  test("a stage change moves the head to the next column", () => {
    const s1 = advance(s0, [run("a", "running", "review"), live[1]!, live[2]!], 1000, D, MOTION);
    expect(dot(s1, 1000, "a").x).toBeCloseTo(0.3, 5);
    expect(dot(s1, 1000 + D.laneSpringMs, "a").x).toBeCloseTo(0.5, 5);
    expect(frame(s1, 0, D, MOTION).columns.map((c) => c.stage)).toEqual(["plan", "build", "review", "publish", "done"]);
  });
});

describe("reduced motion", () => {
  const before = [run("a"), run("b"), run("m", "running", "publish")];
  const s0 = advance(null, before, 0, D, STILL);

  test("no drift and no trails, ever", () => {
    for (const t of [0, 500, 10_000]) {
      const f = frame(s0, t, D, STILL);
      for (const d of f.dots) {
        expect(d.speed).toBe(0);
        expect(d.particles).toEqual([]);
      }
      expect(f.moving).toBe(false);
    }
    expect(frame(s0, 0, D, STILL)).toEqual(frame(s0, 10_000, D, STILL));
  });

  test("an ask is a fade: the dot dips through transparent and is amber and 1.4x after, with no breath", () => {
    const s1 = advance(s0, [run("a"), run("b", "needs-input"), run("m", "running", "publish")], 1000, D, STILL);
    const early = dot(s1, 1000 + D.attentionMs * 0.25, "b", STILL);
    expect(early).toMatchObject({ scale: 1, colour: "--status-running" });
    expect(early.alpha).toBeCloseTo(0.5, 5);
    const late = dot(s1, 1000 + D.attentionMs * 0.75, "b", STILL);
    expect(late).toMatchObject({ scale: D.attentionScale, colour: ATTENTION });
    expect(late.alpha).toBeCloseTo(0.5, 5);
    const done = dot(s1, 1000 + D.attentionMs, "b", STILL);
    expect(done).toMatchObject({ scale: D.attentionScale, colour: ATTENTION, alpha: 1, speed: 0, breathing: false, breath: 0 });
    expect(dot(s1, 1000 + D.attentionMs, "a", STILL).alpha).toBeCloseTo(D.dimAlpha, 5);
    expect(frame(s1, 1000 + D.attentionMs / 2, D, STILL).moving).toBe(true);
    expect(frame(s1, 1000 + D.attentionMs, D, STILL).moving).toBe(false);
  });

  test("a merged run dips into done with no burst, then stays still (HOW-161)", () => {
    const s1 = advance(s0, [run("a"), run("b"), run("m", "done", "done", "merged")], 1000, D, STILL);
    for (const t of [0, 100, 200, 300, 399, D.laneSpringMs, 60_000]) expect(frame(s1, 1000 + t, D, STILL).bursts).toHaveLength(0);
    const quarter = dot(s1, 1000 + D.laneSpringMs / 4, "m", STILL);
    expect(quarter.alpha).toBeGreaterThan(0);
    expect(quarter.alpha).toBeLessThan(1);
    expect(quarter.x).toBeCloseTo(0.7, 5); // the old place until the midpoint
    expect(dot(s1, 1000 + (3 * D.laneSpringMs) / 4, "m", STILL)).toMatchObject({ kind: "landed", x: 0.9 });
    const settled = frame(s1, 1000 + D.laneSpringMs, D, STILL);
    expect(settled.moving).toBe(false);
    expect(settled.dots.map((d) => d.id)).toEqual(["a", "b", "m"]);
    // a minute on, nothing has moved: only its age has dimmed it, a little
    const { alpha: a0, ...then } = settled.dots.find((d) => d.id === "m")!;
    const { alpha: a1, ...now } = frame(s1, 61_000, D, STILL).dots.find((d) => d.id === "m")!;
    expect(now).toEqual(then);
    expect(a1).toBeLessThan(a0);
  });

  test("a run already merged on the first fold is there and still", () => {
    const s = advance(null, [run("a"), { ...run("m", "done", "done", "merged"), landed_at: new Date(WALL0 - 3_600_000).toISOString() }], 0, D, STILL);
    const f = frame(s, 0, D, STILL);
    expect(f.moving).toBe(false);
    expect(f.dots.find((d) => d.id === "m")).toMatchObject({ kind: "landed", speed: 0, particles: [] });
  });
});

describe("the replay source", () => {
  const replay: Replay = {
    since: "2026-12-14T00:00:00.000Z",
    until: "2026-12-14T10:00:00.000Z",
    runs: [
      { id: "a", graph: "g", name: null, initial: { stage: "build", status: "running", ending: null }, changes: [
        { at: "2026-12-14T01:00:00.000Z", stage: "review", status: "needs-input", ending: null },
        { at: "2026-12-14T02:00:00.000Z", stage: "done", status: "done", ending: "merged", landed_at: "2026-12-14T01:58:00.000Z" },
      ] },
      { id: "b", graph: "g", name: "late", initial: null, changes: [{ at: "2026-12-14T03:00:00.000Z", stage: "plan", status: "running", ending: null }] },
    ],
  };
  const at = (iso: string) => runsAt(replay, Date.parse(iso));

  test("runsAt is the initial state, then the last change at or before t", () => {
    expect(at("2026-12-14T00:30:00Z")).toEqual([run("a")]);
    expect(at("2026-12-14T01:00:00Z")).toEqual([run("a", "needs-input", "review")]);
    const merged = { ...run("a", "done", "done", "merged"), landed_at: "2026-12-14T01:58:00.000Z" };
    expect(at("2026-12-14T02:30:00Z")).toEqual([merged]);
    expect(at("2026-12-14T03:00:00Z")).toEqual([merged, run("b", "running", "plan")]);
    expect(Object.keys(at("2026-12-14T00:30:00Z")[0]!)).not.toContain("landed_at");
  });

  test("the clock runs at the dial's speed and holds at until", () => {
    const since = Date.parse(replay.since);
    expect(replayClock(replay, 0, 600)).toBe(since);
    expect(replayClock(replay, 1000, 600)).toBe(since + 600_000);
    expect(replayClock(replay, 10 * 3600_000, 600)).toBe(Date.parse(replay.until));
    expect(replayDone(replay, 59_999, 600)).toBe(false);
    expect(replayDone(replay, 60_000, 600)).toBe(true);
  });

  test("fed to the engine, a replayed ask dims the field and a replayed merge bursts", () => {
    // the wall clock is the replayed moment, as the panel passes it
    const wall = (iso: string) => ({ ...MOTION, wallNow: Date.parse(iso) });
    let s = advance(null, at("2026-12-14T00:30:00Z"), 0, D, wall("2026-12-14T00:30:00Z"));
    s = advance(s, at("2026-12-14T01:00:00Z"), 1000, D, wall("2026-12-14T01:00:00Z"));
    expect(frame(s, 1000 + D.attentionMs, D, MOTION).dimmed).toBe(true);
    s = advance(s, at("2026-12-14T02:00:00Z"), 2000, D, wall("2026-12-14T02:00:00Z"));
    expect(frame(s, 2000 + D.laneSpringMs + 10, D, MOTION).bursts).toHaveLength(1);
  });
});

describe("a lane glides: a move interrupted by the next change keeps its speed", () => {
  test("no jump in place, no restart from rest, and it still arrives on time", () => {
    const s0 = advance(null, [run("a", "running", "plan")], 0, D, MOTION);
    const s1 = advance(s0, [run("a", "running", "build")], 1000, D, MOTION);
    const mid = 1000 + D.laneSpringMs / 2;
    const s2 = advance(s1, [run("a", "running", "review")], mid, D, MOTION);
    // the same place at the instant of the new target
    expect(dot(s2, mid, "a").x).toBeCloseTo(dot(s1, mid, "a").x, 6);
    // and the same speed: 4ms on, the old move and the new one have gone the same distance
    const step = (s: EngineState) => dot(s, mid + 4, "a").x - dot(s, mid, "a").x;
    expect(step(s2)).toBeGreaterThan(0);
    expect(step(s2)).toBeCloseTo(step(s1), 3);
    expect(dot(s2, mid + D.laneSpringMs, "a").x).toBeCloseTo(0.5, 5);
  });
});

describe("HOW-161: the done lane keeps the runs that landed today", () => {
  // the wall time `now = 0` stands for; the merge time comes from the run summary
  const WALL = Date.parse("2026-12-24T12:00:00Z");
  const hoursAgo = (h: number) => new Date(WALL - h * 3_600_000).toISOString();
  const opts = { ...MOTION, wallNow: WALL } as unknown as typeof MOTION;
  const landed = (id: string, h: number) => ({ ...run(id, "done", "done", "merged"), landed_at: hoursAgo(h) }) as SwarmRun;

  test("a run that merged an hour ago, already merged on the first fold, is a still dot in done with no burst", () => {
    const s = advance(null, [landed("m", 1), run("a")], 0, D, opts);
    for (const t of [0, D.laneSpringMs, D.laneSpringMs + D.burstMs, 60_000]) {
      const f = frame(s, t, D, opts);
      expect(f.bursts).toHaveLength(0);
      const m = f.dots.find((d) => d.id === "m");
      expect(m).toBeDefined();
      expect(m).toMatchObject({ speed: 0, particles: [], breathing: false });
      expect(m!.x).toBeCloseTo(0.9, 5);
    }
  });

  test("a live merge glides into done and bursts, then stays instead of vanishing", () => {
    const s0 = advance(null, [run("a"), run("m", "running", "publish")], 0, D, opts);
    const s1 = advance(s0, [run("a"), landed("m", 0)], 1000, D, opts);
    expect(frame(s1, 1000 + D.laneSpringMs + D.burstMs / 2, D, opts).bursts).toHaveLength(1);
    const later = frame(s1, 10_000, D, opts);
    expect(later.bursts).toHaveLength(0);
    expect(later.dots.map((d) => d.id)).toContain("m");
  });

  test("a run that merged more than 12 hours ago is gone", () => {
    const s = advance(null, [landed("old", 13), run("a")], 0, D, opts);
    expect(frame(s, 0, D, opts).dots.map((d) => d.id)).toEqual(["a"]);
  });
});

describe("HOW-161: a landed dot's age, cap and count", () => {
  const H = 3_600_000;
  const landedRun = (id: string, hoursAgo: number): SwarmRun => ({ ...run(id, "done", "done", "merged"), landed_at: new Date(WALL0 - hoursAgo * H).toISOString() });

  test("strength is a pure function of age: full, a straight line to the floor, then gone", () => {
    expect(landedStrength(0, D)).toBe(1);
    expect(landedStrength(-5000, D)).toBe(1);
    expect(landedStrength(6 * H, D)).toBeCloseTo((1 + D.landedFaint) / 2, 9);
    expect(landedStrength(12 * H - 1, D)).toBeCloseTo(D.landedFaint, 6);
    expect(landedStrength(12 * H, D)).toBeNull();
    expect(landedStrength(13 * H, D)).toBeNull();
    expect(landedStrength(3 * H, D)).toBe(landedStrength(3 * H, D));
  });

  test("a frame's alpha is the strength, times the attention dim", () => {
    const s = advance(null, [landedRun("m", 6), run("a")], 0, D, MOTION);
    expect(dot(s, 0, "m").alpha).toBeCloseTo(landedStrength(6 * H, D)!, 9);
    const asked = advance(null, [landedRun("m", 6), run("a", "needs-input")], 0, D, MOTION);
    expect(dot(asked, 0, "m").alpha).toBeCloseTo(landedStrength(6 * H, D)! * D.dimAlpha, 9);
  });

  test("a dot that ages past the window leaves the frame, and the next fold drops it", () => {
    const s = advance(null, [landedRun("m", 11), run("a")], 0, D, MOTION);
    expect(frame(s, H - 1000, D, MOTION).dots.map((d) => d.id)).toContain("m");
    expect(frame(s, H - 1000, D, MOTION).landed).toBe(1);
    const f = frame(s, H, D, MOTION);
    expect(f.dots.map((d) => d.id)).toEqual(["a"]);
    expect(f.landed).toBe(0);
    const later = advance(s, [landedRun("m", 11), run("a")], H, D, { ...MOTION, wallNow: WALL0 + H });
    expect(later.lanes.map((l) => l.id)).toEqual(["a"]);
  });

  test("above landedDots, done draws the newest and the count carries the rest", () => {
    const ten = Array.from({ length: 10 }, (_, i) => landedRun(`m${i}`, i + 0.5));
    const s = advance(null, [...ten, run("a")], 0, D, MOTION);
    const f = frame(s, 0, D, MOTION);
    const landed = f.dots.filter((d) => d.kind === "landed");
    expect(landed.map((d) => d.id).sort()).toEqual(["m0", "m1", "m2", "m3", "m4", "m5"]);
    expect(new Set(landed.map((d) => d.y)).size).toBe(D.landedDots);
    expect(f.landed).toBe(10);
    // a new landing takes the row the oldest drawn dot gives up; the others keep theirs
    const before = new Map(landed.map((d) => [d.id, d.y]));
    const s1 = advance(s, [...ten, landedRun("a", 0)], 1000, D, MOTION);
    const f1 = frame(s1, 1000 + D.laneSpringMs + D.burstMs, D, MOTION);
    const after = new Map(f1.dots.filter((d) => d.kind === "landed").map((d) => [d.id, d.y]));
    expect([...after.keys()].sort()).toEqual(["a", "m0", "m1", "m2", "m3", "m4"]);
    for (const id of ["m0", "m1", "m2", "m3", "m4"]) expect(after.get(id)).toBe(before.get(id)!);
    expect(after.get("a")).toBe(before.get("m5")!);
    expect(f1.landed).toBe(11);
  });

  test("landed dots never count toward maxDots", () => {
    const live = Array.from({ length: D.maxDots }, (_, i) => run(`r${i}`));
    const s = advance(null, [...Array.from({ length: 10 }, (_, i) => landedRun(`m${i}`, 1)), ...live], 0, D, MOTION);
    const f = frame(s, 0, D, MOTION);
    expect(f.dots.some((d) => d.kind === "cluster")).toBe(false);
    expect(f.dots.filter((d) => d.kind === "run")).toHaveLength(D.maxDots);
  });

  test("a merge with no landed_at landed when it was seen; a run that stops being merged is an ordinary lane again", () => {
    const s0 = advance(null, [run("m", "done", "done", "merged")], 0, D, MOTION);
    expect(dot(s0, 0, "m").kind).toBe("landed");
    const s1 = advance(s0, [run("m", "running", "publish")], 1000, D, MOTION);
    expect(dot(s1, 1000 + D.laneSpringMs, "m")).toMatchObject({ kind: "run", speed: 1 });
    expect(frame(s1, 1000 + D.laneSpringMs, D, MOTION).landed).toBe(0);
  });

  test("a landed dot whose run leaves the input fades out", () => {
    const s0 = advance(null, [landedRun("m", 1), run("a")], 0, D, MOTION);
    const s1 = advance(s0, [run("a")], 1000, D, MOTION);
    expect(dot(s1, 1000 + D.fadeMs / 2, "m").alpha).toBeCloseTo(landedStrength(H, D)! * 0.5, 2);
    expect(frame(s1, 1000 + D.fadeMs, D, MOTION).dots.map((d) => d.id)).toEqual(["a"]);
  });
});
