/**
 * HOW-111: the hand-written QA browser tool, driven over its real stdio transport (newline-
 * delimited JSON-RPC, as claude's --mcp-config launches it) against a tiny page. Skips when this
 * machine has no headless browser, like evidence.test.ts.
 */
import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { findHeadlessBrowser } from "./cdp";
import { resolveNavigation } from "./qa-browser-mcp";

const BROWSER = findHeadlessBrowser();

const page = Bun.serve({
  hostname: "127.0.0.1", port: 0,
  fetch(req) {
    const u = new URL(req.url);
    if (u.pathname === "/api/ping") return Response.json({ ok: true });
    return new Response(`<!doctype html><title>QA fixture</title>
      <h1 id="h">Runs</h1>
      <input aria-label="Search" id="q">
      <button onclick="document.getElementById('h').textContent = 'Opened: ' + document.getElementById('q').value; fetch('/api/ping')">Open run</button>`,
      { headers: { "content-type": "text/html" } });
  },
});
afterAll(() => page.stop(true));

class Client {
  private proc: Bun.Subprocess<"pipe", "pipe", "inherit">;
  private buf = "";
  private waiters = new Map<number, (m: any) => void>();
  private id = 0;
  constructor(out: string) {
    this.proc = Bun.spawn(["bun", join(import.meta.dir, "qa-browser-mcp.ts"), "--out", out, "--browser", BROWSER!], { stdin: "pipe", stdout: "pipe", stderr: "inherit" });
    const proc = this.proc;
    void (async () => {
      const dec = new TextDecoder();
      for await (const c of proc.stdout) {
        this.buf += dec.decode(c, { stream: true });
        let nl: number;
        while ((nl = this.buf.indexOf("\n")) >= 0) {
          const msg = JSON.parse(this.buf.slice(0, nl));
          this.buf = this.buf.slice(nl + 1);
          this.waiters.get(msg.id)?.(msg);
        }
      }
    })();
  }
  request(method: string, params: unknown = {}): Promise<any> {
    const id = ++this.id;
    const p = new Promise((r) => this.waiters.set(id, r));
    this.proc.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
    this.proc.stdin.flush();
    return p;
  }
  notify(method: string) {
    this.proc.stdin.write(JSON.stringify({ jsonrpc: "2.0", method }) + "\n");
  }
  async call(name: string, args: Record<string, unknown> = {}) {
    const r = await this.request("tools/call", { name, arguments: args });
    return { text: r.result.content[0].text as string, isError: Boolean(r.result.isError) };
  }
  async end() {
    this.proc.stdin.end();
    return this.proc.exited;
  }
}

describe("qa-browser-mcp", () => {
  test.skipIf(!BROWSER)("speaks MCP over stdio and drives a page: navigate, type, click, read, screenshot, network", async () => {
    const out = mkdtempSync(join(tmpdir(), "howdah-qa-mcp-"));
    const c = new Client(out);
    const init = await c.request("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "0" } });
    expect(init.result.serverInfo.name).toBe("howdah-qa-browser");
    c.notify("notifications/initialized");
    const tools = (await c.request("tools/list")).result.tools.map((t: { name: string }) => t.name);
    expect(tools).toEqual(["navigate", "click", "type", "read_page", "screenshot", "read_network"]);

    expect((await c.call("navigate", { url: `http://127.0.0.1:${page.port}/` })).text).toContain('title "QA fixture"');
    expect((await c.call("type", { label: "search", text: "abc" })).isError).toBe(false);
    expect((await c.call("click", { text: "Open run" })).text).toContain("clicked <button>");
    const read = await c.call("read_page");
    expect(read.text).toContain("Opened: abc");
    expect(read.text).toContain("button: Open run");
    const shot = await c.call("screenshot", { name: "after click" });
    expect(shot.text).toContain(join(out, "01-after-click.png"));
    expect((await c.call("read_network")).text).toContain("/api/ping → 200");

    // a miss is a tool error the agent can read, not a crashed server
    const miss = await c.call("click", { text: "No such button" });
    expect(miss.isError).toBe(true);
    expect(miss.text).toContain("no visible element");
    expect((await c.call("navigate", { url: "file:///etc/passwd" })).isError).toBe(true);

    expect(await c.end()).toBe(0);
    expect(existsSync(join(out, "01-after-click.png"))).toBe(true);
    expect(readFileSync(join(out, "network.jsonl"), "utf8")).toContain("/api/ping");
    expect(readdirSync(out).sort()).toEqual(["01-after-click.png", "mcp.log", "network.jsonl"]);
  }, 60_000);

  test("refuses to start without --out", async () => {
    const p = Bun.spawn(["bun", join(import.meta.dir, "qa-browser-mcp.ts")], { stdin: "pipe", stdout: "pipe", stderr: "pipe" });
    expect(await p.exited).toBe(2);
    expect(await new Response(p.stderr).text()).toContain("--out <dir> is required");
  });
});

describe("HOW-117: --base keeps the agent on the app under test", () => {
  test("a path resolves against the base; a full URL on the same origin is fine", () => {
    expect(resolveNavigation("/runs", "http://127.0.0.1:4800")).toBe("http://127.0.0.1:4800/runs");
    expect(resolveNavigation("runs/x?y=1", "http://127.0.0.1:4800/")).toBe("http://127.0.0.1:4800/runs/x?y=1");
    expect(resolveNavigation("http://127.0.0.1:4800/a", "http://127.0.0.1:4800")).toBe("http://127.0.0.1:4800/a");
  });
  test("any other origin is refused", () => {
    for (const t of ["https://example.com/", "http://127.0.0.1:4801/", "//evil.test/x", "file:///etc/passwd"])
      expect(() => resolveNavigation(t, "http://127.0.0.1:4800")).toThrow(/only opens the app under test/);
  });
  test("with no base, the spike's rule: an http(s) URL only", () => {
    expect(resolveNavigation("https://example.com", undefined)).toBe("https://example.com");
    expect(() => resolveNavigation("/runs", undefined)).toThrow(/http\(s\) URL/);
  });
  // The origin check runs BEFORE the browser is opened, so the refusal is proved over real stdio
  // on every machine; with no browser the path navigate gets past it and fails only for want of one.
  test("over stdio: navigate by path with --base, refused off it", async () => {
    const out = mkdtempSync(join(tmpdir(), "howdah-qa-mcp-base-"));
    const argv = ["bun", join(import.meta.dir, "qa-browser-mcp.ts"), "--out", out, "--base", `http://127.0.0.1:${page.port}`, ...(BROWSER ? ["--browser", BROWSER] : [])];
    const proc = Bun.spawn(argv, { stdin: "pipe", stdout: "pipe", stderr: "inherit" });
    const lines: any[] = [];
    const reader = (async () => {
      const dec = new TextDecoder();
      let buf = "";
      for await (const c of proc.stdout) {
        buf += dec.decode(c, { stream: true });
        let nl: number;
        while ((nl = buf.indexOf("\n")) >= 0) { lines.push(JSON.parse(buf.slice(0, nl))); buf = buf.slice(nl + 1); }
      }
    })();
    const send = (id: number, name: string, args: unknown) => { proc.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: args } }) + "\n"); proc.stdin.flush(); };
    send(1, "navigate", { url: "/" });
    send(2, "navigate", { url: "https://example.com/" });
    const deadline = Date.now() + 30_000;
    while (lines.length < 2 && Date.now() < deadline) await Bun.sleep(50);
    proc.stdin.end();
    await proc.exited;
    await reader;
    const byId = (id: number) => lines.find((l) => l.id === id);
    expect(byId(2).result.isError).toBe(true);
    expect(byId(2).result.content[0].text).toMatch(/only opens the app under test/);
    const home = byId(1).result.content[0].text as string;
    expect(home).not.toMatch(/only opens the app under test/);
    if (BROWSER) {
      expect(byId(1).result.isError).toBeUndefined();
      expect(home).toContain("QA fixture");
    } else {
      expect(home).toMatch(/no headless browser/);
    }
  }, 40_000);
});
