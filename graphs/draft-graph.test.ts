/**
 * HOW-64 (HOW-56 T5): draft-graph is a registered built-in whose drafting step can only ever be
 * checked — it is read-only and reads the catalog, which the outputs check needs (decision E).
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { GRAPHS, graphCatalog } from "./index";
import { draftGraph, spec } from "./draft-graph";
import { checkGraphDraft, derivedReads, specOf, type GraphSpec, type MaterialiseBodies } from "../core/graph-spec";
import { GRAPH_DRAFT_KEY, GRAPHS_CATALOG_BUILTIN, GRAPHS_CATALOG_KEY, type GraphsCatalog } from "../core/catalog";
import { ACCEPTANCE_KEY } from "../core/acceptance";
import { computeCatalog } from "../engine/executors/catalog";
import { loadRegistry } from "./registry";
import { materialiseBodies, promptIdFor } from "./builder";
import { compileGraphDot } from "../core/graph-dot";
import { graphDotFiles } from "../core/graph-dot-write";
import { readDraftFiles } from "../core/graph-draft-dot";

describe("draft-graph", () => {
  test("is registered and validates", () => {
    expect(GRAPHS["draft-graph"]).toBe(draftGraph);
    expect(() => draftGraph.validateOrThrow()).not.toThrow();
  });

  test("asks for the intent alone, and runs on a plain folder", () => {
    expect(draftGraph.def.inputs).toEqual(["intent"]);
    expect(graphCatalog().find((g) => g.name === "draft-graph")?.kind).toBe("plain");
  });

  test("catalog → draft → done", () => {
    expect(draftGraph.def.entry).toBe(GRAPHS_CATALOG_KEY);
    expect(draftGraph.def.nodes[GRAPHS_CATALOG_KEY]).toMatchObject({ kind: "command", run: GRAPHS_CATALOG_BUILTIN });
    expect(draftGraph.def.edges.map((e) => [e.from, e.to])).toEqual([[GRAPHS_CATALOG_KEY, "graph.draft"], ["graph.draft", "done"]]);
  });

  test("the drafting step is read-only and reads the catalog, so its draft is always checked (E)", () => {
    const draft = draftGraph.def.nodes["graph.draft"];
    expect(draft).toMatchObject({ kind: "agent", readOnly: true, prompt: "graph.draft" });
    if (draft?.kind !== "agent") throw new Error("not an agent");
    expect([...(draft.reads ?? [])].sort()).toEqual([GRAPHS_CATALOG_KEY, "intent"]);
    expect(Object.keys(draft.writes ?? {})).toEqual([GRAPH_DRAFT_KEY]);
  });

  test("its prompt exists and its spec round-trips", () => {
    expect(existsSync(join(import.meta.dir, "..", "prompts", "graph.draft.md"))).toBe(true);
    expect(specOf(draftGraph)).toEqual(spec);
  });

  // HOW-136: the prompt teaches the format by one example — it has to be one the compiler reads
  test("the prompt's graph.dot example is a graph the DOT compiler reads", () => {
    const prompt = readFileSync(join(import.meta.dir, "..", "prompts", "graph.draft.md"), "utf8");
    const example = prompt.match(/```dot\n([\s\S]*?)```/)?.[1];
    if (example === undefined) throw new Error("the prompt has no ```dot example");
    const stepFiles = [...example.matchAll(/prompt="([^"]+)"/g)].map((m) => m[1]!);
    expect(stepFiles.length).toBeGreaterThan(0);
    const files = { "graph.dot": example, ...Object.fromEntries(stepFiles.map((f) => [f, "---\n---\nDo the step.\n"])) };
    const { spec: read } = compileGraphDot(files, { verdict: false });
    expect(read.entry).toBe("work");
    expect(read.edges).toContainEqual({ from: "review", to: "work", when: { op: "equals", key: "review_verdict", value: "reject" } });
    expect(read.nodes.find((n) => n.id === "review")).toMatchObject({ kind: "agent", prompt: "task-with-review.review", readOnly: true });
  });

  test("the prompt names every graph attribute the format takes for agent defaults", () => {
    const prompt = readFileSync(join(import.meta.dir, "..", "prompts", "graph.draft.md"), "utf8");
    for (const attr of ["harness", "model", "effort", "permission_mode", "max_turns", "skills", "turn_timeout_ms", "stuck_detection", "context_cap", "tools_allow", "tools_deny", "diagnostics", "context_retries"])
      expect(prompt).toContain(`\`${attr}\``);
  });
});

/**
 * HOW-74: a drafter starting from a built-in must be able to publish the base itself. Before
 * this, the builder's reads-must-match-body rule refused implement-ticket's `delivery.publish`
 * for listing `acceptance` (which only the requiresAcceptance gate consumes), and dropping the
 * read was then refused by validate()'s acceptance rule — a park with no way out. Judged on the
 * REAL registry, catalog and materialiser, so a copy is read exactly as Save would pin it.
 */
describe("a draft that copies a built-in unchanged is one that would save (HOW-74)", () => {
  const ROOT = join(import.meta.dir, "..");
  let home = "";
  let catalog: GraphsCatalog;
  beforeAll(async () => {
    home = mkdtempSync(join(tmpdir(), "howdah-how74-"));
    catalog = computeCatalog(await loadRegistry(home, ROOT), 10_000_000);
  });
  afterAll(() => rmSync(home, { recursive: true, force: true }));
  const materialise: MaterialiseBodies = (bodies) => materialiseBodies(home, ROOT, bodies);

  /** the base under a new name, every agent step filed under it, every body a copy */
  function copyOfBase(baseName: string, name = `${baseName}-copy`) {
    const base = catalog.graphs.find((g) => g.name === baseName)?.spec;
    if (!base) throw new Error(`${baseName} is not in the catalog`);
    const prompts: Record<string, { copyOf: string }> = {};
    const nodes = base.nodes.map((n) => {
      if (n.kind !== "agent") return n;
      const id = promptIdFor(name, n.id);
      prompts[id] = { copyOf: n.prompt };
      return { ...n, prompt: id };
    });
    const { drafted: _d, ...rest } = base;
    return { spec: { ...rest, name, nodes } as GraphSpec, prompts, based_on: baseName, notes: "An unchanged copy." };
  }
  const withReads = (draft: ReturnType<typeof copyOfBase>, step: string, edit: (reads: string[]) => string[]) => ({
    ...draft,
    spec: { ...draft.spec, nodes: draft.spec.nodes.map((n) => (n.kind === "agent" && n.id === step ? { ...n, reads: edit(n.reads) } : n)) },
  });

  test("the operator's run: implement-ticket-team-review from implement-ticket, visit by visit", () => {
    const draft = copyOfBase("implement-ticket", "implement-ticket-team-review");
    // graph.draft@2 — the unchanged copy. Was refused twice (verify_command, acceptance).
    expect(checkGraphDraft(draft, catalog, materialise)).toEqual([]);

    // graph.draft@3 — what the drafter did when told to: drop the "unused" reads. verify_command
    // was dormant then; since HOW-15 the build prompt uses it (the environment contract), so
    // dropping it is refused in the operator's words, telling the drafter to give it back...
    const noVerify = withReads(draft, "implementation.implement", (r) => r.filter((k) => k !== "worktree.verify_command"));
    expect(checkGraphDraft(noVerify, catalog, materialise)).toEqual([
      "**implementation.implement** does not match its instructions: its instructions use `worktree.verify_command`, which the step does not list. Make the step's reads exactly the fields its instructions use.",
    ]);

    // HOW-72: implement-ticket's publish is no longer gated, so its `acceptance` read is not
    // structural — it is the declaration that the step DISCLOSES the unmet rows
    // (disclosesAcceptance). Dropping it is a graph that saves; the copy simply stops disclosing.
    const noAcceptance = withReads(draft, "delivery.publish", (r) => r.filter((k) => k !== ACCEPTANCE_KEY));
    expect(checkGraphDraft(noAcceptance, catalog, materialise)).toEqual([]);

    // ...but on a step that OPTS IN to the gate the read is structural again, and dropping it is
    // refused ONCE, telling the drafter to add it back — not by validate()'s rule as well, and
    // not with an instruction a second rule would refuse. (Moved deliberately with HOW-72: this
    // was pinned on the built-in's own gate, which HOW-72 removed.)
    const gatedNoAcceptance = {
      ...noAcceptance,
      spec: {
        ...noAcceptance.spec,
        nodes: noAcceptance.spec.nodes.map((n) =>
          n.kind === "agent" && n.id === "delivery.publish" ? { ...n, requiresAcceptance: true as const } : n),
      },
    };
    const problems = checkGraphDraft(gatedNoAcceptance, catalog, materialise);
    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain("its instructions use `acceptance`, which the step does not list");
    expect(problems[0]).not.toContain("never use");
  });

  /**
   * HOW-136: the same unchanged copy AS THE DRAFTER NOW WRITES IT — graph.dot in the standard
   * layout, every agent step's file its front matter alone, every one named in `copies`. Reads
   * are derived from the copied text, as they are for every graph directory and at Save.
   */
  function copyOfBaseAsFiles(baseName: string, name = `${baseName}-copy`) {
    const draft = copyOfBase(baseName, name);
    const texts = materialise(draft.prompts);
    if (!texts.ok) throw new Error(texts.error);
    const derived = { ...draft.spec, nodes: draft.spec.nodes.map((n) => (n.kind === "agent" ? { ...n, reads: derivedReads(n, texts.texts[n.prompt]!) } : n)) };
    const written = graphDotFiles(derived, texts.texts);
    if (!written.ok) throw new Error(written.error);
    const files: Record<string, string> = {};
    const copies: Record<string, string> = {};
    for (const [file, text] of Object.entries(written.files)) {
      if (file === "graph.dot") { files[file] = text; continue; }
      files[file] = text.slice(0, text.indexOf("\n---\n", 4) + 5); // the front matter, nothing under it
      const id = promptIdFor(name, file.slice(0, -".md".length));
      copies[file] = (draft.prompts[id] as { copyOf: string }).copyOf;
    }
    return { files, copies, based_on: baseName, notes: "An unchanged copy." };
  }

  for (const name of ["implement-ticket", "improve-codebase", "review-teammate-pr", "quick-task", "write-doc", "research"])
    test(`HOW-136: an unchanged copy of ${name}, written as DOT plus Markdown, reads and passes checkGraphDraft`, () => {
      const read = readDraftFiles(copyOfBaseAsFiles(name), { knownPrompts: catalog.graphs.flatMap((g) => g.promptIds), materialise });
      if (!read.ok) throw new Error(read.problems.join("\n"));
      expect(Object.values(read.draft.prompts).every((b) => typeof b === "object")).toBe(true); // still copies
      expect(checkGraphDraft(read.draft, catalog, materialise)).toEqual([]);
    });

  // A built-in this guard knows is broken in its OWN right is pinned word for word, so the day
  // it is fixed (or gets worse) this fails. None is, now: improve-codebase's local review used to
  // include `review._verify_result` without any step writing `verify.result`; HOW-84 gave the
  // graph its `verify.run` step, and every built-in's unchanged copy now saves clean.
  const KNOWN: Record<string, string[]> = {};
  for (const name of ["implement-ticket", "improve-codebase", "review-teammate-pr", "quick-task", "write-doc", "research"])
    test(`an unchanged copy of ${name} passes checkGraphDraft`, () => {
      expect(checkGraphDraft(copyOfBase(name), catalog, materialise)).toEqual(KNOWN[name] ?? []);
    });
});
