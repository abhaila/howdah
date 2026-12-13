/**
 * HOW-89 — a step's `node-finished` and the `edge-taken` (or park) that follows it are ONE
 * transition: written in one append, and, for a log cut between the two (one written before
 * this change, or a crash), resume routes on from the finished visit instead of running the
 * step again as a new visit.
 */
import { describe, expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { defineGraph } from "../core/graph";
import { Engine, type AttemptResult, type Executor } from "./run";
import { replayState } from "./replay";
import { readLog } from "../log/write";
import type { LoggedEvent } from "../log/events";

type C = { goal: string; built: string; verdict: string; shipped: string };
const ok = (writes: Record<string, unknown> = {}): AttemptResult => ({ status: "succeeded", writes });

/** build → publish → (verdict routes) → ship → done; publish is the step that must not run twice */
function graph(opts: { exhaustive?: boolean } = {}) {
  return defineGraph<C>({
    name: "atomic",
    entry: "build",
    inputs: ["goal"],
    nodes: {
      build: { kind: "command", run: "build", reads: ["goal"], writes: { built: { scope: "sticky" } } },
      publish: { kind: "command", run: "publish", reads: ["built"], writes: { verdict: { scope: "sticky" } } },
      ship: { kind: "command", run: "ship", reads: ["verdict"], writes: { shipped: { scope: "sticky" } } },
      done: { kind: "terminal", outcome: "success" },
      failed: { kind: "terminal", outcome: "failed" },
    },
    edges: [
      { from: "build", to: "publish" },
      { from: "publish", to: "ship", condition: { reads: ["verdict"], test: (v) => v.verdict === "pass", label: "pass" }, weight: 1 },
      ...(opts.exhaustive ? [] : [{ from: "publish" as const, to: "failed" as const }]),
      { from: "ship", to: "done" },
    ],
  });
}

function engineFor(dir: string, command: Executor, g = graph()): Engine {
  return new Engine(g, { dir, promptsDir: mkdtempSync(join(tmpdir(), "howdah-atomic-p-")), executors: { command } });
}

const recording = (ran: string[], verdict = "pass"): Executor => async ({ nodeId, visit }) => {
  ran.push(`${nodeId}#${visit}`);
  if (nodeId === "build") return ok({ built: "yes" });
  if (nodeId === "publish") return ok({ verdict });
  return ok({ shipped: "yes" });
};

function crashLog(dir: string, keep: (e: LoggedEvent, i: number) => boolean): void {
  const kept = readLog(join(dir, "run.jsonl")).filter(keep).map((e, i) => ({ ...e, seq: i + 1 }));
  writeFileSync(join(dir, "run.jsonl"), kept.map((e) => JSON.stringify(e)).join("\n") + "\n");
}

/** keep everything up to AND INCLUDING `node`'s node-finished; drop its edge and all after */
function cutAfterFinish(dir: string, node: string): void {
  const events = readLog(join(dir, "run.jsonl"));
  const at = events.findIndex((e) => e.type === "node-finished" && e.node === node);
  crashLog(dir, (_e, i) => i <= at);
}

describe("HOW-89: node-finished and its follow-up are one write", () => {
  test("a succeeded finish is stamped right before its edge-taken, same write", async () => {
    const dir = mkdtempSync(join(tmpdir(), "howdah-atomic-"));
    expect(await engineFor(dir, recording([])).start({ goal: "g" })).toEqual({ state: "finished", outcome: "success" });
    const events = readLog(join(dir, "run.jsonl"));
    for (const node of ["build", "publish", "ship"]) {
      const i = events.findIndex((e) => e.type === "node-finished" && e.node === node);
      const next = events[i + 1]!;
      expect(next).toMatchObject({ type: "edge-taken", from: node });
      expect(next.seq).toBe(events[i]!.seq + 1);
      expect(next.ts).toBe(events[i]!.ts);
    }
  });

  test("a no-edge park is written with the finish it follows", async () => {
    const dir = mkdtempSync(join(tmpdir(), "howdah-atomic-"));
    const res = await engineFor(dir, recording([], "reject"), graph({ exhaustive: true })).start({ goal: "g" });
    expect(res).toMatchObject({ state: "parked", node: "publish", code: "no-edge" });
    const events = readLog(join(dir, "run.jsonl"));
    const i = events.findIndex((e) => e.type === "node-finished" && e.node === "publish");
    expect(events[i + 1]).toMatchObject({ type: "attention-raised", node: "publish", code: "no-edge", seq: events[i]!.seq + 1, ts: events[i]!.ts });
    // and replay keeps today's meaning: the park decides resume, not the finish
    expect(replayState(events).position).toEqual({ node: "publish", midFlight: false });
  });
});

/** every write the engine makes, as the list of event types in that one write */
function spyWrites(engine: Engine): string[][] {
  const writes: string[][] = [];
  const log = engine.log;
  const append = log.append.bind(log);
  const appendAll = log.appendAll.bind(log);
  log.append = (e) => { writes.push([e.type]); return append(e); };
  log.appendAll = (es) => { writes.push(es.map((e) => e.type)); return appendAll(es); };
  return writes;
}

describe("HOW-89: no write ends on a succeeded node-finished", () => {
  test("every succeeded finish shares its write with the edge-taken or the park", async () => {
    for (const [verdict, exhaustive] of [["pass", false], ["reject", true]] as const) {
      const dir = mkdtempSync(join(tmpdir(), "howdah-atomic-"));
      const engine = engineFor(dir, recording([], verdict), graph({ exhaustive }));
      const writes = spyWrites(engine);
      await engine.start({ goal: "g" });
      const withFinish = writes.filter((w) => w.includes("node-finished"));
      expect(withFinish.length).toBeGreaterThan(0);
      for (const w of withFinish) expect(w.length === 2 && (w[1] === "edge-taken" || w[1] === "attention-raised")).toBe(true);
    }
  });
});

describe("HOW-89: a log cut between node-finished and edge-taken", () => {
  test("replay names the finished visit; resume routes on and never re-runs the step", async () => {
    const dir = mkdtempSync(join(tmpdir(), "howdah-atomic-"));
    await engineFor(dir, recording([])).start({ goal: "g" });
    cutAfterFinish(dir, "publish");
    expect(replayState(readLog(join(dir, "run.jsonl"))).position).toEqual({ node: "publish", midFlight: false, finishedVisit: 1 });

    const ran: string[] = [];
    expect(await engineFor(dir, recording(ran)).resume()).toEqual({ state: "finished", outcome: "success" });
    expect(ran).toEqual(["ship#1"]);
    const events = readLog(join(dir, "run.jsonl"));
    expect(events.filter((e) => e.type === "node-started" && e.node === "publish").map((e) => e.type === "node-started" && e.visit)).toEqual([1]);
    expect(events.filter((e) => e.type === "edge-taken" && e.from === "publish")).toEqual([
      expect.objectContaining({ to: "ship", label: "pass" }),
    ]);
  });

  test("routing on resume reads the replayed context: a failing verdict takes the fallback", async () => {
    const dir = mkdtempSync(join(tmpdir(), "howdah-atomic-"));
    await engineFor(dir, recording([], "reject")).start({ goal: "g" });
    cutAfterFinish(dir, "publish");
    const ran: string[] = [];
    expect(await engineFor(dir, recording(ran)).resume()).toEqual({ state: "finished", outcome: "failed" });
    expect(ran).toEqual([]);
  });

  test("a cut where no edge matches parks no-edge on resume, still without a new visit", async () => {
    const dir = mkdtempSync(join(tmpdir(), "howdah-atomic-"));
    await engineFor(dir, recording([], "reject"), graph({ exhaustive: true })).start({ goal: "g" });
    cutAfterFinish(dir, "publish");
    const ran: string[] = [];
    expect(await engineFor(dir, recording(ran), graph({ exhaustive: true })).resume()).toMatchObject({ state: "parked", node: "publish", code: "no-edge" });
    expect(ran).toEqual([]);
  });

  test("a FAILED finish with nothing after it still re-attempts as a new visit (unchanged)", async () => {
    const dir = mkdtempSync(join(tmpdir(), "howdah-atomic-"));
    let first = true;
    const flaky: Executor = async (a) => {
      if (a.nodeId === "publish" && first) { first = false; return { status: "failed", writes: {}, reason: "boom" }; }
      return recording([])(a);
    };
    expect(await engineFor(dir, flaky).start({ goal: "g" })).toMatchObject({ state: "parked", node: "publish" });
    // drop the park: the log ends on the failed finish
    cutAfterFinish(dir, "publish");
    expect(replayState(readLog(join(dir, "run.jsonl"))).position).toEqual({ node: "publish", midFlight: false });
    const ran: string[] = [];
    expect(await engineFor(dir, recording(ran)).resume()).toEqual({ state: "finished", outcome: "success" });
    expect(ran).toEqual(["publish#2", "ship#1"]);
  });
});
