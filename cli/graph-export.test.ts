/**
 * HOW-137: `howdah graph export <name>`, driven as a real subprocess — the exit code is the
 * contract (cli/main.test.ts). What the export itself does is held in graphs/export.test.ts.
 */
import { describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { GraphSpec } from "../core/graph-spec";
import { renderSpecModule } from "../graphs/builder";
import { ensureLocalDirs, isLocalDotGraph, localDotDir, localGraphPath, localPromptsDir } from "../graphs/local";
import { newGraph } from "./new-graph";

const ROOT = join(import.meta.dir, "..");
const MAIN = join(import.meta.dir, "main.ts");

async function cli(base: string, ...args: string[]) {
  const p = Bun.spawn(["bun", MAIN, ...args], {
    env: { ...process.env, HOWDAH_HOME: base, HOWDAH_STUB: "1" },
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
  return { code, stdout: stdout.trim(), stderr: stderr.trim() };
}

const spec: GraphSpec = {
  version: 1,
  name: "tiny",
  description: "one step",
  fields: [{ key: "goal", kind: "text", scope: "sticky" }],
  inputs: ["goal"],
  entry: "work",
  nodes: [
    { id: "work", kind: "agent", prompt: "tiny.work", reads: ["goal"], writes: [] },
    { id: "done", kind: "terminal", outcome: "success" },
  ],
  edges: [{ from: "work", to: "done" }],
};

describe("howdah graph export (HOW-137)", () => {
  test("exit 0: the directory is written, the .ts stays, and the operator is told to remove one of the two", async () => {
    const base = mkdtempSync(join(tmpdir(), "howdah-cli-export-"));
    ensureLocalDirs(base);
    const prompt = join(localPromptsDir(base), "tiny.work.md");
    writeFileSync(prompt, "---\nid: tiny.work\nversion: 1\n---\nDo {{context.goal}}.\n");
    writeFileSync(localGraphPath(base, "tiny"), renderSpecModule(spec, ROOT));

    const r = await cli(base, "graph", "export", "tiny");
    expect(r).toMatchObject({ code: 0, stderr: "" });
    expect(r.stdout).toContain(`exported tiny to ${localDotDir(base, "tiny")}`);
    expect(r.stdout).toContain("graph.dot");
    expect(r.stdout).toContain("work.md");
    expect(r.stdout).toContain("graphs/tiny.ts is still the graph that runs");
    expect(r.stdout).toContain("remove one of the two");
    expect(r.stdout).toContain(localGraphPath(base, "tiny"));
    expect(r.stdout).toContain(prompt);
    expect(isLocalDotGraph(base, "tiny")).toBe(true);
    expect(existsSync(localGraphPath(base, "tiny"))).toBe(true);
    expect(existsSync(prompt)).toBe(true);

    // a second export never overwrites the first
    const again = await cli(base, "graph", "export", "tiny");
    expect(again.code).toBe(1);
    expect(again.stderr).toContain("graphs/tiny/ already exists — remove it to export again.");
  }, 60000);

  test("exit 1: a hand-written defineGraph graph, with the reason; and anything but `export <name>` prints the usage", async () => {
    const base = mkdtempSync(join(tmpdir(), "howdah-cli-export-"));
    await newGraph("by-hand", "doc", base);
    const r = await cli(base, "graph", "export", "by-hand");
    expect(r).toMatchObject({ code: 1, stdout: "" });
    expect(r.stderr).toContain('"by-hand" cannot be exported: graphs/by-hand.ts is written by hand with defineGraph');
    expect(existsSync(localDotDir(base, "by-hand"))).toBe(false);

    expect(await cli(base, "graph", "bogus")).toMatchObject({ code: 1, stderr: "usage: howdah graph export <name>" });
    expect(await cli(base, "graph", "export")).toMatchObject({ code: 1, stderr: "usage: howdah graph export <name>" });
  }, 60000);
});
