/**
 * HOW-91: a runner that always throws ends in an `engine-error` park quoting the error after
 * MAX_RUNNER_CRASHES tries — never a silent infinite restart. Counting and backoff are derived
 * from the log alone.
 */
import { describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { defineGraph } from "../core/graph";
import { Engine, type AttemptResult, type EngineOpts } from "./run";
import { replayState } from "./replay";
import { supervisorShouldResume } from "./control";
import { AttentionCenter } from "./attention";
import { EventLog, readLog } from "../log/write";
import type { LoggedEvent } from "../log/events";
import {
  MAX_RUNNER_CRASHES, RUNNER_CRASH_BACKOFF_MS, consecutiveRunnerCrashes, crashBackoffUntil, guardRunner, recordRunnerCrash,
} from "./runner-crash";

interface Ctx { summary: string }
const graph = () =>
  defineGraph<Ctx>({
    name: "crashy",
    entry: "work",
    inputs: [],
    nodes: {
      work: { kind: "command", run: "work", writes: { summary: { scope: "sticky" } } },
      done: { kind: "terminal", outcome: "success" },
    },
    edges: [{ from: "work", to: "done" }],
  });

const ok = (writes: Record<string, unknown> = {}): AttemptResult => ({ status: "succeeded", writes });
const executors: EngineOpts["executors"] = { command: async () => ok({ summary: "done" }) };

function seed() {
  const base = mkdtempSync(join(tmpdir(), "howdah-crash-"));
  const runDir = join(base, "runs", "r1");
  new EventLog(join(runDir, "run.jsonl")).append({ type: "run-started", graph: "crashy", inputs: {}, pinned_prompts: {} });
  return { base, runDir, attentionDir: join(base, "attention"), events: () => readLog(join(runDir, "run.jsonl")) };
}

const throwingEngine = (runDir: string, message = "reconcile boom") =>
  new Engine(graph(), { dir: runDir, executors, beforeNode: async () => { throw new Error(message); } });

describe("a runner that always throws (HOW-91 done-when)", () => {
  test("crashes 1..N-1 are recorded and stay resumable; crash N parks engine-error quoting the error; no second park", async () => {
    const { runDir, attentionDir, events } = seed();
    const opts = { runId: "r1", attentionDir, notifiers: [] };
    for (let i = 1; i <= MAX_RUNNER_CRASHES; i++) {
      await expect(guardRunner(runDir, opts, () => throwingEngine(runDir).resume())).rejects.toThrow("reconcile boom");
      const log = events();
      expect(log.filter((e) => e.type === "runner-crashed")).toHaveLength(i);
      const replayed = replayState(log);
      if (i < MAX_RUNNER_CRASHES) {
        expect(replayed.parked).toBeNull();
        expect(supervisorShouldResume(replayed, null)).toBe(true);
      } else {
        // nothing ever started, so there is no step to name: the park sits on "runner"
        expect(replayed.parked).toMatchObject({ code: "engine-error", node: "runner", visit: 0 });
        expect(replayed.parked!.reason).toContain("reconcile boom");
        expect(replayed.parked!.reason).toContain(`${MAX_RUNNER_CRASHES} times in a row`);
        expect(supervisorShouldResume(replayed, null)).toBe(false);
        expect(log.filter((e) => e.type === "attention-raised")).toHaveLength(1);
      }
    }
    // a crash before resume resolves anything (a graph that no longer loads) while parked: recorded, never a second park
    expect(recordRunnerCrash(runDir, new Error("still broken"), "r1")).toEqual({ parked: false });
    expect(events().filter((e) => e.type === "attention-raised")).toHaveLength(1);
    expect(replayState(events()).parked?.code).toBe("engine-error");
    // the park is durable attention too, so the operator is rung
    expect(new AttentionCenter(attentionDir, []).pending()).toEqual([
      expect.objectContaining({ run: "r1", node: "runner", reason: expect.stringContaining("reconcile boom") }),
    ]);
    const crash = events().find((e) => e.type === "runner-crashed");
    expect(crash).toMatchObject({ error: "reconcile boom", node: "runner", stack: expect.stringContaining("reconcile boom") });
  });

  test("an operator's resume after the park starts a fresh budget; a clean resume then finishes", async () => {
    const { runDir, attentionDir, events } = seed();
    const opts = { runId: "r1", attentionDir, notifiers: [] };
    for (let i = 0; i < MAX_RUNNER_CRASHES; i++)
      await guardRunner(runDir, opts, () => throwingEngine(runDir).resume()).catch(() => {});
    expect(replayState(events()).parked?.code).toBe("engine-error");
    // the operator retries: resume resolves the park, then the hook throws again — one crash, no park
    await guardRunner(runDir, opts, () => throwingEngine(runDir).resume()).catch(() => {});
    expect(consecutiveRunnerCrashes(events())).toBe(1);
    expect(replayState(events()).parked).toBeNull();
    // the cause is fixed: the run carries on
    const fixed = await guardRunner(runDir, opts, () => new Engine(graph(), { dir: runDir, executors }).resume());
    expect(fixed).toMatchObject({ state: "finished", outcome: "success" });
  });

  test("a recorded crash on a run with no run-started appends nothing and never throws", () => {
    const base = mkdtempSync(join(tmpdir(), "howdah-crash-"));
    expect(recordRunnerCrash(join(base, "nope"), new Error("x"))).toEqual({ parked: false });
  });
});

describe("crash counting and backoff are derived from the log", () => {
  let seq = 0;
  const at = (ms: number) => new Date(ms).toISOString();
  const ev = (e: Record<string, unknown>, ts: number): LoggedEvent => ({ seq: ++seq, ts: at(ts), ...e }) as unknown as LoggedEvent;
  const T = Date.parse("2026-12-13T10:00:00Z");
  const started = ev({ type: "run-started", graph: "g", inputs: {}, pinned_prompts: {} }, T - 1000);

  test("no crash: count 0, no backoff", () => {
    expect(consecutiveRunnerCrashes([started])).toBe(0);
    expect(crashBackoffUntil([started])).toBeNull();
  });

  test("one crash waits 30s, two wait 2m, measured from the latest", () => {
    const one = [started, ev({ type: "runner-crashed", error: "e" }, T)];
    expect(crashBackoffUntil(one)).toBe(T + RUNNER_CRASH_BACKOFF_MS[0]!);
    const two = [...one, ev({ type: "runner-crashed", error: "e" }, T + 40_000)];
    expect(consecutiveRunnerCrashes(two)).toBe(2);
    expect(crashBackoffUntil(two)).toBe(T + 40_000 + 120_000);
  });

  test("real progress (node-finished) or an operator jump between crashes resets the count", () => {
    const progressed = [
      started,
      ev({ type: "runner-crashed", error: "e" }, T),
      ev({ type: "runner-crashed", error: "e" }, T + 1),
      ev({ type: "node-finished", node: "work", visit: 1, status: "succeeded", writes: {} }, T + 2),
    ];
    expect(consecutiveRunnerCrashes(progressed)).toBe(0);
    expect(crashBackoffUntil(progressed)).toBeNull();
    expect(consecutiveRunnerCrashes([...progressed, ev({ type: "runner-crashed", error: "e" }, T + 3)])).toBe(1);
    const jumped = [started, ev({ type: "runner-crashed", error: "e" }, T), ev({ type: "operator-jump", to: "work" }, T + 1)];
    expect(consecutiveRunnerCrashes(jumped)).toBe(0);
  });
});
