/**
 * HOW-141, the ticket's first "Done when", as far as a machine can run it: the BUILT binary,
 * copied to an empty directory with its own HOME, HOWDAH_HOME and asset cache, does
 * setup → doctor → run quick-task → up → the viewer, plus the map (grammars, queries, the
 * parse worker) and the helper programs it starts itself as.
 *
 * Skipped unless HOWDAH_BINARY names a binary: `bun install/build.ts --target host` builds one
 * (CI does both, on Linux; the release workflow on macOS). HOWDAH_STUB=1 parks the agent step,
 * so no harness is needed and no tokens are spent — what is proven is that the binary carries
 * everything it reads, not that a model answers.
 *
 * Nothing the binary prints, and no path the viewer reports, may point into the checkout this
 * test runs from: that would be a read the binary could not make on a clean machine.
 */
import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { copyFileSync, chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { Subprocess } from "bun";

// a 100 MB binary's first start on macOS is seconds (signature check), and each test starts it
if (process.env.HOWDAH_BINARY) setDefaultTimeout(60_000);

const BINARY = process.env.HOWDAH_BINARY ? resolve(process.env.HOWDAH_BINARY) : "";
const CHECKOUT = realpathSync(join(import.meta.dir, ".."));

describe.skipIf(!BINARY)("the installed binary, from an empty directory", () => {
  let dir = "";
  let bin = "";
  let env: Record<string, string> = {};
  let server: Subprocess | undefined;
  const seen: string[] = [];

  function howdah(args: string[], opts: { stdin?: string; cwd?: string } = {}): { code: number; out: string; err: string } {
    const r = Bun.spawnSync([bin, ...args], { cwd: opts.cwd ?? dir, env, stdin: new TextEncoder().encode(opts.stdin ?? ""), stdout: "pipe", stderr: "pipe" });
    const out = new TextDecoder().decode(r.stdout);
    const err = new TextDecoder().decode(r.stderr);
    seen.push(out, err);
    return { code: r.exitCode ?? -1, out, err };
  }

  beforeAll(() => {
    dir = realpathSync(mkdtempSync(join(tmpdir(), "howdah-binary-")));
    bin = join(dir, "bin", "howdah");
    mkdirSync(join(dir, "bin"));
    copyFileSync(BINARY, bin);
    chmodSync(bin, 0o755);
    for (const d of ["home", "state", "assets", "proj"]) mkdirSync(join(dir, d));
    env = {
      PATH: process.env.PATH ?? "/usr/bin:/bin",
      HOME: join(dir, "home"),
      HOWDAH_HOME: join(dir, "state"),
      HOWDAH_ASSETS_DIR: join(dir, "assets"),
      HOWDAH_STUB: "1",
      HOWDAH_LOG_FULLSYNC: "off",
    };
    // a small repository for `workspace add`, `run` and `map`
    writeFileSync(join(dir, "proj", "a.ts"), 'export function hello(): string { return "hi"; }\n');
    writeFileSync(join(dir, "proj", "Main.kt"), 'fun main() { println("hi") }\n');
    const git = (...args: string[]) => {
      const r = Bun.spawnSync(["git", "-c", "user.name=t", "-c", "user.email=t@localhost", "-c", "commit.gpgsign=false", "-c", "init.defaultBranch=main", ...args], { cwd: join(dir, "proj"), stdout: "pipe", stderr: "pipe" });
      if (r.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${new TextDecoder().decode(r.stderr)}`);
    };
    git("init", "-q");
    git("add", ".");
    git("commit", "-q", "-m", "init");
  });

  afterAll(() => {
    server?.kill();
    if (dir) rmSync(dir, { recursive: true, force: true });
  });

  test("--version prints the version and the commit", () => {
    const r = howdah(["--version"]);
    expect(r.code).toBe(0);
    expect(r.out.trim()).toMatch(/^howdah \d+\.\d+\.\d+\S* \(([0-9a-f]{4,40}|unknown)\)$/);
    const pkg = JSON.parse(readFileSync(join(CHECKOUT, "package.json"), "utf8")) as { version: string };
    expect(r.out).toContain(`howdah ${pkg.version} (`);
  });

  test("the assets are unpacked once, into the cache directory, complete", () => {
    const builds = readdirSync(join(dir, "assets"));
    expect(builds).toHaveLength(1);
    const root = join(dir, "assets", builds[0]!);
    for (const f of [".complete", "prompts/quick-task.work.md", "web/public/index.html", "web/public/app.js", "web/public/app.css", "map/queries/fetch.scm", "map/facts.ts", "node_modules/web-tree-sitter/tree-sitter.wasm", "node_modules/tree-sitter-typescript/tree-sitter-tsx.wasm"])
      expect([f, existsSync(join(root, f))]).toEqual([f, true]);
  });

  test("setup creates the home", () => {
    const r = howdah(["setup"]);
    expect(r.code).toBe(0);
    expect(r.out).toContain("Howdah setup complete");
    expect(r.out).toContain("howdah web");
    expect(existsSync(join(dir, "state", "config.json"))).toBe(true);
  });

  test("doctor prints its rows and no stack trace", () => {
    // the exit code is not asserted: this machine may have no harness logged in
    const r = howdah(["doctor"]);
    expect(r.out).toContain("HOWDAH_HOME");
    expect(r.out).toContain("git");
    expect(r.out + r.err).not.toMatch(/\$bunfs|^\s+at /m);
  });

  test("graphs lists the built-ins", () => {
    const r = howdah(["graphs"]);
    expect(r.code).toBe(0);
    const names = (JSON.parse(r.out) as Array<{ name: string }>).map((g) => g.name);
    expect(names).toContain("quick-task");
    expect(names).toContain("implement-ticket");
  });

  test("run quick-task pins its prompt from the embedded prompts and renders it", () => {
    expect(howdah(["workspace", "add", "proj", join(dir, "proj")]).code).toBe(0);
    const r = howdah(["run", "quick-task", "-i", "goal=say hi", "-i", "work=nothing", "--workspace", "proj", "--id", "smoke"]);
    expect(r.out).toContain("run smoke");
    const runDir = join(dir, "state", "runs", "smoke");
    expect(readdirSync(join(runDir, "prompts")).length).toBeGreaterThan(0);
    const log = readFileSync(join(runDir, "run.jsonl"), "utf8");
    expect(log).toContain('"type":"run-started"');
    expect(log).toContain('"type":"prompt-rendered"');
  });

  test("up --once writes the heartbeat", () => {
    const r = howdah(["up", "--once"]);
    expect(r.code).toBe(0);
    expect(existsSync(join(dir, "state", "heartbeat.json"))).toBe(true);
  });

  test("watchdog runs one tick", () => {
    const r = howdah(["watchdog"]);
    expect(r.code).toBe(0);
    expect(JSON.parse(r.out)).toHaveProperty("notified");
  });

  test("map extracts with the embedded grammars, queries and parse worker", () => {
    const r = howdah(["map", join(dir, "proj"), "--workers", "2"]);
    expect(r.err).not.toContain("grammar unavailable");
    expect(r.code).toBe(0);
    expect(r.out).toMatch(/files\s+2 extracted\s+\(kotlin=1 typescript=1\)/);
    expect(r.out).toMatch(/not-checked 0/);
    // and in-process, which loads the runtime's .wasm in the main thread
    const inProcess = howdah(["map", join(dir, "proj"), "--workers", "0", "--store", join(dir, "store2")]);
    expect(inProcess.code).toBe(0);
    expect(inProcess.out).toMatch(/files\s+2 extracted/);
    expect(inProcess.out).toMatch(/not-checked 0/);
  });

  test("the diagnostics hook starts as the binary itself", () => {
    const r = howdah(["__internal", "diagnostics-hook"]);
    expect(r.code).toBe(0);
    expect(howdah(["__internal", "nope"]).code).toBe(1);
  });

  test("web serves the viewer, its assets and the API", async () => {
    server = Bun.spawn([bin, "web"], { cwd: dir, env: { ...env, HOWDAH_PORT: "0" }, stdout: "pipe", stderr: "pipe" });
    const reader = (server.stdout as ReadableStream<Uint8Array>).getReader();
    let text = "";
    const deadline = Date.now() + 30_000;
    while (!/howdah viewer: http:\/\/localhost:\d+/.test(text) && Date.now() < deadline) {
      const { value, done } = await reader.read();
      if (done) break;
      text += new TextDecoder().decode(value);
    }
    reader.releaseLock();
    seen.push(text);
    const port = /howdah viewer: http:\/\/localhost:(\d+)/.exec(text)?.[1];
    expect(port).toBeDefined();
    const base = `http://127.0.0.1:${port}`;

    const shell = await fetch(`${base}/`);
    expect(shell.status).toBe(200);
    expect(await shell.text()).toContain('name="howdah-token"');
    // HOW-148: /panel has its own shell and its own bundle, both from the pack
    const panel = await (await fetch(`${base}/panel`)).text();
    expect(panel).toContain('name="howdah-token"');
    expect(panel).toContain("/panel/panel.js");
    for (const path of ["/app.js", "/app.css", "/tokens.css", "/howdah.css", "/fonts/dm-mono-400.woff2", "/excalidraw/index.css", "/canvas/excalidraw-host.js", "/panel/panel.js", "/panel/panel.css"]) {
      const r = await fetch(base + path);
      const body = await r.arrayBuffer();
      // a missing asset falls through to the app shell, so the status alone proves nothing
      expect([path, r.status, body.byteLength > 2000, (r.headers.get("content-type") ?? "").startsWith("text/html")]).toEqual([path, 200, true, false]);
    }
    const graphs = (await (await fetch(`${base}/api/graphs`)).json()) as unknown;
    expect(JSON.stringify(graphs)).toContain("quick-task");
    const prompts = (await (await fetch(`${base}/api/prompts`)).json()) as Array<{ id: string }>;
    expect(prompts.map((p) => p.id)).toContain("quick-task.work");
    expect(await (await fetch(`${base}/api/proposals`)).json()).toEqual([]);
    const runs = await (await fetch(`${base}/api/runs`)).text();
    expect(runs).toContain("smoke");
    const app = (await (await fetch(`${base}/api/app`)).json()) as Record<string, unknown>;
    expect(app.source).toBe("installed binary");
    expect(String(app.repoRoot)).toStartWith(join(dir, "assets"));
    expect(typeof app.version).toBe("string");
    seen.push(JSON.stringify(app), JSON.stringify(graphs));
  }, 60_000);

  test("nothing it printed or reported points into the checkout", () => {
    for (const text of seen) expect(text).not.toContain(CHECKOUT);
  });
});
