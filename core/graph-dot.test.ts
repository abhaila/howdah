/**
 * HOW-133: the DOT-plus-Markdown compiler in LOCAL mode — the directory as data, no library.
 * This is the mode `graphs/local.ts` loads an operator's graph through, so what is pinned here
 * is the gate: the builder's rules, each refused with the file and the line of the mistake.
 * (The library mode, for the two converted built-ins, is tools/dot-spike's test.)
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { buildGraph } from "./graph-spec";
import { compileGraphDot, GraphDotError } from "./graph-dot";

const DOT = `digraph "fix-bug" {
  inputs = "goal"
  start  [shape=Mdiamond]
  plan   [prompt="plan.md"]
  build  [prompt="build.md", max_visits=3]
  review [prompt="review.md", read_only=true]
  done   [shape=Msquare]

  start -> plan -> build -> review
  review -> build [condition="verdict=reject"]
  review -> done  [condition="verdict=pass"]
}
`;
const FILES: Record<string, string> = {
  "graph.dot": DOT,
  "plan.md": "---\nwrites:\n  plan: text\n---\nPlan the fix for {{context.goal}}.\n",
  "build.md": "---\nversion: 4\nwrites:\n  summary: text\n---\nBuild {{context.plan}}.\n",
  "review.md": "---\nwrites:\n  verdict: [pass, reject]\n---\nReview the diff against {{context.plan}}.\n",
};
const files = (edit: Record<string, string | ((s: string) => string)> = {}) => {
  const out = { ...FILES };
  for (const [f, change] of Object.entries(edit)) out[f] = typeof change === "function" ? change(out[f] ?? "") : change;
  return out;
};
const show = (f: string) => `graphs/fix-bug/${f}`;
function failure(edit: Parameters<typeof files>[0], opts: { name?: string } = {}) {
  try {
    compileGraphDot(files(edit), { name: opts.name ?? "fix-bug", show });
  } catch (e) {
    if (e instanceof GraphDotError) return { file: e.file, line: e.line, detail: e.detail, message: e.message };
    throw e;
  }
  throw new Error("expected a GraphDotError");
}

describe("a local DOT graph compiles from its files alone", () => {
  test("the spec, the inline bodies, and where each prompt came from", () => {
    const { spec, bodies, promptFiles, notes } = compileGraphDot(files(), { name: "fix-bug", show });
    expect(spec.name).toBe("fix-bug");
    expect(spec.entry).toBe("plan");
    expect(spec.nodes.flatMap((n) => (n.kind === "agent" ? [[n.id, n.prompt, n.reads]] : []))).toEqual([
      ["plan", "fix-bug.plan", ["goal"]],
      ["build", "fix-bug.build", ["plan"]],
      ["review", "fix-bug.review", ["plan"]],
    ]);
    // byte for byte what the file holds under its front matter
    expect(bodies["fix-bug.build"]).toBe("Build {{context.plan}}.\n");
    expect(promptFiles["fix-bug.build"]).toEqual({ file: "graphs/fix-bug/build.md", version: 4 });
    expect(promptFiles["fix-bug.plan"]).toEqual({ file: "graphs/fix-bug/plan.md", version: 1 });
    expect(notes).toEqual([]);
    expect(() => buildGraph(spec).validateOrThrow()).not.toThrow();
  });

  test("it is node-free: no node: import, no process, no core/template", () => {
    for (const f of ["graph-dot.ts", "dot.ts", "dot-frontmatter.ts"]) {
      const code = readFileSync(join(import.meta.dir, f), "utf8").replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
      expect([f, /from\s+["']node:/.test(code)]).toEqual([f, false]);
      expect([f, /\bprocess\./.test(code)]).toEqual([f, false]);
      expect([f, /from\s+["'][^"']*\/template["']/.test(code)]).toEqual([f, false]);
      expect([f, /\brequire\(|\bBun\./.test(code)]).toEqual([f, false]);
    }
  });
});

describe("the builder's rules, each refused with file:line", () => {
  test("a dead end: a step nothing leads out of", () => {
    const f = failure({ "graph.dot": (s) => s.replace('  review -> done  [condition="verdict=pass"]\n', "") });
    expect(f.file).toBe("graphs/fix-bug/graph.dot");
    expect(f.message).toMatch(/^graphs\/fix-bug\/graph\.dot:\d+: /);
  });

  test("a Finish step with an edge out of it, on the step's line", () => {
    const f = failure({ "graph.dot": (s) => s.replace("  review -> done ", "  done -> plan\n  review -> done ") });
    expect(f).toMatchObject({ file: "graphs/fix-bug/graph.dot", line: 7, detail: expect.stringContaining("Finish step") });
  });

  test("a prompt filed under another graph's id, on the id's line", () => {
    const f = failure({ "plan.md": "---\nid: other-graph.plan\nwrites:\n  plan: text\n---\nPlan {{context.goal}}.\n" });
    expect(f).toMatchObject({ file: "graphs/fix-bug/plan.md", line: 2, detail: expect.stringContaining("belongs to another graph") });
  });

  test("an include in a body, on the body's line", () => {
    const f = failure({ "build.md": "---\nwrites:\n  summary: text\n---\nBuild {{context.plan}}.\n\n{{> implementation._environment }}\n" });
    expect(f).toMatchObject({ file: "graphs/fix-bug/build.md", line: 7, detail: expect.stringContaining("{{>") });
  });

  test("reads that do not match the body: one the instructions use and reads: omits", () => {
    const f = failure({ "build.md": "---\nreads: [goal]\nwrites:\n  summary: text\n---\nBuild {{context.goal}}.\n\nFollow {{ context.plan }}.\n" });
    expect(f).toMatchObject({ file: "graphs/fix-bug/build.md", line: 2 });
    expect(f.detail).toContain('"plan" (graphs/fix-bug/build.md:8)');
  });

  test("reads that do not match the body: one reads: lists and the instructions never name", () => {
    const f = failure({ "build.md": "---\nreads:\n  - plan\n  - goal\nwrites:\n  summary: text\n---\nBuild {{context.plan}}.\n" });
    expect(f).toMatchObject({ file: "graphs/fix-bug/build.md", line: 4, detail: expect.stringContaining('"goal"') });
  });

  test("an unknown | filter", () => {
    const f = failure({ "build.md": "---\nwrites:\n  summary: text\n---\nBuild {{ context.plan | upper }}.\n" });
    expect(f).toMatchObject({ file: "graphs/fix-bug/build.md", line: 5, detail: expect.stringContaining('"upper"') });
  });

  test("an empty body — there is no library for it to mean", () => {
    const f = failure({ "build.md": "---\nwrites:\n  summary: text\n---\n\n" });
    expect(f).toMatchObject({ file: "graphs/fix-bug/build.md", line: 1, detail: expect.stringContaining("no instructions") });
  });

  test("a digraph named differently from its directory", () => {
    const f = failure({}, { name: "fix-bugs" });
    expect(f).toMatchObject({ file: "graphs/fix-bug/graph.dot", line: 1, detail: expect.stringContaining('"fix-bugs"') });
  });

  test("a condition on a key nothing declares, and a missing step file", () => {
    expect(failure({ "graph.dot": (s) => s.replace("verdict=pass", "verdit=pass") })).toMatchObject({ file: "graphs/fix-bug/graph.dot", line: 11 });
    expect(failure({ "graph.dot": (s) => s.replace('"build.md"', '"bulid.md"') })).toMatchObject({ file: "graphs/fix-bug/graph.dot", line: 5, detail: expect.stringContaining("bulid.md") });
  });

  test("a version that is not a whole number, and a directory with no graph.dot", () => {
    expect(failure({ "build.md": "---\nversion: two\nwrites:\n  summary: text\n---\nBuild {{context.plan}}.\n" })).toMatchObject({ file: "graphs/fix-bug/build.md", line: 2 });
    expect(() => compileGraphDot({ "plan.md": "x" }, { show })).toThrow(/graphs\/fix-bug\/graph\.dot:1: no graph file/);
  });
});
