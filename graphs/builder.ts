/**
 * Saving a graph the builder made (HOW-22) — the server half of core/graph-spec.ts.
 *
 * TWO FORMATS, ONE SAVE (HOW-135). A NEW graph is written as a graph directory —
 * `$HOWDAH_HOME/graphs/<name>/graph.dot` plus one Markdown file per set of instructions, in the
 * one standard layout of core/graph-dot-write.ts — and loaded by `loadDotGraph`, which imports
 * nothing and runs no code. A graph that already exists as `<name>.ts` KEEPS saving as `.ts`
 * (a JSON literal and one `buildGraph()` call) with its prompts in `$HOWDAH_HOME/prompts`, byte
 * for byte as before, until it is exported. Either way re-opening it in the builder is an exact
 * round trip rather than a parse: the `.ts` carries its spec, and the directory is written by a
 * writer that proves its own output reads back (`graphDotFiles`). The builder rewrites a
 * directory only when it is in that layout byte for byte; a hand-written one is refused before
 * any write, so its comments and spacing are never lost to a save.
 *
 * Everything else is the same for both: the checks, their order, the one verdict, and a write
 * that either lands whole or changes nothing.
 *
 * Four rules this file exists to keep:
 *
 *   WHAT IS ON DISK IS ALWAYS RUNNABLE. `saveLocalSource` already restores the graph file
 *   when the gate refuses. A builder save also writes PROMPT files, and a refused save that
 *   left new prompt bodies behind would break the same promise one level down — so the
 *   prompts are snapshotted and restored too, and the whole save is one transaction.
 *
 *   WHAT AN AGENT IS GIVEN IS WHAT ITS PROMPT ASKS FOR. A node's `reads` is never taken from
 *   the client: it is recomputed here with `derivedReads()` over the body being written — the
 *   body's template refs plus what the engine consumes for the step (HOW-74: `acceptance` on a
 *   `requiresAcceptance` step) — so the declaration, the text and validate() cannot disagree.
 *   (The builder computes the same thing live with the same function.)
 *
 *   A GRAPH WRITES ONLY ITS OWN PROMPTS. Every local prompt lives in one directory, so the
 *   `<graph>.<step>` prefix is all that keeps two graphs' instructions apart. The loop below
 *   asks four questions of every prompt id it is handed — is it a usable id, does a step of
 *   THIS spec name it, does the repo already ship one, and is it this graph's to write — and it
 *   must be able to answer the last one alone, without reasoning through the spec, because a
 *   create naming another graph's id rewrote that graph's prompt and returned ok.
 *
 *   A CREATE NEVER DESTROYS. The save declares whether it is a create or an update, and a
 *   create that lands on a name a graph already owns is refused before any write. Sibling
 *   `POST /api/graphs` has kept that guarantee since day one (`cli/new-graph.ts` throws on an
 *   existing path); this route became the PRIMARY authoring path without it, so a new draft
 *   that happened to reuse a name silently replaced that graph and its prompts.
 *
 *   A COPY IS WRITTEN OUT, NOT LINKED (HOW-63). A drafted step may name its instructions as
 *   `{ copyOf: <prompt id> }`. Save turns that into an ordinary `<graph>.<step>` file holding
 *   the text a run would PIN for the original — includes expanded by the same `pinnableText`
 *   `Engine.pinPrompts()` runs (prompts/pin.ts) — because a local prompt may not include
 *   (specProblems refuses `{{>`), and because what the operator reviewed must be what a run
 *   pins, not whatever the original says after its next accepted revision. The original is
 *   looked for where a run of its graph finds it: the graph DIRECTORY that owns the id first
 *   (HOW-135 — a graph saved as a directory has no file in a prompts directory), then the
 *   prompt search path. The copy is
 *   resolved BEFORE the verdict, so `reads` are derived from the copied text and every body
 *   check sees it; a copy of a prompt Howdah does not have is refused before any write. The
 *   copied-FROM id is only ever read: the id that is written is still the key, and still has
 *   to pass every rule below.
 *
 *   ONE VERDICT, NOT TWO. The refusal below runs the same `specProblems()` the browser runs
 *   on every keystroke, over the spec that is about to be WRITTEN. Before that, the browser
 *   could call a draft clean while this file refused it — and the message the operator got
 *   back was `validate()`'s own, naming a node id and a "writer-free path". Every blocking
 *   defect in the HOW-22 review was one instance of that gap. HOW-26 splits that verdict by
 *   SEVERITY, and the refusal here reads the BLOCKING half only: advice describes a graph
 *   that runs and is not what was meant, which is the operator's call and not a gate.
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { graphDotFiles } from "../core/graph-dot-write";
import { derivedReads, isBlocking, nameTakenProblem, promptIdFor, specOf, specProblems, SPEC_PROMPT_ID, unknownCopyProblem, type DraftBody, type GraphSpec, type NodeSpec, type SpecProblem } from "../core/graph-spec";
import { frontMatterField, IncludeError, splitFrontMatter } from "../core/template";
import { pinnableText, promptReader } from "../prompts/pin";
import { dotPromptRaw, ensureLocalDirs, findPromptFile, isLocalDotGraph, LOCAL_NAME, loadDotGraph, loadLocalGraph, localDotDir, localGraphPath, localPromptsDir, promptSearchPath } from "./local";
import type { Graph } from "../core/graph";

// promptIdFor lives in core/graph-spec.ts (the builder needs it in the browser too) and is
// re-exported here, where every other caller already looks for it.
export { promptIdFor };

/** The prompt file a builder graph's step owns, or null when it has none yet. */
export function readLocalPrompt(home: string, id: string): string | null {
  if (!SPEC_PROMPT_ID.test(id)) return null;
  const p = join(localPromptsDir(home), `${id}.md`);
  // trailing whitespace is stripped on write, so it is stripped on read too: otherwise
  // every builder round trip would add a blank line to the textarea
  return existsSync(p) ? splitFrontMatter(readFileSync(p, "utf8")).body.replace(/\s*$/, "") : null;
}

/** `---\nid: …\nversion: N\n---\nbody`. An existing file's version is KEPT: a local prompt is
 *  not in the revision lifecycle, so a bump would be a number that means nothing. */
function promptFile(id: string, body: string, previous: string | null): string {
  const version = (previous && frontMatterField(splitFrontMatter(previous).frontmatter, "version")) ?? "1";
  return `---\nid: ${id}\nversion: ${version}\n---\n${body.replace(/\s*$/, "")}\n`;
}

/**
 * The module text. The spec is embedded with `JSON.stringify`, never by string-building the
 * values: the spec came off the network, and JSON is the one serialisation that cannot turn
 * an operator's description into code.
 *
 * The import is ABSOLUTE for the same reason `cli/new-graph.ts` scaffolds one — a local graph
 * is imported from a fresh temp directory (graphs/local.ts), so a relative import would not
 * resolve. Moving the Howdah checkout therefore breaks builder graphs exactly as it already
 * breaks scaffolded ones; re-saving from the builder rewrites the path.
 */
export function renderSpecModule(spec: GraphSpec, repoRoot: string): string {
  const specModule = join(repoRoot, "core", "graph-spec");
  return `/**
 * ${spec.name} — built with the Howdah graph builder (HOW-22).
 *
 * The spec below IS the graph: \`buildGraph\` compiles it into the same \`Graph\` a
 * hand-written \`defineGraph\` produces, and hangs the spec back on \`def.spec\` so the
 * builder can re-open exactly this. Edit it at /graphs/${spec.name}/build.
 *
 * Hand-editing is allowed — it is a normal local graph and \`validate()\` still gates it —
 * but anything the builder cannot read back turns the builder off for this graph and leaves
 * you the source editor. It never guesses a spec out of TypeScript.
 */
import { buildGraph, type GraphSpec } from ${JSON.stringify(specModule)};

export const spec: GraphSpec = ${JSON.stringify(spec, null, 2)};

export const graph = buildGraph(spec);
`;
}

/** Every prompt id the spec's agent steps name, in step order. */
export function promptIdsOf(spec: GraphSpec): string[] {
  return spec.nodes.filter((n): n is Extract<NodeSpec, { kind: "agent" }> => n.kind === "agent").map((n) => n.prompt);
}

export type SaveResult =
  | { ok: true; created: boolean; graph: Graph<any> }
  /** `code` lets the route pick a status without re-deciding the refusal: "exists" is a create
   *  that landed on a graph, "missing" an update of one that is not there. */
  | { ok: false; error: string; code?: "exists" | "missing" };

interface Snapshot {
  path: string;
  previous: string | null;
}

function restore(files: Snapshot[]): void {
  for (const f of files) {
    if (f.previous === null) { if (existsSync(f.path)) unlinkSync(f.path); }
    else writeFileSync(f.path, f.previous);
  }
}

/**
 * Every body as the text that will be written: a string as given, a `{ copyOf }` as the BODY a
 * run would pin for that prompt (prompts/pin.ts), found where a run of the owning graph finds
 * it — the local graph DIRECTORY that owns the id first (HOW-135: a graph the builder creates
 * keeps its instructions there and nowhere else), then the run's search path, local prompts
 * before the repo's. That is the engine's own pin order (inline prompts, then `promptsDir`).
 * Reads only; a refusal names the first body that cannot be resolved.
 */
export function materialiseBodies(
  home: string,
  repoRoot: string,
  prompts: Readonly<Record<string, DraftBody>>,
): { ok: true; texts: Record<string, string> } | { ok: false; error: string } {
  const dirs = promptSearchPath(home, repoRoot);
  const fromDirs = promptReader(dirs);
  const loaded = new Map<string, Record<string, string> | null>();
  const inline = (id: string) => dotPromptRaw(home, repoRoot, id, loaded);
  const rawOf = (id: string) => inline(id) ?? fromDirs(id);
  const texts: Record<string, string> = {};
  for (const [id, body] of Object.entries(prompts)) {
    if (typeof body === "string") {
      texts[id] = body;
      continue;
    }
    // the id becomes a path: one that is not prompt-shaped is not a prompt Howdah has
    if (!SPEC_PROMPT_ID.test(body.copyOf) || (inline(body.copyOf) === null && findPromptFile(body.copyOf, dirs) === null))
      return { ok: false, error: unknownCopyProblem(id, body.copyOf).message };
    try {
      texts[id] = splitFrontMatter(pinnableText(body.copyOf, rawOf).pinned).body;
    } catch (err) {
      if (!(err instanceof IncludeError)) throw err;
      return { ok: false, error: `The instructions for \`${id}\` are a copy of \`${body.copyOf}\`, which cannot be read in full: ${err.message}` };
    }
  }
  return { ok: true, texts };
}

/**
 * The spec a save would write, and every BLOCKING problem with it — split out of
 * saveBuilderGraph so a test can hold it against the browser's draftProblems() (HOW-60).
 *
 * Reads are DERIVED, never trusted: from the body being written, or the one already on disk.
 * The bodies the verdict sees are the same: for each prompt a step names, the payload's body or
 * else the file on disk — so a hand-edited prompt with an include blocks an update here exactly
 * as it does in the browser, which loaded the same text.
 *
 * specProblems() is node-free precisely so both sides can run it; running it here too is what
 * makes "Ready to save" and a 422 unable to disagree, and it answers a refusal in the
 * operator's words instead of `validate()`'s. The server stays strictly STRONGER — the path
 * checks in saveBuilderGraph need the filesystem, and loadLocalGraph still runs the real gate —
 * but it never refuses something the browser called clean for a reason the browser could have
 * known. It runs on the DERIVED spec, because that is what is about to be written.
 *
 * BLOCKING only (HOW-26). specProblems() also returns ADVICE — a graph that will load, validate
 * and run and still not do what was meant. Advice is the operator's call, not this file's:
 * refusing on one would make the builder's own nagging into a gate nobody asked for.
 */
export function saveVerdict(opts: {
  home: string;
  spec: GraphSpec;
  prompts: Record<string, string>;
  /**
   * HOW-135: where a body the payload does not carry is already stored. Default: the graph's
   * prompt files in `$HOWDAH_HOME/prompts` (a `.ts` graph). A graph directory passes its own
   * step files; a new one has nothing stored at all.
   */
  stored?: (id: string) => string | null;
}): { spec: GraphSpec; problems: SpecProblem[] } {
  const stored = opts.stored ?? ((id: string) => readLocalPrompt(opts.home, id));
  const bodyOf = (id: string): string | null =>
    opts.prompts[id] !== undefined ? opts.prompts[id]! : stored(id);
  const spec: GraphSpec = {
    ...opts.spec,
    nodes: opts.spec.nodes.map((n) => {
      if (n.kind !== "agent") return n;
      const body = bodyOf(n.prompt);
      return body === null ? n : { ...n, reads: derivedReads(n, body) };
    }),
  };
  const bodies: Record<string, string> = {};
  for (const id of promptIdsOf(spec)) {
    const body = bodyOf(id);
    if (body !== null) bodies[id] = body;
  }
  return { spec, problems: specProblems(spec, { bodies }).filter(isBlocking) };
}

/**
 * Write a builder graph and its prompts, or change nothing.
 *
 * `prompts` maps prompt id → body — text, or a `{ copyOf }` that is written out as the copied
 * prompt's pinned text (see materialiseBodies) — and only ids the spec's own agent steps name are accepted:
 * the id becomes a file path, so an id from the network that no step asked for has no reason
 * to exist. An id the REPO already ships is refused too — `promptSearchPath` puts local
 * first (graphs/local.ts), so writing one would silently shadow a shipped prompt for every
 * graph, not just this one.
 */
export async function saveBuilderGraph(opts: {
  home: string;
  repoRoot: string;
  spec: GraphSpec;
  prompts: Record<string, DraftBody>;
  /**
   * REQUIRED: a create that lands on an existing graph is REFUSED, never merged over it
   * (HOW-22 review, finding 2 — a brand-new draft reusing a name replaced that graph's module
   * and every one of its prompt files). Optional-defaulting-to-update would be a flag a caller
   * forgets, and forgetting reproduces exactly that bug, so `tsc` is made to name every site.
   */
  intent: "create" | "update";
}): Promise<SaveResult> {
  const { home, repoRoot, prompts } = opts;
  if (!LOCAL_NAME.test(opts.spec.name)) return { ok: false, error: `graph name must be kebab-case: "${opts.spec.name}"` };

  const declaredIds = new Set(promptIdsOf(opts.spec));
  for (const id of Object.keys(prompts)) {
    if (!SPEC_PROMPT_ID.test(id)) return { ok: false, error: `"${id}" is not a usable prompt name` };
    if (!declaredIds.has(id)) return { ok: false, error: `no step names the prompt "${id}"` };
    if (!id.startsWith(`${opts.spec.name}.`))
      return { ok: false, error: `"${id}" is another graph's prompt — a graph may only write the ones called "${opts.spec.name}.<step>".` };
    if (existsSync(join(repoRoot, "prompts", `${id}.md`)))
      return { ok: false, error: `"${id}" is one of Howdah's own prompts — a local one would shadow it everywhere. Rename the step.` };
  }

  // BEFORE any directory is made, so a refusal touches nothing at all. The list holds one name
  // because the only name whose existence matters to this save is its own.
  const asModule = existsSync(localGraphPath(home, opts.spec.name));
  const asDot = isLocalDotGraph(home, opts.spec.name);
  if (opts.intent === "create") {
    const taken = nameTakenProblem(opts.spec.name, asModule || asDot ? [opts.spec.name] : []);
    if (taken) return { ok: false, error: taken.message, code: "exists" };
  } else if (!asModule && !asDot) {
    return { ok: false, error: `there is no graph called "${opts.spec.name}" to update`, code: "missing" };
  }
  // HOW-135: a new graph is a directory; an existing graph keeps the format it is written in
  // (the `.ts` wins a name that is both, as it does in the loader)
  const format: "ts" | "dot" = opts.intent === "create" || !asModule ? "dot" : "ts";
  const dotDir = localDotDir(home, opts.spec.name);
  const shown = `graphs/${opts.spec.name}/`;
  let previous: ReturnType<typeof loadDotGraph> | null = null;
  if (format === "dot" && opts.intent === "update") {
    try {
      previous = loadDotGraph(home, opts.spec.name, repoRoot);
    } catch (err) {
      return { ok: false, error: `${shown} does not load, so the builder cannot save over it — fix it there first: ${err instanceof Error ? err.message : String(err)}` };
    }
    // the builder rewrites whole files: one it did not write would lose its comments and spacing
    if (!previous.standard)
      return { ok: false, error: `"${opts.spec.name}" is written by hand — edit it in its directory, ${shown} (the builder only saves over a graph directory that is in its own layout)` };
  } else if (format === "dot" && existsSync(dotDir) && readdirSync(dotDir).length > 0) {
    // a create never destroys: a directory that is not a graph still holds somebody's files
    return { ok: false, error: `${shown} already exists and is not a graph — move it away, or pick another name` };
  }

  // copies are resolved BEFORE the verdict, so it judges (and derives reads from) the text that
  // will actually be written — and BEFORE any write, so an unknown copy writes nothing
  const materialised = materialiseBodies(home, repoRoot, prompts);
  if (!materialised.ok) return { ok: false, error: materialised.error };
  const { texts } = materialised;

  // THE SAME VERDICT THE BROWSER SHOWED, and BEFORE any write, so a refusal (an include in a
  // body, say) writes nothing at all. See saveVerdict.
  const stored = format === "ts" ? undefined : (id: string): string | null => previous?.bodies[id]?.replace(/\s*$/, "") ?? null;
  const { spec, problems: blocking } = saveVerdict({ home, spec: opts.spec, prompts: texts, ...(stored ? { stored } : {}) });
  if (blocking.length) return { ok: false, error: blocking[0]!.message };

  if (format === "dot") return saveAsDot({ home, repoRoot, spec, texts, previous, created: opts.intent === "create" });

  ensureLocalDirs(home);
  const graphPath = localGraphPath(home, opts.spec.name);
  const files: Snapshot[] = [];
  const read = (p: string) => (existsSync(p) ? readFileSync(p, "utf8") : null);

  try {

    // the writes live INSIDE the try so restore() covers an IO failure (EACCES, ENOSPC) and
    // not only a refusal: each snapshot is taken BEFORE its write, so a throw half way
    // through the loop puts back exactly the files that had already moved
    for (const [id, body] of Object.entries(texts)) {
      const path = join(localPromptsDir(home), `${id}.md`);
      const previous = read(path);
      files.push({ path, previous });
      writeFileSync(path, promptFile(id, body, previous));
    }
    files.push({ path: graphPath, previous: read(graphPath) });
    writeFileSync(graphPath, renderSpecModule(spec, repoRoot));

    const graph = await loadLocalGraph(home, spec.name, repoRoot);
    // the gate ran on what was imported; prove the spec survived the round trip too, so a
    // graph can never be listed as builder-editable while the builder cannot read it back
    if (graph.def.spec === undefined) throw new Error("the saved module does not carry its spec");
    return { ok: true, created: opts.intent === "create", graph };
  } catch (err) {
    restore(files);
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

/**
 * HOW-135: the directory half of the save — the same transaction as the `.ts` half above, over
 * `graph.dot` and the step files. Called after every refusal that needs no write has been made.
 *
 * The files come from `graphDotFiles`, which has already compiled them back and compared; a spec
 * the format cannot hold is refused HERE, still before any write. Then: every file is
 * snapshotted before it moves, a step file the graph no longer names is removed, and
 * `loadDotGraph` — the gate every run of this graph will pass through — reads the result. Any
 * throw puts back exactly what moved, and removes a directory this save made. Files in the
 * directory that are not the graph's are never touched, and `$HOWDAH_HOME/prompts` is not
 * created or written.
 */
function saveAsDot(opts: {
  home: string;
  repoRoot: string;
  spec: GraphSpec;
  texts: Record<string, string>;
  previous: ReturnType<typeof loadDotGraph> | null;
  created: boolean;
}): SaveResult {
  const { home, repoRoot, spec, previous } = opts;
  const bodies: Record<string, string> = {};
  for (const id of promptIdsOf(spec)) {
    const body = opts.texts[id] ?? previous?.bodies[id];
    if (body !== undefined) bodies[id] = body;
  }
  // an existing step file's version is KEPT, as promptFile() keeps a prompt file's
  const written = graphDotFiles(spec, bodies, { versions: previous?.versions ?? {} });
  if (!written.ok) return { ok: false, error: written.error };

  const dir = localDotDir(home, spec.name);
  const dirExisted = existsSync(dir);
  const dropped = Object.values(previous?.stepFiles ?? {}).filter((f) => !(f in written.files));
  const files: Snapshot[] = [];
  const read = (p: string) => (existsSync(p) ? readFileSync(p, "utf8") : null);
  try {
    mkdirSync(dir, { recursive: true });
    for (const [file, text] of Object.entries(written.files)) {
      const path = join(dir, file);
      files.push({ path, previous: read(path) });
      writeFileSync(path, text);
    }
    for (const file of dropped) {
      const path = join(dir, file);
      files.push({ path, previous: read(path) });
      if (existsSync(path)) unlinkSync(path);
    }
    const loaded = loadDotGraph(home, spec.name, repoRoot);
    // the gate ran on what was read back; prove the builder can open it again too, so a graph
    // is never listed as builder-editable while the builder could not save over it
    if (specOf(loaded.graph) === null) throw new Error("the saved graph does not carry its spec");
    if (!loaded.standard) throw new Error("the saved graph directory is not in the standard layout");
    return { ok: true, created: opts.created, graph: loaded.graph };
  } catch (err) {
    restore(files);
    if (!dirExisted) rmSync(dir, { recursive: true, force: true });
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}
