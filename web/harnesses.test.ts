/**
 * HOW-77: the Harnesses section's routes — status with FAKE harness binaries, the settings PUT's
 * validation, refusal and round trip, and clearing a stray tuning.json override. Every test runs
 * in a temp HOWDAH_HOME with PATH pointed at a temp dir: nothing here reads this machine's
 * config.json, tuning.json or CLIs.
 */
import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHowdahServer } from "./server";
import { withApiToken } from "./test-token";
import { fakeHarnessDir } from "../engine/harness-status.fixtures";
import { EventLog } from "../log/write";
import { fallbackWalk } from "../core/harnesses";
import { defineGraph } from "../core/graph";

const fetch = withApiToken(globalThis.fetch);
const servers: Array<ReturnType<typeof createHowdahServer>> = [];
afterAll(() => servers.forEach((s) => s.stop(true)));

const draftGraph = defineGraph<{ goal: string; a: string }>({
  name: "draft",
  entry: "x",
  inputs: ["goal"],
  nodes: {
    x: { kind: "agent", prompt: "doc.draft", reads: ["goal"], writes: { a: { scope: "sticky" } } },
    done: { kind: "terminal", outcome: "success" },
  },
  edges: [{ from: "x", to: "done" }],
});

function setup(opts: { codexHangs?: boolean; counter?: string; env?: Record<string, string>; timeoutMs?: number } = {}) {
  const home = mkdtempSync(join(tmpdir(), "howdah-h77-"));
  mkdirSync(join(home, "runs"), { recursive: true });
  process.env.HOWDAH_HOME = home;
  const bin = fakeHarnessDir(opts);
  const server = createHowdahServer({
    runsDir: join(home, "runs"),
    attentionDir: join(home, "attention"),
    port: 0,
    graphs: { draft: draftGraph },
    probeEnv: { PATH: bin, ...(opts.env ?? {}) },
    probeTimeoutMs: opts.timeoutMs ?? 5000,
  });
  servers.push(server);
  const url = (p: string) => `http://localhost:${server.port}${p}`;
  const send = (method: string, p: string, body: unknown) =>
    fetch(url(p), { method, headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  const get = async (p: string) => (await (await fetch(url(p))).json()) as any;
  return { home, url, send, get };
}

describe("GET /api/harnesses (HOW-77)", () => {
  test("codex is installed but not logged in, with the exact login command; claude is set up", async () => {
    const { get } = setup();
    const v = await get("/api/harnesses");
    const by = Object.fromEntries(v.harnesses.map((r: any) => [r.name, r]));
    expect(by.codex).toMatchObject({ installed: true, auth: "out", usable: false, login: "codex login", tier: "core" });
    expect(by.claude).toMatchObject({ installed: true, auth: "in", usable: true, version: "2.1.300 (Claude Code)" });
    expect(by.cursor).toMatchObject({ installed: false, tier: "optional" });
    expect(by.opencode).toMatchObject({ tier: "internal", auth: "not-probed" });
    expect(v.default).toEqual({ effective: "claude" });
    expect(v.chain.effective).toEqual(["claude", "codex", "cursor"]);
    expect(v.resolution.map((l: any) => l.id)).toEqual(["fallback", "run-override", "step-tuning", "step-graph", "graph-tuning", "graph-default", "default-harness"]);
    expect(typeof v.checked_at).toBe("string");
  });

  test("a hung probe is unknown, never logged in", async () => {
    const { get } = setup({ codexHangs: true, timeoutMs: 500 });
    const codex = (await get("/api/harnesses")).harnesses.find((r: any) => r.name === "codex");
    expect(codex).toMatchObject({ auth: "unknown", usable: false });
  });

  test("probes are cached; ?recheck=1 runs them again", async () => {
    const counter = join(mkdtempSync(join(tmpdir(), "howdah-h77-count-")), "n");
    const { get } = setup({ counter });
    const spawns = () => (existsSync(counter) ? readFileSync(counter, "utf8").split("\n").filter(Boolean).length : 0);
    await get("/api/harnesses");
    const first = spawns();
    expect(first).toBe(2); // claude --version + claude auth status
    await get("/api/harnesses");
    expect(spawns()).toBe(first);
    await get("/api/harnesses?recheck=1");
    expect(spawns()).toBe(first * 2);
  });

  test("HOWDAH_HARNESS in the viewer's environment is reported, and wins", async () => {
    const { get, send } = setup({ env: { HOWDAH_HARNESS: "codex" } });
    await send("PUT", "/api/settings", { defaultHarness: "claude" });
    expect((await get("/api/harnesses")).default).toEqual({ configured: "claude", env: "codex", effective: "codex" });
  });

  test("allowance: the newest event across recent run logs, per harness", async () => {
    const { home, get } = setup();
    const log = new EventLog(join(home, "runs", "r1", "run.jsonl"));
    log.append({ type: "run-started", graph: "draft", inputs: {}, pinned_prompts: {} });
    log.append({ type: "allowance", harness: "claude", state: "ok", remaining: 0.8 } as any);
    log.append({ type: "allowance", harness: "claude", state: "ok", remaining: 0.3, limit_type: "five_hour" } as any);
    const claude = (await get("/api/harnesses")).harnesses.find((r: any) => r.name === "claude");
    expect(claude.allowance).toMatchObject({ state: "ok", remaining: 0.3, limit_type: "five_hour", run: "r1" });
  });
});

describe("PUT /api/settings — harness fields (HOW-77)", () => {
  test("round trip: default and chain are written and read back", async () => {
    const { home, send, get } = setup();
    expect((await send("PUT", "/api/settings", { defaultHarness: "claude", fallbackChain: ["claude"] })).status).toBe(200);
    const s = await get("/api/settings");
    expect(s).toMatchObject({ defaultHarness: "claude", fallbackChain: ["claude"] });
    const v = await get("/api/harnesses");
    expect(v.default.configured).toBe("claude");
    expect(v.chain).toEqual({ configured: ["claude"], effective: ["claude"] });
    // "off for every harness but the default" really is park-don't-hop
    expect(fallbackWalk({ from: "claude", configured: s.fallbackChain }).to).toBeUndefined();
    // null clears back to the built-ins
    await send("PUT", "/api/settings", { defaultHarness: null, fallbackChain: null });
    const cfg = JSON.parse(readFileSync(join(home, "config.json"), "utf8"));
    expect(cfg.defaultHarness).toBeUndefined();
    expect(cfg.fallbackChain).toBeUndefined();
    await send("PUT", "/api/settings", { defaultHarness: "codex" });
    await send("PUT", "/api/settings", { defaultHarness: "" });
    expect(JSON.parse(readFileSync(join(home, "config.json"), "utf8")).defaultHarness).toBeUndefined();
  });

  test("a typo, a repeat, an empty or non-list chain is refused with the reason, and nothing is written", async () => {
    const { home, send } = setup();
    await send("PUT", "/api/settings", { editorCommand: "idea", defaultHarness: "claude", fallbackChain: ["claude", "codex"] });
    const before = readFileSync(join(home, "config.json"), "utf8");
    const refusals: Array<[unknown, string]> = [
      [{ defaultHarness: "cdex" }, 'unknown harness "cdex" — have: claude, codex, cursor, opencode'],
      [{ fallbackChain: ["claude", "cdex"] }, 'unknown harness "cdex" — have: claude, codex, cursor, opencode'],
      [{ fallbackChain: ["claude", "claude"] }, '"claude" is in the chain twice'],
      [{ fallbackChain: [] }, "an empty chain means the built-in one"],
      [{ fallbackChain: "claude" }, "must be a list"],
      [{ defaultHarness: 3 }, "unknown harness"],
      // a valid field beside a refused one is not applied either
      [{ editorCommand: "code", defaultHarness: "codex", fallbackChain: ["nope"] }, "unknown harness"],
    ];
    for (const [body, words] of refusals) {
      const r = await send("PUT", "/api/settings", body);
      expect(r.status).toBe(400);
      expect(((await r.json()) as any).error).toContain(words);
    }
    expect(readFileSync(join(home, "config.json"), "utf8")).toBe(before);
  });

  test("the write guard still applies: a foreign Origin is refused", async () => {
    const { url } = setup();
    const r = await fetch(url("/api/settings"), {
      method: "PUT",
      headers: { "content-type": "application/json", origin: "http://evil.example" },
      body: JSON.stringify({ defaultHarness: "codex" }),
    });
    expect(r.status).toBe(403);
  });
});

describe("overrides in force (HOW-77)", () => {
  test("every harness override is listed, stray ones too; Clear removes only the harness", async () => {
    const { home, send, get } = setup();
    writeFileSync(
      join(home, "tuning.json"),
      JSON.stringify({
        draft: { nodes: { x: { harness: "codex", effort: "high" } } },
        gone: { defaults: { harness: "codex" } },
        typo: { nodes: { y: { harness: "cdex" } } },
        quiet: { defaults: { effort: "low" } },
      }),
    );
    const rows = (await get("/api/harnesses")).overrides;
    expect(rows).toEqual([
      { graph: "draft", node: "x", harness: "codex", valid: true, graphExists: true },
      { graph: "gone", node: null, harness: "codex", valid: true, graphExists: false },
      { graph: "typo", node: "y", harness: "cdex", valid: false, graphExists: false },
    ]);

    expect((await send("DELETE", "/api/harnesses/overrides", { graph: "draft", node: "x" })).status).toBe(200);
    expect((await send("DELETE", "/api/harnesses/overrides", { graph: "gone", node: null })).status).toBe(200);
    const t = JSON.parse(readFileSync(join(home, "tuning.json"), "utf8"));
    expect(t.draft).toEqual({ nodes: { x: { effort: "high" } } }); // effort kept
    expect(t.gone).toBeUndefined(); // nothing left, graph key dropped
    expect(t.quiet).toEqual({ defaults: { effort: "low" } });
    expect((await get("/api/harnesses")).overrides.map((r: any) => r.graph)).toEqual(["typo"]);

    const missing = await send("DELETE", "/api/harnesses/overrides", { graph: "draft", node: "x" });
    expect(missing.status).toBe(404);
    expect((await send("DELETE", "/api/harnesses/overrides", { node: "x" })).status).toBe(400);
  });
});
