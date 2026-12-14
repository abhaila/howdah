/**
 * The one place that answers "what graphs can this machine run". Built-ins (`graphs/index.ts`,
 * compile-checked and validated at import) plus the operator's own from `$HOWDAH_HOME`
 * (`graphs/local.ts`, validated at load).
 *
 * Built-ins win a name collision, and the shadowed local graph is reported as a problem
 * rather than dropped: a local `write-doc` that silently never ran would be a mystery, and
 * silently REPLACING a built-in would be worse — a run named `write-doc` has to mean the same
 * thing tomorrow.
 *
 * Async because local graphs are dynamically imported. Callers that only need built-ins
 * (prompt library, proposals) keep using GRAPHS directly and stay synchronous.
 */
import { buildGraph, specOf } from "../core/graph-spec";
import { STACKED_GRAPH, STACKED_GRAPH_LAUNCHED_BY, stackedGraphName } from "../core/stack";
import type { Graph } from "../core/graph";
import { stackedFrom } from "./implement-stacked";
import { GRAPHS } from "./index";
import { loadLocalGraphs, type LocalGraphProblem } from "./local";

export type GraphSource = "builtin" | "local";

export interface CatalogEntry {
  name: string;
  description: string;
  inputs: string[];
  /** a graph only another graph starts (its inputs name runs only that parent knows): New run hides it */
  launched_by?: string;
  /** a graph with a worktree node needs a repo; everything else runs on a plain folder */
  kind: "repo" | "plain";
  source: GraphSource;
  /**
   * HOW-22: can the graph builder re-open this one? True only for a LOCAL graph that still
   * carries the spec it was built from. A hand-written graph — or a builder graph someone
   * has since hand-edited past recognition — is `false`, and the UI offers the source
   * editor and says why. The builder never guesses a spec back out of TypeScript.
   */
  builder: boolean;
  /** HOW-68: how many steps the graph has — the Graphs list says it beside the name */
  steps: number;
}

export interface Registry {
  graphs: Record<string, Graph<any>>;
  source: Record<string, GraphSource>;
  /** local graphs that do not load, with why — surfaced, never silently missing */
  problems: LocalGraphProblem[];
  /** a derived stacked graph → the local graph it stacks (`runs:launch`'s `child_graph`) */
  stackedOf?: Record<string, string>;
  /**
   * HOW-133: by graph name, the raw prompt files of a graph written as DOT plus Markdown, by
   * prompt id — what `Engine` is given as `inlinePrompts`, since those files are not in a
   * prompts directory. A derived stacked form carries its base's.
   */
  prompts?: Record<string, Record<string, string>>;
  /** HOW-133: the graphs written as DOT (absent = a `.ts` module, or a built-in) */
  format?: Record<string, "dot">;
  /**
   * HOW-138: by DOT graph name, the directory it was compiled from (`graph.dot` and its step
   * files, by file name) — what `Engine` is given as `graphFiles` and pins at run start. A
   * derived stacked form has NONE: its graph is a transform of the base's spec, so the base's
   * directory would not compile to it, and it keeps pinning through `graph.json`.
   */
  dotFiles?: Record<string, Record<string, string>>;
  /** HOW-135: by DOT graph name, is its directory in the builder's standard layout */
  dotStandard?: Record<string, boolean>;
}

/**
 * Can the graph builder re-open `name`? A LOCAL graph that still carries its spec, that has a
 * file of its own (a derived stacked form has none), and — when it is written as DOT — whose
 * directory is byte for byte what the builder writes (HOW-135): the builder saves a graph by
 * rewriting its files, and it must never rewrite a hand-written one's comments and spacing away.
 * The catalog, the graph API and the save all ask here.
 */
export function builderCanOpen(reg: Registry, name: string): boolean {
  const g = reg.graphs[name];
  if (!g || reg.source[name] !== "local" || name in (reg.stackedOf ?? {})) return false;
  if (reg.format?.[name] === "dot" && !reg.dotStandard?.[name]) return false;
  return specOf(g) !== null;
}

export async function loadRegistry(home: string, repoRoot: string): Promise<Registry> {
  const {
    graphs: local,
    problems,
    prompts: localPrompts = {},
    format: localFormat = {},
    dotFiles: localDotFiles = {},
    dotStandard = {},
  } = await loadLocalGraphs(home, repoRoot);
  const dotFiles: Record<string, Record<string, string>> = {};
  const prompts: Record<string, Record<string, string>> = {};
  const format: Record<string, "dot"> = {};
  const graphs: Record<string, Graph<any>> = { ...GRAPHS };
  const source: Record<string, GraphSource> = Object.fromEntries(Object.keys(GRAPHS).map((n) => [n, "builtin" as const]));

  for (const [name, g] of Object.entries(local)) {
    if (name in GRAPHS) {
      problems.push({ name, error: `a built-in graph is already called "${name}" — rename your local one` });
      continue;
    }
    graphs[name] = g;
    source[name] = "local";
    if (localPrompts[name]) prompts[name] = localPrompts[name];
    if (localFormat[name]) format[name] = localFormat[name];
    if (localDotFiles[name]) dotFiles[name] = localDotFiles[name];
  }

  // every local graph shaped like implement-ticket also runs stacked, as implement-stacked
  // does for implement-ticket; one that cannot be stacked is not a problem, it is just not
  // a child graph (stackedFrom throws on a missing step)
  const stackedOf: Record<string, string> = {};
  for (const [name, g] of Object.entries(local)) {
    const spec = source[name] === "local" ? specOf(g) : null;
    if (!spec) continue;
    let stacked: Graph<any>;
    try {
      stacked = buildGraph({ ...stackedFrom(spec), name: stackedGraphName(name), description: `${spec.description ?? name}, stacked on the slices it depends on` });
    } catch {
      continue;
    }
    const stackedName = stackedGraphName(name);
    if (stackedName in graphs) {
      problems.push({ name: stackedName, error: `"${name}" can run stacked, but a graph is already called "${stackedName}" — rename one` });
      continue;
    }
    graphs[stackedName] = stacked;
    source[stackedName] = "local";
    stackedOf[stackedName] = name;
    // the stacked form runs the same steps, so it pins the same step files
    if (prompts[name]) prompts[stackedName] = prompts[name];
  }
  return { graphs, source, problems, stackedOf, prompts, format, dotFiles, dotStandard };
}

export function catalogOf(reg: Registry): CatalogEntry[] {
  return Object.values(reg.graphs)
    .map((g) => ({
      name: g.def.name,
      description: g.def.description ?? "",
      inputs: [...g.def.inputs],
      kind: Object.values(g.def.nodes).some((n) => n.kind === "worktree") ? ("repo" as const) : ("plain" as const),
      source: reg.source[g.def.name] ?? ("builtin" as const),
      builder: builderCanOpen(reg, g.def.name),
      steps: Object.keys(g.def.nodes).length,
      // a BUILT-IN only: a local graph that happens to share the name never gets here (registry)
      ...((g.def.name === STACKED_GRAPH && reg.source[g.def.name] === "builtin") || g.def.name in (reg.stackedOf ?? {})
        ? { launched_by: STACKED_GRAPH_LAUNCHED_BY } : {}),
    }))
    .sort((a, b) => (a.source === b.source ? a.name.localeCompare(b.name) : a.source === "builtin" ? -1 : 1));
}
