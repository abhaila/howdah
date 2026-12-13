/**
 * HOW-115 (R10 narrowed by R13, docs/designs/feature-canvas.md T11): the render half of the
 * additive proof for the three graphs a feature reaches — implement-ticket, implement-stacked
 * and plan-feature.
 *
 * `renderHashes()` renders EVERY agent prompt of those graphs exactly as a run pins and sends
 * it — includes expanded (Engine.pinPrompts), the engine's render rules (v2, the context cap,
 * the run inputs exempt), and the outputs contract assembled on by core/template.ts — over
 * contexts built from the implement-ticket eval cases' own goal and work, and hashes the result.
 *
 * `fixtures/pre-feature-renders.json` was captured by `capture-feature-renders.ts` from this
 * function BEFORE any prompt or graph learned about a feature, in its own commit, so that diff is
 * reviewable alone. `feature-additive.test.ts` re-runs it on the current tree with no feature
 * and no qa_case (each optional input at its declared default) and requires the same hashes.
 *
 * Every key a prompt reads gets a fixed synthetic value, in two variants: `filled` (every key a
 * non-empty string, so each `{{#if}}` block renders) and `blank` (every key but the run inputs
 * the empty string, so each block renders nothing). A key the context does not hold falls back
 * to `defaults` — the graph's optional inputs — and otherwise throws, so a prompt that starts
 * reading something new cannot slip past with an invented value.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { createHash } from "node:crypto";
import type { Graph } from "../core/graph";
import { DEFAULT_CONTEXT_CAP, RENDER_VERSION, SUFFIX_VERSION, assemblePrompt, expandIncludes, renderTemplate, splitFrontMatter } from "../core/template";
import { templateReads } from "../core/template-refs";

const ROOT = join(import.meta.dir, "..");
const CASES_DIR = join(ROOT, "reviser", "eval", "cases", "implement-ticket");
export const RENDER_CASES = ["01-slugify", "02-word-count", "03-truncate"] as const;

export type RenderHashes = Record<string, Record<string, Record<string, string>>>;

function caseInputs(name: string): { goal: string; work: string } {
  const c = JSON.parse(readFileSync(join(CASES_DIR, name, "case.json"), "utf8")) as { inputs: { goal: string; work: string } };
  return c.inputs;
}

const bodyOf = (id: string) => splitFrontMatter(readFileSync(join(ROOT, "prompts", `${id}.md`), "utf8")).body;

/** the pinned text of a prompt: includes expanded, as Engine.pinPrompts writes it */
export function pinnedBody(id: string): string {
  return expandIncludes(bodyOf(id), bodyOf, [id]).text;
}

/** one agent prompt, rendered and assembled the way a run sends its first turn */
export function renderNode(
  g: Graph<any>,
  nodeId: string,
  values: Record<string, unknown>,
  defaults: Record<string, unknown> = {},
): string {
  const node = g.def.nodes[nodeId];
  if (!node || node.kind !== "agent") throw new Error(`${g.def.name}/${nodeId} is not an agent node`);
  const { text } = renderTemplate(pinnedBody(node.prompt), (k) => {
    if (k in values) return values[k];
    if (k in defaults) return defaults[k];
    throw new Error(`${g.def.name}/${nodeId} reads ${k}, which the render context does not hold`);
  }, { version: RENDER_VERSION, cap: DEFAULT_CONTEXT_CAP, exempt: new Set(g.def.inputs) });
  return assemblePrompt({ body: text, skills: [], outputKeys: Object.keys(node.writes ?? {}), suffixVersion: SUFFIX_VERSION });
}

/** the synthetic context for one case and variant, over every key the prompt names */
export function renderContext(g: Graph<any>, nodeId: string, caseName: string, variant: "filled" | "blank", skip: ReadonlySet<string> = new Set()): Record<string, unknown> {
  const node = g.def.nodes[nodeId];
  if (!node || node.kind !== "agent") throw new Error(`${g.def.name}/${nodeId} is not an agent node`);
  const { goal, work } = caseInputs(caseName);
  const values: Record<string, unknown> = {};
  for (const k of [...new Set([...(node.reads ?? []), ...templateReads(pinnedBody(node.prompt))])]) {
    if (skip.has(k)) continue;
    values[k] = k === "goal" ? goal : k === "work" ? work : variant === "filled" ? `${k} for ${caseName}` : "";
  }
  return values;
}

const sha = (s: string) => createHash("sha256").update(s).digest("hex");

/**
 * Every agent prompt's hash, per graph, node and `<case>/<variant>`. `skip` are keys left out
 * of the context so they fall back to `defaults` — the optional inputs with no feature.
 */
export function renderHashes(graphs: Array<Graph<any>>, defaultsOf: (g: Graph<any>) => Record<string, unknown> = () => ({})): RenderHashes {
  const out: RenderHashes = {};
  for (const g of graphs) {
    const defaults = defaultsOf(g);
    const skip = new Set(Object.keys(defaults));
    const nodes: Record<string, Record<string, string>> = {};
    for (const [id, n] of Object.entries(g.def.nodes).sort(([a], [b]) => a.localeCompare(b))) {
      if (n.kind !== "agent") continue;
      const row: Record<string, string> = {};
      for (const c of RENDER_CASES)
        for (const v of ["filled", "blank"] as const)
          row[`${c}/${v}`] = sha(renderNode(g, id, renderContext(g, id, c, v, skip), defaults));
      nodes[id] = row;
    }
    out[g.def.name] = nodes;
  }
  return out;
}
