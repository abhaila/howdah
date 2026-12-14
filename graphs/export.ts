/**
 * HOW-137: `howdah graph export <name>` — a local `.ts` spec graph, written again as a graph
 * directory (`$HOWDAH_HOME/graphs/<name>/graph.dot` plus one Markdown file per set of
 * instructions). HOW-135 made the directory what the builder saves a NEW graph as and left every
 * graph that already was a `.ts` saving as `.ts` "until it is exported"; this is that export
 * (HOW-132 item 4, docs/designs/graph-dot-spike.md).
 *
 * Four rules:
 *
 *   THE WRITER IS HOW-135's. The files are `graphDotFiles`' (core/graph-dot-write.ts), which
 *   compiles what it rendered and compares, so the exported directory is in the builder's one
 *   standard layout and a value the format cannot hold refuses the export in the writer's own
 *   sentence. Nothing here renders DOT.
 *
 *   A SPEC IS NEVER GUESSED OUT OF TYPESCRIPT. A graph hand-written with `defineGraph` carries no
 *   spec (`specOf` is null), and it is refused with that reason — the same rule that keeps the
 *   builder off such a file (graphs/builder.ts).
 *
 *   THE DIRECTORY IS THE SAME GRAPH, OR IT IS NOT WRITTEN. A graph directory never states an
 *   agent step's `reads` — they are derived from its instructions — so a `.ts` whose declared
 *   reads are not the derived ones cannot be said in the format, and is refused naming the step.
 *   Then the rendered files pass the gate `loadDotGraph` runs (compile with the full verdict, the
 *   shadow rule, `validate()`) IN MEMORY, and `shapeOf()` — everything the engine can observe —
 *   of the result must equal the `.ts` graph's. All of that is before any write; after the write
 *   the directory is read back through `loadDotGraph` and compared once more.
 *
 *   EXPORT ONLY ADDS. The `.ts` and its prompt files are left exactly as they are: runs of the
 *   graph may be live, and which of the two the operator keeps is theirs to decide. The name is
 *   then both a module and a directory, the module keeps loading, and the registry's existing
 *   refusal (graphs/local.ts `loadLocalGraphs`) tells the operator to remove one of the two.
 *   Export never overwrites a directory that holds anything, and a write that fails takes back
 *   exactly what it wrote.
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { compileGraphDot, GraphDotError } from "../core/graph-dot";
import { graphDotFiles } from "../core/graph-dot-write";
import type { Graph } from "../core/graph";
import { buildGraph, derivedReads, specOf, type GraphSpec } from "../core/graph-spec";
import { frontMatterField, splitFrontMatter } from "../core/template";
import { GRAPHS } from "./index";
import { findPromptFile, isLocalDotGraph, LOCAL_NAME, loadDotGraph, loadLocalGraph, localDotDir, localGraphPath, localPromptsDir, promptSearchPath } from "./local";
import { shapeOf } from "./spec-shape";

export type ExportResult =
  | {
      ok: true;
      /** the directory that was written */
      dir: string;
      /** the files in it, by name, as written */
      files: Record<string, string>;
      /** the module that was exported, still in place */
      tsPath: string;
      /** the module's prompt files in `$HOWDAH_HOME/prompts`, still in place */
      promptPaths: string[];
    }
  | { ok: false; error: string };

const message = (err: unknown) => (err instanceof Error ? err.message : String(err));
const keys = (list: readonly string[]) => (list.length ? list.map((k) => `\`${k}\``).join(", ") : "nothing");

/** Is `dot` the graph `ts` is, as far as the engine can observe? */
const sameGraph = (ts: Graph<any>, dot: Graph<any>) => Bun.deepEquals(shapeOf(ts), shapeOf(dot));

export async function exportLocalGraph(opts: { home: string; repoRoot: string; name: string }): Promise<ExportResult> {
  const { home, repoRoot, name } = opts;
  const refuse = (why: string): ExportResult => ({ ok: false, error: `"${name}" cannot be exported: ${why}` });
  if (!LOCAL_NAME.test(name)) return refuse("a graph name is kebab-case.");

  const tsPath = localGraphPath(home, name);
  const shown = `graphs/${name}/`;
  if (!existsSync(tsPath)) {
    if (isLocalDotGraph(home, name)) return refuse(`it is already a graph directory, ${shown} — there is nothing to export.`);
    if (name in GRAPHS) return refuse("it is one of Howdah's own graphs — only a local graph, graphs/<name>.ts, can be exported.");
    return refuse(`there is no local graph graphs/${name}.ts.`);
  }
  const dir = localDotDir(home, name);
  const dirExisted = existsSync(dir);
  // export never overwrites: whatever is in there is somebody's
  if (dirExisted && readdirSync(dir).length > 0) return refuse(`${shown} already exists — remove it to export again.`);

  let tsGraph: Graph<any>;
  try {
    tsGraph = await loadLocalGraph(home, name, repoRoot);
  } catch (err) {
    return refuse(`graphs/${name}.ts ${message(err)}`);
  }
  const spec: GraphSpec | null = specOf(tsGraph);
  if (spec === null)
    return refuse(
      `graphs/${name}.ts is written by hand with defineGraph and carries no spec, and Howdah never guesses a spec out of TypeScript. Rebuild it in the builder, or keep it as a .ts.`,
    );

  // the instructions, from where a run of the .ts graph pins them
  const dirs = promptSearchPath(home, repoRoot);
  const bodies: Record<string, string> = {};
  const versions: Record<string, number> = {};
  const promptPaths: string[] = [];
  for (const n of spec.nodes) {
    if (n.kind !== "agent") continue;
    if (bodies[n.prompt] === undefined) {
      const file = findPromptFile(n.prompt, dirs);
      if (file === null) return refuse(`the step \`${n.id}\` names the prompt "${n.prompt}", which has no .md file.`);
      const { frontmatter, body } = splitFrontMatter(readFileSync(file, "utf8"));
      bodies[n.prompt] = body;
      const version = Number(frontMatterField(frontmatter, "version") ?? "1");
      versions[n.prompt] = Number.isInteger(version) && version > 0 ? version : 1;
      if (file.startsWith(localPromptsDir(home))) promptPaths.push(file);
    }
    const derived = derivedReads(n, bodies[n.prompt]!);
    if (JSON.stringify(n.reads) !== JSON.stringify(derived))
      return refuse(
        `the step \`${n.id}\` declares that it reads ${keys(n.reads)}, but its instructions (${n.prompt}.md) read ${keys(derived)}. ` +
          `A graph directory takes a step's reads from its instructions, so it would not be the same graph. Save the graph once from the builder, or make graphs/${name}.ts declare what the instructions read.`,
      );
  }

  const written = graphDotFiles(spec, bodies, { versions });
  if (!written.ok) return refuse(written.error);

  // the loader's gate, on the files as data — so a directory that would not load is never written
  try {
    const compiled = compileGraphDot(written.files, { name, show: (f) => `${shown}${f}` });
    for (const id of Object.keys(compiled.promptFiles))
      if (existsSync(join(repoRoot, "prompts", `${id}.md`)))
        return refuse(`"${id}" is one of Howdah's own prompts — a graph directory holds only its own instructions. Rename the step.`);
    const dotGraph = buildGraph(compiled.spec);
    dotGraph.validateOrThrow();
    if (!sameGraph(tsGraph, dotGraph)) return refuse(`the directory would not be the same graph as graphs/${name}.ts.`);
  } catch (err) {
    return refuse(`as a graph directory it would not load — ${err instanceof GraphDotError ? err.message : message(err)}`);
  }

  const wrote: string[] = [];
  try {
    mkdirSync(dir, { recursive: true });
    for (const [file, text] of Object.entries(written.files)) {
      const path = join(dir, file);
      wrote.push(path);
      writeFileSync(path, text);
    }
    const loaded = loadDotGraph(home, name, repoRoot);
    if (!loaded.standard) throw new Error("the directory that was written is not in the standard layout");
    if (!sameGraph(tsGraph, loaded.graph)) throw new Error(`the directory that was written is not the same graph as graphs/${name}.ts`);
  } catch (err) {
    for (const path of wrote) if (existsSync(path)) unlinkSync(path);
    if (!dirExisted) rmSync(dir, { recursive: true, force: true });
    return refuse(message(err));
  }
  return { ok: true, dir, files: written.files, tsPath, promptPaths };
}
