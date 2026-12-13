/**
 * HOW-115 (FC-5, T10): optional run inputs with a declared default. A graph may take an input it
 * does not require; a run not given it is seeded with the default at start AND on resume, the
 * path validator counts it as written at entry, and a graph that declares none keeps the shape and
 * graph_hash it had before the key existed.
 */
import { describe, expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildGraph, parseGraphSpec, specProblems, type GraphSpec } from "../core/graph-spec";
import { defineGraph, seededInputs } from "../core/graph";
import { shapeOf } from "../graphs/spec-shape";
import { Engine, type AttemptResult } from "./run";
import { chooseGraph, describeShapeChange, graphHash, graphShape, migrationProblems } from "./graph-pin";
import { readLog } from "../log/write";

const plain = (): GraphSpec => ({
  version: 1,
  name: "opt-test",
  description: "one line",
  entry: "t.a",
  inputs: ["goal"],
  fields: [
    { key: "goal", kind: "text", scope: "sticky" },
    { key: "summary", kind: "text", scope: "sticky" },
  ],
  nodes: [
    { id: "t.a", kind: "agent", prompt: "t.a", reads: ["goal"], writes: ["summary"] },
    { id: "done", kind: "terminal", outcome: "success" },
  ],
  edges: [{ from: "t.a", to: "done" }],
});

/** the same graph, now also taking an optional `feature` that t.a reads */
const withOptional = (): GraphSpec => ({
  ...plain(),
  optionalInputs: { feature: "" },
  fields: [...plain().fields, { key: "feature", kind: "text", scope: "sticky" }],
  nodes: [
    { id: "t.a", kind: "agent", prompt: "t.a2", reads: ["goal", "feature"], writes: ["summary"] },
    { id: "done", kind: "terminal", outcome: "success" },
  ],
});

function prompts(): string {
  const dir = mkdtempSync(join(tmpdir(), "howdah-opt-prompts-"));
  const write = (id: string, body: string) => writeFileSync(join(dir, `${id}.md`), `---\nid: ${id}\nversion: 1\n---\n${body}\n`);
  write("t.a", "Do {{ context.goal }}.");
  write("t.a2", "Do {{ context.goal }}.{{#if context.feature}} For {{ context.feature }}.{{/if}}");
  return dir;
}

const ok = (writes: Record<string, unknown>): AttemptResult => ({ status: "succeeded", writes });

describe("optional inputs: the graph", () => {
  test("a read of an optional input validates; without the declaration it does not", () => {
    expect(buildGraph(withOptional()).validate()).toEqual({ structural: [], paths: [] });
    const { optionalInputs: _o, ...undeclared } = withOptional();
    expect(buildGraph(undeclared as GraphSpec).validate().paths.map((v) => v.key)).toEqual(["feature"]);
  });

  test("required and optional at once is refused", () => {
    const g = defineGraph<{ goal: string; done: boolean }>({
      name: "x", entry: "a", inputs: ["goal"], optionalInputs: { goal: "" },
      nodes: { a: { kind: "command", run: "true", reads: ["goal"] }, end: { kind: "terminal", outcome: "success" } },
      edges: [{ from: "a", to: "end" }],
    });
    expect(g.validate().structural).toContain('input "goal" is both required and optional');
  });

  test("absent: the shape has no key at all, so an unchanged graph keeps its hash", () => {
    expect("optionalInputs" in shapeOf(buildGraph(plain()))).toBe(false);
    expect(shapeOf(buildGraph(withOptional())).optionalInputs).toEqual({ feature: "" });
    expect(graphHash(buildGraph(withOptional()))).not.toBe(graphHash(buildGraph(plain())));
  });

  test("the spec round-trips through JSON with and without it", () => {
    for (const spec of [plain(), withOptional()]) {
      const parsed = parseGraphSpec(JSON.parse(JSON.stringify(spec)));
      expect(parsed.ok && parsed.spec).toEqual(spec);
    }
    expect(parseGraphSpec({ ...withOptional(), optionalInputs: { feature: 3 } }).ok).toBe(false);
  });

  test("an optional input that is not a field is a builder problem", () => {
    const spec = { ...withOptional(), optionalInputs: { nope: "" } };
    expect(specProblems(spec).some((p) => p.message.includes("`nope` may be given at launch"))).toBe(true);
  });

  test("seededInputs: given wins, else the default; required ones pass through", () => {
    const def = buildGraph(withOptional()).def;
    expect(seededInputs(def, { goal: "g" })).toEqual({ goal: "g", feature: "" });
    expect(seededInputs(def, { goal: "g", feature: "{\"id\":\"f\"}" })).toEqual({ goal: "g", feature: "{\"id\":\"f\"}" });
  });

  test("describeShapeChange names an added optional input", () => {
    expect(describeShapeChange(graphShape(buildGraph(plain())), graphShape(buildGraph(withOptional()))))
      .toContain('optional input added: feature (default "")');
  });
});

describe("optional inputs: the engine", () => {
  test("a run not given the input is seeded with the default and renders as without it", async () => {
    const dir = mkdtempSync(join(tmpdir(), "howdah-opt-run-"));
    const seen: Record<string, unknown>[] = [];
    const e = new Engine(buildGraph(withOptional()), {
      dir, promptsDir: prompts(),
      executors: { agent: async ({ reads }) => { seen.push({ ...reads }); return ok({ summary: "s" }); } },
    });
    expect(await e.start({ goal: "g" })).toEqual({ state: "finished", outcome: "success" });
    expect(seen[0]).toEqual({ goal: "g", feature: "" });
    const rendered = readLog(join(dir, "run.jsonl")).find((x) => x.type === "prompt-rendered");
    expect(rendered?.type === "prompt-rendered" && rendered.context_read).toMatchObject({ goal: "g", feature: "" });
  });

  test("a given value reaches the step", async () => {
    const dir = mkdtempSync(join(tmpdir(), "howdah-opt-run-"));
    let read: unknown;
    const e = new Engine(buildGraph(withOptional()), {
      dir, promptsDir: prompts(),
      executors: { agent: async ({ reads }) => { read = reads.feature; return ok({ summary: "s" }); } },
    });
    await e.start({ goal: "g", feature: "F" });
    expect(read).toBe("F");
  });

  test("a log from before the input existed migrates and resumes with the default", async () => {
    const dir = mkdtempSync(join(tmpdir(), "howdah-opt-run-"));
    const p = prompts();
    const parked = new Engine(buildGraph(plain()), { dir, promptsDir: p, executors: { agent: async () => ({ status: "failed", writes: {} }) } });
    expect(await parked.start({ goal: "g" })).toMatchObject({ state: "parked", node: "t.a" });

    const current = buildGraph(withOptional());
    let read: unknown = "unset";
    const resumed = () => new Engine(current, { dir, promptsDir: p, executors: { agent: async ({ reads }) => { read = reads.feature; return ok({ summary: "s" }); } } });
    expect(await resumed().resume()).toMatchObject({ state: "parked", code: "graph-changed" });
    expect(migrationProblems(current, readLog(join(dir, "run.jsonl")))).toEqual([]);
    expect(chooseGraph(dir, "current", current)).toEqual({ ok: true, appended: true });
    expect(await resumed().resume()).toEqual({ state: "finished", outcome: "success" });
    expect(read).toBe("");
  });
});
