/**
 * HOW-105 spike, after HOW-133: the parser and the compiler live in core/ now (core/dot.ts,
 * core/dot-frontmatter.ts, core/graph-dot.ts) and `graphs/local.ts` loads a local DOT graph
 * through them. What stays here is the BUILT-IN case the spike proved and production does not
 * use: a step file with an empty body means the shared prompt `prompts/<id>.md`, and includes
 * expand through that library. This wrapper reads a directory and supplies the library, so the
 * equivalence test runs against the SAME compiler a local graph is loaded with.
 */
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { compileGraphDot, DOT_GRAPH_FILE, GraphDotError, type CompiledGraphDot } from "../../core/graph-dot";
import { expandIncludes, splitFrontMatter } from "../../core/template";

export { parseCondition, type CompileNote } from "../../core/graph-dot";
export { GraphDotError as DotSpikeError };
export type Compiled = CompiledGraphDot;

export interface CompileOptions {
  /** the shared prompt library: an empty body means "prompts/<id>.md", and includes resolve here */
  promptsDir: string;
  /** file names in errors are written relative to this (default: the working directory) */
  root?: string;
  /** the DOT file inside the directory (default graph.dot) */
  dotFile?: string;
}

export function compileGraphDir(dir: string, opts: CompileOptions): Compiled {
  const root = opts.root ?? process.cwd();
  const show = (p: string) => relative(root, p) || p;
  const dotFile = opts.dotFile ?? DOT_GRAPH_FILE;
  const files: Record<string, string> = {};
  for (const f of existsSync(dir) ? readdirSync(dir) : [])
    if ((f === dotFile || f.endsWith(".md")) && statSync(join(dir, f)).isFile()) files[f] = readFileSync(join(dir, f), "utf8");
  const libraryPath = (id: string) => join(opts.promptsDir, `${id}.md`);
  return compileGraphDot(files, {
    dotFile,
    show: (f) => show(join(dir, f)),
    library: {
      file: (id) => show(libraryPath(id)),
      body: (id) => {
        if (!existsSync(libraryPath(id))) return undefined;
        const raw = readFileSync(libraryPath(id), "utf8");
        return { text: splitFrontMatter(raw).body, bodyLine: raw.split("\n").indexOf("---", 1) + 2 };
      },
      expand: (body, id) => expandIncludes(body, (inc) => splitFrontMatter(readFileSync(libraryPath(inc), "utf8")).body, [id]).text,
      ids: () => readdirSync(opts.promptsDir).filter((f) => f.endsWith(".md")).map((f) => f.slice(0, -3)),
    },
  });
}
