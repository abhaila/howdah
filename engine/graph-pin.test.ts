/**
 * HOW-90: a run pins its graph at start, and a resume on a graph that changed parks
 * `graph-changed` with a diff instead of throwing "unknown node" or a ContextError. The operator
 * then continues on the pinned graph or migrates (`graph-chosen`); a pre-HOW-90 log (no
 * `graph_hash`) resumes exactly as before.
 */
import { describe, expect, test } from "bun:test";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildGraph, type GraphSpec } from "../core/graph-spec";
import { Engine, type AttemptResult } from "./run";
import {
  GRAPH_HASH_VERSION, chooseGraph, describeShapeChange, expectedGraphHash, graphHash, graphHashVersion, graphShape, migrationProblems,
  pinGraph, pinnedGraph, readPinnedShape, resumeGraph,
} from "./graph-pin";
import { loadDotGraph } from "../graphs/local";
import { implementTicket } from "../graphs/implement-ticket";
import { improveCodebase } from "../graphs/improve-codebase";
import { EventLog, readLog } from "../log/write";
import { jumpRefusal, replyVerdict } from "./control";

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

/**
 * HOW-90 review: a jump resumes, and resume parks graph-changed before it applies the jump —
 * so a jump is never offered as an answer, and is refused (nothing appended) until a --graph
 * choice is on record. After one, the target is checked against the graph the resume runs.
 */
describe("jump on a run whose graph changed", () => {
  const registry = (g: ReturnType<typeof buildGraph>) => ({ "pin-test": g });
  const lineCount = (dir: string) => readFileSync(join(dir, "run.jsonl"), "utf8").split("\n").filter(Boolean).length;

  test("neither the park nor the reply refusal offers a jump", async () => {
    const { dir, prompts } = await parkedRun();
    const current = buildGraph(renamed());
    const result = await engineOn(current, dir, prompts).resume();
    const reason = result.state === "parked" ? result.reason : "";
    expect(reason).toContain("--graph current");
    expect(reason).toContain("abort");
    expect(reason).not.toContain("jump");
    const verdict = replyVerdict(readLog(join(dir, "run.jsonl")), "r", registry(current));
    expect(verdict).toMatchObject({ accept: false, code: "graph-changed" });
    const message = verdict && !verdict.accept ? verdict.message : "";
    expect(message).toContain("--graph pinned");
    expect(message).toContain("--graph current");
    expect(message).not.toContain("jump");
  });

  test("is refused, naming --graph, until a choice is made — and appends nothing", async () => {
    const { dir, prompts } = await parkedRun();
    const current = buildGraph(renamed());
    await engineOn(current, dir, prompts).resume();
    const before = lineCount(dir);
    const r = jumpRefusal(dir, "t.b", registry(current));
    expect(r.ok).toBe(false);
    expect(!r.ok && r.message).toContain("--graph pinned");
    expect(!r.ok && r.message).toContain("--graph current");
    expect(lineCount(dir)).toBe(before);
  });

  test("is refused on an edited graph even when the run is parked for another reason", async () => {
    const { dir } = await parkedRun(); // parked attempt-failed, never resumed on the edit
    const r = jumpRefusal(dir, "t.b", registry(buildGraph(extended())));
    expect(r.ok).toBe(false);
    expect(!r.ok && r.message).toContain("--graph current");
  });

  test("after --graph pinned, the target is checked against the pinned graph", async () => {
    const { dir, prompts } = await parkedRun();
    const current = buildGraph(renamed());
    await engineOn(current, dir, prompts).resume();
    expect(chooseGraph(dir, "pinned", current)).toMatchObject({ ok: true });
    const onlyPinned = jumpRefusal(dir, "t.a", registry(current));
    expect(onlyPinned.ok).toBe(true);
    expect(onlyPinned.ok && graphHash(onlyPinned.graph)).toBe(graphHash(buildGraph(base())));
    const onlyCurrent = jumpRefusal(dir, "t.a2", registry(current));
    expect(onlyCurrent.ok).toBe(false);
    expect(!onlyCurrent.ok && onlyCurrent.message).toContain('unknown node "t.a2"');
  });

  test("after --graph current, a jump resumes from its target without re-parking", async () => {
    const { dir, prompts } = await parkedRun();
    const current = buildGraph(extended());
    await engineOn(current, dir, prompts).resume();
    expect(chooseGraph(dir, "current", current)).toMatchObject({ ok: true });
    const r = jumpRefusal(dir, "t.c", registry(current));
    expect(r.ok).toBe(false); // t.c reads result, which t.b has not written yet
    expect(!r.ok && r.message).toContain("context missing result");
    const ok2 = jumpRefusal(dir, "t.b", registry(current));
    expect(ok2.ok).toBe(true);
    const path = join(dir, "run.jsonl");
    new EventLog(path).append({ type: "operator-jump", to: "t.b", reset_budgets: true });
    const g = resumeGraph(dir, readLog(path), current);
    expect(await engineOn(g, dir, prompts).resume()).toEqual({ state: "finished", outcome: "success" });
    const events = readLog(path);
    expect(events.filter((e) => e.type === "attention-raised" && e.code === "graph-changed")).toHaveLength(1);
    expect(events.filter((e) => e.type === "node-started" && e.node === "t.c")).toHaveLength(1);
  });

  test("a pre-HOW-90 log gets only the checks it always had", async () => {
    const { dir } = await parkedRun();
    const path = join(dir, "run.jsonl");
    writeFileSync(path, readFileSync(path, "utf8").replace(/,"graph_hash":"[^"]*"/, ""));
    const g = buildGraph(extended());
    expect(jumpRefusal(dir, "t.b", registry(g)).ok).toBe(true);
    const r = jumpRefusal(dir, "t.nope", registry(g));
    expect(!r.ok && r.message).toContain('unknown node "t.nope"');
  });
});

/**
 * HOW-139: the order a step lists its `reads` in is not behaviour — the engine keys them — so
 * two graphs that differ only in that order are the same graph, and a run started on one must
 * not be told its graph changed when it resumes on the other.
 */
describe("HOW-139: read order is not part of graph_hash", () => {
  const withReads = (reads: string[]): GraphSpec => ({
    ...base(),
    nodes: base().nodes.map((n) => (n.id === "t.b" ? { ...n, reads } : n)),
  });

  test("two graphs that differ only in a step's read order hash the same", () => {
    const declared = buildGraph(withReads(["summary", "goal"]));
    const reordered = buildGraph(withReads(["goal", "summary"]));
    expect(graphHash(reordered)).toBe(graphHash(declared));
  });

  test("a read added or removed still changes the hash", () => {
    const both = buildGraph(withReads(["summary", "goal"]));
    const one = buildGraph(withReads(["summary"]));
    expect(graphHash(one)).not.toBe(graphHash(both));
  });
});

/**
 * HOW-139: the fix is a hash VERSION, not a new hash. v2 sorts each step's reads; a run records
 * the version it started on and every comparison is made at that version, so a run started
 * before v2 existed (no `graph_hash_version` in its log) is checked exactly as it always was.
 */
describe("HOW-139: the hash version", () => {
  const withReads = (reads: string[], spec: GraphSpec = base()): GraphSpec => ({
    ...spec,
    nodes: spec.nodes.map((n) => (n.id === "t.b" ? { ...n, reads } : n)),
  });
  const declared = () => buildGraph(withReads(["summary", "goal"]));
  const reordered = () => buildGraph(withReads(["goal", "summary"]));

  test("v2 is blind to read order; v1 is not, and is what it always was", () => {
    expect(GRAPH_HASH_VERSION).toBe(2);
    expect(graphHash(declared(), 2)).toBe(graphHash(reordered(), 2));
    expect(graphHash(declared(), 1)).not.toBe(graphHash(reordered(), 1));
    expect(graphHash(declared())).toBe(graphHash(declared(), 2)); // the default is the version a new run starts on
  });

  test("a real change still changes the v2 hash", () => {
    const a = graphHash(declared(), 2);
    expect(graphHash(buildGraph(withReads(["summary"])), 2)).not.toBe(a); // a read removed
    expect(graphHash(buildGraph(withReads(["summary", "goal", "result"])), 2)).not.toBe(a); // a read added
    expect(graphHash(buildGraph(withReads(["summary", "goal"], renamed())), 2)).not.toBe(a); // a step renamed
    expect(graphHash(buildGraph(withReads(["summary", "goal"], extended())), 2)).not.toBe(a); // a step added
    // the order of a step's conditional routes decides routing, and is still hashed
    const routed = (order: string[]): GraphSpec => ({
      ...base(),
      edges: [
        ...order.map((eq) => ({ from: "t.a", to: eq === "x" ? "t.b" : "done", when: { op: "equals" as const, key: "summary", value: eq } })),
        { from: "t.a", to: "t.b" }, { from: "t.b", to: "done" },
      ],
    });
    expect(graphHash(buildGraph(routed(["x", "y"])), 2)).not.toBe(graphHash(buildGraph(routed(["y", "x"])), 2));
  });

  test("the v2 shape is the v1 shape with each step's reads sorted, and nothing else", () => {
    for (const g of [declared(), implementTicket, improveCodebase]) {
      const v1 = JSON.parse(JSON.stringify(graphShape(g, 1)));
      for (const n of Object.values(v1.nodes) as Array<{ reads?: string[] }>) if (Array.isArray(n.reads)) n.reads = [...n.reads].sort();
      expect(JSON.parse(JSON.stringify(graphShape(g, 2)))).toEqual(v1);
    }
  });

  // Done-when 3: `templateReads()` returns keys sorted, so a spec whose reads are derived from
  // its prompt bodies is the hand-ordered one with every list sorted.
  test("a built-in with sorted reads hashes equal to the hand-ordered built-in at v2, not at v1", () => {
    for (const builtin of [implementTicket, improveCodebase]) {
      const spec = builtin.def.spec as GraphSpec;
      let moved = 0;
      const sorted: GraphSpec = {
        ...spec,
        nodes: spec.nodes.map((n) => {
          const reads = (n as { reads?: string[] }).reads;
          if (!Array.isArray(reads)) return n;
          const next = [...reads].sort();
          if (next.join() !== reads.join()) moved++;
          return { ...n, reads: next } as typeof n;
        }),
      };
      expect(moved).toBeGreaterThan(0); // the hand-written order really is not the sorted one
      const derived = buildGraph(sorted);
      expect(graphHash(derived, 2)).toBe(graphHash(builtin, 2));
      expect(graphHash(derived, 1)).not.toBe(graphHash(builtin, 1));
    }
  });

  describe("a run started on v2", () => {
    async function parkedOn(g: ReturnType<typeof buildGraph>): Promise<{ dir: string; prompts: string }> {
      const dir = mkdtempSync(join(tmpdir(), "howdah-pin-v2-"));
      const prompts = promptsDir();
      const e = new Engine(g, {
        dir, promptsDir: prompts,
        executors: { agent: async ({ nodeId }) => (nodeId === "t.b" ? { status: "failed", writes: {} } : ok(WRITES[nodeId] ?? {})) },
      });
      expect(await e.start({ goal: "g" })).toMatchObject({ state: "parked", node: "t.b" });
      return { dir, prompts };
    }

    test("records the version and the v2 hash, and pins the shape with sorted reads", async () => {
      const { dir } = await parkedOn(declared());
      const events = readLog(join(dir, "run.jsonl"));
      const started = events.find((e) => e.type === "run-started");
      expect(started).toMatchObject({ graph_hash_version: 2, graph_hash: graphHash(declared(), 2) });
      expect(graphHashVersion(events)).toBe(2);
      expect((readPinnedShape(dir)?.nodes as Record<string, { reads?: string[] }>)["t.b"]?.reads).toEqual(["goal", "summary"]);
      // the spec is pinned as written: the order is the author's, only the hash ignores it
      expect(JSON.parse(readFileSync(join(dir, "graph.json"), "utf8")).nodes[1].reads).toEqual(["summary", "goal"]);
    });

    test("resumes on the same graph with its reads reordered — no park, no refused jump", async () => {
      const { dir, prompts } = await parkedOn(declared());
      expect(jumpRefusal(dir, "t.b", { "pin-test": reordered() }).ok).toBe(true);
      expect(await engineOn(reordered(), dir, prompts).resume()).toEqual({ state: "finished", outcome: "success" });
      expect(readLog(join(dir, "run.jsonl")).some((e) => e.type === "attention-raised" && e.code === "graph-changed")).toBe(false);
    });

    test("still parks on a real change, lists no read reorder in the diff, and both --graph answers work", async () => {
      const changed = buildGraph(withReads(["goal", "summary"], extended())); // t.c added AND t.b's reads reordered
      for (const use of ["pinned", "current"] as const) {
        const { dir, prompts } = await parkedOn(declared());
        const result = await engineOn(changed, dir, prompts).resume();
        expect(result).toMatchObject({ state: "parked", code: "graph-changed" });
        const reason = result.state === "parked" ? result.reason : "";
        expect(reason).toContain("step added: t.c");
        expect(reason).not.toContain("step changed: t.b");
        expect(chooseGraph(dir, use, changed)).toEqual({ ok: true, appended: true });
        const path = join(dir, "run.jsonl");
        const g = resumeGraph(dir, readLog(path), changed);
        expect(graphHash(g, 2)).toBe(graphHash(use === "pinned" ? declared() : changed, 2));
        expect(await engineOn(g, dir, prompts).resume()).toEqual({ state: "finished", outcome: "success" });
        expect(readLog(path).filter((e) => e.type === "node-started" && e.node === "t.c")).toHaveLength(use === "current" ? 1 : 0);
      }
    });
  });

  /**
   * Done-when 1, on a RECORDED log: `fixtures/graph-pin-v1/` is a run dir written by the engine
   * as it stood before HOW-139 (committed ahead of the change). Its run-started has a graph_hash
   * and no graph_hash_version, and both agent steps list their reads out of sorted order — so
   * its v1 and v2 hashes differ, and comparing at v2 would have parked it.
   */
  describe("a recorded v1 run (no graph_hash_version in its log)", () => {
    const FIXTURE = join(import.meta.dir, "fixtures", "graph-pin-v1");
    const RECORDED_HASH = "ba512c8147b496d4";
    const spec = (): GraphSpec => JSON.parse(readFileSync(join(FIXTURE, "graph.json"), "utf8")) as GraphSpec;
    const V_WRITES: Record<string, Record<string, unknown>> = { "v.a": { summary: "s" }, "v.a2": { summary: "s" }, "v.b": { result: "r" }, "v.c": { note: "n" } };

    /** a real change: step v.a renamed to v.a2 */
    const vRenamed = (): GraphSpec => ({
      ...spec(),
      entry: "v.a2",
      nodes: spec().nodes.map((n) => (n.id === "v.a" ? { ...n, id: "v.a2" } : n)),
      edges: spec().edges.map((e) => (e.from === "v.a" ? { ...e, from: "v.a2" } : e)),
    });
    /** a compatible change: a step added after v.b */
    const vExtended = (): GraphSpec => ({
      ...spec(),
      fields: [...spec().fields, { key: "note", kind: "text", scope: "sticky" }],
      nodes: [
        ...spec().nodes.filter((n) => n.id !== "done"),
        { id: "v.c", kind: "agent", prompt: "v.c", reads: ["result"], writes: ["note"] },
        { id: "done", kind: "terminal", outcome: "success" },
      ],
      edges: [{ from: "v.a", to: "v.b" }, { from: "v.b", to: "v.c" }, { from: "v.c", to: "done" }],
    });

    function copy(): { dir: string; prompts: string } {
      const dir = mkdtempSync(join(tmpdir(), "howdah-pin-v1-"));
      cpSync(FIXTURE, dir, { recursive: true });
      const prompts = mkdtempSync(join(tmpdir(), "howdah-pin-v1-prompts-"));
      cpSync(join(FIXTURE, "prompts"), prompts, { recursive: true });
      writeFileSync(join(prompts, "v.c.md"), "---\nid: v.c\nversion: 1\n---\nNote {{ context.result }}.\n");
      return { dir, prompts };
    }
    const vEngine = (g: ReturnType<typeof buildGraph>, dir: string, prompts: string) =>
      new Engine(g, { dir, promptsDir: prompts, executors: { agent: async ({ nodeId }) => ok(V_WRITES[nodeId] ?? {}) } });
    const parks = (dir: string) => readLog(join(dir, "run.jsonl")).filter((e) => e.type === "attention-raised" && e.code === "graph-changed");

    test("the fixture is a v1 log, and its hash is the v1 algorithm's — the v2 hash would not have matched", () => {
      const events = readLog(join(FIXTURE, "run.jsonl"));
      const started = events.find((e) => e.type === "run-started");
      expect(started).toMatchObject({ graph_hash: RECORDED_HASH });
      expect(started && "graph_hash_version" in started).toBe(false);
      expect(graphHashVersion(events)).toBe(1);
      expect(graphHash(buildGraph(spec()), 1)).toBe(RECORDED_HASH); // v1 is frozen
      expect(graphHash(buildGraph(spec()), 2)).not.toBe(RECORDED_HASH);
      expect(JSON.parse(JSON.stringify(graphShape(buildGraph(spec()), 1)))).toEqual(JSON.parse(readFileSync(join(FIXTURE, "graph-shape.json"), "utf8")));
    });

    test("resumes on the new code with no graph-changed park, and a jump is not refused", async () => {
      const { dir, prompts } = copy();
      const g = buildGraph(spec());
      expect(jumpRefusal(dir, "v.b", { "pin-v1": g }).ok).toBe(true);
      expect(await vEngine(g, dir, prompts).resume()).toEqual({ state: "finished", outcome: "success" });
      expect(parks(dir)).toEqual([]);
    });

    test("a real change still parks it, and --graph pinned rebuilds its graph at v1", async () => {
      const { dir, prompts } = copy();
      const changed = buildGraph(vRenamed());
      const result = await vEngine(changed, dir, prompts).resume();
      expect(result).toMatchObject({ state: "parked", code: "graph-changed" });
      const reason = result.state === "parked" ? result.reason : "";
      expect(reason).toContain("step removed: v.a");
      expect(reason).toContain("--graph pinned"); // offered only when the v1 pin can be rebuilt
      expect(reason).not.toContain("step changed: v.b"); // a v1 pin is diffed against a v1 shape
      expect(chooseGraph(dir, "pinned", changed)).toEqual({ ok: true, appended: true });
      const path = join(dir, "run.jsonl");
      expect(readLog(path).findLast((e) => e.type === "graph-chosen")).toMatchObject({ use: "pinned", hash: RECORDED_HASH });
      const g = resumeGraph(dir, readLog(path), changed);
      expect(graphHash(g, 1)).toBe(RECORDED_HASH);
      expect(await vEngine(g, dir, prompts).resume()).toEqual({ state: "finished", outcome: "success" });
      expect(parks(dir)).toHaveLength(1);
    });

    test("--graph current records a v1 hash, so the run stays v1 and later resumes do not re-park", async () => {
      const { dir, prompts } = copy();
      const current = buildGraph(vExtended());
      expect(await vEngine(current, dir, prompts).resume()).toMatchObject({ code: "graph-changed" });
      expect(chooseGraph(dir, "current", current)).toEqual({ ok: true, appended: true });
      const path = join(dir, "run.jsonl");
      expect(readLog(path).findLast((e) => e.type === "graph-chosen")).toMatchObject({ use: "current", hash: graphHash(current, 1) });
      expect(graphHash(current, 1)).not.toBe(graphHash(current, 2));
      expect(jumpRefusal(dir, "v.b", { "pin-v1": current }).ok).toBe(true);
      expect(await vEngine(current, dir, prompts).resume()).toEqual({ state: "finished", outcome: "success" });
      expect(parks(dir)).toHaveLength(1);
      expect(readLog(path).filter((e) => e.type === "node-started" && e.node === "v.c")).toHaveLength(1);
    });
  });
});

/**
 * HOW-138: a graph written as DOT plus Markdown is pinned as it was WRITTEN — `graph.dot` and its
 * step files, copied into the run dir beside `graph.json` — and `resume --graph pinned` rebuilds
 * from that copy. Driven through the CLI, which is what starts and resumes every run, so the test
 * holds the behaviour and not the plumbing that carries the files.
 */
describe("HOW-138: a DOT graph's directory is pinned at run start", () => {
  const MAIN = join(import.meta.dir, "..", "cli", "main.ts");
  const DOT = `digraph "fix-bug" {
  inputs = "goal"
  start  [shape=Mdiamond]
  plan   [prompt="plan.md"]
  build  [prompt="build.md"]
  done   [shape=Msquare]
  start -> plan -> build -> done
}
`;
  const STEPS: Record<string, string> = {
    "plan.md": "---\nwrites:\n  plan: text\n---\nPlan {{context.goal}}.\n",
    "build.md": "---\nwrites:\n  summary: text\n---\nBuild {{context.plan}}.\n",
  };
  async function cli(home: string, ...args: string[]) {
    const p = Bun.spawn(["bun", MAIN, ...args], {
      env: { ...process.env, HOWDAH_HOME: home, HOWDAH_STUB: "1" },
      stdout: "pipe",
      stderr: "pipe",
    });
    const [stdout, stderr, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
    return { code, out: `${stdout}\n${stderr}` };
  }

  test("the run dir holds graph.dot and its step files, and --graph pinned rebuilds from them", async () => {
    const home = mkdtempSync(join(tmpdir(), "howdah-pin-dot-"));
    const src = join(home, "graphs", "fix-bug");
    mkdirSync(src, { recursive: true });
    writeFileSync(join(src, "graph.dot"), DOT);
    for (const [f, text] of Object.entries(STEPS)) writeFileSync(join(src, f), text);

    // HOWDAH_STUB: the run starts, pins, and parks on its first agent step
    expect((await cli(home, "run", "fix-bug", "-i", "goal=x")).code).toBe(0);
    const runs = readdirSync(join(home, "runs"));
    expect(runs).toHaveLength(1);
    const run = runs[0]!;
    const dir = join(home, "runs", run);

    // bullet 1: the directory, byte for byte, next to graph.json
    expect(existsSync(join(dir, "graph.json"))).toBe(true);
    expect(existsSync(join(dir, "graph", "graph.dot"))).toBe(true);
    expect(readFileSync(join(dir, "graph", "graph.dot"), "utf8")).toBe(DOT);
    for (const [f, text] of Object.entries(STEPS)) expect(readFileSync(join(dir, "graph", f), "utf8")).toBe(text);

    // the operator edits the graph under the run: a step is renamed
    writeFileSync(join(src, "graph.dot"), DOT.replaceAll("build", "make"));
    renameSync(join(src, "build.md"), join(src, "make.md"));
    expect((await cli(home, "resume", run)).out).toContain('"code":"graph-changed"');

    // bullet 2: with graph.json gone, only the pinned directory can answer --graph pinned
    rmSync(join(dir, "graph.json"));
    const pinned = await cli(home, "resume", run, "--graph", "pinned");
    expect(pinned.out).not.toContain("cannot be rebuilt");
    expect(pinned.code).toBe(0);
    const events = readLog(join(dir, "run.jsonl"));
    const started = events.find((e) => e.type === "run-started") as Extract<(typeof events)[number], { type: "run-started" }>;
    const chosen = events.filter((e) => e.type === "graph-chosen") as Extract<(typeof events)[number], { type: "graph-chosen" }>[];
    expect(chosen.map((e) => e.use)).toEqual(["pinned"]);
    expect(chosen[0]!.hash).toBe(started.graph_hash!); // the graph it started on, not the edited one
  }, 60_000);
});

/** HOW-138, at the engine: what the pin holds, when it is believed, and that it never reaches the hash. */
describe("HOW-138: the pinned DOT directory", () => {
  const ROOT = join(import.meta.dir, "..");
  const DOT = `digraph "fix-bug" {
  inputs = "goal"
  start  [shape=Mdiamond]
  plan   [prompt="plan.md"]
  build  [prompt="build.md"]
  done   [shape=Msquare]
  start -> plan -> build -> done
}
`;
  const STEPS: Record<string, string> = {
    "plan.md": "---\nwrites:\n  plan: text\n---\nPlan {{context.goal}}.\n",
    "build.md": "---\nwrites:\n  summary: text\n---\nBuild {{context.plan}} for {{context.goal}}.\n",
  };
  /** the same graph declared by hand — `build` lists its reads in the order a person would, not sorted */
  const byHand = (): GraphSpec => ({
    version: 1,
    name: "fix-bug",
    description: "written by hand",
    entry: "plan",
    inputs: ["goal"],
    fields: [
      { key: "goal", kind: "text", scope: "sticky" },
      { key: "plan", kind: "text", scope: "sticky" },
      { key: "summary", kind: "text", scope: "sticky" },
    ],
    nodes: [
      { id: "plan", kind: "agent", prompt: "fix-bug.plan", reads: ["goal"], writes: ["plan"] },
      { id: "build", kind: "agent", prompt: "fix-bug.build", reads: ["plan", "goal"], writes: ["summary"] },
      { id: "done", kind: "terminal", outcome: "success" },
    ],
    edges: [{ from: "plan", to: "build" }, { from: "build", to: "done" }],
  });
  function writeSource(): { home: string; src: string } {
    const home = mkdtempSync(join(tmpdir(), "howdah-pin-dot-"));
    const src = join(home, "graphs", "fix-bug");
    mkdirSync(src, { recursive: true });
    writeFileSync(join(src, "graph.dot"), DOT);
    for (const [f, text] of Object.entries(STEPS)) writeFileSync(join(src, f), text);
    return { home, src };
  }
  const DOT_WRITES: Record<string, Record<string, unknown>> = { plan: { plan: "p" }, build: { summary: "s" }, make: { summary: "s" } };
  type Loaded = ReturnType<typeof loadDotGraph>;
  const engine = (loaded: Loaded, dir: string, opts: { failAt?: string; graph?: Loaded["graph"]; files?: boolean } = {}) =>
    new Engine(opts.graph ?? loaded.graph, {
      dir,
      promptsDir: mkdtempSync(join(tmpdir(), "howdah-pin-noprompts-")),
      inlinePrompts: loaded.prompts,
      ...(opts.files === false ? {} : { graphFiles: loaded.files }),
      executors: { agent: async ({ nodeId }) => (nodeId === opts.failAt ? { status: "failed", writes: {} } : ok(DOT_WRITES[nodeId] ?? {})) },
    });
  const startedOf = (dir: string) => {
    const e = readLog(join(dir, "run.jsonl")).find((x) => x.type === "run-started");
    if (e?.type !== "run-started") throw new Error("no run-started");
    return e;
  };
  /** a run parked at `build`, then the source edited under it: the step is renamed */
  async function parkedThenEdited() {
    const { home, src } = writeSource();
    const loaded = loadDotGraph(home, "fix-bug", ROOT);
    const dir = mkdtempSync(join(tmpdir(), "howdah-pin-run-"));
    expect(await engine(loaded, dir, { failAt: "build" }).start({ goal: "g" })).toMatchObject({ state: "parked", node: "build" });
    writeFileSync(join(src, "graph.dot"), DOT.replaceAll("build", "make"));
    renameSync(join(src, "build.md"), join(src, "make.md"));
    return { dir, loaded, edited: loadDotGraph(home, "fix-bug", ROOT) };
  }

  test("start copies graph.dot and every step file, byte for byte, beside graph.json", async () => {
    const { home } = writeSource();
    const loaded = loadDotGraph(home, "fix-bug", ROOT);
    const dir = mkdtempSync(join(tmpdir(), "howdah-pin-run-"));
    expect(await engine(loaded, dir).start({ goal: "g" })).toEqual({ state: "finished", outcome: "success" });
    expect(readdirSync(join(dir, "graph")).sort()).toEqual(["build.md", "graph.dot", "plan.md"]);
    expect(readFileSync(join(dir, "graph", "graph.dot"), "utf8")).toBe(DOT);
    for (const [f, text] of Object.entries(STEPS)) expect(readFileSync(join(dir, "graph", f), "utf8")).toBe(text);
    expect(existsSync(join(dir, "graph.json"))).toBe(true);
    expect(existsSync(join(dir, "graph-shape.json"))).toBe(true);
  });

  test("--graph pinned rebuilds from the copy alone and the run finishes on the steps it started with", async () => {
    const { dir, loaded, edited } = await parkedThenEdited();
    expect(await engine(edited, dir).resume()).toMatchObject({ code: "graph-changed" });
    rmSync(join(dir, "graph.json")); // only the DOT copy can answer now
    expect(chooseGraph(dir, "pinned", edited.graph)).toEqual({ ok: true, appended: true });
    const path = join(dir, "run.jsonl");
    const g = resumeGraph(dir, readLog(path), edited.graph);
    expect(graphHash(g)).toBe(startedOf(dir).graph_hash!);
    expect(Object.keys(g.def.nodes)).toContain("build");
    expect(await engine(loaded, dir, { graph: g }).resume()).toEqual({ state: "finished", outcome: "success" });
    expect(readLog(path).some((e) => e.type === "node-started" && e.node === "make")).toBe(false);
  });

  test("a copy that no longer matches is not believed: graph.json answers, and with neither the choice is refused", async () => {
    const { dir, edited } = await parkedThenEdited();
    const events = readLog(join(dir, "run.jsonl"));
    // edited to a DIFFERENT valid graph, then to something that does not compile
    for (const tampered of [DOT.replaceAll("build", "make"), "digraph {"]) {
      writeFileSync(join(dir, "graph", "graph.dot"), tampered);
      if (tampered !== "digraph {") renameSync(join(dir, "graph", "build.md"), join(dir, "graph", "make.md"));
      const g = pinnedGraph(dir, events);
      expect(g && graphHash(g)).toBe(startedOf(dir).graph_hash!);
    }
    rmSync(join(dir, "graph.json"));
    const r = chooseGraph(dir, "pinned", edited.graph);
    expect(r.ok).toBe(false);
    expect(!r.ok && r.message).toContain("cannot be rebuilt");
    expect(readLog(join(dir, "run.jsonl")).some((e) => e.type === "graph-chosen")).toBe(false);
  });

  test("a graph that was not written as DOT gets no graph/ directory", async () => {
    const { dir } = await parkedRun();
    expect(existsSync(join(dir, "graph"))).toBe(false);
    expect(pinnedGraph(dir, readLog(join(dir, "run.jsonl")))).not.toBeNull();
  });

  test("a re-pin clears what an earlier, dead start left, and only bare file names are written", () => {
    const dir = mkdtempSync(join(tmpdir(), "howdah-pin-run-"));
    const g = buildGraph(byHand());
    pinGraph(dir, g, { "graph.dot": DOT, "old.md": "x" });
    pinGraph(dir, g, { "graph.dot": DOT, ...STEPS });
    expect(readdirSync(join(dir, "graph")).sort()).toEqual(["build.md", "graph.dot", "plan.md"]);
    for (const bad of ["../escape.md", "sub/step.md", ".."]) expect(() => pinGraph(dir, g, { [bad]: "x" })).toThrow(/not a bare file name/);
    expect(existsSync(join(dir, "..", "escape.md"))).toBe(false);
  });

  test("graph_hash is the same for the same spec, whichever format it was written in", async () => {
    const { home } = writeSource();
    const loaded = loadDotGraph(home, "fix-bug", ROOT);
    const hand = buildGraph(byHand());
    expect(GRAPH_HASH_VERSION).toBe(2);
    expect(graphHash(loaded.graph)).toBe(graphHash(hand));

    // what a run records: the same hash from the DOT graph, with or without its directory pinned, and from the spec
    const hashes: string[] = [];
    for (const start of [
      (dir: string) => engine(loaded, dir),
      (dir: string) => engine(loaded, dir, { files: false }),
      (dir: string) => engine(loaded, dir, { graph: hand, files: false }),
    ]) {
      const dir = mkdtempSync(join(tmpdir(), "howdah-pin-run-"));
      expect(await start(dir).start({ goal: "g" })).toEqual({ state: "finished", outcome: "success" });
      expect(startedOf(dir).graph_hash_version).toBe(2);
      hashes.push(startedOf(dir).graph_hash!);
    }
    expect(hashes).toEqual([graphHash(hand), graphHash(hand), graphHash(hand)]);
  });
});
