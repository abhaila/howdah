/**
 * HOW-90: `howdah resume <run> --graph pinned|current` through the real entrypoint. A run whose
 * recorded graph hash is not the current graph's parks `graph-changed` on a plain resume, and
 * the flag is refused — non-zero, nothing appended — when it cannot be honoured.
 */
import { describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EventLog, readLog } from "../log/write";

const MAIN = join(import.meta.dir, "main.ts");

/** a quick-task run that started on a graph whose hash is not today's, with nothing pinned */
function changedRun() {
  const home = mkdtempSync(join(tmpdir(), "howdah-resume-graph-"));
  const path = join(home, "runs", "r1", "run.jsonl");
  new EventLog(path).append({ type: "run-started", graph: "quick-task", inputs: { goal: "g" }, pinned_prompts: {}, graph_hash: "not-the-current-graph" });
  return { home, events: () => readLog(path) };
}

async function resume(home: string, args: string[]) {
  const proc = Bun.spawn(["bun", MAIN, "resume", "r1", ...args], {
    env: { ...process.env, HOWDAH_HOME: home, HOWDAH_STUB: "1" },
    stdout: "pipe",
    stderr: "pipe",
  });
  await proc.exited;
  return { code: proc.exitCode, stdout: await new Response(proc.stdout).text(), stderr: await new Response(proc.stderr).text() };
}

describe("howdah resume --graph (CLI, HOW-90)", () => {
  test("a plain resume on a changed graph parks graph-changed, naming both choices", async () => {
    const run = changedRun();
    const r = await resume(run.home, []);
    expect(r.code).toBe(0);
    const park = run.events().find((e) => e.type === "attention-raised");
    expect(park).toMatchObject({ code: "graph-changed", node: "quick-task.work" });
    expect(park?.type === "attention-raised" && park.reason).toContain("--graph current");
  }, 20000);

  test("--graph pinned with no pinned spec is refused and appends nothing", async () => {
    const run = changedRun();
    const r = await resume(run.home, ["--graph", "pinned"]);
    expect(r.code).toBe(1);
    expect(r.stderr).toContain("cannot be rebuilt");
    expect(run.events().map((e) => e.type)).toEqual(["run-started"]);
  }, 20000);

  test("--graph takes only pinned or current", async () => {
    const run = changedRun();
    const r = await resume(run.home, ["--graph", "newest"]);
    expect(r.code).toBe(1);
    expect(r.stderr).toContain("--graph takes pinned or current");
  }, 20000);

  test("--graph current migrates a run whose log fits, on the record", async () => {
    const run = changedRun();
    await resume(run.home, ["--graph", "current"]);
    expect(run.events().find((e) => e.type === "graph-chosen")).toMatchObject({ use: "current", from_hash: "not-the-current-graph" });
    expect(run.events().some((e) => e.type === "attention-raised" && e.code === "graph-changed")).toBe(false);
  }, 20000);

  test("jump on a graph-changed run is refused, names --graph, and appends nothing", async () => {
    const run = changedRun();
    await resume(run.home, []); // parks graph-changed
    const before = run.events().length;
    const proc = Bun.spawn(["bun", MAIN, "jump", "r1", "quick-task.work"], {
      env: { ...process.env, HOWDAH_HOME: run.home, HOWDAH_STUB: "1" },
      stdout: "pipe",
      stderr: "pipe",
    });
    await proc.exited;
    expect(proc.exitCode).not.toBe(0);
    expect(await new Response(proc.stderr).text()).toContain("--graph current");
    expect(run.events()).toHaveLength(before);
    expect(run.events().some((e) => e.type === "operator-jump")).toBe(false);
  }, 20000);
});
