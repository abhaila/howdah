/**
 * HOW-133: what the viewer's routes say about a local graph written as DOT plus Markdown. It
 * is in the catalog and can be read; it is not the builder's or the source editor's to write
 * yet (HOW-135), and every refusal names the directory the operator edits instead.
 */
import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHowdahServer } from "./server";
import { localDotDir, localGraphPath } from "../graphs/local";
import { withApiToken } from "./test-token";

const fetch = withApiToken(globalThis.fetch);

const ROOT = join(import.meta.dir, "..");
const base = mkdtempSync(join(tmpdir(), "howdah-gdot-"));
const DOT = `digraph "fix-bug" {
  description = "written as DOT"
  inputs = "goal"
  start [shape=Mdiamond]
  work  [prompt="work.md", label="Do the work"]
  done  [shape=Msquare]
  start -> work -> done
}
`;
mkdirSync(localDotDir(base, "fix-bug"), { recursive: true });
writeFileSync(join(localDotDir(base, "fix-bug"), "graph.dot"), DOT);
writeFileSync(join(localDotDir(base, "fix-bug"), "work.md"), "---\nwrites:\n  summary: text\n---\nDo {{ context.goal }}.\n");

const server = createHowdahServer({ runsDir: join(base, "runs"), attentionDir: join(base, "attention"), port: 0, repoRoot: ROOT });
const url = (p: string) => `http://localhost:${server.port}${p}`;
const send = (method: string, p: string, body?: unknown) =>
  fetch(url(p), { method, headers: { "content-type": "application/json", origin: `http://localhost:${server.port}` }, body: JSON.stringify(body ?? {}) });
afterAll(() => server.stop(true));

describe("a DOT graph in the viewer", () => {
  test("it is in the catalog as a local graph the builder cannot re-open yet", async () => {
    const cat = (await (await fetch(url("/api/graphs"))).json()) as { graphs: Array<{ name: string; source: string; builder: boolean; description: string }> };
    expect(cat.graphs.find((g) => g.name === "fix-bug")).toMatchObject({ source: "local", builder: false, description: "written as DOT" });
    const detail = (await (await fetch(url("/api/graphs/fix-bug"))).json()) as { builder: boolean; nodes: Array<{ id: string; title?: string; prompt?: string }> };
    expect(detail.builder).toBe(false);
    expect(detail.nodes.find((n) => n.id === "work")).toMatchObject({ title: "Do the work", prompt: "fix-bug.work" });
  });

  test("its source reads back as graph.dot; saving and typechecking it are refused, naming the directory", async () => {
    const got = (await (await fetch(url("/api/graphs/fix-bug/source"))).json()) as { path: string; source: string };
    expect(got).toEqual({ name: "fix-bug", path: join(localDotDir(base, "fix-bug"), "graph.dot"), source: DOT } as never);

    const saved = await send("PUT", "/api/graphs/fix-bug/source", { source: "export {}" });
    expect(saved.status).toBe(400);
    expect((await saved.json() as { error: string }).error).toBe(`a DOT graph is edited in its directory: ${localDotDir(base, "fix-bug")}`);
    expect((await send("POST", "/api/graphs/fix-bug/typecheck")).status).toBe(400);
    expect(readFileSync(join(localDotDir(base, "fix-bug"), "graph.dot"), "utf8")).toBe(DOT);
    expect(existsSync(localGraphPath(base, "fix-bug"))).toBe(false);
  });

  test("a builder create on its name is a 409, an update is refused, and neither writes a .ts beside it", async () => {
    const spec = {
      version: 1, name: "fix-bug", description: "from the builder",
      fields: [{ key: "goal", kind: "text", scope: "sticky" }, { key: "summary", kind: "text", scope: "sticky" }],
      inputs: ["goal"], entry: "work",
      nodes: [{ id: "work", kind: "agent", prompt: "fix-bug.work", reads: [], writes: ["summary"] }, { id: "done", kind: "terminal", outcome: "success" }],
      edges: [{ from: "work", to: "done" }],
    };
    const prompts = { "fix-bug.work": "Do it. {{ context.goal }}" };
    const created = await send("PUT", "/api/graphs/fix-bug/builder", { intent: "create", spec, prompts });
    expect(created.status).toBe(409);
    const updated = await send("PUT", "/api/graphs/fix-bug/builder", { intent: "update", spec, prompts });
    expect(updated.status).toBe(422);
    expect((await updated.json() as { error: string }).error).toContain("graphs/fix-bug/");
    expect(existsSync(localGraphPath(base, "fix-bug"))).toBe(false);
  });

  test("deleting it is refused — Howdah does not remove an operator's directory", async () => {
    const r = await send("DELETE", "/api/graphs/fix-bug");
    expect(r.status).toBe(400);
    expect((await r.json() as { error: string }).error).toContain(localDotDir(base, "fix-bug"));
    expect(existsSync(join(localDotDir(base, "fix-bug"), "graph.dot"))).toBe(true);
  });
});
