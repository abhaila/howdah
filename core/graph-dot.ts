/**
 * A graph written as DOT plus Markdown (HOW-105 spike, promoted by HOW-133): one `graph.dot` and
 * a Markdown file per agent step, compiled to a `GraphSpec`. `GraphSpec` stays the internal form
 * (core/graph-spec.ts); only how a graph is WRITTEN changes.
 *
 * NODE-FREE, like graph-spec.ts, and for the same reason: the browser has to be able to parse a
 * graph too. So the directory arrives as DATA — `files`, file name to text — and this module
 * never touches a filesystem, `process`, or core/template.ts (which pulls node:crypto).
 * `graphs/local.ts` reads the directory and calls this; loading a DOT graph therefore runs no
 * code of the operator's, and needs no temp-dir import.
 *
 * Two modes, one compiler. With no `library` (the only mode production uses, for a LOCAL graph)
 * a step's instructions are inline: an empty body is an error, `{{> include }}` is an error, and
 * every blocking `specProblems` verdict is an error — the builder's own gate, bodies included.
 * With a `library` (tools/dot-spike only: the two converted built-ins and their equivalence test)
 * an empty body means the shared prompt of the same id and includes expand through it.
 *
 * Every error is a GraphDotError naming a file and a line, because the reader of the error is
 * someone with that file open. docs/designs/graph-dot-spike.md explains each format decision;
 * the short version:
 *
 *   graph attributes   description, entry, inputs, optional_inputs, cycle_start, the agent
 *                      defaults (CONFIG_ATTRS: harness, model, effort, permission_mode, …) and a
 *                      drafted graph's provenance (drafted_run, drafted_hash, drafted_edited)
 *   fields             `"field:<key>" [shape=note, kind=…, scope=…, choices="a|b", description=…]`
 *                      — the registry, in order (HOW-135). A graph that has one may write every
 *                      other mention of a field as a bare key
 *   start / finish     `shape=Mdiamond` is the start marker (its one edge names the entry);
 *                      `shape=Msquare` is a Finish step (`outcome=`, `title=`, `label=`)
 *   kind by attribute  prompt= agent, run= command, worktree= worktree, wait= wait,
 *                      proposal= approval, parallel= parallel
 *   agent fields       the prompt file's front matter: `id`, `version`, `writes` (typed, or a list
 *                      of bare keys), and optionally `reads`; or `writes="a, b"` on the node,
 *                      for two steps that share one file and write differently
 *   command fields     `writes="key:kind:scope:a|b, …"`, `reads="a, b"` on the node
 *   conditions         `condition="k=v" | "k!=v" | "k in [a, b]" | "k is true|false|empty|not empty"`;
 *                      no condition = the Otherwise; order in the file is priority
 *
 * HOW-135: core/graph-dot-write.ts is the other direction, and shares the tables below, so what
 * the builder can save is what this file can read.
 */
import { AGENT_CONFIG_KEYS, type AgentConfig } from "./graph";
import {
  buildGraph, coerceOperand, derivedReads, FIELD_KINDS, isBlocking, neutralSentence, parseAgentConfig, parseGraphSpec, promptIdFor,
  SCOPE_LABELS, SPEC_FIELD_KEY, SPEC_GRAPH_NAME, SPEC_NODE_ID, SPEC_PROMPT_ID, specProblems, unmatchableOperand,
  type EdgeSpec, type FieldKind, type FieldSpec, type GraphSpec, type NodeSpec, type Predicate,
} from "./graph-spec";
import { includeRefs, templateFilterProblems } from "./template-refs";
import type { Scope } from "./context";
import { DotSyntaxError, parseDot, type DotAttr, type DotNode } from "./dot";
import { entry, FrontMatterError, readPromptFile, type FmValue } from "./dot-frontmatter";

/** the graph file every DOT graph directory holds */
export const DOT_GRAPH_FILE = "graph.dot";

export class GraphDotError extends Error {
  constructor(readonly file: string, readonly line: number, readonly detail: string) {
    super(`${file}:${line}: ${detail}`);
  }
}

/** Something true about the graph that is not an error — an inline body that differs from the
 *  library's, a read the step declares that its instructions never name (library mode only). */
export interface CompileNote { file: string; line: number; message: string }

export interface CompiledGraphDot {
  spec: GraphSpec;
  /** by prompt id, the instructions each agent step runs (library mode: includes expanded) */
  bodies: Record<string, string>;
  notes: CompileNote[];
  /** by prompt id, the step file that holds it (as shown in errors) and its front-matter version */
  promptFiles: Record<string, { file: string; version: number }>;
}

/**
 * The shared prompt library, for a converted BUILT-IN only (tools/dot-spike). Production never
 * passes one: a local graph's instructions are inline, and a graph owns only `<graph>.<step>`.
 */
export interface GraphDotLibrary {
  /** how the library file of `id` is named in errors and notes */
  file(id: string): string;
  /** the library prompt's body and the line it starts on, or undefined when there is none */
  body(id: string): { text: string; bodyLine: number } | undefined;
  /** `body` with every `{{> include }}` expanded; throws with a message when one cannot be */
  expand(body: string, id: string): string;
  /** every prompt id the library holds */
  ids(): string[];
}

export interface GraphDotOptions {
  /** the name the graph must declare — its directory's (a local graph); omitted, any name */
  name?: string;
  /** how a file of the directory is named in errors (default: the bare file name) */
  show?: (fileName: string) => string;
  /** the DOT file inside the directory (default graph.dot) */
  dotFile?: string;
  library?: GraphDotLibrary;
  /**
   * HOW-135: `false` reads the files into a spec and stops — no `specProblems`, no `validate()`.
   * The writer's own round-trip check asks for this: it proves the FORMAT held the spec, which is
   * a different question from whether the graph may run (the save's verdict before it, and the
   * loader's gate after it, answer that one).
   */
  verdict?: false;
}

const SCOPES = Object.keys(SCOPE_LABELS) as Scope[];

type ConfigKey = (typeof AGENT_CONFIG_KEYS)[number];
/** how one AgentConfig setting is written: a bare word, quoted text, a whole number, true/false, or a comma list */
export interface ConfigAttr { attr: string; key: ConfigKey; sub?: "allow" | "deny"; type: "word" | "text" | "int" | "bool" | "list" }
/**
 * Every AgentConfig setting as an attribute, in the order the writer writes them — on the graph
 * (its defaults) and on an agent step (its own config). ONE table for the reader and the writer
 * (HOW-135), and the check under it fails tsc when core/graph.ts gains a setting this lacks.
 */
export const CONFIG_ATTRS = [
  { attr: "harness", key: "harness", type: "word" },
  { attr: "model", key: "model", type: "text" },
  { attr: "effort", key: "effort", type: "word" },
  { attr: "permission_mode", key: "permissionMode", type: "word" },
  { attr: "max_turns", key: "maxTurns", type: "int" },
  { attr: "skills", key: "skills", type: "list" },
  { attr: "turn_timeout_ms", key: "turnTimeoutMs", type: "int" },
  { attr: "stuck_detection", key: "stuckDetection", type: "bool" },
  { attr: "context_cap", key: "contextCap", type: "int" },
  { attr: "tools_allow", key: "tools", sub: "allow", type: "list" },
  { attr: "tools_deny", key: "tools", sub: "deny", type: "list" },
  { attr: "diagnostics", key: "diagnostics", type: "bool" },
  { attr: "context_retries", key: "contextRetries", type: "int" },
] as const satisfies readonly ConfigAttr[];
const EVERY_CONFIG_KEY_HAS_AN_ATTR: Exclude<ConfigKey, (typeof CONFIG_ATTRS)[number]["key"]> extends never ? true : never = true;
void EVERY_CONFIG_KEY_HAS_AN_ATTR;
const CONFIG_NAMES: readonly string[] = CONFIG_ATTRS.map((c) => c.attr);

/** the id of a field's line in graph.dot: `"field:<key>" [shape=note, …]` */
export const FIELD_NODE_PREFIX = "field:";
/** the start marker's id, and the one the writer uses when a step is itself called `start` */
export const START_MARKER = "start";
export const START_MARKER_ALT = "_start";
/** ids DOT reserves: one of these is always written quoted */
export const DOT_KEYWORDS = ["node", "edge", "graph", "digraph", "subgraph", "strict"];

const COMMON_ATTRS = ["shape", "label", "class", "pos"];
const AGENT_ATTRS = [...COMMON_ATTRS, "prompt", "writes", "max_visits", "read_only", "changes_files", "browser", "requires_acceptance", "reviews_work_of", "requires", ...CONFIG_NAMES];
const COMMAND_ATTRS = [...COMMON_ATTRS, "run", "reads", "writes", "max_visits", "changes_files", "timeout_ms"];
const WORKTREE_ATTRS = [...COMMON_ATTRS, "worktree", "reads", "writes"];
const WAIT_ATTRS = [...COMMON_ATTRS, "wait", "backoff"];
const APPROVAL_ATTRS = [...COMMON_ATTRS, "proposal", "base", "decision", "feedback", "redesign_to"];
const PARALLEL_ATTRS = [...COMMON_ATTRS, "parallel", "join", "concurrency"];
const TERMINAL_ATTRS = ["shape", "outcome", "title", "label", "pos"];
const START_ATTRS = ["shape", "label", "pos"];
const FIELD_ATTRS = ["shape", "kind", "scope", "choices", "description"];
const GRAPH_ATTRS = ["description", "entry", "inputs", "optional_inputs", "cycle_start", ...CONFIG_NAMES, "drafted_run", "drafted_hash", "drafted_edited"];
const PROMPT_FRONT = ["id", "version", "writes", "reads"];

type FieldDecl = { key: string; kind?: FieldKind; scope?: Scope; choices?: string[]; description?: string; file: string; line: number; fallback?: true };

/**
 * One graph directory, given as its files (`graph.dot` and the step `.md` files, by file name),
 * to the spec, the bodies and where each prompt came from. Throws a GraphDotError — the FIRST
 * problem, as the `.ts` loader reports one.
 */
export function compileGraphDot(files: Readonly<Record<string, string>>, opts: GraphDotOptions = {}): CompiledGraphDot {
  const show = opts.show ?? ((f: string) => f);
  const dotName = opts.dotFile ?? DOT_GRAPH_FILE;
  const dotFile = show(dotName);
  const err = (line: number, msg: string, file = dotFile): never => { throw new GraphDotError(file, line, msg); };
  const dotText = files[dotName];
  if (dotText === undefined) return err(1, `no graph file — a graph directory holds \`${dotName}\``);

  let dot;
  try {
    dot = parseDot(dotText, dotFile);
  } catch (e) {
    if (e instanceof DotSyntaxError) throw new GraphDotError(e.file, e.line, e.detail);
    throw e;
  }
  const notes: CompileNote[] = [];
  const bodies: Record<string, string> = {};
  const promptFiles: Record<string, { file: string; version: number }> = {};
  /** agent steps whose body is the shared library prompt (an empty body in their file) */
  const libraryBacked = new Set<string>();

  // ---- graph attributes ------------------------------------------------------------------
  if (!SPEC_GRAPH_NAME.test(dot.id)) err(dot.line, `the graph's name "${dot.id}" must be kebab-case (quote it: digraph "my-graph" { … })`);
  if (opts.name !== undefined && dot.id !== opts.name)
    err(dot.line, `the graph is called "${dot.id}" but its directory is "${opts.name}" — a graph is named after its directory`);
  const g = new Map<string, DotAttr>();
  for (const a of dot.attrs) {
    if (!GRAPH_ATTRS.includes(a.key)) err(a.line, `unknown graph attribute "${a.key}" — a graph takes ${GRAPH_ATTRS.join(", ")}`);
    if (g.has(a.key)) err(a.line, `graph attribute "${a.key}" is given twice (first at line ${g.get(a.key)!.line})`);
    g.set(a.key, a);
  }

  // ---- fields: declared where they are written, merged by key, conflicts named ------------
  const fields = new Map<string, FieldDecl>();
  // Not `declare`: Bun 1.3.14 (the version CI pins) parses a statement that begins `declare(`
  // as a TypeScript ambient declaration and drops it, so every input and command write vanished.
  const declareField = (d: FieldDecl) => {
    if (!SPEC_FIELD_KEY.test(d.key)) err(d.line, `"${d.key}" is not a valid field key`, d.file);
    const prev = fields.get(d.key);
    if (!prev) { fields.set(d.key, d); return; }
    // a bare key adds nothing to what is known, and neither does an input's default typing
    if (d.kind === undefined || d.fallback) return;
    if (prev.kind === undefined || prev.fallback) { fields.set(d.key, { ...d, line: d.line, file: d.file }); return; }
    const same = prev.kind === d.kind && prev.scope === d.scope && JSON.stringify(prev.choices ?? []) === JSON.stringify(d.choices ?? []);
    if (!same)
      err(d.line, `"${d.key}" is declared ${describeField(d)} here but ${describeField(prev)} at ${prev.file}:${prev.line} — one key has one kind and one scope`, d.file);
  };

  // HOW-135: the registry — `"field:<key>" [shape=note, …]` — read FIRST, so its order is the
  // order of the spec's fields and a field nothing writes can still be declared
  for (const n of dot.nodes) {
    const isNote = n.attrs.some((at) => at.key === "shape" && at.value === "note");
    if (!n.id.startsWith(FIELD_NODE_PREFIX)) {
      if (isNote) err(n.line, `shape=note declares a field, and a field's line is called "${FIELD_NODE_PREFIX}<key>" — "${n.id}" is not`);
      continue;
    }
    const key = n.id.slice(FIELD_NODE_PREFIX.length);
    const a = attrMap(n.attrs, err);
    if (!isNote) err(n.line, `"${n.id}" declares a field, so it is written [shape=note, kind=…, scope=…]`);
    only(n, a, FIELD_ATTRS, "a field", err);
    if (fields.has(key)) err(n.line, `field "${key}" is declared twice (first at line ${fields.get(key)!.line})`);
    const kindAttr = a.get("kind");
    if (!kindAttr) err(n.line, `field "${key}" needs a kind — ${FIELD_KINDS.join(", ")}`);
    const scopeAttr = a.get("scope");
    const at = (line: number, msg: string) => err(line, msg);
    declareField({
      key, file: dotFile, line: n.line,
      kind: fieldKind(kindAttr!.value, kindAttr!.line, at),
      scope: scopeAttr ? fieldScope(scopeAttr.value, scopeAttr.line, at) : "sticky",
      ...(a.get("choices") ? { choices: a.get("choices")!.value.split("|") } : {}),
      ...(a.get("description")?.value ? { description: a.get("description")!.value } : {}),
    });
  }

  const inputsAttr = g.get("inputs");
  const inputs = inputsAttr ? list(inputsAttr.value) : [];
  for (const k of inputs) declareField({ key: k, kind: "text", scope: "sticky", file: dotFile, line: inputsAttr!.line, fallback: true });
  let optionalInputs: Record<string, string> | undefined;
  const opt = g.get("optional_inputs");
  if (opt) {
    optionalInputs = {};
    for (const item of list(opt.value)) {
      const eq = item.indexOf("=");
      if (eq < 0) err(opt.line, `optional input "${item}" needs a default: \`${item}=\` for an empty one`);
      const key = item.slice(0, eq).trim();
      optionalInputs[key] = item.slice(eq + 1);
      declareField({ key, kind: "text", scope: "sticky", file: dotFile, line: opt.line, fallback: true });
    }
  }

  // ---- nodes -----------------------------------------------------------------------------
  const seen = new Map<string, DotNode>();
  const nodes: NodeSpec[] = [];
  const nodeLine = new Map<string, number>();
  let start: DotNode | undefined;

  for (const n of dot.nodes) {
    const before = seen.get(n.id);
    if (before) err(n.line, `step "${n.id}" is declared twice (first at line ${before.line}) — DOT would merge them, Howdah refuses`);
    seen.set(n.id, n);
    const a = attrMap(n.attrs, err);
    const shape = a.get("shape")?.value;
    if (shape !== undefined && !["box", "Mdiamond", "Msquare", "note"].includes(shape))
      err(a.get("shape")!.line, `shape "${shape}" means nothing here — box (a step), Mdiamond (the start), Msquare (a Finish step) or note (a field)`);
    if (n.id.startsWith(FIELD_NODE_PREFIX)) continue; // a field, read above

    if (shape === "Mdiamond") {
      only(n, a, START_ATTRS, "the start marker", err);
      if (start) err(n.line, `a second start marker (the first is "${start.id}" at line ${start.line})`);
      start = n;
      continue;
    }
    if (!SPEC_NODE_ID.test(n.id)) err(n.line, `step id "${n.id}" must be lowercase letters, digits, '.', '_' or '-', starting with a letter`);
    nodeLine.set(n.id, n.line);
    const base = {
      id: n.id,
      ...(shape === "Msquare" ? (a.get("title") ? { title: a.get("title")!.value } : {}) : a.get("label") ? { title: a.get("label")!.value } : {}),
      ...(a.get("class") ? { class: a.get("class")!.value } : {}),
      ...(a.get("pos") ? { position: point(a.get("pos")!, err) } : {}),
    };
    const kinds = ["prompt", "run", "worktree", "wait", "proposal", "parallel"].filter((k) => a.has(k));
    if (shape === "Msquare") kinds.push("shape=Msquare");
    if (kinds.length === 0) err(n.line, `step "${n.id}" has no kind — give it prompt=, run=, worktree=, wait=, proposal=, parallel= or shape=Msquare`);
    if (kinds.length > 1) err(n.line, `step "${n.id}" has two kinds (${kinds.join(" and ")})`);

    if (shape === "Msquare") {
      only(n, a, TERMINAL_ATTRS, "a Finish step", err);
      const outcome = a.get("outcome")?.value ?? "success";
      if (!["success", "failed", "aborted"].includes(outcome)) err(a.get("outcome")!.line, `outcome "${outcome}" — a Finish step ends success, failed or aborted`);
      nodes.push({
        id: n.id, kind: "terminal", outcome: outcome as "success",
        ...(base.title !== undefined ? { title: base.title } : {}),
        ...(a.get("label") ? { label: a.get("label")!.value } : {}), ...(base.position ? { position: base.position } : {}),
      });
    } else if (a.has("run")) {
      only(n, a, COMMAND_ATTRS, "a command step", err);
      const writes = writesAttr(a.get("writes"), dotFile, declareField, err);
      nodes.push({
        ...base, kind: "command", run: a.get("run")!.value,
        reads: a.get("reads") ? keys(a.get("reads")!, err) : [], writes,
        ...int(a, "timeout_ms", "timeoutMs", err), ...int(a, "max_visits", "maxVisits", err), ...falseFlag(a, "changes_files", "changesFiles", err),
      });
    } else if (a.has("worktree")) {
      only(n, a, WORKTREE_ATTRS, "a worktree step", err);
      const action = a.get("worktree")!;
      if (action.value !== "create" && action.value !== "remove") err(action.line, `worktree="${action.value}" — it is create or remove`);
      const writes = writesAttr(a.get("writes"), dotFile, declareField, err);
      nodes.push({ ...base, kind: "worktree", action: action.value as "create", writes, ...(a.get("reads") ? { reads: keys(a.get("reads")!, err) } : {}) });
    } else if (a.has("wait")) {
      only(n, a, WAIT_ATTRS, "a wait step", err);
      nodes.push({ ...base, kind: "wait", duration: a.get("wait")!.value, ...(a.get("backoff") ? { backoff: list(a.get("backoff")!.value) } : {}) });
    } else if (a.has("proposal")) {
      only(n, a, APPROVAL_ATTRS, "an approval step", err);
      const need = (attr: string): string => {
        const at = a.get(attr);
        if (!at || at.value === "") err(at?.line ?? n.line, `approval step "${n.id}" needs ${attr}= — it takes proposal, base, decision, feedback and redesign_to`);
        return at!.value;
      };
      nodes.push({ ...base, kind: "approval", proposal: need("proposal"), base: need("base"), decision: need("decision"), feedback: need("feedback"), redesignTo: need("redesign_to") });
    } else if (a.has("parallel")) {
      only(n, a, PARALLEL_ATTRS, "a parallel step", err);
      if (!a.has("join")) err(n.line, `parallel step "${n.id}" needs join= — the step that runs once every branch has finished`);
      nodes.push({ ...base, kind: "parallel", branches: list(a.get("parallel")!.value), join: a.get("join")!.value, ...int(a, "concurrency", "concurrency", err) });
    } else {
      only(n, a, AGENT_ATTRS, "an agent step", err);
      nodes.push(agentStep(n, a, base, { graph: dot.id, dotFile, files, library: opts.library, show, declareField, notes, bodies, promptFiles, libraryBacked, err }));
    }
  }

  // ---- edges -----------------------------------------------------------------------------
  const finalFields = (): FieldSpec[] =>
    [...fields.values()].map((d) => {
      if (d.kind === undefined || d.scope === undefined)
        err(d.line, `"${d.key}" is written here but nothing gives its kind and scope — write it as \`${d.key}:<kind>:<scope>\``, d.file);
      return { key: d.key, kind: d.kind!, scope: d.scope!, ...(d.choices ? { choices: d.choices } : {}), ...(d.description ? { description: d.description } : {}) };
    });
  const fieldList = finalFields();
  const byKey = new Map(fieldList.map((f) => [f.key, f]));

  let entryId = g.get("entry")?.value;
  const edges: EdgeSpec[] = [];
  for (const e of dot.edges) {
    for (const end of [e.from, e.to]) {
      if (!seen.has(end)) err(e.line, `edge ${e.from} -> ${e.to} names "${end}", which no node statement declares`);
      if (end.startsWith(FIELD_NODE_PREFIX)) err(e.line, `edge ${e.from} -> ${e.to} names "${end}", which is a field, not a step`);
    }
    const a = new Map<string, DotAttr>();
    for (const at of e.attrs) {
      if (at.key === "label") err(at.line, "an edge's label is derived from its condition — remove label=");
      if (at.key === "weight") err(at.line, "weight= is not used — the order of conditional edges in the file is their priority");
      if (at.key !== "condition") err(at.line, `unknown edge attribute "${at.key}" — an edge takes condition= and nothing else`);
      if (a.has(at.key)) err(at.line, `"${at.key}" is given twice on one edge`);
      a.set(at.key, at);
    }
    if (start && (e.to === start.id)) err(e.line, `nothing may lead back to the start marker "${start.id}"`);
    if (start && e.from === start.id) {
      if (a.has("condition")) err(e.line, "the start marker's edge cannot have a condition");
      if (entryId !== undefined) err(e.line, `the entry is given twice: entry="${entryId}" and the start marker's edge to "${e.to}"`);
      entryId = e.to;
      continue;
    }
    const cond = a.get("condition");
    if (cond && e.chainLength > 1) err(cond.line, "a condition on a chain applies to every edge in it — put a conditional edge on a line of its own");
    edges.push({ from: e.from, to: e.to, ...(cond ? { when: parseCondition(cond.value, byKey, (m) => err(cond.line, m)) } : {}) });
  }
  if (start && entryId === undefined) err(start.line, `the start marker "${start.id}" has no edge, so the graph has no entry`);
  if (entryId === undefined) err(dot.line, "the graph has no entry — add a `start [shape=Mdiamond]` with one edge, or entry=");

  const defaults = configFrom(g, err);
  const drafted = draftedFrom(g, err);

  const spec: GraphSpec = {
    version: 1,
    name: dot.id,
    description: g.get("description")?.value ?? "",
    ...(defaults ? { defaults } : {}),
    entry: entryId!,
    inputs,
    ...(optionalInputs ? { optionalInputs } : {}),
    ...(g.get("cycle_start") ? { cycleStart: g.get("cycle_start")!.value } : {}),
    fields: fieldList,
    nodes,
    edges,
    ...(drafted ? { drafted } : {}),
  };

  // ---- the same verdicts the builder runs, located back onto the DOT file ----------------
  const parsed = parseGraphSpec(JSON.parse(JSON.stringify(spec)));
  if (!parsed.ok) err(dot.line, `not a valid GraphSpec: ${parsed.error}`);
  if (opts.verdict === false) return { spec, bodies, notes, promptFiles };
  // A LOCAL graph gets the builder's whole verdict, bodies included (HOW-60: no include, reads
  // that match the instructions, no body nobody uses) and with no exemption. In library mode a
  // library-backed step (empty body) is filed under a shared id, which the ownership rule refuses
  // for a local graph; the built-ins are not held to it. Kept as a note — it is the spike
  // report's finding (4), shared prompts against a prompt file per graph.
  const library = opts.library;
  const verdict = library
    ? specProblems(spec, { knownPrompts: [...library.ids(), ...Object.keys(bodies)] })
    : specProblems(spec, { bodies });
  const blocking = verdict.filter(isBlocking).filter((p) => {
    if (!(library && p.node && libraryBacked.has(p.node) && p.message.includes("belongs to another graph"))) return true;
    notes.push({ file: dotFile, line: nodeLine.get(p.node) ?? dot.line, message: `builder rule: ${neutralSentence(p)}` });
    return false;
  });
  if (blocking[0]) err((blocking[0].node && nodeLine.get(blocking[0].node)) || dot.line, neutralSentence(blocking[0]));
  try {
    buildGraph(spec).validate();
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    const named = [...nodeLine.keys()].filter((id) => msg.includes(`"${id}"`) || msg.includes(`'${id}'`) || msg.includes(` ${id} `));
    err((named[0] && nodeLine.get(named[0])) || dot.line, `the graph does not validate: ${msg}`);
  }
  return { spec, bodies, notes, promptFiles };
}

// ---- agent steps ---------------------------------------------------------------------------

function agentStep(
  n: DotNode,
  a: Map<string, DotAttr>,
  base: { id: string; title?: string; class?: string; position?: { x: number; y: number } },
  ctx: {
    graph: string; dotFile: string; files: Readonly<Record<string, string>>; library: GraphDotLibrary | undefined; show: (fileName: string) => string;
    declareField: (d: FieldDecl) => void; notes: CompileNote[]; bodies: Record<string, string>;
    promptFiles: Record<string, { file: string; version: number }>; libraryBacked: Set<string>;
    err: (line: number, msg: string, file?: string) => never;
  },
): NodeSpec {
  const { err, library: lib } = ctx;
  const promptAttr = a.get("prompt")!;
  if (!promptAttr.value.endsWith(".md") || promptAttr.value.includes("/") || promptAttr.value.includes(".."))
    err(promptAttr.line, `prompt="${promptAttr.value}" must name a .md file in the graph's own directory`);
  const file = ctx.show(promptAttr.value);
  const text = ctx.files[promptAttr.value];
  if (text === undefined) return err(promptAttr.line, `step "${n.id}" names ${promptAttr.value}, which does not exist in the graph's directory`);
  const fail = (line: number, msg: string): never => err(line, msg, file);

  let pf;
  try {
    pf = readPromptFile(text, file);
  } catch (e) {
    if (e instanceof FrontMatterError) throw new GraphDotError(e.file, e.line, e.detail);
    throw e;
  }
  for (const en of pf.front.entries) if (!PROMPT_FRONT.includes(en.key)) fail(en.line, `unknown front-matter key "${en.key}" — a step's file takes ${PROMPT_FRONT.join(", ")}`);
  const idEntry = entry(pf.front, "id");
  // no id: the builder's own convention, `<graph>.<step>` — the one id the ownership rule allows
  const id = idEntry ? scalar(idEntry.value, "id", fail) : promptIdFor(ctx.graph, n.id);
  if (!SPEC_PROMPT_ID.test(id)) fail(idEntry?.line ?? 1, `prompt id "${id}" must be lowercase letters, digits, '.', '_' or '-'`);
  // a local graph writes only its own prompts (specProblems says so too; this names the line)
  if (!lib && !id.startsWith(`${ctx.graph}.`))
    fail(idEntry?.line ?? 1, `prompt id "${id}" belongs to another graph — "${ctx.graph}" owns the prompts called \`${ctx.graph}.<step>\` and no others (leave id: out for \`${promptIdFor(ctx.graph, n.id)}\`)`);
  const versionEntry = entry(pf.front, "version");
  const versionText = versionEntry ? scalar(versionEntry.value, "version", fail) : "1";
  if (!/^[1-9][0-9]*$/.test(versionText)) fail(versionEntry!.line, `version: ${versionText} — a positive whole number`);

  // the instructions: inline, or (library mode, empty) the shared library prompt of the same id
  const shared = lib?.body(id);
  let body: string;
  let bodyFile = file;
  let bodyLine = pf.bodyLine;
  if (pf.body.trim() === "") {
    if (!lib) return fail(idEntry?.line ?? 1, `step "${n.id}" has no instructions — write them in ${promptAttr.value}, under its front matter`);
    if (shared === undefined) return fail(idEntry?.line ?? 1, `the body is empty, which means the library prompt ${lib.file(id)} — and there is none`);
    body = shared.text;
    ctx.libraryBacked.add(n.id);
    bodyFile = lib.file(id);
    bodyLine = shared.bodyLine;
  } else {
    body = pf.body;
    if (shared !== undefined && shared.text !== body)
      ctx.notes.push({ file, line: pf.bodyLine, message: `the inline body differs from ${lib!.file(id)}, which is what a run would pin today` });
  }
  const lineOf = (needle: string) => bodyLine + Math.max(body.split("\n").findIndex((l) => l.includes(needle)), 0);
  let expanded = body;
  if (lib) {
    try {
      expanded = lib.expand(body, id);
    } catch (e) {
      throw new GraphDotError(bodyFile, lineOf("{{>"), e instanceof Error ? e.message : String(e));
    }
  } else {
    // inline bodies only: an include has no library to come from, and what is pinned must be
    // the text in this file
    if (body.includes("{{>"))
      fail(lineOf("{{>"), `the instructions include another prompt with \`{{> … }}\` — a local graph cannot; paste the text it needs here instead`);
    // HOW-37: an unknown `| filter` would render as if it were not there — the .ts path's check
    const bad = templateFilterProblems(body)[0];
    if (bad) fail(pf.bodyLine, bad);
  }
  if (ctx.bodies[id] !== undefined && ctx.bodies[id] !== expanded) fail(idEntry?.line ?? 1, `prompt id "${id}" is used by two steps with different bodies`);
  ctx.bodies[id] = expanded;
  ctx.promptFiles[id] ??= { file, version: Number(versionText) };

  // writes: the front matter, the one place a step's output fields are typed
  // (HOW-135) or a list of bare keys, when the graph's field registry types them; or, for two
  // steps that share this file and write differently, `writes="a, b"` on each step's own line
  const writesEntry = entry(pf.front, "writes");
  const writesOnNode = a.get("writes");
  if (writesEntry && writesOnNode) err(writesOnNode.line, `step "${n.id}" gives writes= here and ${promptAttr.value} gives writes: too — one or the other`);
  const writes: string[] = [];
  if (writesOnNode) {
    for (const key of keys(writesOnNode, err)) { writes.push(key); ctx.declareField({ key, file: ctx.dotFile, line: writesOnNode.line }); }
  } else if (writesEntry) {
    if (writesEntry.value.kind === "scalar") fail(writesEntry.line, "writes: is a block of `key: <kind> <scope>` lines, or a list of keys the graph's fields declare");
    if (writesEntry.value.kind === "list")
      for (const w of writesEntry.value.items) { writes.push(w.value); ctx.declareField({ key: w.value, file, line: w.line }); }
    else
      for (const w of (writesEntry.value as Extract<FmValue, { kind: "map" }>).entries) {
        writes.push(w.key);
        ctx.declareField({ key: w.key, file, line: w.line, ...fieldOf(w.key, w.value, fail) });
      }
  }
  const config = configFrom(a, err);

  const node = {
    ...base, kind: "agent" as const, prompt: id, reads: [] as string[], writes,
    ...int(a, "max_visits", "maxVisits", err),
    ...trueFlag(a, "read_only", "readOnly", err),
    ...falseFlag(a, "changes_files", "changesFiles", err),
    ...trueFlag(a, "browser", "browser", err),
    ...trueFlag(a, "requires_acceptance", "requiresAcceptance", err),
    ...(a.get("reviews_work_of") ? { reviewsWorkOf: list(a.get("reviews_work_of")!.value) } : {}),
    ...(a.get("requires")?.value ? { requires: a.get("requires")!.value } : {}),
    ...(config ? { config } : {}),
  };

  // reads: DERIVED from the instructions; a front-matter list may only order and add to them
  const derived = derivedReads(node, expanded);
  const readsEntry = entry(pf.front, "reads");
  if (!readsEntry) { node.reads = derived; return node; }
  if (readsEntry.value.kind !== "list") fail(readsEntry.line, "reads: is a list — [a, b] or `- a` lines");
  const declared = (readsEntry.value as Extract<FmValue, { kind: "list" }>).items;
  const dup = declared.find((r, i) => declared.findIndex((s) => s.value === r.value) !== i);
  if (dup) fail(dup.line, `"${dup.value}" is listed twice in reads`);
  for (const k of derived) {
    if (declared.some((r) => r.value === k)) continue;
    const where = referenceLine(body, k);
    const via = where >= 0 ? `${bodyFile}:${bodyLine + where}` : `an include (${includeRefs(body).join(", ")})`;
    fail(readsEntry.line, `the instructions use "${k}" (${via}) but reads: does not list it`);
  }
  for (const r of declared)
    if (!derived.includes(r.value)) {
      // the builder refuses a step that lists a read its instructions never use (HOW-60); the
      // converted built-ins keep theirs, as a note, because their shape is pinned with it
      if (!lib) fail(r.line, `reads "${r.value}", which the instructions never name — a step reads what its instructions use`);
      ctx.notes.push({ file, line: r.line, message: `reads "${r.value}", which the instructions never name` });
    }
  node.reads = declared.map((r) => r.value);
  return node;
}

/** `kind [scope]`, an inline list (a choice), or a block with kind / scope / choices / description */
function fieldOf(key: string, v: FmValue, fail: (line: number, msg: string) => never): Omit<FieldDecl, "key" | "file" | "line"> {
  if (v.kind === "list") return { kind: "choice", scope: "sticky", choices: v.items.map((i) => i.value) };
  if (v.kind === "scalar") {
    const [kind, scope, ...rest] = v.value.split(/\s+/);
    if (rest.length) fail(v.line, `"${key}: ${v.value}" — a one-line field is \`<kind> [<scope>]\``);
    return { kind: fieldKind(kind!, v.line, fail), scope: scope === undefined ? "sticky" : fieldScope(scope, v.line, fail) };
  }
  const get = (k: string) => v.entries.find((e) => e.key === k);
  for (const e of v.entries) if (!["kind", "scope", "choices", "description"].includes(e.key)) fail(e.line, `unknown field property "${e.key}" — kind, scope, choices or description`);
  const kindE = get("kind");
  if (!kindE) fail(v.line, `"${key}" needs a kind`);
  const kind = fieldKind(scalar(kindE!.value, "kind", fail), kindE!.line, fail);
  const scopeE = get("scope");
  const choicesE = get("choices");
  if (choicesE && choicesE.value.kind !== "list") fail(choicesE.line, "choices: is a list");
  if (kind === "choice" && !choicesE) fail(kindE!.line, `"${key}" is a choice with no choices`);
  if (kind !== "choice" && choicesE) fail(choicesE.line, `only a choice field has choices; "${key}" is ${kind}`);
  const desc = get("description");
  return {
    kind,
    scope: scopeE ? fieldScope(scalar(scopeE.value, "scope", fail), scopeE.line, fail) : "sticky",
    ...(choicesE ? { choices: (choicesE.value as Extract<FmValue, { kind: "list" }>).items.map((i) => i.value) } : {}),
    ...(desc ? { description: scalar(desc.value, "description", fail) } : {}),
  };
}

/** `key[:kind[:scope[:a|b]]]`, comma-separated — a command's or worktree's outputs */
function writesAttr(attr: DotAttr | undefined, file: string, declareField: (d: FieldDecl) => void, err: (line: number, msg: string) => never): string[] {
  if (!attr) return [];
  return list(attr.value).map((item) => {
    const [key, kind, scope, choices, ...rest] = item.split(":").map((s) => s.trim());
    if (rest.length || !key) err(attr.line, `"${item}" — a write is key[:kind[:scope[:a|b|c]]]`);
    declareField({
      key: key!, file, line: attr.line,
      ...(kind !== undefined ? { kind: fieldKind(kind, attr.line, err), scope: scope === undefined ? "sticky" : fieldScope(scope, attr.line, err) } : {}),
      ...(choices !== undefined ? { choices: choices.split("|") } : {}),
    });
    return key!;
  });
}

// ---- conditions ----------------------------------------------------------------------------

/**
 * The condition grammar, onto core's Predicate:
 *   k=v   k!=v   k in [a, b]   k is true   k is false   k is empty   k is not empty
 * A dotted reference resolves against the declared field keys, longest first, and what is left
 * is a `path` into a json value (`qa.result.status` = key `qa.result`, path `status`). A value
 * may be quoted with '…' or "…"; it is typed by the field's kind (coerceOperand), and one that
 * could never match the field is refused (unmatchableOperand) — the builder's own two rules.
 */
export function parseCondition(src: string, fields: Map<string, FieldSpec>, fail: (msg: string) => never): Predicate {
  const text = src.trim();
  let m: RegExpMatchArray | null;
  const ref = (r: string) => {
    const candidates = [...fields.keys()].filter((k) => r === k || r.startsWith(`${k}.`)).sort((x, y) => y.length - x.length);
    const key = candidates[0];
    if (key === undefined) return fail(`the condition reads "${r}", which no field declares`);
    const path = r.length > key.length ? r.slice(key.length + 1) : undefined;
    const field = fields.get(key)!;
    if (path !== undefined && field.kind !== "json") fail(`"${r}" reaches inside "${key}", but "${key}" is ${field.kind}, not json`);
    return { key, field, ...(path !== undefined ? { path } : {}) };
  };
  const typed = (raw: string, field: FieldSpec, path: string | undefined) => coerceOperand(unq(raw.trim()), path !== undefined ? "text" : field.kind);
  let p: Predicate;
  let field: FieldSpec;
  if ((m = text.match(/^(\S+)\s+is\s+(true|false|empty|not\s+empty)$/))) {
    const r = ref(m[1]!);
    field = r.field;
    const op = m[2] === "true" ? "is-true" : m[2] === "false" ? "is-false" : m[2] === "empty" ? "is-empty" : "is-not-empty";
    p = { op, key: r.key, ...(r.path ? { path: r.path } : {}) };
  } else if ((m = text.match(/^(\S+)\s+in\s+\[(.*)\]$/s))) {
    const r = ref(m[1]!);
    field = r.field;
    const values = splitOutside(m[2]!, '"', '"').filter((s) => s !== "");
    if (values.length === 0) fail("`in [ ]` needs at least one value");
    p = { op: "one-of", key: r.key, ...(r.path ? { path: r.path } : {}), values: values.map((v) => typed(v, r.field, r.path)) };
  } else if ((m = text.match(/^([^\s=!]+)\s*(==|!=|=)\s*(.+)$/s))) {
    if (m[2] === "==") fail("use `=` for equality — `k=v`, as Attractor writes it");
    const r = ref(m[1]!);
    field = r.field;
    p = { op: m[2] === "!=" ? "not-equals" : "equals", key: r.key, ...(r.path ? { path: r.path } : {}), value: typed(m[3]!, r.field, r.path) };
  } else {
    return fail(`cannot read the condition "${src}" — write k=v, k!=v, k in [a, b], or k is true|false|empty|not empty`);
  }
  const bad = p.path ? null : unmatchableOperand(p, field, "neutral");
  if (bad) fail(bad);
  return p;
}

// ---- small helpers ---------------------------------------------------------------------------

const unq = (s: string) => (s.length >= 2 && ((s[0] === "'" && s.at(-1) === "'") || (s[0] === '"' && s.at(-1) === '"')) ? s.slice(1, -1) : s);
const list = (v: string) => v.split(",").map((s) => s.trim()).filter((s) => s !== "");

/**
 * Split on the commas that are not between `open` and `close`, each item trimmed. A tool pattern
 * (`Bash(git add *, git commit *)`) and a quoted operand (`"yes, with changes"`) carry commas of
 * their own.
 */
export function splitOutside(v: string, open: string, close: string): string[] {
  const out: string[] = [];
  let depth = 0;
  let cur = "";
  for (const c of v) {
    if (c === "," && depth === 0) { out.push(cur.trim()); cur = ""; continue; }
    if (open === close) { if (c === open) depth = depth ? 0 : 1; }
    else if (c === open) depth++;
    else if (c === close && depth > 0) depth--;
    cur += c;
  }
  if (cur.trim() !== "" || out.length) out.push(cur.trim());
  return out;
}

/** one config attribute's text as the value parseAgentConfig is given (wrong text stays text, and is refused) */
function configRaw(c: ConfigAttr, text: string): unknown {
  if (c.type === "int") return /^(0|[1-9][0-9]*)$/.test(text) ? Number(text) : text;
  if (c.type === "bool") return text === "true" ? true : text === "false" ? false : text;
  if (c.type === "list") return splitOutside(text, "(", ")").filter((s) => s !== "");
  return text;
}

/** one setting out of an AgentConfig (or the raw object built for one), by its attribute */
export function configValue(config: AgentConfig | Record<string, unknown> | undefined, c: ConfigAttr): unknown {
  const v = (config as Record<string, unknown> | undefined)?.[c.key];
  return c.sub ? (v as Record<string, unknown> | undefined)?.[c.sub] : v;
}

/**
 * The CONFIG_ATTRS among `a`, as an AgentConfig — through `parseAgentConfig`, the one place a
 * config is narrowed, and an attribute that does not survive it unchanged is refused on its line:
 * a harness or effort Howdah does not know would otherwise be dropped without a word.
 */
function configFrom(a: Map<string, DotAttr>, err: (line: number, msg: string) => never): AgentConfig | undefined {
  const raw: Record<string, unknown> = {};
  for (const c of CONFIG_ATTRS as readonly ConfigAttr[]) {
    const at = a.get(c.attr);
    if (!at) continue;
    if (c.sub) raw[c.key] = { ...(raw[c.key] as object | undefined), [c.sub]: configRaw(c, at.value) };
    else raw[c.key] = configRaw(c, at.value);
  }
  const parsed = parseAgentConfig(raw);
  for (const c of CONFIG_ATTRS as readonly ConfigAttr[]) {
    const at = a.get(c.attr);
    if (at && JSON.stringify(configValue(parsed, c)) !== JSON.stringify(configValue(raw, c)))
      err(at.line, `${c.attr} "${at.value}" is not one Howdah knows`);
  }
  return parsed;
}

/** `drafted_run`, `drafted_hash` and `drafted_edited=true`: the provenance parseGraphSpec keeps, or a refusal */
function draftedFrom(g: Map<string, DotAttr>, err: (line: number, msg: string) => never): GraphSpec["drafted"] {
  const [run, hash, edited] = [g.get("drafted_run"), g.get("drafted_hash"), g.get("drafted_edited")];
  const any = run ?? hash ?? edited;
  if (!any) return undefined;
  if (!run?.value || !hash?.value) err(any.line, "a drafted graph names both the run that drafted it and the draft's hash — drafted_run= and drafted_hash=");
  if (edited && edited.value !== "true") err(edited.line, `drafted_edited=${edited.value} — it is true, or left out`);
  return { run: run!.value, draftHash: hash!.value, ...(edited ? { edited: true as const } : {}) };
}

function describeField(d: FieldDecl): string {
  return `${d.kind} ${d.scope}${d.choices ? ` [${d.choices.join(", ")}]` : ""}`;
}

function referenceLine(body: string, key: string): number {
  const esc = key.replace(/[.]/g, "\\.");
  const re = new RegExp(String.raw`\{\{\s*(?:#if\s+)?(?:context|inputs)\.${esc}\b`);
  return body.split("\n").findIndex((l) => re.test(l));
}

function attrMap(attrs: DotAttr[], err: (line: number, msg: string) => never): Map<string, DotAttr> {
  const m = new Map<string, DotAttr>();
  for (const a of attrs) {
    if (m.has(a.key)) err(a.line, `attribute "${a.key}" is given twice (first at line ${m.get(a.key)!.line})`);
    m.set(a.key, a);
  }
  return m;
}

function only(n: DotNode, a: Map<string, DotAttr>, allowed: string[], what: string, err: (line: number, msg: string) => never) {
  for (const at of a.values())
    if (!allowed.includes(at.key)) err(at.line, `unknown attribute "${at.key}" on ${what} ("${n.id}") — it takes ${allowed.join(", ")}`);
}

function keys(attr: DotAttr, err: (line: number, msg: string) => never): string[] {
  const out = list(attr.value);
  for (const k of out) if (!SPEC_FIELD_KEY.test(k)) err(attr.line, `"${k}" is not a valid field key`);
  return out;
}

function int(a: Map<string, DotAttr>, attr: string, prop: string, err: (line: number, msg: string) => never): Record<string, number> {
  const at = a.get(attr);
  if (!at) return {};
  if (!/^[1-9][0-9]*$/.test(at.value)) err(at.line, `${attr}=${at.value} — a positive whole number`);
  return { [prop]: Number(at.value) };
}

function trueFlag(a: Map<string, DotAttr>, attr: string, prop: string, err: (line: number, msg: string) => never): Record<string, true> {
  const at = a.get(attr);
  if (!at) return {};
  if (at.value !== "true" && at.value !== "false") err(at.line, `${attr}=${at.value} — true or false`);
  return at.value === "true" ? { [prop]: true } : {};
}

function falseFlag(a: Map<string, DotAttr>, attr: string, prop: string, err: (line: number, msg: string) => never): Record<string, false> {
  const at = a.get(attr);
  if (!at) return {};
  if (at.value !== "true" && at.value !== "false") err(at.line, `${attr}=${at.value} — true or false`);
  return at.value === "false" ? { [prop]: false } : {};
}

function point(at: DotAttr, err: (line: number, msg: string) => never): { x: number; y: number } {
  const m = at.value.match(/^\s*(-?[0-9.]+(?:e[-+]?[0-9]+)?)\s*,\s*(-?[0-9.]+(?:e[-+]?[0-9]+)?)\s*$/);
  const x = Number(m?.[1]);
  const y = Number(m?.[2]);
  if (!m || !Number.isFinite(x) || !Number.isFinite(y)) err(at.line, `pos="${at.value}" — two numbers, "x,y"`);
  return { x, y };
}

function scalar(v: FmValue, what: string, fail: (line: number, msg: string) => never): string {
  if (v.kind !== "scalar") return fail(v.line, `${what}: takes one value`);
  return v.value;
}

function fieldKind(k: string, line: number, fail: (line: number, msg: string) => never): FieldKind {
  if (!(FIELD_KINDS as readonly string[]).includes(k)) fail(line, `"${k}" is not a field kind — ${FIELD_KINDS.join(", ")}`);
  return k as FieldKind;
}

function fieldScope(s: string, line: number, fail: (line: number, msg: string) => never): Scope {
  if (!(SCOPES as string[]).includes(s)) fail(line, `"${s}" is not a scope — ${SCOPES.join(", ")}`);
  return s as Scope;
}
