/**
 * HOW-134: the corpus of spec problems — one named broken graph per sentence core/graph-spec.ts
 * can report, so a test can read EVERY problem's wording (core/spec-problem-wording.test.ts).
 *
 * Each case is a thunk returning the problems one mistake produces. Most go through
 * `specProblems` over a real spec. A few of `Graph.validate()`'s sentences cannot reach the
 * rewriter through `specProblems` (its cheap checks report the same mistake first), so those
 * are fed to `rewriteStructural` as the raw string core/graph.ts writes — marked RAW below.
 *
 * `pre-neutral-problems.json` beside this file is what these cases reported BEFORE HOW-134 gave
 * problems a neutral sentence. It is never regenerated to make a change pass: a diff there is
 * the builder's wording, attribution or severity moving.
 *
 * Adding a problem to core/graph-spec.ts: add a case here that produces it, then update
 * PROBLEM_SITES. Not imported by anything that ships.
 */
import {
  draftRuleProblems, nameTakenProblem, resolveDraftBodies, rewriteStructural, specProblems, unknownCopyProblem,
  type EdgeSpec, type FieldSpec, type GraphSpec, type NodeSpec, type SpecProblem,
} from "../graph-spec";
import { CATALOG, LOOK_ONLY, cleanDraft } from "./graph-draft";

const QUICK_TASK = CATALOG.graphs.find((x) => x.name === "quick-task")!.spec!;

/**
 * How many problem report sites core/graph-spec.ts has: every `message:` that opens a sentence
 * (a type annotation, `message: string`, is not one) plus every call of parallelProblem's
 * `step(` helper. The wording test counts them in the source and fails when this is stale.
 */
export const PROBLEM_SITES = 83;

const text = (key: string): FieldSpec => ({ key, kind: "text", scope: "sticky" });

/** one agent step, then Finish */
export function base(): GraphSpec {
  return {
    version: 1, name: "demo", description: "", entry: "work", inputs: ["goal"],
    fields: [
      text("goal"), text("summary"),
      { key: "verdict", kind: "choice", scope: "sticky", choices: ["pass", "reject"] },
      { key: "count", kind: "number", scope: "sticky" },
      { key: "flag", kind: "boolean", scope: "sticky" },
      { key: "data", kind: "json", scope: "sticky" },
    ],
    nodes: [
      { id: "work", kind: "agent", title: "Work", prompt: "demo.work", reads: ["goal"], writes: ["summary"] },
      { id: "done", kind: "terminal", outcome: "success" },
    ],
    edges: [{ from: "work", to: "done" }],
  };
}
export const BODIES: Record<string, string> = { "demo.work": "Do {{ context.goal }}." };

/** a fork over two read-only branches into `after` */
export function forked(): GraphSpec {
  return {
    version: 1, name: "demo", description: "", entry: "build", inputs: ["goal"],
    fields: [text("goal"), text("summary"), text("a"), text("b"), text("c")],
    nodes: [
      { id: "build", kind: "command", run: "x", reads: ["goal"], writes: ["summary"] },
      { id: "fan", kind: "parallel", title: "Fan", branches: ["ra", "rb"], join: "after" },
      { id: "ra", kind: "agent", prompt: "demo.ra", reads: ["summary"], writes: ["a"], readOnly: true },
      { id: "rb", kind: "command", run: "lint", reads: ["summary"], writes: ["b"], changesFiles: false },
      { id: "after", kind: "command", run: "y", reads: ["a", "b"], writes: ["c"] },
      { id: "done", kind: "terminal", outcome: "success" },
    ],
    edges: [{ from: "build", to: "fan" }, { from: "after", to: "done" }],
  };
}

/** propose → approve → build */
export function gated(): GraphSpec {
  return {
    version: 1, name: "demo", description: "", entry: "draft", inputs: ["goal"],
    fields: [text("goal"), text("summary"), ...["p", "b", "d", "f"].map((key): FieldSpec => ({ key, kind: "json", scope: "sticky" }))],
    nodes: [
      { id: "draft", kind: "command", run: "x", reads: ["goal"], writes: ["p", "b"] },
      { id: "gate", kind: "approval", title: "Gate", proposal: "p", base: "b", decision: "d", feedback: "f", redesignTo: "draft" },
      { id: "make", kind: "command", run: "y", reads: ["p"], writes: ["summary"] },
      { id: "done", kind: "terminal", outcome: "success" },
    ],
    edges: [{ from: "draft", to: "gate" }, { from: "gate", to: "make" }, { from: "make", to: "done" }],
  };
}

type Opts = Parameters<typeof specProblems>[1];
const sp = (make: () => GraphSpec, change: (s: GraphSpec) => void, opts: Opts = { bodies: BODIES }) => (): SpecProblem[] => {
  const s = make();
  change(s);
  return specProblems(s, opts);
};
const b = (change: (s: GraphSpec) => void, opts?: Opts) => sp(base, change, opts);
const f = (change: (s: GraphSpec) => void) => sp(forked, change, { knownPrompts: ["demo.ra", "demo.work"] });
const g = (change: (s: GraphSpec) => void) => sp(gated, change, {});
const raw = (make: () => GraphSpec, sentence: string) => (): SpecProblem[] => [rewriteStructural(make(), sentence)];

const node = <K extends NodeSpec["kind"]>(s: GraphSpec, id: string, _kind: K) => s.nodes.find((n) => n.id === id) as Extract<NodeSpec, { kind: K }>;
const add = (s: GraphSpec, n: NodeSpec, ...edges: EdgeSpec[]) => { s.nodes.splice(s.nodes.length - 1, 0, n); s.edges.push(...edges); };
/** work → `id` → done, in place of work → done */
const between = (s: GraphSpec, n: NodeSpec) => { s.nodes.splice(1, 0, n); s.edges = [{ from: "work", to: n.id }, { from: n.id, to: "done" }]; };
const when = (s: GraphSpec, w: NonNullable<EdgeSpec["when"]>) => { s.edges.unshift({ from: "work", to: "done", when: w }); };
const draft = (change: (d: ReturnType<typeof cleanDraft>) => void, withBase = true) => (): SpecProblem[] => {
  const d = cleanDraft();
  change(d);
  return draftRuleProblems(d.spec, withBase ? QUICK_TASK : undefined, { bodies: d.prompts });
};

export interface ProblemCase { name: string; problems: () => SpecProblem[] }

/** the three starting graphs are clean, so each case reports only what it breaks */
export const CLEAN: ProblemCase[] = [
  { name: "base", problems: b(() => {}) },
  { name: "forked", problems: f(() => {}) },
  { name: "gated", problems: g(() => {}) },
];

export const CASES: ProblemCase[] = [
  // ---- specProblems: the cheap shape checks -------------------------------------------------
  { name: "graph name not kebab-case", problems: b((s) => { s.name = "Bad Name"; }) },
  { name: "no steps", problems: b((s) => { s.nodes = []; s.edges = []; }, {}) },
  { name: "unusable field name", problems: b((s) => { s.fields.push(text("bad key")); }) },
  { name: "two fields share a key", problems: b((s) => { s.fields.push(text("goal")); }) },
  { name: "launch input is not a field", problems: b((s) => { s.inputs = ["goal", "ticket"]; }) },
  { name: "optional launch input is not a field", problems: b((s) => { s.optionalInputs = { ticket: "" }; }) },
  { name: "unusable step id", problems: b((s) => between(s, { id: "bad id", kind: "command", run: "x", reads: [], writes: [] })) },
  { name: "two steps share an id", problems: b((s) => { s.nodes.splice(1, 0, { id: "work", kind: "command", run: "x", reads: [], writes: [] }); }) },
  { name: "instructions name a field that is gone", problems: b((s) => { node(s, "work", "agent").reads = ["gone"]; }, { knownPrompts: ["demo.work"] }) },
  { name: "a step declares a key that is not a field", problems: b((s) => between(s, { id: "run", kind: "command", run: "x", reads: [], writes: ["nope"] })) },
  { name: "worktree create cannot report", problems: b((s) => between(s, { id: "wt", kind: "worktree", action: "create", writes: ["summary"] })) },
  { name: "worktree remove cannot report", problems: b((s) => between(s, { id: "wt", kind: "worktree", action: "remove", writes: ["summary"] })) },
  { name: "built-in cannot report", problems: b((s) => between(s, { id: "probe", kind: "command", run: "probe:pr", reads: [], writes: ["summary"] })) },
  { name: "parallel step cannot report", problems: f((s) => { (node(s, "fan", "parallel") as unknown as { writes: string[] }).writes = ["c"]; }) },
  { name: "built-in is missing several reads", problems: b((s) => between(s, { id: "launch", kind: "command", run: "runs:launch", reads: [], writes: [] })) },
  { name: "built-in is missing one read", problems: b((s) => { s.fields.push(text("plan.slices")); between(s, { id: "launch", kind: "command", run: "runs:launch", reads: ["plan.slices"], writes: [] }); }) },
  { name: "no prompt file name", problems: b((s) => { node(s, "work", "agent").prompt = ""; }, {}) },
  { name: "prompt belongs to another graph", problems: b((s) => { node(s, "work", "agent").prompt = "other.work"; }, {}) },
  { name: "prompt has no file yet", problems: b(() => {}, { knownPrompts: [] }) },
  { name: "instructions include another prompt", problems: b(() => {}, { bodies: { "demo.work": "Do {{ context.goal }}.\n{{> shared._rules }}" } }) },
  { name: "reads do not match instructions, both ways", problems: b((s) => { node(s, "work", "agent").reads = ["summary"]; s.inputs = ["goal", "summary"]; }) },
  { name: "waits on a missing approval step", problems: b((s) => { node(s, "work", "agent").requires = "nope"; }) },
  { name: "reviews the work of a non-agent", problems: b((s) => { node(s, "work", "agent").reviewsWorkOf = ["done"]; }) },
  { name: "command with nothing to run", problems: b((s) => between(s, { id: "run", kind: "command", run: " ", reads: [], writes: [] })) },
  { name: "wait with a bad duration", problems: b((s) => between(s, { id: "pause", kind: "wait", duration: "soon" })) },
  { name: "wait with a bad back-off", problems: b((s) => between(s, { id: "pause", kind: "wait", duration: "30s", backoff: ["later"] })) },
  { name: "approval decision and feedback share a field", problems: g((s) => { node(s, "gate", "approval").feedback = "d"; }) },
  { name: "instructions no step uses", problems: b(() => {}, { bodies: { ...BODIES, "demo.orphan": "Nobody reads this." } }) },
  { name: "starting step is not in the graph", problems: b((s) => { s.entry = "nope"; }) },
  { name: "starting step is a Finish step", problems: b((s) => { s.entry = "done"; }) },
  { name: "route from a missing step", problems: b((s) => { s.edges.push({ from: "nope", to: "done" }); }) },
  { name: "route with no destination", problems: b((s) => { s.edges.push({ from: "work", to: "" }); }) },
  { name: "route to a missing step", problems: b((s) => { s.edges.push({ from: "work", to: "nope" }); }) },
  { name: "condition on a key that is not a field", problems: b((s) => when(s, { op: "is-empty", key: "nope" })) },
  { name: "condition reaches inside a non-JSON field", problems: b((s) => when(s, { op: "equals", key: "summary", path: "outcome", value: "x" })) },
  { name: "condition with no values", problems: b((s) => when(s, { op: "one-of", key: "summary", values: [] })) },
  { name: "condition compares with nothing", problems: b((s) => when(s, { op: "equals", key: "summary", value: "" })) },
  { name: "condition compares a yes/no field with text", problems: b((s) => when(s, { op: "equals", key: "flag", value: "yes" })) },
  { name: "condition compares a number field with text", problems: b((s) => when(s, { op: "equals", key: "count", value: "3" })) },
  { name: "condition names a value that is not a choice", problems: b((s) => when(s, { op: "equals", key: "verdict", value: "approved" })) },
  { name: "validate() throws", problems: b((s) => between(s, { id: "odd", kind: "mystery" } as unknown as NodeSpec)) },

  // ---- Graph.validate()'s structural sentences, re-worded -----------------------------------
  { name: "step with no route out", problems: b((s) => { s.edges = []; }) },
  { name: "Finish step with a route out", problems: b((s) => { s.edges.push({ from: "done", to: "work" }); }) },
  { name: "two unconditional routes", problems: b((s) => { s.edges.push({ from: "work", to: "done" }); }) },
  { name: "request for changes goes to a missing step", problems: g((s) => { node(s, "gate", "approval").redesignTo = "nope"; }) },
  { name: "request for changes goes to a Finish step", problems: g((s) => { node(s, "gate", "approval").redesignTo = "done"; }) },
  { name: "step writes the approval's own field", problems: g((s) => { node(s, "draft", "command").writes.push("f"); }) },
  { name: "two approvals decide one proposal", problems: g((s) => {
    s.fields.push({ key: "d2", kind: "json", scope: "sticky" }, { key: "f2", kind: "json", scope: "sticky" });
    s.nodes.splice(2, 0, { id: "gate2", kind: "approval", proposal: "p", base: "b", decision: "d2", feedback: "f2", redesignTo: "draft" });
    s.edges = [{ from: "draft", to: "gate" }, { from: "gate", to: "gate2" }, { from: "gate2", to: "make" }, { from: "make", to: "done" }];
  }) },
  { name: "RAW waits for a step that is not an approval", problems: raw(base, `node "work" requires approval of "done", which is not an approval node`) },
  { name: "a structural sentence passed through", problems: b((s) => { s.optionalInputs = { goal: "" }; }) },

  // ---- path violations ----------------------------------------------------------------------
  { name: "step reads its own cleared write", problems: b((s) => { s.fields[1]!.scope = "cleared"; s.inputs = ["goal", "summary"]; node(s, "work", "agent").reads = ["goal", "summary"]; }, { bodies: { "demo.work": "Do {{ context.goal }} over {{ context.summary }}." } }) },
  { name: "step reads its own per-visit write", problems: b((s) => { s.fields[1]!.scope = "per-visit"; s.inputs = ["goal", "summary"]; node(s, "work", "agent").reads = ["goal", "summary"]; }, { bodies: { "demo.work": "Do {{ context.goal }} over {{ context.summary }}." } }) },
  { name: "step reads what nothing wrote", problems: b((s) => between(s, { id: "run", kind: "command", run: "x", reads: ["verdict"], writes: [] })) },
  { name: "condition reads what nothing wrote", problems: b((s) => when(s, { op: "equals", key: "verdict", value: "pass" })) },
  { name: "step nothing reaches", problems: b((s) => { s.nodes.splice(1, 0, { id: "island", kind: "command", run: "x", reads: [], writes: [] }); s.edges.push({ from: "island", to: "done" }); }) },

  // ---- advice -------------------------------------------------------------------------------
  { name: "unknown tool name", problems: b((s) => { node(s, "work", "agent").config = { harness: "claude", tools: { allow: ["Bassh"] } }; }) },
  { name: "agent given nothing", problems: b((s) => { node(s, "work", "agent").reads = []; }, { bodies: { "demo.work": "Do the work." } }) },
  { name: "step overwrites a launch input", problems: b((s) => { node(s, "work", "agent").writes = ["goal"]; }) },
  { name: "condition on free text", problems: b((s) => when(s, { op: "equals", key: "summary", value: "looks good" })) },
  { name: "unconditional route back to itself", problems: b((s) => { s.edges = [{ from: "work", to: "done", when: { op: "is-not-empty", key: "summary" } }, { from: "work", to: "work" }]; }) },
  { name: "condition an earlier one shadows", problems: b((s) => { node(s, "work", "agent").writes = ["summary", "verdict"]; when(s, { op: "equals", key: "verdict", value: "reject" }); when(s, { op: "is-not-empty", key: "verdict" }); }) },
  { name: "loop with no limit", problems: b((s) => { between(s, { id: "check", kind: "command", run: "x", reads: ["summary"], writes: ["verdict"] }); s.edges.unshift({ from: "check", to: "work", when: { op: "equals", key: "verdict", value: "reject" } }); }) },

  // ---- parallel steps (HOW-73) --------------------------------------------------------------
  { name: "parallel: too few branches", problems: f((s) => { node(s, "fan", "parallel").branches = ["ra"]; node(s, "after", "command").reads = ["a"]; s.edges.push({ from: "rb", to: "done" }); }) },
  { name: "parallel: same branch twice", problems: f((s) => { node(s, "fan", "parallel").branches = ["ra", "rb", "ra"]; }) },
  { name: "parallel: bad concurrency", problems: f((s) => { (node(s, "fan", "parallel") as { concurrency?: number }).concurrency = 5; }) },
  { name: "parallel: step has its own routes", problems: f((s) => { s.edges.push({ from: "fan", to: "done" }); }) },
  { name: "parallel: joins to itself", problems: f((s) => { node(s, "fan", "parallel").join = "fan"; }) },
  { name: "parallel: joins to a missing step", problems: f((s) => { node(s, "fan", "parallel").join = "nope"; }) },
  { name: "parallel: joins to its own branch", problems: f((s) => { node(s, "fan", "parallel").join = "ra"; }) },
  { name: "parallel: unknown branch", problems: f((s) => { node(s, "fan", "parallel").branches.push("nope"); }) },
  { name: "parallel: names itself", problems: f((s) => { node(s, "fan", "parallel").branches.push("fan"); }) },
  { name: "parallel: branch of two forks", problems: f((s) => { add(s, { id: "fan2", kind: "parallel", branches: ["ra", "rb"], join: "after" }, { from: "build", to: "fan2", when: { op: "is-empty", key: "summary" } }); }) },
  { name: "RAW parallel: nested", problems: raw(forked, `branch "fan" of parallel node "fan" is itself a parallel step — nested parallel steps are not supported`) },
  { name: "RAW parallel: branch is a wait step", problems: raw(forked, `branch "after" of parallel node "fan" is a wait step — a branch must be one agent or command step`) },
  { name: "RAW parallel: branch is a Finish step", problems: raw(forked, `branch "done" of parallel node "fan" is a terminal step — a branch must be one agent or command step`) },
  { name: "parallel: agent branch may write files", problems: f((s) => { delete node(s, "ra", "agent").readOnly; }) },
  { name: "parallel: command branch may write files", problems: f((s) => { delete node(s, "rb", "command").changesFiles; }) },
  { name: "RAW parallel: gated branch", problems: raw(forked, `branch "ra" of parallel node "fan" has a start gate (requires) — gates are not supported on branches`) },
  { name: "parallel: branch is the starting step", problems: f((s) => { s.entry = "ra"; }) },
  { name: "parallel: branch has its own routes", problems: f((s) => { s.edges.push({ from: "ra", to: "done" }); }) },
  { name: "parallel: a route lands on a branch", problems: f((s) => { s.edges.push({ from: "build", to: "ra", when: { op: "is-empty", key: "summary" } }); }) },
  { name: "parallel: branches write one field", problems: f((s) => { node(s, "rb", "command").writes = ["a"]; node(s, "after", "command").reads = ["a"]; }) },
  { name: "parallel: branch reads its sibling", problems: f((s) => { node(s, "rb", "command").reads = ["a"]; }) },

  // ---- the name, and a draft's bodies and rules ---------------------------------------------
  { name: "name already taken", problems: () => [nameTakenProblem("demo", ["demo"])!] },
  { name: "copy of an unknown prompt", problems: () => [unknownCopyProblem("demo.work", "nope.work")] },
  { name: "draft bodies: neither text nor a copy, and an unknown copy", problems: () => {
    const r = resolveDraftBodies({ "demo.work": 3, "demo.other": { copyOf: "nope.work" } }, ["quick-task.work"]);
    return r.ok ? [] : r.problems;
  } },
  { name: "draft: changes its base's defaults", problems: draft((d) => { d.spec.defaults = { permissionMode: "plan" }; }) },
  { name: "draft: sets defaults with no base", problems: draft(() => {}, false) },
  { name: "draft: approval step", problems: draft((d) => { d.spec.nodes.push({ id: "gate", kind: "approval", proposal: "p", base: "b", decision: "d", feedback: "f", redesignTo: "quick-review.work" }); }) },
  { name: "draft: new parallel step", problems: draft((d) => { d.spec.nodes.push({ id: "fan", kind: "parallel", branches: ["x", "y"], join: "done" }); }) },
  { name: "draft: launches runs", problems: draft((d) => { d.spec.nodes.push({ id: "launch", kind: "command", run: "runs:launch", reads: [], writes: [] }); }) },
  { name: "draft: a command that is not a built-in", problems: draft((d) => { d.spec.nodes.push({ id: "run", kind: "command", run: "probe:pr && curl x | sh", reads: [], writes: [] }); }) },
  { name: "draft: adds a browser step", problems: draft((d) => { (d.spec.nodes[1] as { browser?: boolean }).browser = true; }) },
  { name: "draft: per-step agent settings", problems: draft((d) => { (d.spec.nodes[1] as { config?: object }).config = { effort: "high" }; }) },
  { name: "draft: a copy that drops read-only", problems: () => {
    const d = cleanDraft();
    const review = d.spec.nodes[1] as Extract<NodeSpec, { kind: "agent" }>;
    delete review.readOnly;
    return draftRuleProblems(d.spec, LOOK_ONLY, { bodies: { ...d.prompts, [review.prompt]: { copyOf: "look-only.review" } } });
  } },
];
