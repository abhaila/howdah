/**
 * HOW-133: a local graph written as DOT plus Markdown — `$HOWDAH_HOME/graphs/<name>/graph.dot`
 * and a step file per agent step — is a local graph like any other: listed, runnable, gated by
 * the builder's rules, and able to break only itself. What differs is pinned too: loading one
 * runs no code, its step files reach the engine as data (never a copy in a prompts directory),
 * and the builder does not own a hand-written one. HOW-135: the builder WRITES this format for
 * a new graph, in one standard layout, and opens and saves over only a directory in that layout.
 */
import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Engine } from "../engine/run";
import { reconstructRender } from "../prompts/library";
import { specOf } from "../core/graph-spec";
import { renderSpecModule, saveBuilderGraph } from "./builder";
import {
  ensureLocalDirs, isLocalDotGraph, listLocalDotNames, listLocalGraphNames, loadDotGraph, loadLocalGraphs,
  localDotDir, localGraphPath, localPromptsDir, promptSearchPath,
} from "./local";
import { catalogOf, loadRegistry } from "./registry";

const ROOT = join(import.meta.dir, "..");
const CORE = join(ROOT, "core", "graph");
const home = () => mkdtempSync(join(tmpdir(), "howdah-dot-"));

const dot = (name: string) => `// ${name}, written as DOT
digraph "${name}" {
  description = "plan, build and review a fix"
  inputs = "goal"
  start  [shape=Mdiamond]
  plan   [prompt="plan.md", label="Plan the fix"]
  build  [prompt="build.md", max_visits=3]
  review [prompt="review.md", read_only=true]
  done   [shape=Msquare]

  start -> plan -> build -> review
  review -> build [condition="verdict=reject"]
  review -> done  [condition="verdict=pass"]
}
`;
const STEPS: Record<string, string> = {
  "plan.md": "---\nwrites:\n  plan: text\n---\nPlan the fix for {{context.goal}}.\n",
  "build.md": "---\nversion: 3\nwrites:\n  summary: text\n---\nBuild {{context.plan}}.\n",
  "review.md": "---\nwrites:\n  verdict: [pass, reject]\n---\nReview the diff against {{context.plan}}.\n",
};
function writeDot(h: string, name: string, edit: Record<string, string | ((s: string) => string)> = {}): string {
  const dir = localDotDir(h, name);
  mkdirSync(dir, { recursive: true });
  const files: Record<string, string> = { "graph.dot": dot(name), ...STEPS };
  for (const [f, change] of Object.entries(edit)) files[f] = typeof change === "function" ? change(files[f] ?? "") : change;
  for (const [f, text] of Object.entries(files)) writeFileSync(join(dir, f), text);
  return dir;
}
const tsGraph = (name: string) => `import { defineGraph } from ${JSON.stringify(CORE)};
export const g = defineGraph<{ goal: string; summary: string }>({
  name: ${JSON.stringify(name)}, entry: "work", inputs: ["goal"],
  nodes: {
    work: { kind: "agent", prompt: ${JSON.stringify(`${name}.work`)}, reads: ["goal"], writes: { summary: { scope: "sticky" } } },
    done: { kind: "terminal", outcome: "success" },
  },
  edges: [{ from: "work", to: "done" }],
});
`;
function writeTs(h: string, name: string) {
  ensureLocalDirs(h);
  writeFileSync(join(localPromptsDir(h), `${name}.work.md`), `---\nid: ${name}.work\nversion: 1\n---\nDo {{ context.goal }}.\n`);
  writeFileSync(localGraphPath(h, name), tsGraph(name));
}

describe("a DOT graph in $HOWDAH_HOME is a local graph", () => {
  test("it is listed, loads, and appears in the catalog as local", async () => {
    const h = home();
    writeDot(h, "fix-bug");
    mkdirSync(join(h, "graphs", "notes"), { recursive: true }); // a directory with no graph.dot is not a graph
    writeFileSync(join(h, "graphs", "notes", "readme.md"), "not a graph");
    expect(listLocalDotNames(h)).toEqual(["fix-bug"]);
    expect(listLocalGraphNames(h)).toEqual(["fix-bug"]);
    expect(isLocalDotGraph(h, "notes")).toBe(false);

    const reg = await loadRegistry(h, ROOT);
    expect(reg.problems).toEqual([]);
    expect(reg.source["fix-bug"]).toBe("local");
    expect(reg.format).toEqual({ "fix-bug": "dot" });
    const entry = catalogOf(reg).find((g) => g.name === "fix-bug")!;
    // builder: false until the builder can save the format (HOW-135) — a save would write a .ts beside it
    expect(entry).toMatchObject({ source: "local", builder: false, inputs: ["goal"], steps: 4, kind: "plain", description: "plan, build and review a fix" });
    expect(specOf(reg.graphs["fix-bug"]!)?.nodes.find((n) => n.id === "plan")).toMatchObject({ title: "Plan the fix", prompt: "fix-bug.plan" });
  });

  test("its step files reach the registry as the prompt files a run pins", async () => {
    const h = home();
    writeDot(h, "fix-bug");
    const { prompts } = loadDotGraph(h, "fix-bug", ROOT);
    expect(Object.keys(prompts).sort()).toEqual(["fix-bug.build", "fix-bug.plan", "fix-bug.review"]);
    expect(prompts["fix-bug.build"]).toBe("---\nid: fix-bug.build\nversion: 3\n---\nBuild {{context.plan}}.\n");
    expect((await loadRegistry(h, ROOT)).prompts?.["fix-bug"]).toEqual(prompts);
    // nothing was copied into a prompts directory, where it could go stale
    expect(existsSync(join(localPromptsDir(h), "fix-bug.build.md"))).toBe(false);
  });

  test("it runs: prompts are pinned from the step files and reconstruct VERIFIED", async () => {
    const h = home();
    writeDot(h, "fix-bug");
    const reg = await loadRegistry(h, ROOT);
    const dir = mkdtempSync(join(tmpdir(), "howdah-dot-run-"));
    const verdicts = ["reject", "pass"];
    const engine = new Engine(reg.graphs["fix-bug"]!, {
      dir,
      promptsDir: promptSearchPath(h, ROOT), // what the CLI passes: neither dir holds these prompts
      inlinePrompts: reg.prompts?.["fix-bug"],
      executors: {
        agent: async ({ nodeId }) => ({
          status: "succeeded",
          writes: nodeId === "plan" ? { plan: "the plan" } : nodeId === "build" ? { summary: "built" } : { verdict: verdicts.shift()! },
        }),
      },
    });
    expect(await engine.start({ goal: "fix the parser" })).toEqual({ state: "finished", outcome: "success" });
    expect(readFileSync(join(dir, "prompts", "fix-bug.build.md"), "utf8")).toBe("---\nid: fix-bug.build\nversion: 3\n---\nBuild {{context.plan}}.\n");

    const events = engine.log.read();
    expect(events.filter((e) => e.type === "edge-taken").map((e: any) => `${e.from}>${e.to}`)).toEqual([
      "plan>build", "build>review", "review>build", "build>review", "review>done",
    ]);
    const renders = events.filter((e): e is Extract<typeof e, { type: "prompt-rendered" }> => e.type === "prompt-rendered");
    expect(renders.length).toBe(5);
    for (const r of renders) expect(reconstructRender(dir, r.rendered_hash)).toMatchObject({ verified: true });
    expect(reconstructRender(dir, renders[1]!.rendered_hash)!.text).toContain("Build the plan.");
  });

  test("without the step files the engine cannot find a DOT graph's prompts — inlinePrompts is what runs it", async () => {
    const h = home();
    writeDot(h, "fix-bug");
    const reg = await loadRegistry(h, ROOT);
    const engine = new Engine(reg.graphs["fix-bug"]!, { dir: mkdtempSync(join(tmpdir(), "howdah-dot-run-")), promptsDir: promptSearchPath(h, ROOT), executors: {} });
    await expect(engine.start({ goal: "x" })).rejects.toThrow(/prompt "fix-bug\.\w+" not found/);
  });

  test("a graph that can run stacked carries the same step files under its stacked name", async () => {
    const h = home();
    writeDot(h, "fix-bug");
    const reg = await loadRegistry(h, ROOT);
    for (const [stacked, base] of Object.entries(reg.stackedOf ?? {})) expect(reg.prompts?.[stacked]).toBe(reg.prompts?.[base]);
  });

  test("HOW-138: the registry carries the directory as read, and a derived stacked form carries none", async () => {
    const h = home();
    const dir = writeDot(h, "fix-bug");
    const reg = await loadRegistry(h, ROOT);
    const onDisk = Object.fromEntries(["graph.dot", ...Object.keys(STEPS)].map((f) => [f, readFileSync(join(dir, f), "utf8")]));
    expect(reg.dotFiles?.["fix-bug"]).toEqual(onDisk);
    expect(loadDotGraph(h, "fix-bug", ROOT).files).toEqual(onDisk);
    // its graph is a transform of the spec, which the base's directory does not compile to
    for (const stacked of Object.keys(reg.stackedOf ?? {})) expect(reg.dotFiles?.[stacked]).toBeUndefined();
    // a built-in, or a .ts module, has no directory
    expect(reg.dotFiles?.["write-doc"]).toBeUndefined();
  });
});

describe("loading a DOT graph runs no code", () => {
  test("a .ts file inside the directory is never imported", async () => {
    const h = home();
    const dir = writeDot(h, "fix-bug");
    const marker = join(h, "ran");
    writeFileSync(join(dir, "graph.ts"), `require("node:fs").writeFileSync(${JSON.stringify(marker)}, "x");\nexport {};\n`);
    writeFileSync(join(dir, "helper.ts"), `require("node:fs").writeFileSync(${JSON.stringify(marker)}, "x");\nexport {};\n`);
    const reg = await loadRegistry(h, ROOT);
    expect(Object.keys(reg.graphs)).toContain("fix-bug");
    expect(existsSync(marker)).toBe(false);
  });
});

describe("a broken DOT graph stops only itself, and says where", () => {
  test("two broken graphs are reported with file:line; a good .ts and a good DOT still load", async () => {
    const h = home();
    writeTs(h, "plain");
    writeDot(h, "good");
    writeDot(h, "bad-condition", { "graph.dot": (s) => s.replace("verdict=pass", "verdit=pass") });
    writeDot(h, "bad-front", { "review.md": "---\nwrites:\n  verdict: [pass, reject]\n  colour blue\n---\nReview {{context.plan}}.\n" });

    const loaded = await loadLocalGraphs(h, ROOT);
    expect(Object.keys(loaded.graphs).sort()).toEqual(["good", "plain"]);
    const errors = Object.fromEntries(loaded.problems.map((p) => [p.name, p.error]));
    expect(Object.keys(errors).sort()).toEqual(["bad-condition", "bad-front"]);
    // the condition is on line 13 of graph.dot (a comment line leads the file)
    expect(errors["bad-condition"]).toMatch(/^graphs\/bad-condition\/graph\.dot:13: the condition reads "verdit"/);
    expect(errors["bad-front"]).toMatch(/^graphs\/bad-front\/review\.md:4: /);

    const reg = await loadRegistry(h, ROOT);
    expect(catalogOf(reg).filter((g) => g.source === "local").map((g) => g.name).sort()).toEqual(["good", "plain"]);
    expect(reg.problems.map((p) => p.name).sort()).toEqual(["bad-condition", "bad-front"]);
  });

  test("the builder's rules gate it as they gate a spec .ts graph", async () => {
    const h = home();
    writeDot(h, "foreign", { "plan.md": "---\nid: good.plan\nwrites:\n  plan: text\n---\nPlan {{context.goal}}.\n" });
    writeDot(h, "includes", { "build.md": "---\nwrites:\n  summary: text\n---\n{{> implementation._environment }}\nBuild {{context.plan}}.\n" });
    writeDot(h, "dead-end", { "graph.dot": (s) => s.replace('  review -> done  [condition="verdict=pass"]\n', "") });
    writeDot(h, "misnamed", { "graph.dot": dot("something-else") });
    const errors = Object.fromEntries((await loadLocalGraphs(h, ROOT)).problems.map((p) => [p.name, p.error]));
    expect(errors["foreign"]).toMatch(/^graphs\/foreign\/plan\.md:2: .*belongs to another graph/);
    expect(errors["includes"]).toMatch(/^graphs\/includes\/build\.md:5: /);
    expect(errors["dead-end"]).toMatch(/^graphs\/dead-end\/graph\.dot:\d+: /);
    expect(errors["misnamed"]).toMatch(/^graphs\/misnamed\/graph\.dot:2: .*"something-else".*"misnamed"/);
  });

  test("a DOT graph named like a built-in is reported by the registry, and the built-in stands", async () => {
    const h = home();
    writeDot(h, "write-doc");
    const reg = await loadRegistry(h, ROOT);
    expect(reg.source["write-doc"]).toBe("builtin");
    expect(reg.format?.["write-doc"]).toBeUndefined();
    expect(reg.prompts?.["write-doc"]).toBeUndefined();
    expect(reg.problems).toEqual([{ name: "write-doc", error: expect.stringContaining('a built-in graph is already called "write-doc"') }]);
  });

  test("a step whose prompt id is one of Howdah's own is refused, naming the step file", async () => {
    const h = home();
    // research.plan.md is a shipped prompt, and `research/plan.md` would be filed under that id
    writeDot(h, "research");
    const { problems } = await loadLocalGraphs(h, ROOT);
    expect(problems).toEqual([{ name: "research", error: expect.stringMatching(/^graphs\/research\/plan\.md:1: "research\.plan" is one of Howdah's own prompts/) }]);
  });
});

describe("one name, one graph", () => {
  test("a name that is both <name>.ts and a DOT directory: the .ts loads, the directory is refused naming both", async () => {
    const h = home();
    writeTs(h, "twice");
    writeDot(h, "twice");
    expect(listLocalGraphNames(h)).toEqual(["twice"]);
    const reg = await loadRegistry(h, ROOT);
    expect(reg.graphs["twice"]!.def.entry).toBe("work"); // the module's graph, not the directory's
    expect(reg.format?.["twice"]).toBeUndefined();
    expect(reg.prompts?.["twice"]).toBeUndefined();
    expect(reg.problems).toEqual([{
      name: "twice",
      error: 'graphs/twice/graph.dot:1: a graph called "twice" already exists as graphs/twice.ts — remove one of the two',
    }]);
  });

  test("a hand-written DOT graph is not the builder's: no create over its name, no update, nothing written", async () => {
    const h = home();
    const dir = writeDot(h, "fix-bug");
    const bytes = () => Object.fromEntries(readdirSync(dir).sort().map((f) => [f, readFileSync(join(dir, f), "utf8")]));
    const before = bytes();
    const reg = await loadRegistry(h, ROOT);
    // it loads and runs, and the builder leaves it alone: its comments and spacing are the operator's
    expect(reg.dotStandard?.["fix-bug"]).toBe(false);
    expect(catalogOf(reg).find((g) => g.name === "fix-bug")).toMatchObject({ source: "local", builder: false });
    const spec = specOf(reg.graphs["fix-bug"]!)!;
    const prompts = { "fix-bug.plan": "Plan {{ context.goal }}", "fix-bug.build": "Build {{ context.plan }}", "fix-bug.review": "Review {{ context.plan }}" };
    const created = await saveBuilderGraph({ home: h, repoRoot: ROOT, spec, prompts, intent: "create" });
    expect(created).toMatchObject({ ok: false, code: "exists" });
    const updated = await saveBuilderGraph({ home: h, repoRoot: ROOT, spec, prompts, intent: "update" });
    expect(updated).toMatchObject({ ok: false, error: '"fix-bug" is written by hand — edit it in its directory, graphs/fix-bug/ (the builder only saves over a graph directory that is in its own layout)' });
    expect(bytes()).toEqual(before);
    expect(existsSync(localGraphPath(h, "fix-bug"))).toBe(false);
    expect(existsSync(localPromptsDir(h))).toBe(false);
  });

  test("HOW-135: a graph the builder saved is a DOT graph the builder can open, and save again without moving a byte", async () => {
    const h = home();
    writeDot(h, "fix-bug");
    // the same graph, saved by the builder under another name: its spec and its instructions
    const hand = loadDotGraph(h, "fix-bug", ROOT);
    const spec = JSON.parse(JSON.stringify(specOf(hand.graph)).replaceAll("fix-bug", "built")) as NonNullable<ReturnType<typeof specOf>>;
    const prompts = Object.fromEntries(Object.entries(hand.bodies).map(([id, body]) => [id.replace("fix-bug.", "built."), body]));
    expect(await saveBuilderGraph({ home: h, repoRoot: ROOT, spec, prompts, intent: "create" })).toMatchObject({ ok: true, created: true });

    const dir = localDotDir(h, "built");
    const bytes = () => Object.fromEntries(readdirSync(dir).sort().map((f) => [f, readFileSync(join(dir, f), "utf8")]));
    const first = bytes();
    expect(Object.keys(first)).toEqual(["build.md", "graph.dot", "plan.md", "review.md"]);
    const reg = await loadRegistry(h, ROOT);
    expect(reg.problems).toEqual([]);
    expect(reg.format?.["built"]).toBe("dot");
    expect(reg.dotStandard?.["built"]).toBe(true);
    expect(catalogOf(reg).find((g) => g.name === "built")).toMatchObject({ source: "local", builder: true });
    // the two directories are the same graph, written two ways
    expect(specOf(reg.graphs["built"]!)).toEqual(spec);

    // save → reload → save is byte-stable, with and without the bodies in the payload
    for (const payload of [{}, prompts]) {
      expect(await saveBuilderGraph({ home: h, repoRoot: ROOT, spec: specOf((await loadRegistry(h, ROOT)).graphs["built"]!)!, prompts: payload, intent: "update" })).toMatchObject({ ok: true, created: false });
      expect(bytes()).toEqual(first);
    }
    expect(existsSync(localGraphPath(h, "built"))).toBe(false);
    expect(existsSync(localPromptsDir(h))).toBe(false);
  });

  test("HOW-135: an update rewrites the directory in place, drops a removed step's file, and leaves other files alone", async () => {
    const h = home();
    const spec: NonNullable<ReturnType<typeof specOf>> = {
      version: 1, name: "grows", description: "", fields: [{ key: "goal", kind: "text", scope: "sticky" }, { key: "plan", kind: "text", scope: "sticky" }], inputs: ["goal"], entry: "plan",
      nodes: [
        { id: "plan", kind: "agent", prompt: "grows.plan", reads: [], writes: ["plan"] },
        { id: "build", kind: "agent", prompt: "grows.build", reads: [], writes: [] },
        { id: "done", kind: "terminal", outcome: "success" },
      ],
      edges: [{ from: "plan", to: "build" }, { from: "build", to: "done" }],
    };
    const prompts = { "grows.plan": "Plan {{ context.goal }}", "grows.build": "Build {{ context.plan }}" };
    expect((await saveBuilderGraph({ home: h, repoRoot: ROOT, spec, prompts, intent: "create" })).ok).toBe(true);
    const dir = localDotDir(h, "grows");
    writeFileSync(join(dir, "NOTES.txt"), "mine\n");
    writeFileSync(join(dir, "README.md"), "# not a step\n");

    const smaller = { ...spec, nodes: spec.nodes.filter((n) => n.id !== "build"), edges: [{ from: "plan", to: "done" }] };
    const saved = await saveBuilderGraph({ home: h, repoRoot: ROOT, spec: smaller, prompts: { "grows.plan": "Plan better: {{ context.goal }}" }, intent: "update" });
    expect(saved.ok, saved.ok ? "" : saved.error).toBe(true);
    expect(readdirSync(dir).sort()).toEqual(["NOTES.txt", "README.md", "graph.dot", "plan.md"]);
    expect(readFileSync(join(dir, "plan.md"), "utf8")).toBe("---\nwrites: [plan]\n---\nPlan better: {{ context.goal }}\n");
    expect(readFileSync(join(dir, "README.md"), "utf8")).toBe("# not a step\n");
    expect(readFileSync(join(dir, "graph.dot"), "utf8")).not.toContain("build");
    expect((await loadRegistry(h, ROOT)).dotStandard?.["grows"]).toBe(true);
  });

  test("HOW-135: a create never lands in a directory that already holds files, and a refused create leaves no directory", async () => {
    const h = home();
    const spec: NonNullable<ReturnType<typeof specOf>> = {
      version: 1, name: "squat", description: "", fields: [{ key: "goal", kind: "text", scope: "sticky" }], inputs: ["goal"], entry: "work",
      nodes: [{ id: "work", kind: "agent", prompt: "squat.work", reads: [], writes: [] }, { id: "done", kind: "terminal", outcome: "success" }],
      edges: [{ from: "work", to: "done" }],
    };
    const prompts = { "squat.work": "Do {{ context.goal }}" };
    // refused by the format, after the verdict: a default the list of optional inputs cannot hold
    const unwritable = await saveBuilderGraph({ home: h, repoRoot: ROOT, spec: { ...spec, fields: [...spec.fields, { key: "note", kind: "text", scope: "sticky" }], optionalInputs: { note: "a, b" } }, prompts, intent: "create" });
    expect(unwritable).toMatchObject({ ok: false, error: expect.stringContaining('"squat" cannot be saved as a graph directory: the default of the optional input `note` contains ","') });
    expect(existsSync(join(h, "graphs"))).toBe(false);

    mkdirSync(localDotDir(h, "squat"), { recursive: true });
    writeFileSync(join(localDotDir(h, "squat"), "work.md"), "somebody's notes\n");
    const refused = await saveBuilderGraph({ home: h, repoRoot: ROOT, spec, prompts, intent: "create" });
    expect(refused).toMatchObject({ ok: false, error: "graphs/squat/ already exists and is not a graph — move it away, or pick another name" });
    expect(readFileSync(join(localDotDir(h, "squat"), "work.md"), "utf8")).toBe("somebody's notes\n");
    expect(readdirSync(localDotDir(h, "squat"))).toEqual(["work.md"]);
  });

  test("HOW-135: a graph that is already a .ts module keeps saving as .ts — no directory appears", async () => {
    const h = home();
    const spec: NonNullable<ReturnType<typeof specOf>> = {
      version: 1, name: "older", description: "", fields: [{ key: "goal", kind: "text", scope: "sticky" }], inputs: ["goal"], entry: "work",
      nodes: [{ id: "work", kind: "agent", prompt: "older.work", reads: ["goal"], writes: [] }, { id: "done", kind: "terminal", outcome: "success" }],
      edges: [{ from: "work", to: "done" }],
    };
    ensureLocalDirs(h);
    writeFileSync(join(localPromptsDir(h), "older.work.md"), "---\nid: older.work\nversion: 2\n---\nDo {{ context.goal }}\n");
    writeFileSync(localGraphPath(h, "older"), renderSpecModule(spec, ROOT));
    const saved = await saveBuilderGraph({ home: h, repoRoot: ROOT, spec: { ...spec, description: "edited" }, prompts: { "older.work": "Do it well: {{ context.goal }}" }, intent: "update" });
    expect(saved.ok, saved.ok ? "" : saved.error).toBe(true);
    expect(readFileSync(localGraphPath(h, "older"), "utf8")).toBe(renderSpecModule({ ...spec, description: "edited" }, ROOT));
    expect(readFileSync(join(localPromptsDir(h), "older.work.md"), "utf8")).toBe("---\nid: older.work\nversion: 2\n---\nDo it well: {{ context.goal }}\n");
    expect(existsSync(localDotDir(h, "older"))).toBe(false);
    expect(readdirSync(join(h, "graphs"))).toEqual(["older.ts"]);
    const reg = await loadRegistry(h, ROOT);
    expect(reg.format?.["older"]).toBeUndefined();
    expect(catalogOf(reg).find((g) => g.name === "older")).toMatchObject({ builder: true });
  }, 30_000);
});
