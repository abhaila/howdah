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
import { LIVE_FRAME_MIN_MS, QaBrowser, resolveNavigation } from "./qa-browser-mcp";
import type { CdpPage } from "./cdp";
import { writeFileAtomic } from "../atomic-write";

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
  constructor(out: string, extra: string[] = []) {
    this.proc = Bun.spawn(["bun", join(import.meta.dir, "qa-browser-mcp.ts"), "--out", out, "--browser", BROWSER!, ...extra], { stdin: "pipe", stdout: "pipe", stderr: "inherit" });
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

/** a CdpPage that records what it was sent and lets the test emit protocol events */
function fakePage() {
  const sent: Array<{ method: string; params?: Record<string, unknown> }> = [];
  const listeners = new Set<(m: string, p: any) => void>();
  const page: CdpPage = {
    async visit() { return { errors: [] }; },
    async screenshot() { return new Uint8Array(); },
    async send(method, params) { sent.push({ method, ...(params ? { params } : {}) }); return method === "Runtime.evaluate" ? { result: { value: { url: "u", title: "t", text: "", interactive: [] } } } : {}; },
    onEvent(l) { listeners.add(l); return () => listeners.delete(l); },
    async close() {},
  };
  const frame = (text: string, sessionId: number) => { for (const l of [...listeners]) l("Page.screencastFrame", { data: Buffer.from(text).toString("base64"), sessionId }); };
  return { page, sent, frame };
}

describe("HOW-118 (FC-10): the live frame is liveness — written while the page is open, gone after", () => {
  test("screencast starts with the page; every frame is acked; the file holds the latest, throttled; close deletes it and drops late frames", async () => {
    const dir = mkdtempSync(join(tmpdir(), "howdah-qa-live-"));
    const live = join(dir, "qa-live", "frame.jpg");
    const f = fakePage();
    const b = new QaBrowser({ outDir: join(dir, "out"), browser: "/fake", liveFrame: live, open: async () => f.page });
    await b.call("read_page", {}).catch(() => {});
    expect(f.sent.some((s) => s.method === "Page.startScreencast" && s.params?.format === "jpeg")).toBe(true);

    f.frame("one", 1);
    expect(readFileSync(live, "utf8")).toBe("one"); // the first frame lands at once
    for (let i = 2; i <= 20; i++) f.frame(`f${i}`, i); // a burst inside one throttle window
    expect(readFileSync(live, "utf8")).toBe("one");
    await Bun.sleep(LIVE_FRAME_MIN_MS + 100);
    expect(readFileSync(live, "utf8")).toBe("f20"); // the trailing write: the LAST frame
    const acks = f.sent.filter((s) => s.method === "Page.screencastFrameAck").map((s) => s.params?.sessionId);
    expect(acks).toEqual(Array.from({ length: 20 }, (_, i) => i + 1));
    expect(readdirSync(join(dir, "qa-live"))).toEqual(["frame.jpg"]); // no temp file left behind

    f.frame("pending", 21); // scheduled, not yet written…
    await b.close();
    expect(f.sent.some((s) => s.method === "Page.stopScreencast")).toBe(true);
    expect(existsSync(live)).toBe(false);
    f.frame("late", 22); // …and nothing after close
    await Bun.sleep(LIVE_FRAME_MIN_MS + 100);
    expect(existsSync(live)).toBe(false);
  });

  test("a screencast the browser refuses never fails a tool call", async () => {
    const dir = mkdtempSync(join(tmpdir(), "howdah-qa-live-"));
    const f = fakePage();
    const send = f.page.send;
    f.page.send = async (m, p) => { if (m === "Page.startScreencast") throw new Error("CDP no"); return send(m, p); };
    const notes: string[] = [];
    const b = new QaBrowser({ outDir: join(dir, "out"), browser: "/fake", liveFrame: join(dir, "qa-live", "frame.jpg"), open: async () => f.page, note: (l) => notes.push(l) });
    expect(await b.call("read_page", {})).toContain("URL:");
    expect(notes.join("\n")).toContain("live view unavailable: CDP no");
    await b.close();
  });

  test("no --live, no screencast", async () => {
    const f = fakePage();
    const b = new QaBrowser({ outDir: mkdtempSync(join(tmpdir(), "howdah-qa-live-")), browser: "/fake", open: async () => f.page });
    await b.call("read_page", {});
    expect(f.sent.some((s) => s.method.includes("Screencast"))).toBe(false);
  });

  test("writeFileAtomic takes bytes and leaves no temp file", () => {
    const dir = mkdtempSync(join(tmpdir(), "howdah-qa-live-"));
    const bytes = new Uint8Array([0xff, 0xd8, 0xff, 0x00, 0x01]);
    writeFileAtomic(join(dir, "frame.jpg"), bytes);
    expect(new Uint8Array(readFileSync(join(dir, "frame.jpg")))).toEqual(bytes);
    expect(readdirSync(dir)).toEqual(["frame.jpg"]);
  });

  test.skipIf(!BROWSER)("over stdio with a real browser: a JPEG frame appears after navigate and is gone when stdin closes", async () => {
    const dir = mkdtempSync(join(tmpdir(), "howdah-qa-live-"));
    const live = join(dir, "qa-live", "frame.jpg");
    const c = new Client(join(dir, "out"), ["--live", live]);
    await c.request("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "0" } });
    await c.call("navigate", { url: `http://127.0.0.1:${page.port}/` });
    for (let i = 0; i < 30 && !existsSync(live); i++) await Bun.sleep(100);
    const head = new Uint8Array(readFileSync(live)).slice(0, 2);
    expect([...head]).toEqual([0xff, 0xd8]);
    expect(await c.end()).toBe(0);
    expect(existsSync(live)).toBe(false);
  }, 60_000);
});
