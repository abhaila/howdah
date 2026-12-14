/**
 * HOW-90: a run pins its GRAPH at start, the way OV-2 pins its prompts.
 *
 * `run-started` used to record only the graph's NAME, and resume loaded whatever graph had
 * that name today and pushed the logged writes through ITS declarations. Rename a step or a
 * context key and every parked run of that graph threw ("unknown node", a ContextError) on
 * resume; a smaller edit silently changed routing or scopes under a run the validator had
 * proved against a different graph.
 *
 * Now:
 *   - start records `run-started.graph_hash` — `proposalHash` over `graphShape()`, which is
 *     `graphs/spec-shape.ts` `shapeOf()` (everything about a compiled graph the engine can
 *     observe) minus the top-level description — and writes the shape to `graph-shape.json`
 *     and, for a graph built from a `GraphSpec`, the spec to `graph.json`, so the exact graph
 *     can be rebuilt with `buildGraph` and a mismatch can be explained step by step;
 *   - resume compares the expected hash with the graph it is about to run and, on a mismatch,
 *     parks `graph-changed` with a readable diff BEFORE any logged write is replayed, so it
 *     never throws;
 *   - the operator chooses, on the record (`graph-chosen`, the Temporal-versioning
 *     equivalent): continue on the PINNED graph (rebuilt from `graph.json`), or MIGRATE to the
 *     current one — refused while a dry run of the replay says the log does not fit it.
 *
 * A log with no `graph_hash` (written before HOW-90) is never checked: it resumes as before.
 *
 * HOW-139: THE HASH HAS A VERSION, AND A RUN KEEPS ITS OWN FOR LIFE. The order a step lists its
 * `reads` in is not behaviour — the engine keys them — but v1 hashed it, so a graph whose reads
 * are derived from its prompt bodies (`templateReads()` sorts) could never hash equal to the
 * same graph declared by hand. v2 sorts each step's `reads` before hashing and changes nothing
 * else. `run-started.graph_hash_version` says which one a run started on (absent = v1), and
 * EVERY comparison — resume, a jump, `--graph pinned`, `--graph current`, the co-pilot's stale
 * check — computes the current graph's hash at THAT version (`graphHashVersion(events)`), so a
 * run started before v2 existed is compared exactly as it always was and cannot park
 * `graph-changed` because the algorithm moved. A `graph-chosen` hash is at the run's version
 * too, which is why that event needs no version of its own.
 *
 * HOW-138: A GRAPH WRITTEN AS DOT IS PINNED AS IT WAS WRITTEN. Its directory — `graph.dot` and
 * its step files, the exact text the loader compiled — is copied to `graph/` in the run dir,
 * beside `graph.json`, and `--graph pinned` rebuilds from that copy first. It is a pin like
 * `graph.json`, not a fact of its own: no event records it, and it is believed only when what
 * it compiles to hashes to `run-started.graph_hash`. A copy that is missing, edited or no
 * longer compiles falls back to `graph.json` (every DOT graph has one, and a derived stacked
 * run has only that). The hash reads the compiled graph alone, so the same spec hashes the
 * same whichever format it was written in — the copy is never an input to it.
 * Node-specific (fs) on purpose — the engine and the CLI are its only callers.
 */
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { inputKeys, seededInputs, type Graph } from "../core/graph";
import type { Scope } from "../core/context";
import { buildGraph, type GraphSpec } from "../core/graph-spec";
import { compileGraphDot, DOT_GRAPH_FILE } from "../core/graph-dot";
import { canonicalJson, proposalHash } from "../core/proposal";
import { ContextStore } from "../core/context";
import { shapeOf } from "../graphs/spec-shape";
import type { LoggedEvent } from "../log/events";
import { replayState } from "./replay";
import { EventLog } from "../log/write";

/** the pseudo-writer of a run's inputs in the ContextStore */
export const INPUTS_NODE = "__inputs__";

export const GRAPH_SHAPE_FILE = "graph-shape.json";
export const GRAPH_SPEC_FILE = "graph.json";
/** HOW-138: the run dir's copy of a DOT graph's directory */
export const GRAPH_DOT_DIR = "graph";

export type GraphShape = ReturnType<typeof shapeOf>;

/** HOW-139: 1 = each step's `reads` hashed in declared order; 2 = sorted first */
export type GraphHashVersion = 1 | 2;
/** the version a NEW run starts on */
export const GRAPH_HASH_VERSION = 2 satisfies GraphHashVersion;

/**
 * What the hash covers: the engine-observable shape. The description is prose, not behaviour.
 * v1 is the HOW-90 expression, kept verbatim — live runs are compared against it. v2 is the same
 * shape with each step's `reads` in code-unit order (locale-free); nothing else is sorted, added
 * or dropped.
 */
export function graphShape(g: Graph<any>, version: GraphHashVersion = GRAPH_HASH_VERSION): Omit<GraphShape, "description"> {
  const { description: _description, ...rest } = shapeOf(g);
  if (version === 1) return rest;
  const nodes = Object.fromEntries(
    Object.entries(rest.nodes as Record<string, Record<string, unknown>>).map(([id, n]) => [
      id,
      Array.isArray(n.reads) ? { ...n, reads: [...(n.reads as string[])].sort() } : n,
    ]),
  );
  return { ...rest, nodes } as Omit<GraphShape, "description">;
}

export function graphHash(g: Graph<any>, version: GraphHashVersion = GRAPH_HASH_VERSION): string {
  return proposalHash(graphShape(g, version));
}

/**
 * HOW-139: the hash version this run started on, which every later comparison uses. Absent is
 * v1 (every log before the version existed). A version this code does not know also reads as
 * v1: it cannot compute that hash, so the run parks `graph-changed` rather than throwing.
 */
export function graphHashVersion(events: readonly LoggedEvent[]): GraphHashVersion {
  const started = events.find((e) => e.type === "run-started");
  return started?.type === "run-started" && started.graph_hash_version === 2 ? 2 : 1;
}

/**
 * Write the shape (always, at the version a new run starts on), the spec (when the graph has
 * one) and, HOW-138, the DOT directory the graph was compiled from (when it was) into the run dir.
 */
export function pinGraph(runDir: string, g: Graph<any>, dotFiles?: Readonly<Record<string, string>>): void {
  writeFileSync(join(runDir, GRAPH_SHAPE_FILE), JSON.stringify(graphShape(g, GRAPH_HASH_VERSION), null, 2) + "\n");
  if (g.def.spec) writeFileSync(join(runDir, GRAPH_SPEC_FILE), JSON.stringify(g.def.spec, null, 2) + "\n");
  if (!dotFiles) return;
  // the loader only ever hands over bare file names; anything else is not written anywhere
  for (const f of Object.keys(dotFiles))
    if (f === "" || f === "." || f === ".." || f.includes("/") || f.includes("\\"))
      throw new Error(`cannot pin graph file "${f}": not a bare file name`);
  const dir = join(runDir, GRAPH_DOT_DIR);
  // cleared first: a start that died before `run-started` must not leave a stale step file behind
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  for (const [f, text] of Object.entries(dotFiles)) writeFileSync(join(dir, f), text);
}

/** the hash the run was started on, or null for a pre-HOW-90 log */
export function startedGraphHash(events: readonly LoggedEvent[]): string | null {
  const started = events.find((e) => e.type === "run-started");
  return started?.type === "run-started" ? (started.graph_hash ?? null) : null;
}

export function latestGraphChoice(events: readonly LoggedEvent[]): Extract<LoggedEvent, { type: "graph-chosen" }> | null {
  const c = events.findLast((e) => e.type === "graph-chosen");
  return c?.type === "graph-chosen" ? c : null;
}

/** the hash resume must find: the operator's latest choice, else the start's; null = never checked */
export function expectedGraphHash(events: readonly LoggedEvent[]): string | null {
  return latestGraphChoice(events)?.hash ?? startedGraphHash(events);
}

/** HOW-138: the graph compiled from the run dir's copy of its DOT directory; null when there is none, throws when it does not compile */
function pinnedDotGraph(runDir: string, name: string): Graph<any> | null {
  const dir = join(runDir, GRAPH_DOT_DIR);
  if (!existsSync(join(dir, DOT_GRAPH_FILE))) return null;
  const files: Record<string, string> = {};
  // the loader's own filter (graphs/local.ts loadDotGraph)
  for (const f of readdirSync(dir))
    if ((f === DOT_GRAPH_FILE || f.endsWith(".md")) && statSync(join(dir, f)).isFile()) files[f] = readFileSync(join(dir, f), "utf8");
  return buildGraph(compileGraphDot(files, { name }).spec);
}

/**
 * The pinned graph — rebuilt from the copy of its DOT directory (HOW-138) when there is one,
 * else from `graph.json` — and only if it still hashes to what the run started on. A pin that
 * is missing, does not build or hashes differently is skipped, never trusted.
 */
export function pinnedGraph(runDir: string, events: readonly LoggedEvent[]): Graph<any> | null {
  const started = events.find((e) => e.type === "run-started");
  const want = startedGraphHash(events);
  if (want === null || started?.type !== "run-started") return null;
  const version = graphHashVersion(events);
  const specPath = join(runDir, GRAPH_SPEC_FILE);
  const candidates: Array<() => Graph<any> | null> = [
    () => pinnedDotGraph(runDir, started.graph),
    () => (existsSync(specPath) ? buildGraph(JSON.parse(readFileSync(specPath, "utf8")) as GraphSpec) : null),
  ];
  for (const build of candidates) {
    try {
      const g = build();
      if (!g || graphHash(g, version) !== want) continue;
      g.validateOrThrow();
      return g;
    } catch {
      // an unusable pin: try the next one
    }
  }
  return null;
}

/** the graph a resume runs on: the pinned one when the operator chose it, else the current one */
export function resumeGraph(runDir: string, events: readonly LoggedEvent[], current: Graph<any>): Graph<any> {
  if (latestGraphChoice(events)?.use !== "pinned") return current;
  return pinnedGraph(runDir, events) ?? current;
}

/** the ContextStore declarations a graph implies, with its inputs written by INPUTS_NODE */
export function contextDeclarations(g: Graph<any>): Record<string, { scope: Scope; writer: string[] }> {
  const declared = g.declarations() as Record<string, { scope: Scope; writer: string[] }>;
  for (const k of inputKeys(g.def)) {
    const existing = declared[k];
    if (existing) existing.writer.push(INPUTS_NODE);
    else declared[k] = { scope: "sticky", writer: [INPUTS_NODE] };
  }
  return declared;
}

/**
 * Would resuming this log on `g` work? A dry run of exactly what resume does before it moves:
 * the position exists, every input is supplied, and every logged write re-applies through the
 * graph's declarations. Each problem is a sentence; empty = safe to migrate.
 */
export function migrationProblems(g: Graph<any>, events: readonly LoggedEvent[]): string[] {
  const replayed = replayState([...events]);
  if (!replayed.started) return ["the run has no run-started event"];
  const problems: string[] = [];
  const nodes = g.def.nodes;
  const position = replayed.position?.node;
  if (position !== undefined && !nodes[position]) problems.push(`the run stands at step "${position}", which ${g.def.name} no longer has`);
  const inputs = replayed.started.inputs;
  for (const k of g.def.inputs) if (!(k in inputs)) problems.push(`${g.def.name} needs input "${k}", which this run was never given`);
  for (const f of replayed.finishes)
    if (!nodes[f.node]) {
      problems.push(`the run finished step "${f.node}", which ${g.def.name} no longer has`);
    }
  if (problems.length) return problems;
  try {
    const ctx = new ContextStore<any>(contextDeclarations(g));
    ctx.beginAttempt(INPUTS_NODE, 0);
    // HOW-115: an optional input the run was never given is seeded with its default, as resume does
    for (const [k, v] of Object.entries(seededInputs(g.def, inputs))) ctx.set(k, v);
    ctx.endAttempt("succeeded");
    for (const f of replayed.finishes) {
      ctx.beginAttempt(f.node, f.visit);
      for (const [k, v] of Object.entries(f.writes)) ctx.set(k, v);
      ctx.endAttempt(f.status);
    }
  } catch (err) {
    problems.push(`the run's logged writes do not fit ${g.def.name}: ${err instanceof Error ? err.message : String(err)}`);
  }
  return problems;
}

/** the shape the run was started on, if it was written */
export function readPinnedShape(runDir: string): GraphShape | null {
  const path = join(runDir, GRAPH_SHAPE_FILE);
  if (!existsSync(path)) return null;
  try {
    return JSON.parse(readFileSync(path, "utf8")) as GraphShape;
  } catch {
    return null;
  }
}

type EdgeRow = GraphShape["edges"][number];
const edgeKey = (e: EdgeRow) => `${e.from} → ${e.to}${e.label ? ` [${e.label}]` : ""}`;
const same = (a: unknown, b: unknown) => canonicalJson(a) === canonicalJson(b);

/** what changed between the pinned shape and the current one, one line per difference */
export function describeShapeChange(pinned: Omit<GraphShape, "description"> | null, current: Omit<GraphShape, "description">): string[] {
  if (!pinned) return ["the run's pinned graph shape was not found, so the change cannot be itemised"];
  const out: string[] = [];
  if (pinned.entry !== current.entry) out.push(`entry step: ${pinned.entry} → ${current.entry}`);
  const [inA, inB] = [new Set(pinned.inputs), new Set(current.inputs)];
  for (const k of inB) if (!inA.has(k)) out.push(`input added: ${k}`);
  for (const k of inA) if (!inB.has(k)) out.push(`input removed: ${k}`);
  // HOW-115: optional inputs appear in a shape only when a graph has some
  const [oA, oB] = [pinned.optionalInputs ?? {}, current.optionalInputs ?? {}] as Array<Record<string, string>>;
  for (const k of Object.keys(oB!)) if (!(k in oA!)) out.push(`optional input added: ${k} (default ${JSON.stringify(oB![k])})`);
  for (const k of Object.keys(oA!)) if (!(k in oB!)) out.push(`optional input removed: ${k}`);
  for (const k of Object.keys(oA!)) if (k in oB! && oA![k] !== oB![k]) out.push(`optional input default changed: ${k}`);
  // HOW-108: a cycle start appears in a shape only when a graph declares one
  const [cA, cB] = [(pinned as { cycleStart?: string }).cycleStart, (current as { cycleStart?: string }).cycleStart];
  if (cA !== cB) out.push(`cycle start: ${cA ?? "(none)"} → ${cB ?? "(none)"}`);
  if (!same(pinned.defaults, current.defaults)) out.push("graph defaults changed");
  const [nA, nB] = [pinned.nodes as Record<string, Record<string, unknown>>, current.nodes as Record<string, Record<string, unknown>>];
  for (const id of Object.keys(nB)) if (!(id in nA)) out.push(`step added: ${id}`);
  for (const id of Object.keys(nA)) if (!(id in nB)) out.push(`step removed: ${id}`);
  for (const id of Object.keys(nA)) {
    const [a, b] = [nA[id], nB[id]];
    if (!a || !b || same(a, b)) continue;
    const fields = [...new Set([...Object.keys(a), ...Object.keys(b)])].filter((f) => !same(a[f], b[f])).sort();
    out.push(`step changed: ${id} (${fields.join(", ")})`);
  }
  const eA = new Map(pinned.edges.map((e) => [edgeKey(e), e]));
  const eB = new Map(current.edges.map((e) => [edgeKey(e), e]));
  for (const [k] of eB) if (!eA.has(k)) out.push(`route added: ${k}`);
  for (const [k] of eA) if (!eB.has(k)) out.push(`route removed: ${k}`);
  for (const [k, a] of eA) {
    const b = eB.get(k);
    if (b && !same(a, b)) out.push(`route changed: ${k} (${a.reads && !same(a.reads, b.reads) ? "reads" : "rank"})`);
  }
  if (!out.length && pinned.name !== current.name) out.push(`name: ${pinned.name} → ${current.name}`);
  return out.length ? out : ["the graph changed in a way this summary does not itemise"];
}

export type GraphChoice = "pinned" | "current";

/**
 * Record the operator's answer to a `graph-changed` park (`resume <run> --graph pinned|current`).
 * Refused, naming why, when the pinned graph cannot be rebuilt or the log does not fit the
 * current graph. A repeat of the choice already in force appends nothing.
 */
export function chooseGraph(runDir: string, use: GraphChoice, current: Graph<any>): { ok: true; appended: boolean } | { ok: false; message: string } {
  const log = new EventLog(join(runDir, "run.jsonl"));
  const events = log.read();
  const started = startedGraphHash(events);
  if (started === null) return { ok: false, message: "this run started before graphs were pinned (no graph hash on record) — it always resumes on the current graph" };
  let hash: string;
  if (use === "pinned") {
    if (!pinnedGraph(runDir, events))
      return { ok: false, message: `the graph this run started on cannot be rebuilt (no ${GRAPH_SPEC_FILE} or ${GRAPH_DOT_DIR}/ in the run dir, or it no longer matches) — migrate with --graph current, jump, or abort` };
    hash = started;
  } else {
    const problems = migrationProblems(current, events);
    if (problems.length)
      return { ok: false, message: `cannot migrate to the current "${current.def.name}":\n${problems.map((p) => `  - ${p}`).join("\n")}` };
    hash = graphHash(current, graphHashVersion(events)); // HOW-139: at the run's own version
  }
  const appended = log.appendIf((now) => {
    const latest = latestGraphChoice(now);
    if (latest ? latest.use === use && latest.hash === hash : use === "current" && started === hash) return null;
    return { type: "graph-chosen", use, hash, from_hash: expectedGraphHash(now) ?? started };
  });
  return { ok: true, appended: appended !== null };
}
