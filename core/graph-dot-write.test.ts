/**
 * HOW-135: the DOT writer. The ticket's own test is the first describe — parse → write → parse
 * over every spec the builder can produce, with the second write byte-identical to the first.
 *
 * "Every spec the builder can produce" is taken from the builder itself: its four presets
 * (web/app/lib/spec-draft.ts PRESETS, bodies included), each of them after the palette adds a
 * step of every kind through the draft reducer, and one hand-built spec that uses every NodeSpec
 * property, every predicate op and every AgentConfig setting, with text chosen to break quoting.
 * The round trip is checked with the gate OFF (`verdict: false`): a draft with a step nothing
 * reaches yet must still be written faithfully — whether it may RUN is the save's verdict.
 */
import { describe, expect, test } from "bun:test";
import { AGENT_CONFIG_KEYS, type AgentConfig } from "./graph";
import { compileGraphDot } from "./graph-dot";
import { graphDotFiles, renderCondition, renderGraphDot } from "./graph-dot-write";
import { derivedReads, NODE_KINDS, parseGraphSpec, PREDICATE_OPS, type GraphSpec, type Predicate } from "./graph-spec";
import { draftReducer, newStep, PRESETS, STEP_KINDS, type Draft } from "../web/app/lib/spec-draft";

interface Case { label: string; spec: GraphSpec; bodies: Record<string, string>; versions?: Record<string, number> }

/** the spec a save would write: through the parser, with every agent's reads derived from its body */
function asSaved(spec: GraphSpec, bodies: Record<string, string>): GraphSpec {
  const parsed = parseGraphSpec(JSON.parse(JSON.stringify(spec)));
  if (!parsed.ok) throw new Error(parsed.error);
  return { ...parsed.spec, nodes: parsed.spec.nodes.map((n) => (n.kind === "agent" ? { ...n, reads: derivedReads(n, bodies[n.prompt] ?? "") } : n)) };
}

function presetCases(): Case[] {
  const out: Case[] = [];
  for (const preset of PRESETS) {
    const base: Draft = preset.build("made-here");
    out.push({ label: `preset ${preset.id}`, spec: asSaved(base.spec, base.prompts), bodies: base.prompts });
    for (const { kind } of STEP_KINDS) {
      const added = newStep(base.spec, kind, `New ${kind}`);
      // a fresh approval step names nothing yet, and a spec with one does not parse at all
      // (parseNode) — the form's next three answers are part of producing it
      const node = added.node.kind === "approval"
        ? { ...added.node, proposal: added.node.decision, base: added.node.feedback, redesignTo: base.spec.entry }
        : added.node;
      const draft = draftReducer(base, { type: "add-step", node, body: added.body, fields: added.fields, position: { x: -120.5, y: 64 } });
      out.push({ label: `preset ${preset.id} + a new ${kind} step`, spec: asSaved(draft.spec, draft.prompts), bodies: draft.prompts });
    }
  }
  return out;
}

const EVERY_CONFIG: AgentConfig = {
  harness: "codex", model: "gpt-5.2 (preview)", effort: "xhigh", permissionMode: "acceptEdits", maxTurns: 40, skills: ["tdd", "review"],
  turnTimeoutMs: 600000, stuckDetection: false, contextCap: 32000, contextRetries: 0,
  tools: { allow: ["Read", "Bash(git add *, git commit *)"], deny: ["WebFetch"] }, diagnostics: true,
};

const G = "every-thing";
const everything = (): Case => {
  const bodies = {
    [`${G}.plan`]: "---\nPlan {{ context.goal }} for {{ context.ticket }}.\n\n  indented \\ and \"quoted\"\n",
    [`${G}.shared`]: "Build {{ context.plan }}.",
  };
  const cond: Predicate[] = [
    { op: "equals", key: "verdict", value: "pass" },
    { op: "not-equals", key: "count", value: -2.5 },
    { op: "one-of", key: "note", values: ["yes, with changes", "no", "a b", "it's"] },
    { op: "is-true", key: "flag" },
    { op: "is-false", key: "flag" },
    { op: "is-empty", key: "note" },
    { op: "is-not-empty", key: "qa.result", path: "rows" },
    { op: "equals", key: "qa.result", path: "status", value: "not checked" },
    { op: "equals", key: "flag", value: false },
    { op: "equals", key: "note", value: "=odd" },
  ];
  const spec: GraphSpec = {
    version: 1,
    name: G,
    description: 'Says "hello" \\ and ends in a backslash \\\n# a line that starts like a comment\n// and another\nlast line \\',
    defaults: EVERY_CONFIG,
    fields: [
      { key: "goal", kind: "text", scope: "sticky", description: 'what to do — "in quotes"' },
      { key: "ticket", kind: "text", scope: "sticky" },
      { key: "unused", kind: "json", scope: "per-visit", description: "nothing writes this" },
      { key: "plan", kind: "text", scope: "cleared" },
      { key: "verdict", kind: "choice", scope: "per-visit", choices: ["pass", "needs work", ""] },
      { key: "count", kind: "number", scope: "sticky" },
      { key: "flag", kind: "boolean", scope: "sticky" },
      { key: "note", kind: "text", scope: "sticky" },
      { key: "qa.result", kind: "json", scope: "sticky" },
      { key: "decision", kind: "json", scope: "per-visit" },
      { key: "feedback", kind: "json", scope: "sticky" },
      { key: "worktree.clean", kind: "boolean", scope: "sticky" },
    ],
    inputs: ["goal"],
    optionalInputs: { ticket: "", note: "none given" },
    entry: "start",
    cycleStart: "start",
    drafted: { run: "draft-graph-abc123", draftHash: "sha256:0f", edited: true },
    nodes: [
      { id: "start", kind: "worktree", action: "create", writes: [], reads: [], title: "", position: { x: 0, y: 0 } },
      {
        id: "plan", kind: "agent", title: 'Plan "it" \\', class: "planning", prompt: `${G}.plan`, reads: [], writes: ["plan", "verdict"],
        maxVisits: 3, readOnly: true, requires: "approve", requiresAcceptance: true, changesFiles: false, reviewsWorkOf: ["build.one", "node"],
        browser: true, config: EVERY_CONFIG, position: { x: -12.25, y: 1e21 },
      },
      { id: "approve", kind: "approval", title: "Approve", proposal: "plan", base: "goal", decision: "decision", feedback: "feedback", redesignTo: "plan", position: { x: 5, y: 1e-7 } },
      { id: "build.one", kind: "agent", prompt: `${G}.shared`, reads: [], writes: ["note"] },
      { id: "node", kind: "agent", prompt: `${G}.shared`, reads: [], writes: ["note", "count"] },
      {
        id: "probe", kind: "command", title: "Probe", class: "delivery", reads: ["goal", "plan"], writes: ["flag", "qa.result"], timeoutMs: 90000, maxVisits: 12, changesFiles: false,
        run: 'set -e\necho "one" \\\n  two\\\\three\n# not a comment\nprintf \'{"flag": true}\\n\'\\',
      },
      { id: "fan", kind: "parallel", title: "Both at once", branches: ["probe", "settle"], join: "clean-up", concurrency: 2 },
      { id: "settle", kind: "wait", duration: "5m", backoff: ["10m", "30m"] },
      { id: "nap", kind: "wait", duration: "", backoff: [] },
      { id: "clean-up", kind: "worktree", title: "Clean up", action: "remove", writes: ["worktree.clean"] },
      { id: "done", kind: "terminal", outcome: "success", title: "Done", label: 'merged — "all good"', position: { x: 40, y: 320.5 } },
      { id: "gave-up", kind: "terminal", outcome: "failed" },
      { id: "stopped", kind: "terminal", outcome: "aborted", title: "" },
    ],
    edges: [
      { from: "start", to: "plan" },
      ...cond.map((when, i) => ({ from: "plan", to: i % 2 ? "done" : "approve", when })),
      { from: "plan", to: "gave-up" },
      { from: "approve", to: "build.one" },
      { from: "build.one", to: "node" },
      { from: "node", to: "fan" },
      { from: "clean-up", to: "done", when: { op: "is-true", key: "worktree.clean" } },
      { from: "clean-up", to: "stopped" },
      { from: "nap", to: "start" },
    ],
  };
  return { label: "every property, every op, every setting, hostile text", spec: asSaved(spec, bodies), bodies, versions: { [`${G}.plan`]: 7 } };
};

const CASES: Case[] = [...presetCases(), everything()];
const strip = (s: string | undefined) => (s ?? "").replace(/\s*$/, "");

describe("parse → write → parse over every spec the builder can produce", () => {
  test("the corpus is the builder's: every preset, every palette kind, and every kind, op and setting there is", () => {
    expect(PRESETS.length).toBeGreaterThanOrEqual(4);
    expect(CASES.length).toBe(PRESETS.length * (1 + STEP_KINDS.length) + 1);
    const all = everything().spec;
    expect([...new Set(all.nodes.map((n) => n.kind))].sort()).toEqual([...NODE_KINDS].sort());
    expect([...new Set(all.edges.flatMap((e) => (e.when ? [e.when.op] : [])))].sort()).toEqual([...PREDICATE_OPS].sort());
    for (const where of [all.defaults, all.nodes.find((n) => n.id === "plan" && n.kind === "agent" && n.config)])
      expect(Object.keys((where && "config" in where ? where.config : where) ?? {}).sort()).toEqual([...AGENT_CONFIG_KEYS].sort());
  });

  for (const c of CASES) {
    test(c.label, () => {
      // write
      const first = graphDotFiles(c.spec, c.bodies, { versions: c.versions });
      if (!first.ok) throw new Error(first.error);
      // parse: the same spec (places included) and the same instructions
      const back = compileGraphDot(first.files, { name: c.spec.name, verdict: false });
      expect(back.spec).toEqual(c.spec);
      for (const n of c.spec.nodes) if (n.kind === "agent") expect(strip(back.bodies[n.prompt])).toBe(strip(c.bodies[n.prompt]));
      // write again, from what was parsed: byte-identical
      const versions = Object.fromEntries(Object.entries(back.promptFiles).map(([id, f]) => [id, f.version]));
      const second = renderGraphDot(back.spec, back.bodies, { versions });
      expect(second).toEqual(first.files);
      expect(Object.keys(second).sort()).toEqual(Object.keys(first.files).sort());
      // and a third time through the checked entry point, to rule out a writer that only settles
      const third = graphDotFiles(back.spec, back.bodies, { versions });
      expect(third).toEqual({ ok: true, files: first.files });
    });
  }

  test("a saveable preset also passes the loader's gate as written", () => {
    const preset = PRESETS.find((p) => p.id !== "blank") ?? PRESETS[0]!;
    const draft = preset.build("gated");
    const files = graphDotFiles(asSaved(draft.spec, draft.prompts), draft.prompts);
    if (!files.ok) throw new Error(files.error);
    expect(() => compileGraphDot(files.files, { name: "gated" })).not.toThrow();
  });
});

describe("the standard layout", () => {
  const spec: GraphSpec = {
    version: 1,
    name: "fix-bug",
    description: "Fix one bug",
    defaults: { permissionMode: "auto" },
    fields: [
      { key: "goal", kind: "text", scope: "sticky" },
      { key: "plan", kind: "text", scope: "sticky", description: "the plan" },
      { key: "verdict", kind: "choice", scope: "per-visit", choices: ["pass", "reject"] },
    ],
    inputs: ["goal"],
    entry: "plan",
    nodes: [
      { id: "plan", kind: "agent", title: "Plan the fix", prompt: "fix-bug.plan", reads: ["goal"], writes: ["plan"], position: { x: 40, y: 120 } },
      { id: "review", kind: "agent", prompt: "fix-bug.review", reads: ["plan"], writes: ["verdict"], readOnly: true, maxVisits: 3, position: { x: 40, y: 240 } },
      { id: "probe.pr", kind: "command", run: "probe:pr", reads: [], writes: [] },
      { id: "done", kind: "terminal", outcome: "success", position: { x: 40, y: 360.5 } },
    ],
    edges: [
      { from: "plan", to: "review" },
      { from: "review", to: "plan", when: { op: "equals", key: "verdict", value: "reject" } },
      { from: "review", to: "probe.pr", when: { op: "one-of", key: "verdict", values: ["pass"] } },
      { from: "probe.pr", to: "done" },
    ],
  };
  const bodies = { "fix-bug.plan": "Plan the fix for {{ context.goal }}.\n\n\n", "fix-bug.review": "Review against {{ context.plan }}." };

  test("graph.dot and a step file, byte for byte", () => {
    const out = graphDotFiles(spec, bodies, { versions: { "fix-bug.review": 4 } });
    if (!out.ok) throw new Error(out.error);
    expect(Object.keys(out.files).sort()).toEqual(["graph.dot", "plan.md", "review.md"]);
    expect(out.files["graph.dot"]).toBe(`digraph "fix-bug" {
  description = "Fix one bug"
  permission_mode = auto
  inputs = "goal"

  "field:goal" [shape=note, kind=text, scope=sticky]
  "field:plan" [shape=note, kind=text, scope=sticky, description="the plan"]
  "field:verdict" [shape=note, kind=choice, scope="per-visit", choices="pass|reject"]

  start [shape=Mdiamond]

  plan [prompt="plan.md", label="Plan the fix", pos="40,120"]
  review [prompt="review.md", max_visits=3, read_only=true, pos="40,240"]
  "probe.pr" [run="probe:pr"]
  done [shape=Msquare, outcome=success, pos="40,360.5"]

  start -> plan
  plan -> review
  review -> plan [condition="verdict=reject"]
  review -> "probe.pr" [condition="verdict in [pass]"]
  "probe.pr" -> done
}
`);
    expect(out.files["plan.md"]).toBe("---\nwrites: [plan]\n---\nPlan the fix for {{ context.goal }}.\n");
    expect(out.files["review.md"]).toBe("---\nversion: 4\nwrites: [verdict]\n---\nReview against {{ context.plan }}.\n");
  });

  test("a shared step file says its id, and steps that write differently say so on their own lines", () => {
    const shared: GraphSpec = {
      ...spec,
      nodes: [
        ...spec.nodes.slice(0, 1),
        { id: "again", kind: "agent", prompt: "fix-bug.plan", reads: ["goal"], writes: [] },
        ...spec.nodes.slice(1),
      ],
      edges: [...spec.edges, { from: "again", to: "done" }],
    };
    const out = graphDotFiles(shared, bodies);
    if (!out.ok) throw new Error(out.error);
    expect(out.files["plan.md"]).toBe("---\nid: fix-bug.plan\n---\nPlan the fix for {{ context.goal }}.\n");
    expect(out.files["graph.dot"]).toContain('plan [prompt="plan.md", label="Plan the fix", writes="plan", pos="40,120"]');
    expect(out.files["graph.dot"]).toContain('again [prompt="plan.md"]');
  });

  test("a condition is the grammar parseCondition reads", () => {
    expect(renderCondition({ op: "equals", key: "qa.result", path: "status", value: "not checked" })).toBe('qa.result.status="not checked"');
    expect(renderCondition({ op: "one-of", key: "n", values: [1, 2.5] })).toBe("n in [1, 2.5]");
    expect(renderCondition({ op: "is-not-empty", key: "plan" })).toBe("plan is not empty");
  });
});

describe("what the format cannot hold refuses the save, in one sentence", () => {
  const base = (): GraphSpec => ({
    version: 1, name: "small", description: "", fields: [{ key: "v", kind: "choice", scope: "sticky", choices: ["a", "b"] }], inputs: [], entry: "work",
    nodes: [{ id: "work", kind: "agent", prompt: "small.work", reads: [], writes: ["v"] }, { id: "done", kind: "terminal", outcome: "success" }],
    edges: [{ from: "work", to: "done" }],
  });
  const bodies = { "small.work": "Do it." };
  const refusal = (spec: GraphSpec, b: Record<string, string> = bodies) => {
    const r = graphDotFiles(spec, b);
    if (r.ok) throw new Error("expected a refusal");
    return r.error;
  };

  test("it writes the plain one", () => {
    expect(graphDotFiles(base(), bodies).ok).toBe(true);
  });
  test("a choice containing the choice separator", () => {
    const spec = base();
    spec.fields[0]!.choices = ["a|b", "c"];
    expect(refusal(spec)).toMatch(/^"small" cannot be saved as a graph directory: the choice "a\|b" of the field `v` contains "\|"/);
  });
  test("an optional input whose default contains a comma", () => {
    expect(refusal({ ...base(), optionalInputs: { v: "a, b" } })).toContain('the default of the optional input `v` contains ","');
  });
  test("a step with no instructions", () => {
    expect(refusal(base(), {})).toContain("the step `work` has no instructions");
  });
  test("an operand whose type the field cannot give back — named by where it is", () => {
    const spec = base();
    spec.fields.push({ key: "t", kind: "text", scope: "sticky" });
    spec.edges = [{ from: "work", to: "done", when: { op: "equals", key: "t", value: 3 } }];
    expect(refusal(spec)).toContain("`edges[0].when.value` would not read back as it was written");
  });
  test("reads that are not the derived ones — a graph directory never states them", () => {
    const spec = base();
    (spec.nodes[0] as { reads: string[] }).reads = ["v"];
    expect(refusal(spec)).toContain("`nodes[0].reads");
  });
});
