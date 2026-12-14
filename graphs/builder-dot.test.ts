/**
 * HOW-135: the builder saves a NEW graph as DOT plus Markdown — `$HOWDAH_HOME/graphs/<name>/graph.dot`
 * and its step files — not as a `<name>.ts` module. This is the reproduction: before the
 * ticket a create writes `<name>.ts` and no directory. What is pinned is only what the ticket
 * says: the new graph is a DOT directory, the DOT loader reads the same spec back (positions
 * kept), and no `.ts` module is written beside it.
 */
import { expect, test } from "bun:test";
import { existsSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { GraphSpec } from "../core/graph-spec";
import { promptIdFor, saveBuilderGraph } from "./builder";
import { isLocalDotGraph, loadDotGraph, localDotDir, localGraphPath } from "./local";

const ROOT = join(import.meta.dir, "..");

test("HOW-135: a new builder graph is saved as a DOT directory, not a .ts module", async () => {
  const h = mkdtempSync(join(tmpdir(), "howdah-builder-dot-"));
  const name = "fresh-graph";
  const spec: GraphSpec = {
    version: 1,
    name,
    description: "a graph the builder just made",
    fields: [
      { key: "goal", kind: "text", scope: "sticky" },
      { key: "summary", kind: "text", scope: "sticky" },
    ],
    inputs: ["goal"],
    entry: "work",
    nodes: [
      { id: "work", kind: "agent", title: "Do the work", prompt: promptIdFor(name, "work"), reads: ["goal"], writes: ["summary"], position: { x: 40, y: 120 } },
      { id: "done", kind: "terminal", outcome: "success", position: { x: 40, y: 320.5 } },
    ],
    edges: [{ from: "work", to: "done" }],
  };
  const saved = await saveBuilderGraph({
    intent: "create", home: h, repoRoot: ROOT, spec,
    prompts: { [promptIdFor(name, "work")]: "Do it. Goal: {{ context.goal }}" },
  });
  expect(saved).toMatchObject({ ok: true, created: true });

  // the artifact is the directory
  expect(existsSync(join(localDotDir(h, name), "graph.dot"))).toBe(true);
  expect(isLocalDotGraph(h, name)).toBe(true);
  // and there is no second copy as TypeScript
  expect(existsSync(localGraphPath(h, name))).toBe(false);

  // the DOT loader reads back the spec that was saved, places included
  const loaded = loadDotGraph(h, name, ROOT);
  loaded.graph.validateOrThrow();
  expect(loaded.graph.def.spec).toEqual(spec);
});
