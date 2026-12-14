/**
 * HOW-105 spike: graphs as DOT plus Markdown prompt files compile to the SAME Graph.
 *
 * The equivalence is checked against what graphs/spec-equivalence.test.ts pins TODAY, read
 * straight from its fixtures and never regenerated:
 *   quick-task        fixtures/pre-spec-shapes.json      (unchanged since the B1 conversion)
 *   implement-ticket  fixtures/tracker-shapes.json       (its shape moved on purpose in
 *                     HOW-115/117, then HOW-15's environment contract, then HOW-143's optional
 *                     issue tracker; spec-equivalence holds it against that sibling today)
 * and the pre-spec fixture's own hash is re-asserted so "never regenerated" is checked here too.
 */
import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildGraph, specProblems, isBlocking, type GraphSpec } from "../../core/graph-spec";
import { splitFrontMatter } from "../../core/template";
import { shapeOf } from "../../graphs/spec-shape";
import { spec as implementTicketSpec } from "../../graphs/implement-ticket";
import { compileGraphDir, DotSpikeError } from "./compile";
import { DotSyntaxError, parseDot } from "../../core/dot";

const REPO = join(import.meta.dir, "..", "..");
const PROMPTS = join(REPO, "prompts");
const FIXTURES = join(REPO, "graphs", "fixtures");
const PRE_SPEC_TEXT = readFileSync(join(FIXTURES, "pre-spec-shapes.json"), "utf8");
const PRE_SPEC = JSON.parse(PRE_SPEC_TEXT);
const TRACKER_SHAPES = JSON.parse(readFileSync(join(FIXTURES, "tracker-shapes.json"), "utf8"));

const compile = (name: string) => compileGraphDir(join(import.meta.dir, "graphs", name), { promptsDir: PROMPTS, root: REPO });
const shape = (spec: GraphSpec) => JSON.parse(JSON.stringify(shapeOf(buildGraph(spec))));

describe("the converted graphs compile to the Graph spec-equivalence pins today", () => {
  test("the pre-spec fixture is byte-for-byte what spec-equivalence pins", () => {
    expect(createHash("sha256").update(PRE_SPEC_TEXT).digest("hex")).toBe("62659ca913e97633f74fd9eab429a2dd89d36e67089ce78a60a8ad6b0e83edd9");
  });

  test("quick-task: shape equals pre-spec-shapes.json, validates, no blocking problem", () => {
    const { spec, notes } = compile("quick-task");
    expect({ "quick-task": shape(spec) }).toEqual({ "quick-task": PRE_SPEC["quick-task"] });
    expect(() => buildGraph(spec).validate()).not.toThrow();
    expect(specProblems(spec, { knownPrompts: ["quick-task.work"] }).filter(isBlocking)).toEqual([]);
    expect(notes).toEqual([]);
  });

  test("quick-task's inline body is byte-identical to the library prompt it replaces", () => {
    const { bodies } = compile("quick-task");
    expect(bodies["quick-task.work"]).toBe(splitFrontMatter(readFileSync(join(PROMPTS, "quick-task.work.md"), "utf8")).body);
  });

  test("implement-ticket: shape equals tracker-shapes.json, and validates", () => {
    const { spec } = compile("implement-ticket");
    expect({ "implement-ticket": shape(spec) }).toEqual({ "implement-ticket": TRACKER_SHAPES["implement-ticket"] });
    expect(() => buildGraph(spec).validate()).not.toThrow();
  });

  test("implement-ticket: the parsed spec IS graphs/implement-ticket.ts's, edge for edge", () => {
    // Stronger than the shape where the shape is lenient: edges in identical order (not just
    // rank), nodes in declaration order, every field's kind/scope/choices.
    const { spec } = compile("implement-ticket");
    const strip = (s: GraphSpec) => ({
      ...s,
      fields: [...s.fields].map(({ description: _d, ...f }) => f).sort((a, b) => a.key.localeCompare(b.key)),
    });
    expect(strip(spec)).toEqual(strip(implementTicketSpec));
  });

  test("implement-ticket: every step's prompt id is a real library prompt", () => {
    const { spec } = compile("implement-ticket");
    const missing = spec.nodes.flatMap((n) => (n.kind === "agent" && !existsSync(join(PROMPTS, `${n.prompt}.md`)) ? [n.prompt] : []));
    expect(missing).toEqual([]);
  });

  test("implement-ticket: probe_pr routes every PR state where spec-equivalence says", () => {
    const g = buildGraph(compile("implement-ticket").spec);
    const edges = g.def.edges.filter((e) => e.from === "delivery.probe_pr" && e.condition);
    const routeFor = (state: string) => {
      const hits = edges.filter((e) => e.condition!.test({ "pr.state": state } as any));
      expect([state, hits.length]).toEqual([state, 1]);
      return hits[0]!.to;
    };
    expect(routeFor("MERGED")).toBe("complete_ticket");
    expect(routeFor("CLOSED")).toBe("cleanup_closed");
    expect(routeFor("CONFLICTS")).toBe("delivery.resolve_conflicts");
    expect(routeFor("CHANGES_REQUIRED")).toBe("delivery.address_reviews");
    expect(routeFor("CI_FAILED")).toBe("delivery.fix_ci");
    expect(edges.filter((e) => e.condition!.test({ "pr.state": "OPEN" } as any))).toEqual([]);
    const qa = g.def.edges.find((e) => e.from === "qa.replay" && e.condition)!.condition!;
    expect(qa.test({ "qa.result": { status: "pending" } } as any)).toBe(true);
    expect(qa.test({ "qa.result": { status: "not-checked" } } as any)).toBe(false);
  });

  test("implement-ticket: the one read its instructions never name is reported, and only that", () => {
    // the report's finding (d): the front matter must declare it to keep the shape. Finding (c)
    // closed itself when HOW-15 named worktree.verify_command in implementation.implement v3.
    const { notes } = compile("implement-ticket");
    expect(notes.filter((n) => !n.message.startsWith("builder rule:")).map((n) => `${n.file}:${n.line} ${n.message}`)).toEqual([
      'tools/dot-spike/graphs/implement-ticket/delivery.publish.md:3 reads "acceptance", which the instructions never name',
    ]);
    // finding (4): every agent step is on a shared library prompt the builder would refuse a local graph
    expect(notes.filter((n) => n.message.startsWith("builder rule:")).length).toBe(16);
  });
});

describe("the DOT subset", () => {
  test("the ticket's proposed example parses, a chain expanding left to right", () => {
    const g = parseDot(TICKET_EXAMPLE, "fix_bug.dot");
    expect(g.id).toBe("fix_bug");
    expect(g.nodes.map((n) => n.id)).toEqual(["start", "plan", "build", "review", "done"]);
    expect(g.edges.map((e) => `${e.from}->${e.to}@${e.line}`)).toEqual(["start->plan@9", "plan->build@9", "build->review@9", "review->build@10", "review->done@11"]);
    expect(g.edges[3]!.attrs).toEqual([{ key: "condition", value: "verdict=reject", line: 10 }]);
  });

  const refused: Array<[string, string, number, RegExp]> = [
    ["strict", "strict digraph g { }", 1, /strict/],
    ["undirected graph", "graph g { }", 1, /digraph/],
    ["undirected edge", 'digraph g {\n  a\n  a -- b\n}', 3, /undirected/],
    ["subgraph", "digraph g {\n\n  subgraph x { a }\n}", 3, /subgraph/i],
    ["node defaults", "digraph g {\n  node [shape=box]\n}", 2, /defaults/],
    ["edge defaults", "digraph g {\n a\n\n  edge [color=red]\n}", 4, /defaults/],
    ["HTML label", "digraph g {\n  a [label=<b>x</b>]\n}", 2, /HTML/],
    ["port", "digraph g {\n  a:n -> b\n}", 2, /port/],
    ["unquoted dotted id", "digraph g {\n\n  a.b [prompt=x]\n}", 3, /quoted/],
    ["unclosed string", 'digraph g {\n  a [label="x\n]\n}', 2, /never closed/],
    ["second graph", "digraph g { }\ndigraph h { }", 2, /exactly one/],
    ["unclosed graph", "digraph g {\n  a\n", 3, /never closed/],
  ];
  for (const [what, src, line, msg] of refused)
    test(`refuses ${what}, naming the line`, () => {
      let e: unknown;
      try { parseDot(src, "x.dot"); } catch (err) { e = err; }
      expect(e).toBeInstanceOf(DotSyntaxError);
      expect({ file: (e as DotSyntaxError).file, line: (e as DotSyntaxError).line }).toEqual({ file: "x.dot", line });
      expect((e as DotSyntaxError).detail).toMatch(msg);
    });
});

// ---- errors name the file and the line -------------------------------------------------------

const TICKET_EXAMPLE = `digraph fix_bug {
  start  [shape=Mdiamond]
  plan   [prompt="plan.md"]
  build  [prompt="build.md", max_visits=3]
  review [prompt="review.md", read_only=true]
  done   [shape=Msquare]

  // plan, build and review in a row
  start -> plan -> build -> review
  review -> build [condition="verdict=reject"]
  review -> done  [condition="verdict=pass"]
}
`;
const TICKET_FILES: Record<string, string> = {
  "plan.md": "---\nwrites:\n  plan: text\n---\nPlan the fix for {{context.goal}}.\n",
  "build.md": "---\nwrites:\n  summary: text\n---\nBuild {{context.plan}}.\n",
  "review.md": "---\nwrites:\n  verdict: [pass, reject]\n---\nReview the diff against {{context.plan}}.\n",
};

/** A graph dir in a temp folder: the ticket's example with `edit` applied to one file. */
function scratch(edit: Record<string, string | ((s: string) => string)> = {}, graph = TICKET_EXAMPLE): string {
  const dir = mkdtempSync(join(tmpdir(), "dot-spike-"));
  const files: Record<string, string> = { "graph.dot": graph.replace("digraph fix_bug {", 'digraph "fix-bug" {\n  inputs = "goal"'), ...TICKET_FILES };
  for (const [f, change] of Object.entries(edit)) files[f] = typeof change === "function" ? change(files[f] ?? "") : change;
  for (const [f, text] of Object.entries(files)) writeFileSync(join(dir, f), text);
  return dir;
}

function failure(dir: string, promptsDir = PROMPTS): { file: string; line: number; detail: string } {
  try {
    compileGraphDir(dir, { promptsDir, root: dir });
  } catch (e) {
    if (e instanceof DotSpikeError) return { file: e.file, line: e.line, detail: e.detail };
    throw e;
  }
  throw new Error("expected a DotSpikeError");
}

describe("errors name the file and the line", () => {
  test("the ticket's example, as proposed, compiles and validates", () => {
    const dir = scratch();
    const { spec } = compileGraphDir(dir, { promptsDir: PROMPTS, root: dir });
    expect(spec.entry).toBe("plan");
    expect(spec.edges.map((e) => [e.from, e.to, e.when])).toEqual([
      ["plan", "build", undefined],
      ["build", "review", undefined],
      ["review", "build", { op: "equals", key: "verdict", value: "reject" }],
      ["review", "done", { op: "equals", key: "verdict", value: "pass" }],
    ]);
    expect(spec.fields.find((f) => f.key === "verdict")).toEqual({ key: "verdict", kind: "choice", scope: "sticky", choices: ["pass", "reject"] });
    expect(() => buildGraph(spec).validate()).not.toThrow();
  });

  test("an unknown attribute", () => {
    expect(failure(scratch({ "graph.dot": (s) => s.replace('max_visits=3', 'max_visits=3, retries=2') }))).toMatchObject({ file: "graph.dot", line: 5, detail: expect.stringContaining('"retries"') });
  });

  test("a condition on an undeclared key", () => {
    expect(failure(scratch({ "graph.dot": (s) => s.replace("verdict=pass", "verdit=pass") }))).toMatchObject({ file: "graph.dot", line: 12, detail: expect.stringContaining('"verdit"') });
  });

  test("a condition operand the field can never hold", () => {
    expect(failure(scratch({ "graph.dot": (s) => s.replace("verdict=pass", "verdict=passed") }))).toMatchObject({ file: "graph.dot", line: 12 });
  });

  test("== instead of =", () => {
    expect(failure(scratch({ "graph.dot": (s) => s.replace("verdict=pass", "verdict==pass") }))).toMatchObject({ file: "graph.dot", line: 12, detail: expect.stringContaining("use `=`") });
  });

  test("a missing prompt file", () => {
    expect(failure(scratch({ "graph.dot": (s) => s.replace('"build.md"', '"bulid.md"') }))).toMatchObject({ file: "graph.dot", line: 5, detail: expect.stringContaining("bulid.md") });
  });

  test("a body read missing from the front matter's reads, citing where the body uses it", () => {
    const f = failure(scratch({ "build.md": "---\nreads: [goal]\nwrites:\n  summary: text\n---\nBuild it.\n\nFollow {{ context.plan }}.\n" }));
    expect(f).toMatchObject({ file: "build.md", line: 2 });
    expect(f.detail).toContain('"plan" (build.md:8)');
  });

  test("a read hidden in an include is still derived, and named as coming through it", () => {
    const prompts = mkdtempSync(join(tmpdir(), "dot-spike-prompts-"));
    writeFileSync(join(prompts, "shared._bit.md"), "---\nid: shared._bit\nversion: 1\n---\nAlso see {{ context.plan }}.\n");
    const f = failure(scratch({ "build.md": "---\nreads: [goal]\nwrites:\n  summary: text\n---\nBuild {{ context.goal }}.\n{{> shared._bit }}\n" }), prompts);
    expect(f).toMatchObject({ file: "build.md", line: 2, detail: expect.stringContaining("an include (shared._bit)") });
  });

  test("conflicting field kinds name both files and lines", () => {
    const f = failure(scratch({ "build.md": "---\nwrites:\n  summary: text\n  plan: json per-visit\n---\nBuild {{context.plan}}.\n" }));
    expect(f).toMatchObject({ file: "build.md", line: 4 });
    expect(f.detail).toContain("plan.md:3");
  });

  test("a duplicate node", () => {
    expect(failure(scratch({ "graph.dot": (s) => s.replace("  done   [shape=Msquare]", '  done   [shape=Msquare]\n  plan [prompt="plan.md"]') }))).toMatchObject({ file: "graph.dot", line: 8, detail: expect.stringContaining("line 4") });
  });

  test("an edge to an unknown node", () => {
    expect(failure(scratch({ "graph.dot": (s) => s.replace("review -> done ", "review -> dne ") }))).toMatchObject({ file: "graph.dot", line: 12, detail: expect.stringContaining('"dne"') });
  });

  test("a front-matter mistake names the prompt file's own line", () => {
    expect(failure(scratch({ "review.md": "---\nwrites:\n  verdict: [pass, reject]\n  colour blue\n---\nReview.\n" }))).toMatchObject({ file: "review.md", line: 4 });
  });

  test("a DOT syntax error comes through as the same error, with the graph file's line", () => {
    expect(failure(scratch({ "graph.dot": (s) => s.replace("review -> done ", "review -- done ") }))).toMatchObject({ file: "graph.dot", line: 12 });
  });

  test("a structural problem the validator finds is placed on the step's line", () => {
    // `done` is a Finish step with an edge out of it — legal DOT, not a legal graph
    const f = failure(scratch({ "graph.dot": (s) => s.replace("review -> done  [condition=\"verdict=pass\"]", "review -> done  [condition=\"verdict=pass\"]\n  done -> plan") }));
    expect(f).toMatchObject({ file: "graph.dot", line: 7, detail: expect.stringContaining("Finish step") });
  });
});

test("the spike stays out of production: no code outside tools/ imports from tools/dot-spike", () => {
  // HOW-133 moved the parser and compiler into core/, where graphs/local.ts uses them; what is
  // left here (the converted built-ins and the library wrapper) is still nobody's dependency
  const out = Bun.spawnSync(["git", "grep", "-lE", String.raw`(from|import|require)\s*\(?\s*["'][^"']*tools/dot-spike`, "--", "*.ts", "*.tsx", ":!tools"], { cwd: REPO });
  expect(out.stdout.toString().trim()).toBe("");
  // and it is outside tsconfig's include, like tools/visual and tools/qa-spike
  const include = readFileSync(join(REPO, "tsconfig.json"), "utf8").match(/"include"\s*:\s*\[([^\]]*)\]/)?.[1];
  expect(include).toBeDefined();
  expect(include!.includes("tools")).toBe(false);
});
