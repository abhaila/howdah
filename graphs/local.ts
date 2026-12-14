/**
 * Local graphs — the ones an operator writes, kept in `$HOWDAH_HOME`, not in this repo.
 *
 * Built-in graphs are protected by TWO things: `validate()` and the compiler, via the
 * generated `PromptId` union and `bun run check`. A graph living under `$HOWDAH_HOME` is
 * outside the repo's tsconfig `include`, so the second protection does not reach it for free.
 * This module is what stands in its place: a local graph is imported, validated, and checked
 * for the one property the union was really protecting — that every agent node names a prompt
 * file that exists. `graphs/typecheck.ts` adds the real compiler pass on demand.
 *
 * The registry invariant bends here, deliberately, and it is worth being explicit about how.
 * `graphs/index.ts` validates at import time so a broken graph fails the REGISTRY rather than
 * a run. That is right for graphs we ship: a broken one is our bug. It is wrong for a graph
 * the operator is halfway through editing — one bad file would brick the launcher and the
 * viewer for every other graph too. So a broken local graph is EXCLUDED from the catalog and
 * REPORTED, never silently runnable. The guarantee "nothing runnable is unvalidated" holds;
 * the guarantee "one bad graph stops everything" is traded for one bad graph stopping itself.
 *
 * Why `$HOWDAH_HOME` and not `graphs/`: an operator's graphs are not edits to this tool's
 * source. Keeping them out means `git pull` on Howdah never conflicts with them, and it means
 * `graphs/index.ts` is never machine-edited — the scaffolder used to string-replace anchors
 * in it and fail with "anchors moved" when they drifted.
 *
 * HOW-133: a local graph may also be a DIRECTORY, `graphs/<name>/graph.dot` plus one Markdown
 * file per agent step (core/graph-dot.ts). It is the same graph by the time it is loaded — a
 * `GraphSpec` through `buildGraph` — and it is gated the same way (the builder's `specProblems`
 * over spec and bodies, then `validate()`), but nothing is imported: the files are read as text
 * and compiled, so loading one runs no code and needs none of the temp-directory dance below.
 * Its step files are not in `$HOWDAH_HOME/prompts`; the loader returns them as raw prompt texts
 * and the engine pins from those (`EngineOpts.inlinePrompts`), never from a copy on disk that
 * could go stale. HOW-138: the loader also returns the directory's files AS READ (`dotFiles`),
 * so a run can pin the exact bytes its graph was compiled from (engine/graph-pin.ts) without
 * anything reading `$HOWDAH_HOME` a second time. A name that is both `<name>.ts` and a DOT directory keeps loading the `.ts`
 * and the directory is refused with a reason, as a local graph named like a built-in is.
 *
 * HOW-135: the builder WRITES that directory for a new graph (core/graph-dot-write.ts, through
 * graphs/builder.ts), in one standard layout. `loadDotGraph` says whether a directory is in that
 * layout byte for byte (`standard`), which is the builder's licence to open it: a hand-written
 * graph with comments or its own spacing still loads and runs, and the builder leaves it alone
 * rather than rewrite text it did not write.
 */
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { isInstalled, notInstalledReason } from "../install/assets";
import { Graph } from "../core/graph";
import { compileGraphDot, DOT_GRAPH_FILE } from "../core/graph-dot";
import { graphDotFiles } from "../core/graph-dot-write";
import { buildGraph } from "../core/graph-spec";
import { templateFilterProblems } from "../core/template-refs";

/** kebab-case, and nothing that could escape the graphs dir */
export const LOCAL_NAME = /^[a-z][a-z0-9-]*$/;

export const localGraphsDir = (home: string) => join(home, "graphs");
export const localPromptsDir = (home: string) => join(home, "prompts");

export function localGraphPath(home: string, name: string): string {
  if (!LOCAL_NAME.test(name)) throw new Error(`graph name must be kebab-case: "${name}"`);
  return join(localGraphsDir(home), `${name}.ts`);
}

export function ensureLocalDirs(home: string): void {
  mkdirSync(localGraphsDir(home), { recursive: true });
  mkdirSync(localPromptsDir(home), { recursive: true });
}

/** the directory of a graph written as DOT plus Markdown (HOW-133) */
export function localDotDir(home: string, name: string): string {
  if (!LOCAL_NAME.test(name)) throw new Error(`graph name must be kebab-case: "${name}"`);
  return join(localGraphsDir(home), name);
}

/** is `name` a DOT graph directory — one that holds a `graph.dot`? */
export const isLocalDotGraph = (home: string, name: string): boolean =>
  LOCAL_NAME.test(name) && existsSync(join(localDotDir(home, name), DOT_GRAPH_FILE));

function listLocalTsNames(home: string): string[] {
  const dir = localGraphsDir(home);
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((f) => f.endsWith(".ts") && LOCAL_NAME.test(f.slice(0, -3)))
    .map((f) => f.slice(0, -3))
    .sort();
}

/** the DOT graph directories: kebab-case, holding a `graph.dot`. Any other directory is not a graph. */
export function listLocalDotNames(home: string): string[] {
  const dir = localGraphsDir(home);
  if (!existsSync(dir)) return [];
  return readdirSync(dir).filter((f) => isLocalDotGraph(home, f)).sort();
}

/** every local graph name, whichever way it is written */
export function listLocalGraphNames(home: string): string[] {
  return [...new Set([...listLocalTsNames(home), ...listLocalDotNames(home)])].sort();
}

export function readLocalSource(home: string, name: string): string | null {
  const p = localGraphPath(home, name);
  return existsSync(p) ? readFileSync(p, "utf8") : null;
}

/**
 * Where a prompt id may live, local first. Runs pin prompts at start (OV-2), so this only
 * decides what gets copied INTO the run dir — a pinned run is unaffected by later edits.
 */
export const promptSearchPath = (home: string, repoRoot: string): string[] => [
  localPromptsDir(home),
  join(repoRoot, "prompts"),
];

export function findPromptFile(id: string, dirs: string[]): string | null {
  for (const d of dirs) {
    const p = join(d, `${id}.md`);
    if (existsSync(p)) return p;
  }
  return null;
}

export interface LocalGraphProblem {
  name: string;
  /** what is wrong, in the operator's terms — shown in the UI next to the graph */
  error: string;
}

export interface LoadedLocal {
  graphs: Record<string, Graph<any>>;
  problems: LocalGraphProblem[];
  /** HOW-133: by DOT graph name, its raw prompt files by prompt id (what a run pins) */
  prompts?: Record<string, Record<string, string>>;
  /** HOW-133: the graphs that were loaded from a DOT directory */
  format?: Record<string, "dot">;
  /** HOW-138: by DOT graph name, the directory as it was read — `graph.dot` and its step files by file name */
  dotFiles?: Record<string, Record<string, string>>;
  /** HOW-135: by DOT graph name, is its directory in the builder's standard layout (so the builder may open it) */
  dotStandard?: Record<string, boolean>;
}

/**
 * Import one local graph and prove it is runnable. The module may export anything; the graph
 * is the export whose `def.name` matches the file, falling back to the only Graph exported —
 * matching on the filename first means a file that exports two graphs is unambiguous.
 *
 * The import goes through a COPY IN A FRESH DIRECTORY, and both halves of that are load
 * bearing (each verified, not assumed):
 *
 *   - a copy, because Bun's module cache is keyed on the path and IGNORES a `?v=` query, so
 *     re-importing the real file after a rewrite returns the first version forever. The
 *     editor would validate stale source, and a refused save would keep serving the broken
 *     module it had just rejected — a graph reading as broken with a correct file on disk.
 *   - a fresh directory, because Bun also caches a directory's listing once it has resolved
 *     anything from it: a second uniquely named copy written NEXT TO the first fails with
 *     "Cannot find module", even though the file is right there.
 *
 * The cost is that a local graph cannot use a RELATIVE import — it is evaluated from a temp
 * directory, so `./helper` would not resolve. The scaffold imports `core/graph` by absolute
 * path for exactly this reason, and a relative import surfaces as a plain "does not load:
 * Cannot find module './helper'" rather than anything mysterious.
 */
export async function loadLocalGraph(home: string, name: string, repoRoot: string): Promise<Graph<any>> {
  const path = localGraphPath(home, name);
  if (!existsSync(path)) throw new Error(`no local graph "${name}"`);
  // HOW-141: a .ts graph imports Howdah's own source by path, and from a binary that import
  // would load a SECOND copy of `Graph`, so the `instanceof` below could never hold. It stops
  // itself with a reason, as any broken local graph does; a graph directory imports nothing.
  if (isInstalled()) throw new Error(`${notInstalledReason("A graph written as a .ts module")} A graph saved as a directory (graphs/${name}/graph.dot) runs here.`);
  const shadowDir = mkdtempSync(join(tmpdir(), `howdah-graph-${name}-`));
  const shadow = join(shadowDir, `${name}.ts`);
  copyFileSync(path, shadow);

  let mod: Record<string, unknown>;
  try {
    mod = (await import(pathToFileURL(shadow).href)) as Record<string, unknown>;
  } catch (err) {
    throw new Error(`does not load: ${err instanceof Error ? err.message : String(err)}`);
  } finally {
    rmSync(shadowDir, { recursive: true, force: true });
  }

  const exported = Object.values(mod).filter((v): v is Graph<any> => v instanceof Graph);
  const graph = exported.find((g) => g.def.name === name) ?? (exported.length === 1 ? exported[0] : undefined);
  if (!graph)
    throw new Error(
      exported.length === 0
        ? `exports no graph — the file must export a defineGraph(...) value`
        : `exports ${exported.length} graphs and none is named "${name}"; name one after the file`,
    );
  if (graph.def.name !== name) throw new Error(`declares name "${graph.def.name}" but the file is ${name}.ts`);

  graph.validateOrThrow();

  // the property the PromptId union protects for built-ins, checked directly for local ones
  const dirs = promptSearchPath(home, repoRoot);
  const missing = Object.entries(graph.def.nodes)
    .filter(([, n]) => n.kind === "agent")
    .map(([id, n]) => [id, (n as { prompt: string }).prompt] as const)
    .filter(([, prompt]) => findPromptFile(prompt, dirs) === null);
  if (missing.length)
    throw new Error(
      missing.map(([node, prompt]) => `node "${node}" names prompt "${prompt}", which has no .md file`).join("; "),
    );
  // HOW-37: an unknown `| filter` would render as if it were not there — refuse the graph instead
  const filterProblems = Object.entries(graph.def.nodes)
    .filter(([, n]) => n.kind === "agent")
    .flatMap(([node, n]) => {
      const file = findPromptFile((n as { prompt: string }).prompt, dirs);
      return file ? templateFilterProblems(readFileSync(file, "utf8")).map((p) => `node "${node}": ${p}`) : [];
    });
  if (filterProblems.length) throw new Error(filterProblems.join("; "));

  return graph;
}

/** A DOT graph directory as data: its `graph.dot` and top-level `.md` files, by file name. */
export function readDotDir(home: string, name: string): Record<string, string> {
  const dir = localDotDir(home, name);
  const files: Record<string, string> = {};
  if (!existsSync(dir)) return files;
  for (const f of readdirSync(dir))
    if ((f === DOT_GRAPH_FILE || f.endsWith(".md")) && statSync(join(dir, f)).isFile()) files[f] = readFileSync(join(dir, f), "utf8");
  return files;
}

/** how a file of a DOT graph is named in a problem: relative to `$HOWDAH_HOME` */
const dotFileShown = (name: string, file: string) => `graphs/${name}/${file}`;

/**
 * Load one graph written as DOT plus Markdown (HOW-133) and prove it is runnable. Synchronous
 * and import-free: `graph.dot` and the directory's top-level `.md` files are read as text and
 * compiled (core/graph-dot.ts, no library — inline bodies only), which runs the builder's
 * blocking verdict over the spec AND the bodies; then the same `validateOrThrow()` a `.ts`
 * graph passes. Every refusal reads `graphs/<name>/<file>:<line>: …`.
 *
 * `prompts` is each step's instructions as the prompt FILE a run pins — the front matter
 * `graphs/builder.ts` writes (`id`, `version`) over the body byte for byte.
 */
export function loadDotGraph(home: string, name: string, repoRoot: string): {
  graph: Graph<any>;
  prompts: Record<string, string>;
  /** HOW-138: the directory as it was read — `graph.dot` and its step files by file name */
  files: Record<string, string>;
  /** HOW-135: the directory's files are exactly what the builder would write for this graph */
  standard: boolean;
  /** each step's instructions by prompt id, as the file holds them */
  bodies: Record<string, string>;
  /** by prompt id, the version its step file carries */
  versions: Record<string, number>;
  /** by prompt id, the step file's name in the directory */
  stepFiles: Record<string, string>;
} {
  if (!isLocalDotGraph(home, name)) throw new Error(`no local DOT graph "${name}"`);
  const files = readDotDir(home, name);

  const { spec, bodies, promptFiles } = compileGraphDot(files, { name, show: (f) => dotFileShown(name, f) });
  // a local prompt may not shadow one of Howdah's own — the builder's rule, in its sentence
  for (const [id, from] of Object.entries(promptFiles))
    if (existsSync(join(repoRoot, "prompts", `${id}.md`)))
      throw new Error(`${from.file}:1: "${id}" is one of Howdah's own prompts — a local one would shadow it everywhere. Rename the step.`);

  const graph = buildGraph(spec);
  graph.validateOrThrow();
  const prompts = Object.fromEntries(
    Object.entries(bodies).map(([id, body]) => [id, `---\nid: ${id}\nversion: ${promptFiles[id]?.version ?? 1}\n---\n${body}`]),
  );
  const versions = Object.fromEntries(Object.entries(promptFiles).map(([id, f]) => [id, f.version]));
  const written = graphDotFiles(spec, bodies, { versions });
  const standard = written.ok && Object.entries(written.files).every(([f, text]) => files[f] === text);
  const shownPrefix = dotFileShown(name, "");
  const stepFiles = Object.fromEntries(Object.entries(promptFiles).map(([id, f]) => [id, f.file.slice(shownPrefix.length)]));
  return { graph, prompts, files, standard, bodies, versions, stepFiles };
}

/**
 * HOW-135: the prompt FILE a run pins for `id` when a local graph directory owns it — the same
 * `prompts[id]` loadDotGraph answers and the registry hands the engine as inline prompts — else
 * null. A graph the builder creates keeps its instructions in its own directory and writes
 * nothing to `$HOWDAH_HOME/prompts`, so this is the only place a copy of one of its steps
 * (`{ copyOf }`, graphs/builder.ts materialiseBodies) can be found.
 *
 * The owner is the id's prefix before the first `.`: a graph writes only its own prompt ids, the
 * gate holds that for a directory as for a module. Null — never a throw — when the name is both
 * a `.ts` and a directory (the module is the graph, the directory is refused by the registry),
 * when the directory does not load (a broken local graph is not in the catalog, so its prompts
 * are not offered), and when the loaded graph has no such id. `cache` keeps one caller from
 * compiling a directory more than once.
 */
export function dotPromptRaw(
  home: string,
  repoRoot: string,
  id: string,
  cache: Map<string, Record<string, string> | null> = new Map(),
): string | null {
  const dot = id.indexOf(".");
  if (dot <= 0) return null;
  const name = id.slice(0, dot);
  let prompts = cache.get(name);
  if (prompts === undefined) {
    prompts = null;
    if (isLocalDotGraph(home, name) && !existsSync(localGraphPath(home, name))) {
      try {
        prompts = loadDotGraph(home, name, repoRoot).prompts;
      } catch {
        prompts = null;
      }
    }
    cache.set(name, prompts);
  }
  return prompts?.[id] ?? null;
}

/** every local graph that loads, plus a reason for each that does not — never throws */
export async function loadLocalGraphs(home: string, repoRoot: string): Promise<LoadedLocal> {
  const graphs: Record<string, Graph<any>> = {};
  const problems: LocalGraphProblem[] = [];
  const prompts: Record<string, Record<string, string>> = {};
  const format: Record<string, "dot"> = {};
  const dotFiles: Record<string, Record<string, string>> = {};
  const dotStandard: Record<string, boolean> = {};
  const ts = listLocalTsNames(home);
  for (const name of ts) {
    try {
      graphs[name] = await loadLocalGraph(home, name, repoRoot);
    } catch (err) {
      problems.push({ name, error: err instanceof Error ? err.message : String(err) });
    }
  }
  for (const name of listLocalDotNames(home)) {
    // one name, one graph: the module keeps loading (runs of it are live), the directory is refused
    if (ts.includes(name)) {
      problems.push({
        name,
        error: `${dotFileShown(name, DOT_GRAPH_FILE)}:1: a graph called "${name}" already exists as graphs/${name}.ts — remove one of the two`,
      });
      continue;
    }
    try {
      const loaded = loadDotGraph(home, name, repoRoot);
      graphs[name] = loaded.graph;
      prompts[name] = loaded.prompts;
      format[name] = "dot";
      dotFiles[name] = loaded.files;
      dotStandard[name] = loaded.standard;
    } catch (err) {
      problems.push({ name, error: err instanceof Error ? err.message : String(err) });
    }
  }
  return { graphs, problems, prompts, format, dotFiles, dotStandard };
}

/**
 * Write source and prove the result loads, restoring the previous bytes if it does not. The
 * file on disk is therefore always a graph that ran the gate — an operator never gets a
 * half-saved graph that the launcher then refuses.
 */
export async function saveLocalSource(
  home: string,
  name: string,
  source: string,
  repoRoot: string,
): Promise<{ ok: true } | { ok: false; error: string }> {
  const path = localGraphPath(home, name);
  const previous = existsSync(path) ? readFileSync(path, "utf8") : null;
  ensureLocalDirs(home);
  writeFileSync(path, source);
  try {
    await loadLocalGraph(home, name, repoRoot);
    return { ok: true };
  } catch (err) {
    if (previous === null) unlinkSync(path);
    else writeFileSync(path, previous);
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

export function deleteLocalGraph(home: string, name: string): boolean {
  const p = localGraphPath(home, name);
  if (!existsSync(p)) return false;
  unlinkSync(p);
  return true;
}

/**
 * HOW-135: delete a graph directory THE BUILDER WROTE — one that loads and is in the standard
 * layout, so every file removed is one Howdah put there: `graph.dot` and the step files it
 * names. Anything else in the directory stays, and so does the directory unless it is then
 * empty. A hand-written directory (or one that does not load) is not touched: false.
 */
export function deleteStandardDotGraph(home: string, name: string, repoRoot: string): boolean {
  let loaded;
  try {
    loaded = loadDotGraph(home, name, repoRoot);
  } catch {
    return false;
  }
  if (!loaded.standard) return false;
  const dir = localDotDir(home, name);
  for (const f of [DOT_GRAPH_FILE, ...new Set(Object.values(loaded.stepFiles))]) if (existsSync(join(dir, f))) unlinkSync(join(dir, f));
  if (readdirSync(dir).length === 0) rmSync(dir, { recursive: true, force: true });
  return true;
}
