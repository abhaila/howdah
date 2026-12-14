/**
 * HOW-135: a `GraphSpec` and its step instructions, WRITTEN as a graph directory — the other
 * direction of core/graph-dot.ts, and what the builder saves a new graph as. Node-free like its
 * neighbour: the directory leaves as DATA (`files`, file name to text) and graphs/builder.ts puts
 * it on disk.
 *
 * ONE STANDARD LAYOUT (docs/designs/graph-dot-spike.md, finding 7), so that save → reload → save
 * is byte-stable and a diff shows only what changed. `graph.dot`, two-space indent, one statement
 * per line, a blank line between blocks:
 *
 *   1. `digraph "<name>" {`
 *   2. graph attributes: description (always), the agent defaults in CONFIG_ATTRS order, inputs,
 *      optional_inputs, cycle_start, drafted_run / drafted_hash / drafted_edited
 *   3. the fields, in spec order: `"field:<key>" [shape=note, kind=…, scope=…, choices=…, description=…]`
 *   4. `start [shape=Mdiamond]` (`_start` when a step is itself called start)
 *   5. the steps, in spec order; attributes: the kind's own first, then label (the title), class,
 *      the rest of the kind's, an agent's config, and `pos="x,y"` last
 *   6. `start -> <entry>`, then one edge per line in spec order — never a chain
 *
 * Free text is always quoted; an enum, a boolean and a whole number are bare; an id is bare only
 * when DOT reads it bare. Inside quotes `\` is written `\\` and `"` is written `\"`, and a
 * newline is written as itself.
 *
 * A step file is `<prompt id without "<graph>.">.md`: front matter between `---` lines that are
 * ALWAYS written (so a body that itself starts with `---` is safe) holding `id:` only when a step
 * naming the file is not `<graph>.<step>`, `version:` only when it is not 1, and `writes: [a, b]`
 * only when there are any; then the instructions, trailing whitespace stripped, one final
 * newline. `reads:` is never written — it is derived from the instructions (HOW-139).
 *
 * THE WRITER CHECKS ITS OWN OUTPUT. `graphDotFiles` compiles what it rendered and compares it with
 * what it was given, then renders that again and compares the bytes. A value the format cannot
 * hold therefore refuses the save in one sentence; it is never written wrong.
 *
 * A NEW NodeSpec PROPERTY OR KIND FAILS tsc HERE: each kind is destructured down to an empty
 * rest, and the switch ends in `never`.
 */
import type { AgentConfig } from "./graph";
import { compileGraphDot, CONFIG_ATTRS, configValue, DOT_GRAPH_FILE, DOT_KEYWORDS, FIELD_NODE_PREFIX, GraphDotError, START_MARKER, START_MARKER_ALT, type ConfigAttr } from "./graph-dot";
import { parseGraphSpec, promptIdFor, type GraphSpec, type NodeSpec, type Point, type Predicate } from "./graph-spec";

export interface GraphDotWriteOptions {
  /** by prompt id, the version its step file already carries (kept; a new file is version 1) */
  versions?: Readonly<Record<string, number>>;
}

export type GraphDotFilesResult = { ok: true; files: Record<string, string> } | { ok: false; error: string };

// ---- quoting ---------------------------------------------------------------------------------

const BARE_ID = /^[A-Za-z_][A-Za-z0-9_]*$/;
/** free text: always quoted */
const quoted = (s: string) => `"${s.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
/** an id or an enum: bare when DOT reads it bare, quoted otherwise (a dot, a hyphen, a keyword) */
const word = (s: string) => (BARE_ID.test(s) && !DOT_KEYWORDS.includes(s.toLowerCase()) ? s : quoted(s));
const listed = (items: readonly string[]) => quoted(items.join(", "));

type Attr = [name: string, value: string] | null;
const attrs = (list: Attr[]) => list.filter((a): a is [string, string] => a !== null).map(([k, v]) => `${k}=${v}`).join(", ");
const text = (name: string, v: string | undefined): Attr => (v === undefined ? null : [name, quoted(v)]);
const num = (name: string, v: number | undefined): Attr => (v === undefined ? null : [name, String(v)]);
const flag = (name: string, v: boolean | undefined): Attr => (v === undefined ? null : [name, String(v)]);
const keysAttr = (name: string, v: readonly string[] | undefined, whenEmpty = false): Attr =>
  v === undefined || (v.length === 0 && !whenEmpty) ? null : [name, listed(v)];
const pos = (p: Point | undefined): Attr => (p ? ["pos", quoted(`${p.x},${p.y}`)] : null);

/** an AgentConfig as attributes, in CONFIG_ATTRS order — the graph's defaults and a step's own */
function configAttrs(config: AgentConfig | undefined): Array<[string, string]> {
  const out: Array<[string, string]> = [];
  for (const c of CONFIG_ATTRS as readonly ConfigAttr[]) {
    const v = configValue(config, c);
    if (v === undefined) continue;
    if (c.type === "list") { if ((v as string[]).length) out.push([c.attr, listed(v as string[])]); }
    else out.push([c.attr, c.type === "text" ? quoted(String(v)) : c.type === "word" ? word(String(v)) : String(v)]);
  }
  return out;
}

// ---- conditions ------------------------------------------------------------------------------

const PLAIN_OPERAND = /^[A-Za-z0-9_.\/-]+$/;
const operand = (v: string | number | boolean) => (typeof v !== "string" ? String(v) : PLAIN_OPERAND.test(v) ? v : `"${v}"`);

/** A predicate in the condition grammar — the inverse of core/graph-dot.ts `parseCondition`. */
export function renderCondition(p: Predicate): string {
  const ref = p.path ? `${p.key}.${p.path}` : p.key;
  switch (p.op) {
    case "equals": return `${ref}=${operand(p.value)}`;
    case "not-equals": return `${ref}!=${operand(p.value)}`;
    case "one-of": return `${ref} in [${p.values.map(operand).join(", ")}]`;
    case "is-true": return `${ref} is true`;
    case "is-false": return `${ref} is false`;
    case "is-empty": return `${ref} is empty`;
    case "is-not-empty": return `${ref} is not empty`;
    default: { const never: never = p; return never; }
  }
}

// ---- the directory ---------------------------------------------------------------------------

/** the step file a prompt id is written to: `<graph>.<step>` → `<step>.md` */
export function stepFileName(graph: string, promptId: string): string {
  const prefix = `${graph}.`;
  return `${promptId.startsWith(prefix) ? promptId.slice(prefix.length) : promptId}.md`;
}

type Agent = Extract<NodeSpec, { kind: "agent" }>;
const none = (_rest: Record<string, never>): void => {};

/**
 * The directory, in the standard layout. Pure, and it does not judge: `graphDotFiles` is the
 * entry point that proves the result reads back, and the only one a save should call.
 */
export function renderGraphDot(spec: GraphSpec, bodies: Readonly<Record<string, string>>, opts: GraphDotWriteOptions = {}): Record<string, string> {
  const agents = spec.nodes.filter((n): n is Agent => n.kind === "agent");
  const usersOf = (prompt: string) => agents.filter((n) => n.prompt === prompt);
  /** two steps sharing a file but not their outputs: each says its own, on its own line */
  const writesOnNode = (prompt: string) => new Set(usersOf(prompt).map((n) => JSON.stringify(n.writes))).size > 1;

  const step = (n: NodeSpec): string => {
    switch (n.kind) {
      case "agent": {
        const { id, kind: _k, title, class: cls, position, prompt, reads: _derived, writes, maxVisits, readOnly, requires, requiresAcceptance, changesFiles, reviewsWorkOf, browser, config, ...rest } = n;
        none(rest);
        return `${word(id)} [${attrs([
          ["prompt", quoted(stepFileName(spec.name, prompt))], text("label", title), text("class", cls),
          writesOnNode(prompt) ? keysAttr("writes", writes) : null,
          num("max_visits", maxVisits), flag("read_only", readOnly), flag("changes_files", changesFiles), flag("browser", browser),
          flag("requires_acceptance", requiresAcceptance), keysAttr("reviews_work_of", reviewsWorkOf), text("requires", requires),
          ...configAttrs(config), pos(position),
        ])}]`;
      }
      case "command": {
        const { id, kind: _k, title, class: cls, position, run, reads, writes, timeoutMs, maxVisits, changesFiles, ...rest } = n;
        none(rest);
        return `${word(id)} [${attrs([
          ["run", quoted(run)], text("label", title), text("class", cls), keysAttr("reads", reads), keysAttr("writes", writes),
          num("max_visits", maxVisits), flag("changes_files", changesFiles), num("timeout_ms", timeoutMs), pos(position),
        ])}]`;
      }
      case "worktree": {
        const { id, kind: _k, title, class: cls, position, action, writes, reads, ...rest } = n;
        none(rest);
        // `reads` present but empty is still a declaration (parseNode keeps it), so it is written
        return `${word(id)} [${attrs([["worktree", action], text("label", title), text("class", cls), keysAttr("reads", reads, true), keysAttr("writes", writes), pos(position)])}]`;
      }
      case "wait": {
        const { id, kind: _k, title, class: cls, position, duration, backoff, ...rest } = n;
        none(rest);
        return `${word(id)} [${attrs([["wait", quoted(duration)], text("label", title), text("class", cls), keysAttr("backoff", backoff, true), pos(position)])}]`;
      }
      case "approval": {
        const { id, kind: _k, title, class: cls, position, proposal, base, decision, feedback, redesignTo, ...rest } = n;
        none(rest);
        return `${word(id)} [${attrs([
          ["proposal", quoted(proposal)], text("label", title), text("class", cls),
          ["base", quoted(base)], ["decision", quoted(decision)], ["feedback", quoted(feedback)], ["redesign_to", quoted(redesignTo)], pos(position),
        ])}]`;
      }
      case "parallel": {
        const { id, kind: _k, title, class: cls, position, branches, join, concurrency, ...rest } = n;
        none(rest);
        return `${word(id)} [${attrs([["parallel", listed(branches)], text("label", title), text("class", cls), ["join", quoted(join)], num("concurrency", concurrency), pos(position)])}]`;
      }
      case "terminal": {
        const { id, kind: _k, title, class: _noClass, position, outcome, label, ...rest } = n;
        none(rest);
        return `${word(id)} [${attrs([["shape", "Msquare"], ["outcome", outcome], text("title", title), text("label", label), pos(position)])}]`;
      }
      default: { const never: never = n; return never; }
    }
  };

  const marker = spec.nodes.some((n) => n.id === START_MARKER) ? START_MARKER_ALT : START_MARKER;
  const graphAttrs: Array<[string, string]> = [
    ["description", quoted(spec.description)],
    ...configAttrs(spec.defaults),
    ...(spec.inputs.length ? [["inputs", listed(spec.inputs)] as [string, string]] : []),
    ...(spec.optionalInputs && Object.keys(spec.optionalInputs).length
      ? [["optional_inputs", listed(Object.entries(spec.optionalInputs).map(([k, d]) => `${k}=${d}`))] as [string, string]] : []),
    ...(spec.cycleStart !== undefined ? [["cycle_start", quoted(spec.cycleStart)] as [string, string]] : []),
    ...(spec.drafted
      ? [["drafted_run", quoted(spec.drafted.run)], ["drafted_hash", quoted(spec.drafted.draftHash)], ...(spec.drafted.edited ? [["drafted_edited", "true"]] : [])] as Array<[string, string]>
      : []),
  ];
  const blocks: string[][] = [
    graphAttrs.map(([k, v]) => `${k} = ${v}`),
    spec.fields.map((f) => `${quoted(FIELD_NODE_PREFIX + f.key)} [${attrs([
      ["shape", "note"], ["kind", word(f.kind)], ["scope", word(f.scope)],
      f.choices ? ["choices", quoted(f.choices.join("|"))] : null, text("description", f.description),
    ])}]`),
    [`${marker} [shape=Mdiamond]`],
    spec.nodes.map(step),
    [`${marker} -> ${word(spec.entry)}`, ...spec.edges.map((e) => `${word(e.from)} -> ${word(e.to)}${e.when ? ` [condition=${quoted(renderCondition(e.when))}]` : ""}`)],
  ];
  const files: Record<string, string> = {
    [DOT_GRAPH_FILE]: `digraph ${quoted(spec.name)} {\n${blocks.filter((b) => b.length).map((b) => b.map((l) => `  ${l}\n`).join("")).join("\n")}}\n`,
  };

  for (const prompt of new Set(agents.map((n) => n.prompt))) {
    const body = bodies[prompt];
    if (body === undefined) continue; // graphDotFiles reports the step that has no instructions
    const users = usersOf(prompt);
    const version = opts.versions?.[prompt] ?? 1;
    const writes = writesOnNode(prompt) ? [] : users[0]!.writes;
    const front = [
      ...(users.some((n) => promptIdFor(spec.name, n.id) !== prompt) ? [`id: ${prompt}`] : []),
      ...(version !== 1 ? [`version: ${version}`] : []),
      ...(writes.length ? [`writes: [${writes.join(", ")}]`] : []),
    ];
    files[stepFileName(spec.name, prompt)] = `---\n${front.map((l) => `${l}\n`).join("")}---\n${body.replace(/\s*$/, "")}\n`;
  }
  return files;
}

// ---- the writer's own check --------------------------------------------------------------------

/** where two JSON values first differ, as a path (`nodes[2].title`), or null when they do not */
function firstDifference(a: unknown, b: unknown, path: string): string | null {
  if (a === b) return null;
  if (Array.isArray(a) && Array.isArray(b)) {
    for (let i = 0; i < Math.max(a.length, b.length); i++) {
      const d = firstDifference(a[i], b[i], `${path}[${i}]`);
      if (d) return d;
    }
    return null;
  }
  if (typeof a === "object" && typeof b === "object" && a !== null && b !== null && !Array.isArray(a) && !Array.isArray(b)) {
    const [x, y] = [a as Record<string, unknown>, b as Record<string, unknown>];
    for (const k of [...new Set([...Object.keys(x), ...Object.keys(y)])].sort()) {
      const d = firstDifference(x[k], y[k], path ? `${path}.${k}` : k);
      if (d) return d;
    }
    return null;
  }
  return path || "the graph";
}

const canonical = (spec: GraphSpec) => parseGraphSpec(JSON.parse(JSON.stringify(spec)));
const stripped = (s: string | undefined) => (s ?? "").replace(/\s*$/, "");

/**
 * The directory for `spec` and its instructions (`bodies`, by prompt id), PROVEN: what was
 * rendered compiles back to the same spec and the same instructions, and writing that again
 * gives the same bytes. Otherwise nothing — a sentence saying what the format cannot hold.
 *
 * An agent step's `reads` must already be the derived ones (graphs/builder.ts `saveVerdict`
 * derives them), because a graph directory never states them.
 */
export function graphDotFiles(spec: GraphSpec, bodies: Readonly<Record<string, string>>, opts: GraphDotWriteOptions = {}): GraphDotFilesResult {
  const refuse = (why: string): GraphDotFilesResult => ({ ok: false, error: `"${spec.name}" cannot be saved as a graph directory: ${why}` });
  const want = canonical(spec);
  if (!want.ok) return refuse(want.error);

  // the two values the format has a separator for, named before the general check can call them a path
  for (const f of want.spec.fields)
    for (const c of f.choices ?? [])
      if (c.includes("|")) return refuse(`the choice "${c}" of the field \`${f.key}\` contains "|", which is what separates one choice from the next. Reword the choice.`);
  for (const [k, d] of Object.entries(want.spec.optionalInputs ?? {}))
    if (d.includes(",") || d !== d.trim())
      return refuse(`the default of the optional input \`${k}\` ${d.includes(",") ? 'contains ","' : "starts or ends with a space"}, which a list of inputs cannot hold. Change the default.`);
  for (const n of want.spec.nodes)
    if (n.kind === "agent" && stripped(bodies[n.prompt]) === "") return refuse(`the step \`${n.id}\` has no instructions.`);

  const files = renderGraphDot(want.spec, bodies, opts);
  let back;
  try {
    back = compileGraphDot(files, { name: want.spec.name, verdict: false });
  } catch (e) {
    if (e instanceof GraphDotError) return refuse(e.detail);
    throw e;
  }
  const got = canonical(back.spec);
  if (!got.ok) return refuse(got.error);
  const differs = firstDifference(want.spec, got.spec, "");
  if (differs) return refuse(`\`${differs}\` would not read back as it was written.`);
  const versions: Record<string, number> = {};
  for (const [id, body] of Object.entries(back.bodies)) {
    if (stripped(body) !== stripped(bodies[id])) return refuse(`the instructions \`${id}\` would not read back as they were written.`);
    versions[id] = back.promptFiles[id]?.version ?? 1;
    if (versions[id] !== (opts.versions?.[id] ?? 1)) return refuse(`the version of \`${id}\` would not read back as it was written.`);
  }
  const again = renderGraphDot(got.spec, back.bodies, { versions });
  if (firstDifference(files, again, "")) return refuse("writing it a second time gives different files.");
  return { ok: true, files };
}
