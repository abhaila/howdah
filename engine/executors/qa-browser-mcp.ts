#!/usr/bin/env bun
/**
 * The QA browser tool (HOW-111 spike S2; Feature Canvas FC-8, R1) — a stdio MCP server, written
 * by hand over `cdp.ts`, that a QA agent drives a headless browser through:
 *
 *   navigate · click · type · read_page · screenshot · read_network
 *
 *   bun engine/executors/qa-browser-mcp.ts --out <dir> [--base <url>] [--browser <chrome-headless-shell>] [--live <frame.jpg>]
 *
 * HOW-117: `--base` is the preview qa.ts started. With it, `navigate` takes a PATH, resolved
 * against the base, and refuses any other origin — the agent can reach the preview and nothing
 * else (R15: the target is the operator's own registered workspace).
 *
 * Why by hand: it is the candidate the spike measured against Chrome DevTools MCP
 * (docs/designs/feature-canvas-s2.md). The MCP stdio transport is newline-delimited JSON-RPC 2.0
 * and a tool server needs four methods (`initialize`, `ping`, `tools/list`, `tools/call`), so the
 * SDK would be a dependency for ~40 lines of framing. The browser is the same bare
 * `chrome-headless-shell` evidence uses (cdp.ts says why not Playwright).
 *
 * The harness owns where things land: `--out` is required, and every screenshot and
 * `network.jsonl` is written there — the run dir, never the worktree (FC-8). The agent names a
 * screenshot; it never chooses a path. The browser is opened on the first tool call and closed
 * when stdin ends or the process is signalled, so a killed agent does not leak a browser.
 *
 * HOW-118 (FC-10): `--live <file>` makes the server write the page's latest screencast frame to
 * that file (qa.ts passes `<runDir>/qa-live/frame.jpg`) for the viewer's live view. The frame is
 * LIVENESS, not run state, like heartbeat.json: overwritten, written temp-then-rename so the
 * viewer never reads half a JPEG, never a log event, and deleted when the server closes (qa.ts
 * deletes it again when the step ends, in case this process was killed). Chrome sends frames as
 * fast as the page paints, so writes are throttled to one per LIVE_FRAME_MIN_MS with a trailing
 * write, so the last frame always lands. A screencast that fails never fails a tool call.
 *
 * Every page operation goes through the real input pipeline (`Input.dispatchMouseEvent`,
 * `Input.insertText`) rather than `element.click()`, so a click the user could not make — on an
 * element covered by another — is not one the agent can make either.
 */
import { appendFileSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { writeFileAtomic } from "../atomic-write";
import { EVIDENCE_VIEWPORT } from "../../core/evidence";
import { findHeadlessBrowser, openBrowser, type CdpPage } from "./cdp";

export const QA_BROWSER_SERVER = { name: "howdah-qa-browser", version: "0.1.0" } as const;

interface ToolDef {
  name: string;
  description: string;
  inputSchema: { type: "object"; properties: Record<string, unknown>; required?: string[] };
}

export const QA_BROWSER_TOOLS: ToolDef[] = [
  { name: "navigate", description: "Open a page of the app under test and wait for it to render. Give a path such as /runs (it is opened on the app's own address). Returns the page title and any console errors.",
    inputSchema: { type: "object", properties: { url: { type: "string", description: "a path such as /runs, or a full URL on the app's own address" } }, required: ["url"] } },
  { name: "click", description: "Click an element, found by its visible text (preferred) or a CSS selector. Waits briefly for the page to react.",
    inputSchema: { type: "object", properties: { text: { type: "string", description: "visible text of the element, e.g. a button or link label" }, selector: { type: "string" } } } },
  { name: "type", description: "Focus an input found by CSS selector (or by its label/placeholder text) and type text into it.",
    inputSchema: { type: "object", properties: { selector: { type: "string" }, label: { type: "string" }, text: { type: "string" } }, required: ["text"] } },
  { name: "read_page", description: "Read the current page: URL, title, visible text (truncated) and the interactive elements with their roles and names.",
    inputSchema: { type: "object", properties: {} } },
  { name: "screenshot", description: "Save a PNG of the current viewport into the run's QA folder under a short name. Returns the saved file path.",
    inputSchema: { type: "object", properties: { name: { type: "string", description: "short name, e.g. step-1-runs-list" } }, required: ["name"] } },
  { name: "read_network", description: "List the most recent network requests (method, URL, status).",
    inputSchema: { type: "object", properties: { limit: { type: "number" } } } },
];

// ---- page scripts (run inside the page) ----------------------------------------------------

const FIND_BY_TEXT = (text: string) => `(() => {
  const want = ${JSON.stringify(text)}.trim().toLowerCase();
  const sel = 'button, a, [role=button], [role=tab], [role=link], [role=menuitem], [role=option], summary, label, input[type=submit], li, [tabindex]';
  const visible = (el) => { const r = el.getBoundingClientRect(); const cs = getComputedStyle(el); return r.width > 0 && r.height > 0 && cs.visibility !== 'hidden' && cs.display !== 'none'; };
  const name = (el) => (el.getAttribute('aria-label') || el.innerText || el.value || '').trim().replace(/\\s+/g, ' ').toLowerCase();
  const all = [...document.querySelectorAll(sel)].filter(visible);
  let best = all.find((el) => name(el) === want)
    || all.filter((el) => name(el).includes(want)).sort((a, b) => name(a).length - name(b).length)[0];
  if (!best) {
    // any visible element whose own text matches — the smallest one
    const any = [...document.body.querySelectorAll('*')].filter((el) => visible(el) && name(el).includes(want));
    best = any.sort((a, b) => name(a).length - name(b).length)[0];
  }
  return best || null;
})()`;

const CENTER_OF = (finder: string) => `(() => {
  const el = ${finder};
  if (!el) return null;
  el.scrollIntoView({ block: 'center', inline: 'center' });
  const r = el.getBoundingClientRect();
  return { x: r.left + r.width / 2, y: r.top + r.height / 2, tag: el.tagName.toLowerCase(), text: (el.innerText || el.value || '').trim().slice(0, 80) };
})()`;

const READ_PAGE = `(() => {
  const visible = (el) => { const r = el.getBoundingClientRect(); const cs = getComputedStyle(el); return r.width > 0 && r.height > 0 && cs.visibility !== 'hidden' && cs.display !== 'none'; };
  const els = [...document.querySelectorAll('a, button, input, select, textarea, [role=button], [role=tab], [role=link], [role=menuitem], [role=checkbox]')].filter(visible).slice(0, 120);
  const interactive = els.map((el) => {
    const role = el.getAttribute('role') || el.tagName.toLowerCase();
    const label = (el.getAttribute('aria-label') || el.innerText || el.value || el.getAttribute('placeholder') || '').trim().replace(/\\s+/g, ' ').slice(0, 80);
    const extra = el.getAttribute('aria-selected') === 'true' ? ' (selected)' : el.disabled ? ' (disabled)' : '';
    return role + ': ' + label + extra;
  });
  return { url: location.href, title: document.title, text: document.body.innerText.slice(0, 8000), interactive };
})()`;

// ---- the server ------------------------------------------------------------------------------

export interface QaBrowserOpts {
  outDir: string;
  browser: string | null;
  /** HOW-117: the app under test; navigate resolves paths against it and refuses other origins */
  base?: string;
  /** HOW-118: where the latest screencast frame goes while the page is open (FC-10) */
  liveFrame?: string;
  /** opens the page — openBrowser by default; a seam so the live writer is tested without Chrome */
  open?: (binary: string, viewport: { width: number; height: number }) => Promise<CdpPage>;
  /** one line of diagnostics (mcp.log in the server) */
  note?: (line: string) => void;
}

/** HOW-118: at most one live-frame write per this many ms (plus a trailing one) */
export const LIVE_FRAME_MIN_MS = 250;

/**
 * HOW-118 (FC-10): keeps the latest screencast frame on disk. Every frame is acked at once — Chrome
 * stops sending until it is — but only the newest bytes are kept, and they are written at most
 * once per `minMs`, with a trailing write so the last frame always lands. After `stop()` a late
 * frame is dropped, so nothing is written after the file is deleted.
 */
export class LiveFrameWriter {
  private latest: Uint8Array | null = null;
  private lastWrite = 0;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private stopped = false;
  private unsubscribe: (() => void) | null = null;
  writes = 0;

  constructor(private file: string, private minMs = LIVE_FRAME_MIN_MS, private note: (line: string) => void = () => {}) {}

  async start(page: CdpPage, viewport: { width: number; height: number }): Promise<void> {
    mkdirSync(dirname(this.file), { recursive: true });
    this.unsubscribe = page.onEvent((method, p) => {
      if (method !== "Page.screencastFrame") return;
      page.send("Page.screencastFrameAck", { sessionId: p.sessionId }).catch(() => {});
      if (this.stopped || typeof p.data !== "string") return;
      this.latest = Buffer.from(p.data, "base64");
      this.schedule();
    });
    await page.send("Page.startScreencast", { format: "jpeg", quality: 60, maxWidth: viewport.width, maxHeight: viewport.height, everyNthFrame: 1 });
  }

  private schedule(): void {
    if (this.timer) return;
    const wait = Math.max(0, this.lastWrite + this.minMs - Date.now());
    if (wait === 0) { this.flush(); return; }
    this.timer = setTimeout(() => { this.timer = null; this.flush(); }, wait);
  }

  private flush(): void {
    if (this.stopped || !this.latest) return;
    const bytes = this.latest;
    this.latest = null;
    this.lastWrite = Date.now();
    try {
      writeFileAtomic(this.file, bytes);
      this.writes++;
    } catch (e) {
      this.note(`live frame not written: ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  /** stop the screencast and delete the frame; idempotent */
  async stop(page: CdpPage | null): Promise<void> {
    if (this.stopped) return;
    this.stopped = true;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    this.unsubscribe?.();
    await page?.send("Page.stopScreencast").catch(() => {});
    rmSync(this.file, { force: true });
  }
}

/**
 * HOW-117: where `navigate` may go. With no base, any http(s) URL (the spike's behaviour). With a
 * base, a path is resolved against it and a URL must be on the base's own origin.
 */
export function resolveNavigation(target: string, base: string | undefined): string {
  const t = target.trim();
  if (!base) {
    if (!/^https?:\/\//.test(t)) throw new Error(`navigate takes an http(s) URL (got "${t}")`);
    return t;
  }
  const origin = new URL(base).origin;
  let url: URL;
  try { url = new URL(t, origin); } catch { throw new Error(`navigate cannot read "${t}" as a path or URL`); }
  if (url.origin !== origin) throw new Error(`navigate only opens the app under test (${origin}); "${t}" is elsewhere — give a path such as /runs`);
  return url.toString();
}

interface NetEntry { id: string; method: string; url: string; status?: number; type?: string; failed?: string }

export class QaBrowser {
  private page: CdpPage | null = null;
  private shots = 0;
  private net = new Map<string, NetEntry>();
  private netOrder: string[] = [];
  private live: LiveFrameWriter | null = null;

  constructor(private opts: QaBrowserOpts) {
    mkdirSync(opts.outDir, { recursive: true });
  }

  private async ensurePage(): Promise<CdpPage> {
    if (this.page) return this.page;
    if (!this.opts.browser) throw new Error("no headless browser on this machine (set $HOWDAH_BROWSER, or install Playwright's chromium-headless-shell)");
    const page = await (this.opts.open ?? openBrowser)(this.opts.browser, EVIDENCE_VIEWPORT);
    await page.send("Network.enable");
    page.onEvent((method, p) => {
      if (method === "Network.requestWillBeSent") {
        if (!this.net.has(p.requestId)) this.netOrder.push(p.requestId);
        this.net.set(p.requestId, { id: p.requestId, method: p.request.method, url: p.request.url, type: p.type });
      } else if (method === "Network.responseReceived") {
        const e = this.net.get(p.requestId);
        if (e) e.status = p.response.status;
      } else if (method === "Network.loadingFailed") {
        const e = this.net.get(p.requestId);
        if (e) e.failed = p.errorText;
      }
    });
    if (this.opts.liveFrame) {
      const live = new LiveFrameWriter(this.opts.liveFrame, LIVE_FRAME_MIN_MS, this.opts.note);
      try {
        await live.start(page, EVIDENCE_VIEWPORT);
        this.live = live;
      } catch (e) {
        await live.stop(null);
        this.opts.note?.(`live view unavailable: ${e instanceof Error ? e.message : String(e)}`);
      }
    }
    this.page = page;
    return page;
  }

  private async evaluate<T>(expression: string): Promise<T> {
    const page = await this.ensurePage();
    const r = await page.send("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true });
    if (r?.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description ?? r.exceptionDetails.text ?? "page script failed");
    return r?.result?.value as T;
  }

  async call(name: string, args: Record<string, unknown>): Promise<string> {
    switch (name) {
      case "navigate": {
        const url = resolveNavigation(String(args.url ?? ""), this.opts.base);
        const page = await this.ensurePage();
        const { errors } = await page.visit(url, { renderWaitMs: 800 });
        const title = await this.evaluate<string>("document.title");
        return `opened ${url} — title "${title}"${errors.length ? `\nconsole errors:\n${errors.slice(0, 5).join("\n")}` : ""}`;
      }
      case "click": {
        const finder = typeof args.selector === "string" && args.selector
          ? `document.querySelector(${JSON.stringify(args.selector)})`
          : typeof args.text === "string" && args.text ? FIND_BY_TEXT(args.text) : null;
        if (!finder) throw new Error("click needs `text` or `selector`");
        const at = await this.evaluate<{ x: number; y: number; tag: string; text: string } | null>(CENTER_OF(finder));
        if (!at) throw new Error(`no visible element matches ${args.selector ? `selector ${args.selector}` : `text "${args.text}"`}`);
        const page = await this.ensurePage();
        for (const type of ["mouseMoved", "mousePressed", "mouseReleased"] as const)
          await page.send("Input.dispatchMouseEvent", { type, x: at.x, y: at.y, button: "left", clickCount: type === "mouseMoved" ? 0 : 1 });
        await Bun.sleep(700);
        const url = await this.evaluate<string>("location.href");
        return `clicked <${at.tag}> "${at.text}" — now at ${url}`;
      }
      case "type": {
        const text = String(args.text ?? "");
        const finder = typeof args.selector === "string" && args.selector
          ? `document.querySelector(${JSON.stringify(args.selector)})`
          : typeof args.label === "string" && args.label
            ? `(() => { const w = ${JSON.stringify(args.label)}.toLowerCase(); return [...document.querySelectorAll('input, textarea')].find((el) => (el.getAttribute('aria-label') || el.placeholder || (el.labels && el.labels[0] && el.labels[0].innerText) || '').toLowerCase().includes(w)) || null; })()`
            : "document.activeElement";
        const ok = await this.evaluate<boolean>(`(() => { const el = ${finder}; if (!el) return false; el.focus(); return true; })()`);
        if (!ok) throw new Error("no input matches");
        const page = await this.ensurePage();
        await page.send("Input.insertText", { text });
        await Bun.sleep(300);
        return `typed ${JSON.stringify(text)}`;
      }
      case "read_page": {
        const r = await this.evaluate<{ url: string; title: string; text: string; interactive: string[] }>(READ_PAGE);
        return `URL: ${r.url}\nTitle: ${r.title}\n\n--- visible text ---\n${r.text}\n\n--- interactive elements ---\n${r.interactive.join("\n")}`;
      }
      case "screenshot": {
        const label = String(args.name ?? "shot").replace(/[^A-Za-z0-9._-]+/g, "-").slice(0, 60) || "shot";
        const page = await this.ensurePage();
        const file = join(this.opts.outDir, `${String(++this.shots).padStart(2, "0")}-${label}.png`);
        writeFileSync(file, await page.screenshot());
        return `saved ${file}`;
      }
      case "read_network": {
        const limit = Math.max(1, Math.min(200, Number(args.limit ?? 50) || 50));
        const rows = this.netOrder.slice(-limit).map((id) => this.net.get(id)!).map((e) =>
          `${e.method} ${e.url} → ${e.failed ? `failed (${e.failed})` : e.status ?? "pending"}`);
        return rows.length ? rows.join("\n") : "(no requests yet)";
      }
      default:
        throw new Error(`unknown tool ${name}`);
    }
  }

  /** writes network.jsonl and closes the browser */
  async close(): Promise<void> {
    await this.live?.stop(this.page);
    if (this.opts.liveFrame) rmSync(this.opts.liveFrame, { force: true });
    if (this.netOrder.length)
      writeFileSync(join(this.opts.outDir, "network.jsonl"), this.netOrder.map((id) => JSON.stringify(this.net.get(id))).join("\n") + "\n");
    await this.page?.close().catch(() => {});
    this.page = null;
  }
}

/** One JSON-RPC message in, at most one out. Exported for the test. */
export async function handleMessage(browser: QaBrowser, msg: any): Promise<object | null> {
  const reply = (result: unknown) => ({ jsonrpc: "2.0", id: msg.id, result });
  if (msg.id === undefined || msg.id === null) return null; // a notification (e.g. notifications/initialized)
  switch (msg.method) {
    case "initialize":
      return reply({
        protocolVersion: typeof msg.params?.protocolVersion === "string" ? msg.params.protocolVersion : "2025-06-18",
        capabilities: { tools: {} },
        serverInfo: QA_BROWSER_SERVER,
      });
    case "ping":
      return reply({});
    case "tools/list":
      return reply({ tools: QA_BROWSER_TOOLS });
    case "tools/call": {
      const name = String(msg.params?.name ?? "");
      try {
        const text = await browser.call(name, (msg.params?.arguments ?? {}) as Record<string, unknown>);
        return reply({ content: [{ type: "text", text }] });
      } catch (err) {
        return reply({ content: [{ type: "text", text: err instanceof Error ? err.message : String(err) }], isError: true });
      }
    }
    default:
      return { jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: `method not found: ${msg.method}` } };
  }
}

function argValue(argv: string[], flag: string): string | undefined {
  const i = argv.indexOf(flag);
  return i >= 0 ? argv[i + 1] : undefined;
}

export async function main(argv: string[] = process.argv.slice(2)): Promise<void> {
  const outDir = argValue(argv, "--out");
  if (!outDir) {
    process.stderr.write("qa-browser-mcp: --out <dir> is required (screenshots go to the run dir, never the worktree)\n");
    process.exit(2);
  }
  const base = argValue(argv, "--base");
  const liveFrame = argValue(argv, "--live");
  const log = join(outDir, "mcp.log");
  mkdirSync(outDir, { recursive: true });
  const note = (line: string) => { try { appendFileSync(log, `${new Date().toISOString()} ${line}\n`); } catch {} };
  const browser = new QaBrowser({ outDir, browser: argValue(argv, "--browser") ?? findHeadlessBrowser(), ...(base ? { base } : {}), ...(liveFrame ? { liveFrame } : {}), note });
  let shuttingDown: Promise<void> | null = null;
  const shutdown = () => (shuttingDown ??= browser.close().finally(() => process.exit(0)));
  process.on("SIGTERM", shutdown);
  process.on("SIGINT", shutdown);

  // serialise calls: one page, one action at a time
  let queue = Promise.resolve();
  const dec = new TextDecoder();
  let buf = "";
  for await (const chunk of Bun.stdin.stream()) {
    buf += dec.decode(chunk, { stream: true });
    let nl: number;
    while ((nl = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (!line) continue;
      queue = queue.then(async () => {
        let msg: any;
        try { msg = JSON.parse(line); } catch {
          process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "parse error" } }) + "\n");
          return;
        }
        appendFileSync(log, `${new Date().toISOString()} → ${msg.method}${msg.params?.name ? ` ${msg.params.name}` : ""}\n`);
        const out = await handleMessage(browser, msg);
        if (out) process.stdout.write(JSON.stringify(out) + "\n");
      });
    }
  }
  await queue;
  await shutdown();
}

if (import.meta.main) await main();
