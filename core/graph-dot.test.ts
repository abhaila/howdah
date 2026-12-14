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
    for (const f of ["graph-dot.ts", "graph-dot-write.ts", "dot.ts", "dot-frontmatter.ts"]) {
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

/**
 * HOW-135: what the format gained so that it can hold everything the builder produces. Each is
 * something core/graph-dot-write.ts writes; core/graph-dot-write.test.ts is the round trip, and
 * this is the reader's half — what each form means, and what it refuses.
 */
describe("HOW-135: the forms the writer needs", () => {
  const BUILT = `digraph "fix-bug" {
  description = "ends in a backslash \\\\"
  harness = codex
  model = "gpt-5.2"
  permission_mode = acceptEdits
  stuck_detection = false
  context_retries = 0
  tools_allow = "Read, Bash(git add *, git commit *)"
  inputs = "goal"
  drafted_run = "draft-graph-1"
  drafted_hash = "c53:01"
  drafted_edited = true

  "field:verdict" [shape=note, kind=choice, scope="per-visit", choices="pass|reject", description="the reviewer's word"]
  "field:goal" [shape=note, kind=json, scope=sticky]
  "field:plan" [shape=note, kind=text, scope=sticky]
  "field:decision" [shape=note, kind=json, scope="per-visit"]
  "field:feedback" [shape=note, kind=json, scope=sticky]
  "field:unused" [shape=note, kind=number, scope=cleared]

  start [shape=Mdiamond]

  plan [prompt="plan.md", effort=high, max_turns=12, skills="tdd, review"]
  approve [proposal="plan", label="Approve it", base="goal", decision="decision", feedback="feedback", redesign_to="plan"]
  build [prompt="build.md", writes="plan, verdict", requires="approve"]
  again [prompt="build.md", writes="verdict"]
  check [run="echo \\"hi\\" \\\\\n  there", reads="goal", writes="verdict"]
  both [parallel="check, nap", join="done", concurrency=2]
  nap [wait="5m"]
  done [shape=Msquare, outcome=success, title="Done", label="all good"]

  start -> plan
  plan -> approve
  approve -> build [condition="decision.outcome=\\"approved, with notes\\""]
  approve -> plan
  build -> both [condition="verdict in [pass, \\"reject\\"]"]
  build -> done
}
`;
  const BUILD_MD = "---\nid: fix-bug.build\n---\nBuild {{ context.plan }}.\n";
  const built = (edit: (s: string) => string = (s) => s, md = "---\nwrites: [plan]\n---\nPlan {{ context.goal }}.\n", buildMd = BUILD_MD) =>
    compileGraphDot({ "graph.dot": edit(BUILT), "plan.md": md, "build.md": buildMd }, { name: "fix-bug", show, verdict: false });
  const refused = (edit: (s: string) => string, md?: string, buildMd?: string) => {
    try { built(edit, md, buildMd); } catch (e) { if (e instanceof GraphDotError) return e; throw e; }
    throw new Error("expected a GraphDotError");
  };

  test("the registry gives the fields their order, and an input does not retype one", () => {
    const { spec } = built();
    expect(spec.fields).toEqual([
      { key: "verdict", kind: "choice", scope: "per-visit", choices: ["pass", "reject"], description: "the reviewer's word" },
      { key: "goal", kind: "json", scope: "sticky" },
      { key: "plan", kind: "text", scope: "sticky" },
      { key: "decision", kind: "json", scope: "per-visit" },
      { key: "feedback", kind: "json", scope: "sticky" },
      { key: "unused", kind: "number", scope: "cleared" },
    ]);
    expect(spec.inputs).toEqual(["goal"]);
  });

  test("defaults, a step's own config, and a drafted graph's provenance", () => {
    const { spec } = built();
    expect(spec.defaults).toEqual({ harness: "codex", model: "gpt-5.2", permissionMode: "acceptEdits", stuckDetection: false, contextRetries: 0, tools: { allow: ["Read", "Bash(git add *, git commit *)"] } });
    expect(spec.nodes.find((n) => n.id === "plan")).toMatchObject({ config: { effort: "high", maxTurns: 12, skills: ["tdd", "review"] } });
    expect(spec.drafted).toEqual({ run: "draft-graph-1", draftHash: "c53:01", edited: true });
    expect(spec.description).toBe("ends in a backslash \\");
  });

  test("an approval step, a parallel step, a Finish step's title, and writes on a step's own line", () => {
    const { spec, bodies } = built();
    const node = (id: string) => spec.nodes.find((n) => n.id === id);
    expect(node("approve")).toEqual({ id: "approve", kind: "approval", title: "Approve it", proposal: "plan", base: "goal", decision: "decision", feedback: "feedback", redesignTo: "plan" });
    expect(node("both")).toEqual({ id: "both", kind: "parallel", branches: ["check", "nap"], join: "done", concurrency: 2 });
    expect(node("done")).toEqual({ id: "done", kind: "terminal", outcome: "success", title: "Done", label: "all good" });
    // two steps, one file: the id is the file's, and each step says what IT writes
    expect(node("build")).toMatchObject({ prompt: "fix-bug.build", writes: ["plan", "verdict"], requires: "approve", reads: ["plan"] });
    expect(node("again")).toMatchObject({ prompt: "fix-bug.build", writes: ["verdict"], reads: ["plan"] });
    expect(node("plan")).toMatchObject({ prompt: "fix-bug.plan", writes: ["plan"], reads: ["goal"] });
    expect(Object.keys(bodies)).toEqual(["fix-bug.plan", "fix-bug.build"]);
    expect(node("check")).toMatchObject({ run: 'echo "hi" \\\n  there', reads: ["goal"], writes: ["verdict"] });
  });

  test("a quoted operand keeps its comma, in an equality and in a list", () => {
    const { spec } = built();
    expect(spec.edges[1]!.when).toEqual({ op: "equals", key: "decision", path: "outcome", value: "approved, with notes" });
    expect(spec.edges[3]!.when).toEqual({ op: "one-of", key: "verdict", values: ["pass", "reject"] });
  });

  test("each refusal, on its line", () => {
    expect(refused((s) => s.replace("harness = codex", "harness = gemini"))).toMatchObject({ line: 3, detail: 'harness "gemini" is not one Howdah knows' });
    expect(refused((s) => s.replace("effort=high", "effort=extreme"))).toMatchObject({ line: 23, detail: 'effort "extreme" is not one Howdah knows' });
    expect(refused((s) => s.replace("max_turns=12", "max_turns=0"))).toMatchObject({ line: 23, detail: 'max_turns "0" is not one Howdah knows' });
    expect(refused((s) => s.replace('  drafted_hash = "c53:01"\n', ""))).toMatchObject({ line: 10, detail: expect.stringContaining("drafted_run= and drafted_hash=") });
    expect(refused((s) => s.replace("drafted_edited = true", "drafted_edited = false"))).toMatchObject({ line: 12, detail: expect.stringContaining("it is true, or left out") });
    expect(refused((s) => s.replace('"field:plan" [shape=note, kind=text', '"field:plan" [shape=note, kind=prose'))).toMatchObject({ line: 16, detail: expect.stringContaining('"prose" is not a field kind') });
    expect(refused((s) => s.replace('"field:plan" [shape=note, ', '"field:plan" ['))).toMatchObject({ line: 16, detail: expect.stringContaining("[shape=note, kind=…, scope=…]") });
    expect(refused((s) => s.replace('"field:unused" [', '"field:goal" ['))).toMatchObject({ line: 19, detail: 'field "goal" is declared twice (first at line 15)' });
    expect(refused((s) => s.replace('"field:unused" [shape=note, kind=number, scope=cleared]', 'unused [shape=note, kind=number]'))).toMatchObject({ line: 19, detail: expect.stringContaining('a field\'s line is called "field:<key>"') });
    expect(refused((s) => s.replace("  build -> done\n", '  build -> "field:goal"\n'))).toMatchObject({ line: 38, detail: expect.stringContaining("which is a field, not a step") });
    expect(refused((s) => s.replace(', redesign_to="plan"', ""))).toMatchObject({ line: 24, detail: expect.stringContaining("needs redesign_to=") });
    expect(refused((s) => s.replace(', join="done"', ""))).toMatchObject({ line: 29, detail: expect.stringContaining("needs join=") });
    expect(refused((s) => s.replace('nap [wait="5m"]', 'nap [wait="5m", title="Nap"]'))).toMatchObject({ line: 30, detail: expect.stringContaining('unknown attribute "title" on a wait step') });
    // a step's writes are said once: in its file, or on its own line
    expect(refused((s) => s.replace('plan [prompt="plan.md", ', 'plan [prompt="plan.md", writes="plan", '))).toMatchObject({ line: 23, detail: expect.stringContaining("one or the other") });
    // a bare key is typed somewhere, or refused where it is written
    expect(refused((s) => s.replace('  "field:plan" [shape=note, kind=text, scope=sticky]\n', ""))).toMatchObject({ file: "graphs/fix-bug/plan.md", line: 2, detail: expect.stringContaining("nothing gives its kind and scope") });
  });

  test("the typed front matter of HOW-133 still reads, beside a registry that agrees — and is refused beside one that does not", () => {
    const typed = "---\nwrites:\n  plan: text\n---\nPlan {{ context.goal }}.\n";
    expect(built((s) => s, typed).spec.fields.find((f) => f.key === "plan")).toEqual({ key: "plan", kind: "text", scope: "sticky" });
    expect(refused((s) => s, typed.replace("plan: text", "plan: json"))).toMatchObject({ file: "graphs/fix-bug/plan.md", line: 3, detail: expect.stringContaining("one key has one kind and one scope") });
  });

  test("verdict: false reads a graph the gate would refuse — the writer's check is about the format", () => {
    const unreachable = (s: string) => s.replace("  plan -> approve\n", "");
    expect(() => compileGraphDot({ "graph.dot": unreachable(BUILT), "plan.md": "---\nwrites: [plan]\n---\nPlan {{ context.goal }}.\n", "build.md": BUILD_MD }, { name: "fix-bug", show })).toThrow(GraphDotError);
    expect(built(unreachable).spec.edges).toHaveLength(4);
  });
});
