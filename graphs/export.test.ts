/**
 * HOW-137: `howdah graph export <name>` (graphs/export.ts). What the ticket asks is held here:
 * the exported directory compiles to the same `shapeOf()` as the `.ts`, a hand-written
 * `defineGraph` graph is refused with a reason, and the `.ts` is left in place — after which the
 * registry's own duplicate-name refusal tells the operator to remove one of the two. Every
 * refusal is also held to writing nothing.
 */
import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { newGraph } from "../cli/new-graph";
import { derivedReads, promptIdFor, specOf, type GraphSpec } from "../core/graph-spec";
import { renderSpecModule } from "./builder";
import { exportLocalGraph } from "./export";
import { ensureLocalDirs, loadDotGraph, loadLocalGraph, loadLocalGraphs, localDotDir, localGraphPath, localPromptsDir } from "./local";
import { shapeOf } from "./spec-shape";

const ROOT = join(import.meta.dir, "..");
const home = () => mkdtempSync(join(tmpdir(), "howdah-export-"));

/** a spec graph with a command step, conditional routes, positions, defaults and an optional input */
function sample(name = "ship-it"): { spec: GraphSpec; bodies: Record<string, string> } {
  const p = (node: string) => promptIdFor(name, node);
  const bodies = {
    [p("plan-it")]: "Plan {{context.goal}} for {{context.work}}.\n\nAudience: {{context.audience}}.",
    [p("build")]: "---\nBuild {{context.goal}} from this plan:\n\n{{context.plan}}",
  };
  const spec: GraphSpec = {
    version: 1,
    name,
    description: 'plan, build, then wait for the "PR"',
    fields: [
      { key: "goal", kind: "text", scope: "sticky", description: "what to do" },
      { key: "work", kind: "text", scope: "sticky" },
      { key: "audience", kind: "text", scope: "sticky" },
      { key: "plan", kind: "json", scope: "sticky" },
      { key: "review_verdict", kind: "choice", scope: "cleared", choices: ["pass", "reject"] },
      { key: "pr.state", kind: "choice", scope: "per-visit", choices: ["MERGED", "CLOSED"] },
    ],
    inputs: ["goal", "work"],
    optionalInputs: { audience: "everyone" },
    defaults: { permissionMode: "auto", effort: "high" },
    entry: "plan-it",
    nodes: [
      { id: "plan-it", kind: "agent", title: "Plan the change", prompt: p("plan-it"), reads: [], writes: ["plan"], readOnly: true, class: "planning", position: { x: 40, y: 40 } },
      { id: "build", kind: "agent", title: "Build it", prompt: p("build"), reads: [], writes: ["review_verdict"], maxVisits: 3, config: { harness: "codex" }, position: { x: 40, y: 200 } },
      { id: "settle", kind: "wait", title: "Let CI settle", duration: "30 s" },
      { id: "check-pr", kind: "command", title: "Check the PR", run: "probe:pr", reads: [], writes: ["pr.state"], timeoutMs: 60000 },
      { id: "done", kind: "terminal", outcome: "success", label: "shipped", position: { x: 40, y: 684 } },
      { id: "stuck", kind: "terminal", outcome: "failed" },
    ],
    edges: [
      { from: "plan-it", to: "build" },
      { from: "build", to: "settle", when: { op: "equals", key: "review_verdict", value: "pass" } },
      { from: "build", to: "stuck" },
      { from: "settle", to: "check-pr" },
      { from: "check-pr", to: "done", when: { op: "one-of", key: "pr.state", values: ["MERGED", "CLOSED"] } },
      { from: "check-pr", to: "settle" },
    ],
  };
  // as every builder save leaves a .ts: each agent step's reads derived from its instructions
  spec.nodes = spec.nodes.map((n) => (n.kind === "agent" ? { ...n, reads: derivedReads(n, bodies[n.prompt]!) } : n));
  return { spec, bodies };
}

/** the graph as a save before HOW-135 left it: `<name>.ts` and its prompts in `$HOWDAH_HOME/prompts` */
function seed(h: string, spec: GraphSpec, bodies: Record<string, string>, versions: Record<string, number> = {}): void {
  ensureLocalDirs(h);
  for (const [id, body] of Object.entries(bodies))
    writeFileSync(join(localPromptsDir(h), `${id}.md`), `---\nid: ${id}\nversion: ${versions[id] ?? 1}\n---\n${body}\n`);
  writeFileSync(localGraphPath(h, spec.name), renderSpecModule(spec, ROOT));
}

/** every file under the home's graphs/ and prompts/, by relative path (an empty directory as `dir/`) */
function homeBytes(h: string): Record<string, string> {
  const out: Record<string, string> = {};
  const walk = (rel: string) => {
    const abs = join(h, rel);
    if (!existsSync(abs)) return;
    if (!statSync(abs).isDirectory()) { out[rel] = readFileSync(abs, "utf8"); return; }
    const names = readdirSync(abs);
    if (names.length === 0) out[`${rel}/`] = "";
    for (const f of names) walk(join(rel, f));
  };
  walk("graphs");
  walk("prompts");
  return out;
}

const refusal = async (h: string, name: string): Promise<string> => {
  const r = await exportLocalGraph({ home: h, repoRoot: ROOT, name });
  expect(r.ok).toBe(false);
  return r.ok ? "" : r.error;
};

describe("graph export (HOW-137)", () => {
  test("the exported directory compiles to the same shapeOf() as the .ts, in the builder's layout", async () => {
    const h = home();
    const { spec, bodies } = sample();
    seed(h, spec, bodies, { "ship-it.build": 3 });
    const ts = await loadLocalGraph(h, "ship-it", ROOT);

    const r = await exportLocalGraph({ home: h, repoRoot: ROOT, name: "ship-it" });
    if (!r.ok) throw new Error(r.error);
    expect(r.dir).toBe(localDotDir(h, "ship-it"));
    expect(readdirSync(r.dir).sort()).toEqual(["build.md", "graph.dot", "plan-it.md"]);
    for (const [f, text] of Object.entries(r.files)) expect(readFileSync(join(r.dir, f), "utf8")).toBe(text);

    const dot = loadDotGraph(h, "ship-it", ROOT);
    expect(shapeOf(dot.graph)).toEqual(shapeOf(ts));
    expect(specOf(dot.graph)).toEqual(specOf(ts)!);
    // the builder can open it and save over it: the files are exactly what it would write
    expect(dot.standard).toBe(true);
    // a prompt's version is kept, and its instructions are what the .ts graph's run pins
    expect(dot.versions).toEqual({ "ship-it.plan-it": 1, "ship-it.build": 3 });
    expect(dot.prompts["ship-it.build"]).toBe(readFileSync(join(localPromptsDir(h), "ship-it.build.md"), "utf8"));
  }, 30000);

  test("the .ts and its prompts are left in place, and the registry says to remove one of the two", async () => {
    const h = home();
    const { spec, bodies } = sample();
    seed(h, spec, bodies);
    const before = homeBytes(h);

    const r = await exportLocalGraph({ home: h, repoRoot: ROOT, name: "ship-it" });
    if (!r.ok) throw new Error(r.error);
    expect(r.tsPath).toBe(localGraphPath(h, "ship-it"));
    expect(r.promptPaths.sort()).toEqual(Object.keys(bodies).map((id) => join(localPromptsDir(h), `${id}.md`)).sort());
    const after = homeBytes(h);
    for (const [path, text] of Object.entries(before)) expect(after[path]).toBe(text);

    const loaded = await loadLocalGraphs(h, ROOT);
    expect(loaded.format?.["ship-it"]).toBeUndefined(); // the module is still the graph that runs
    expect(loaded.graphs["ship-it"]).toBeDefined();
    expect(loaded.problems).toEqual([
      { name: "ship-it", error: 'graphs/ship-it/graph.dot:1: a graph called "ship-it" already exists as graphs/ship-it.ts — remove one of the two' },
    ]);

    // a second export never overwrites the first
    const again = homeBytes(h);
    expect(await refusal(h, "ship-it")).toBe('"ship-it" cannot be exported: graphs/ship-it/ already exists — remove it to export again.');
    expect(homeBytes(h)).toEqual(again);
  }, 30000);

  test("a hand-written defineGraph graph is refused with the reason, and nothing is written", async () => {
    const h = home();
    await newGraph("by-hand", "doc", h);
    const before = homeBytes(h);
    const error = await refusal(h, "by-hand");
    expect(error).toStartWith('"by-hand" cannot be exported: ');
    expect(error).toContain("written by hand with defineGraph");
    expect(error).toContain("never guesses a spec out of TypeScript");
    expect(homeBytes(h)).toEqual(before);
    expect(existsSync(localDotDir(h, "by-hand"))).toBe(false);
  }, 30000);

  test("a name that is not a local .ts graph is refused, saying which case it is", async () => {
    const h = home();
    expect(await refusal(h, "nope")).toBe('"nope" cannot be exported: there is no local graph graphs/nope.ts.');
    expect(await refusal(h, "quick-task")).toContain("one of Howdah's own graphs");
    expect(await refusal(h, "Not_Kebab")).toContain("kebab-case");
    expect(await refusal(h, "../escape")).toContain("kebab-case");

    // already a directory: export it, then remove the module, as the operator is told to
    const { spec, bodies } = sample("moved");
    seed(h, spec, bodies);
    expect((await exportLocalGraph({ home: h, repoRoot: ROOT, name: "moved" })).ok).toBe(true);
    unlinkSync(localGraphPath(h, "moved"));
    const before = homeBytes(h);
    expect(await refusal(h, "moved")).toBe('"moved" cannot be exported: it is already a graph directory, graphs/moved/ — there is nothing to export.');
    expect(homeBytes(h)).toEqual(before);
  }, 30000);

  test("declared reads that are not what the instructions read are refused, naming the step", async () => {
    const h = home();
    const { spec, bodies } = sample();
    // the prompt file edited by hand after the last builder save: it no longer names the plan
    seed(h, spec, { ...bodies, "ship-it.build": "Build {{context.goal}}." });
    const before = homeBytes(h);
    const error = await refusal(h, "ship-it");
    expect(error).toContain("the step `build` declares that it reads `goal`, `plan`, but its instructions (ship-it.build.md) read `goal`.");
    expect(error).toContain("would not be the same graph");
    expect(homeBytes(h)).toEqual(before);
  }, 30000);

  test("a value the format cannot hold is refused in the writer's own sentence", async () => {
    const h = home();
    const { spec, bodies } = sample();
    const fields = spec.fields.map((f) => (f.key === "review_verdict" ? { ...f, choices: ["pass", "re|ject"] } : f));
    seed(h, { ...spec, fields }, bodies);
    const before = homeBytes(h);
    const error = await refusal(h, "ship-it");
    expect(error).toStartWith('"ship-it" cannot be exported: "ship-it" cannot be saved as a graph directory: the choice "re|ject"');
    expect(homeBytes(h)).toEqual(before);
  }, 30000);

  test("an empty graphs/<name>/ is used; one that holds anything is refused and left alone", async () => {
    const h = home();
    const { spec, bodies } = sample();
    seed(h, spec, bodies);
    mkdirSync(localDotDir(h, "ship-it"));
    writeFileSync(join(localDotDir(h, "ship-it"), "notes.txt"), "mine");
    const before = homeBytes(h);
    expect(await refusal(h, "ship-it")).toContain("graphs/ship-it/ already exists — remove it to export again.");
    expect(homeBytes(h)).toEqual(before);

    const other = sample("other");
    seed(h, other.spec, other.bodies);
    mkdirSync(localDotDir(h, "other"));
    expect((await exportLocalGraph({ home: h, repoRoot: ROOT, name: "other" })).ok).toBe(true);
    expect(loadDotGraph(h, "other", ROOT).standard).toBe(true);
  }, 30000);

  test("a .ts that does not load is refused with the loader's reason", async () => {
    const h = home();
    ensureLocalDirs(h);
    writeFileSync(localGraphPath(h, "broken"), "export const nothing = 1;\n");
    expect(await refusal(h, "broken")).toBe('"broken" cannot be exported: graphs/broken.ts exports no graph — the file must export a defineGraph(...) value');
    expect(existsSync(localDotDir(h, "broken"))).toBe(false);
  }, 30000);
});
