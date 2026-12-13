/**
 * HOW-97 reproduction: a codex `turn/start` that codex answers with a JSON-RPC ERROR used to
 * hang the run forever — `request()` resolved with the error object, `runTurn` ignored it and
 * awaited a `turn/completed` that never comes, and `turnTimeoutMs` has no default. Live, that
 * is codex refusing a model setting it does not accept, or being out of quota: the run said
 * "running" for good and never asked the operator anything.
 *
 * The app-server here is written by the test itself (not fake-codex.ts) so the reproduction is
 * one file: it answers initialize and thread/start, answers turn/start with an error RESPONSE,
 * then says nothing more and keeps the connection open — the live hang shape. The correct
 * behaviour is that the attempt fails with codex's own words and the run parks.
 */
import { describe, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Engine } from "../run";
import { codexExecutor } from "./codex";
import { defineGraph } from "../../core/graph";

const CODEX_ERROR = "The 'gpt-x' model is not supported when using Codex with a ChatGPT account.";

const REFUSING_APP_SERVER = `#!/usr/bin/env bun
// answers turn/start with an error and then stays silent; leaves when stdin closes (as codex
// does) and on its own after 30s so a hung executor cannot leak it
setTimeout(() => process.exit(0), 30000);
const out = (o) => process.stdout.write(JSON.stringify(o) + "\\n");
const decoder = new TextDecoder();
let buffer = "";
for await (const chunk of Bun.stdin.stream()) {
  buffer += decoder.decode(chunk, { stream: true });
  let nl;
  while ((nl = buffer.indexOf("\\n")) >= 0) {
    const line = buffer.slice(0, nl);
    buffer = buffer.slice(nl + 1);
    if (!line.trim()) continue;
    const msg = JSON.parse(line);
    if (msg.method === "initialize") out({ jsonrpc: "2.0", id: msg.id, result: { userAgent: "refusing-codex" } });
    else if (msg.method === "thread/start") {
      out({ jsonrpc: "2.0", id: msg.id, result: { thread: { id: "t-1" } } });
      out({ jsonrpc: "2.0", method: "thread/started", params: { threadId: "t-1" } });
    } else if (msg.method === "turn/start") {
      out({ jsonrpc: "2.0", id: msg.id, error: { code: -32600, message: ${JSON.stringify(CODEX_ERROR)} } });
    }
  }
}
process.exit(0);
`;

interface Ctx {
  goal: string;
  doc_summary: string;
}

const graph = () =>
  defineGraph<Ctx>({
    name: "how97-repro",
    entry: "draft",
    inputs: ["goal"],
    defaults: { harness: "codex" },
    nodes: {
      draft: { kind: "agent", prompt: "doc.draft", reads: ["goal"], writes: { doc_summary: { scope: "sticky" } } },
      done: { kind: "terminal", outcome: "success" },
    },
    edges: [{ from: "draft", to: "done" }],
  });

describe("HOW-97: codex refuses turn/start", () => {
  test("a JSON-RPC error answering turn/start fails the attempt with codex's words — the run parks, it does not hang", async () => {
    const dir = mkdtempSync(join(tmpdir(), "howdah-how97-"));
    const promptsDir = join(dir, "prompts");
    const bin = join(dir, "refusing-codex");
    writeFileSync(bin, REFUSING_APP_SERVER);
    chmodSync(bin, 0o755);
    const { mkdirSync } = await import("node:fs");
    mkdirSync(promptsDir);
    writeFileSync(join(promptsDir, "doc.draft.md"), `---\nid: doc.draft\nversion: 1\n---\nDraft toward {{ context.goal }}.\n`);

    const engine = new Engine(graph(), {
      dir: join(dir, "run"),
      promptsDir,
      executors: { agent: codexExecutor({ attentionDir: join(dir, "attn"), binary: bin, notifiers: [] }) },
    });

    const HUNG = Symbol("hung");
    const result = await Promise.race([
      engine.start({ goal: "refused turn" }),
      new Promise<typeof HUNG>((resolve) => setTimeout(() => resolve(HUNG), 8000)),
    ]);

    // on the bug, the executor waits forever for a turn/completed codex will never send
    expect(result === HUNG ? "still running 8s after codex refused turn/start" : "settled").toBe("settled");
    expect(result).toMatchObject({ state: "parked" });
    expect((result as { reason: string }).reason).toContain(CODEX_ERROR);
  }, 15000);
});
