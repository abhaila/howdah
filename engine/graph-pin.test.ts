/**
 * HOW-90: a run pins its graph at start, and a resume on a graph that changed parks
 * `graph-changed` with a diff instead of throwing "unknown node" or a ContextError. The operator
 * then continues on the pinned graph or migrates (`graph-chosen`); a pre-HOW-90 log (no
 * `graph_hash`) resumes exactly as before.
 */
import { describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildGraph, type GraphSpec } from "../core/graph-spec";
import { Engine, type AttemptResult } from "./run";
import {
  chooseGraph, describeShapeChange, expectedGraphHash, graphHash, graphShape, migrationProblems, readPinnedShape, resumeGraph,
} from "./graph-pin";
import { readLog } from "../log/write";

const base = (): GraphSpec => ({
  version: 1,
  name: "pin-test",
  description: "one line",
  entry: "t.a",
  inputs: ["goal"],
  fields: [
    { key: "goal", kind: "text", scope: "sticky" },
    { key: "summary", kind: "text", scope: "sticky" },
    { key: "result", kind: "text", scope: "sticky" },
  ],
  nodes: [
    { id: "t.a", kind: "agent", prompt: "t.a", reads: ["goal"], writes: ["summary"] },
    { id: "t.b", kind: "agent", prompt: "t.b", reads: ["summary"], writes: ["result"] },
    { id: "done", kind: "terminal", outcome: "success" },
  ],
  edges: [{ from: "t.a", to: "t.b" }, { from: "t.b", to: "done" }],
});

/** the same graph after an edit that renames step t.a → t.a2 and key summary → brief */
const renamed = (): GraphSpec => ({
  ...base(),
  entry: "t.a2",
  fields: [
    { key: "goal", kind: "text", scope: "sticky" },
    { key: "brief", kind: "text", scope: "sticky" },
    { key: "result", kind: "text", scope: "sticky" },
  ],
  nodes: [
    { id: "t.a2", kind: "agent", prompt: "t.a2", reads: ["goal"], writes: ["brief"] },
    { id: "t.b", kind: "agent", prompt: "t.b2", reads: ["brief"], writes: ["result"] },
    { id: "done", kind: "terminal", outcome: "success" },
  ],
  edges: [{ from: "t.a2", to: "t.b" }, { from: "t.b", to: "done" }],
});

/** a compatible edit: a step added after t.b */
const extended = (): GraphSpec => ({
  ...base(),
  fields: [...base().fields, { key: "note", kind: "text", scope: "sticky" }],
  nodes: [
    ...base().nodes.filter((n) => n.id !== "done"),
    { id: "t.c", kind: "agent", prompt: "t.c", reads: ["result"], writes: ["note"] },
    { id: "done", kind: "terminal", outcome: "success" },
  ],
  edges: [{ from: "t.a", to: "t.b" }, { from: "t.b", to: "t.c" }, { from: "t.c", to: "done" }],
});

function promptsDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "howdah-pin-prompts-"));
  const write = (id: string, body: string) => writeFileSync(join(dir, `${id}.md`), `---\nid: ${id}\nversion: 1\n---\n${body}\n`);
  write("t.a", "Do {{ context.goal }}.");
  write("t.a2", "Do {{ context.goal }}.");
  write("t.b", "Use {{ context.summary }}.");
  write("t.b2", "Use {{ context.brief }}.");
  write("t.c", "Note {{ context.result }}.");
  return dir;
}

const ok = (writes: Record<string, unknown>): AttemptResult => ({ status: "succeeded", writes });
const WRITES: Record<string, Record<string, unknown>> = { "t.a": { summary: "s" }, "t.a2": { brief: "s" }, "t.b": { result: "r" }, "t.c": { note: "n" } };

/** t.a succeeds, t.b fails: the run parks at t.b with summary published */
async function parkedRun(): Promise<{ dir: string; prompts: string }> {
  const dir = mkdtempSync(join(tmpdir(), "howdah-pin-run-"));
  const prompts = promptsDir();
  const e = new Engine(buildGraph(base()), {
    dir, promptsDir: prompts,
    executors: { agent: async ({ nodeId }) => (nodeId === "t.b" ? { status: "failed", writes: {} } : ok(WRITES[nodeId] ?? {})) },
  });
  expect(await e.start({ goal: "g" })).toMatchObject({ state: "parked", node: "t.b", code: "attempt-failed" });
  return { dir, prompts };
}

const engineOn = (spec: GraphSpec | ReturnType<typeof buildGraph>, dir: string, prompts: string) =>
  new Engine("def" in spec ? spec : buildGraph(spec), { dir, promptsDir: prompts, executors: { agent: async ({ nodeId }) => ok(WRITES[nodeId] ?? {}) } });

describe("graphHash", () => {
  test("equal for the same graph, blind to key order and to the description", () => {
    const a = buildGraph(base());
    const reverseKeys = (v: unknown): unknown =>
      Array.isArray(v) ? v.map(reverseKeys)
        : v && typeof v === "object" ? Object.fromEntries(Object.entries(v).reverse().map(([k, x]) => [k, reverseKeys(x)]))
        : v;
    const reordered = buildGraph(reverseKeys(base()) as GraphSpec);
    expect(graphHash(reordered)).toBe(graphHash(a));
    expect(graphHash(buildGraph({ ...base(), description: "different words" }))).toBe(graphHash(a));
  });

  test("differs when a step or a key is renamed, or a step added", () => {
    const a = graphHash(buildGraph(base()));
    expect(graphHash(buildGraph(renamed()))).not.toBe(a);
    expect(graphHash(buildGraph(extended()))).not.toBe(a);
  });

  test("describeShapeChange names what moved", () => {
    const lines = describeShapeChange(graphShape(buildGraph(base())), graphShape(buildGraph(renamed())));
    expect(lines).toContain("entry step: t.a → t.a2");
    expect(lines).toContain("step added: t.a2");
    expect(lines).toContain("step removed: t.a");
    expect(lines.some((l) => l.startsWith("step changed: t.b (") && l.includes("prompt") && l.includes("writes") === false)).toBe(true);
    expect(lines).toContain("route removed: t.a → t.b");
  });
});

describe("a run pins its graph at start", () => {
  test("run-started carries the hash, and the shape and spec are in the run dir", async () => {
    const { dir } = await parkedRun();
    const started = readLog(join(dir, "run.jsonl")).find((e) => e.type === "run-started");
    expect(started?.type === "run-started" && started.graph_hash).toBe(graphHash(buildGraph(base())));
    expect(JSON.parse(readFileSync(join(dir, "graph.json"), "utf8"))).toEqual(base());
    expect(readPinnedShape(dir)).toEqual(JSON.parse(JSON.stringify(graphShape(buildGraph(base())))));
  });
});

describe("resume on a graph that changed (HOW-90 done-when)", () => {
  test("parks graph-changed with a diff instead of throwing — no ContextError, no unknown node", async () => {
    const { dir, prompts } = await parkedRun();
    const result = await engineOn(renamed(), dir, prompts).resume();
    expect(result).toMatchObject({ state: "parked", code: "graph-changed", node: "t.b" });
    const reason = result.state === "parked" ? result.reason : "";
    expect(reason).toContain("step removed: t.a");
    expect(reason).toContain("--graph pinned");
    expect(reason).toContain("--graph current");
    // nothing ran on the changed graph, and nothing was re-pinned for it
    const events = readLog(join(dir, "run.jsonl"));
    expect(events.filter((e) => e.type === "node-started" && e.node === "t.a2")).toEqual([]);
    expect(events.filter((e) => e.type === "prompts-pinned")).toEqual([]);
    expect(existsSync(join(dir, "prompts", "t.a2.md"))).toBe(false);
  });

  test("an unchanged graph resumes as before", async () => {
    const { dir, prompts } = await parkedRun();
    expect(await engineOn(base(), dir, prompts).resume()).toEqual({ state: "finished", outcome: "success" });
  });

  test("a log with no graph_hash (pre-HOW-90) is never checked", async () => {
    const { dir, prompts } = await parkedRun();
    const path = join(dir, "run.jsonl");
    const lines = readFileSync(path, "utf8").split("\n").map((l) => {
      if (!l.includes('"run-started"')) return l;
      const e = JSON.parse(l);
      delete e.graph_hash;
      return JSON.stringify(e);
    });
    writeFileSync(path, lines.join("\n"));
    expect(expectedGraphHash(readLog(path))).toBeNull();
    // a compatible edit resumes straight through, exactly as before HOW-90
    expect(await engineOn(extended(), dir, prompts).resume()).toEqual({ state: "finished", outcome: "success" });
    expect(readLog(path).some((e) => e.type === "attention-raised" && e.code === "graph-changed")).toBe(false);
  });
});

describe("the operator's choice", () => {
  test("--graph pinned: the run continues on the graph it started on, and stays there", async () => {
    const { dir, prompts } = await parkedRun();
    const current = buildGraph(renamed());
    expect(await engineOn(current, dir, prompts).resume()).toMatchObject({ code: "graph-changed" });

    expect(chooseGraph(dir, "pinned", current)).toEqual({ ok: true, appended: true });
    expect(chooseGraph(dir, "pinned", current)).toEqual({ ok: true, appended: false }); // a repeat appends nothing
    const path = join(dir, "run.jsonl");
    const g = resumeGraph(dir, readLog(path), current);
    expect(graphHash(g)).toBe(graphHash(buildGraph(base())));
    expect(await engineOn(g, dir, prompts).resume()).toEqual({ state: "finished", outcome: "success" });
    expect(readLog(path).filter((e) => e.type === "graph-chosen")).toEqual([
      expect.objectContaining({ use: "pinned", hash: graphHash(buildGraph(base())) }),
    ]);
  });

  test("--graph current is refused while the log does not fit the current graph", async () => {
    const { dir } = await parkedRun();
    const current = buildGraph(renamed());
    const problems = migrationProblems(current, readLog(join(dir, "run.jsonl")));
    expect(problems.some((p) => p.includes('"t.a"'))).toBe(true);
    const r = chooseGraph(dir, "current", current);
    expect(r.ok).toBe(false);
    expect(!r.ok && r.message).toContain("cannot migrate");
    expect(readLog(join(dir, "run.jsonl")).some((e) => e.type === "graph-chosen")).toBe(false);
  });

  test("--graph current on a compatible edit migrates, and later resumes do not re-park", async () => {
    const { dir, prompts } = await parkedRun();
    const current = buildGraph(extended());
    expect(await engineOn(current, dir, prompts).resume()).toMatchObject({ code: "graph-changed" });
    expect(chooseGraph(dir, "current", current)).toEqual({ ok: true, appended: true });
    const path = join(dir, "run.jsonl");
    expect(graphHash(resumeGraph(dir, readLog(path), current))).toBe(graphHash(current));
    expect(await engineOn(current, dir, prompts).resume()).toEqual({ state: "finished", outcome: "success" });
    expect(readLog(path).filter((e) => e.type === "node-started" && e.node === "t.c")).toHaveLength(1);
  });

  test("a pre-HOW-90 run cannot choose: it has nothing pinned", async () => {
    const { dir } = await parkedRun();
    const path = join(dir, "run.jsonl");
    writeFileSync(path, readFileSync(path, "utf8").replace(/,"graph_hash":"[^"]*"/, ""));
    const r = chooseGraph(dir, "pinned", buildGraph(base()));
    expect(r.ok).toBe(false);
  });
});
