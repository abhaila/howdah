// HOW-142: the open actions per platform. Pure tests of web/open.ts, then the two routes with a
// server told which platform it is on, so macOS and Linux are both covered on either runner
// and nothing is opened on the machine running the suite.
import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EventLog } from "../log/write";
import { createHowdahServer } from "./server";
import { folderOpener, openFolderArgv, terminalArgv } from "./open";
import { withApiToken } from "./test-token";

const fetch = withApiToken(globalThis.fetch);
const on = (...bins: string[]) => (bin: string) => (bins.includes(bin) ? `/usr/bin/${bin}` : null);
const SCRIPT = 'cd "$1" && claude auth login; exec "${SHELL:-sh}"';

describe("terminalArgv", () => {
  test("macOS is Terminal.app through osascript, with the path escaped into the literal", () => {
    const argv = terminalArgv({ platform: "darwin", env: {}, which: () => null, dir: '/tmp/a "b" $c', command: "codex login" });
    expect(argv).toEqual([
      "osascript",
      "-e",
      'tell application "Terminal" to do script "cd /tmp/a \\"b\\" \\$c && codex login"',
      "-e",
      'tell application "Terminal" to activate',
    ]);
  });

  test("Linux uses $TERMINAL, with its own arguments, when its first word is on PATH", () => {
    const argv = terminalArgv({ platform: "linux", env: { TERMINAL: "  kitty --single-instance " }, which: on("kitty", "x-terminal-emulator"), dir: "/w", command: "claude auth login" });
    expect(argv).toEqual(["kitty", "--single-instance", "-e", "sh", "-c", SCRIPT, "sh", "/w"]);
  });

  test("Linux falls back to x-terminal-emulator when $TERMINAL is unset or not on PATH", () => {
    for (const env of [{}, { TERMINAL: "" }, { TERMINAL: "nosuchterm" }])
      expect(terminalArgv({ platform: "linux", env, which: on("x-terminal-emulator"), dir: "/w", command: "claude auth login" })?.[0]).toBe("x-terminal-emulator");
  });

  test("with no terminal there is no argv — and none on a platform we do not know", () => {
    expect(terminalArgv({ platform: "linux", env: { TERMINAL: "kitty" }, which: () => null, dir: "/w", command: "x" })).toBeNull();
    expect(terminalArgv({ platform: "win32", env: {}, which: on("x-terminal-emulator"), dir: "/w", command: "x" })).toBeNull();
  });

  test("on Linux the directory is a positional argument, never part of the script", () => {
    const dir = `/tmp/it's "q" $(id) \`id\`; rm -rf`;
    const argv = terminalArgv({ platform: "linux", env: {}, which: on("x-terminal-emulator"), dir, command: "claude auth login" })!;
    expect(argv[argv.length - 1]).toBe(dir);
    expect(argv[4]).toBe(SCRIPT);
    // and a real sh agrees: the script changes into exactly that directory
    const real = mkdtempSync(join(tmpdir(), `howdah open's "q" $(id) `));
    const r = Bun.spawnSync(["sh", "-c", 'cd "$1" && pwd -P', "sh", real], { stdout: "pipe" });
    expect(new TextDecoder().decode(r.stdout).trim().endsWith(real.split("/").pop()!)).toBe(true);
  });
});

describe("openFolderArgv", () => {
  test("open on macOS, xdg-open on Linux, and null when the opener is not installed", () => {
    expect(folderOpener("darwin")).toBe("open");
    expect(folderOpener("linux")).toBe("xdg-open");
    expect(openFolderArgv({ platform: "darwin", which: on("open"), path: "/r" })).toEqual(["open", "/r"]);
    expect(openFolderArgv({ platform: "linux", which: on("xdg-open"), path: "/r" })).toEqual(["xdg-open", "/r"]);
    expect(openFolderArgv({ platform: "linux", which: () => null, path: "/r" })).toBeNull();
  });
});

describe("the open routes on Linux", () => {
  const base = mkdtempSync(join(tmpdir(), "howdah-open-"));
  const runsDir = join(base, "runs");
  mkdirSync(runsDir, { recursive: true });
  const log = new EventLog(join(runsDir, "r1", "run.jsonl"));
  log.append({ type: "run-started", graph: "write-doc", inputs: { goal: "g" }, pinned_prompts: {} });
  const terminals: string[][] = [];
  const paths: string[][] = [];
  const mk = (which: (b: string) => string | null, env: Record<string, string | undefined>) => {
    const server = createHowdahServer({
      runsDir, attentionDir: join(base, "attention"), port: 0, platform: "linux", env, which,
      openTerminal: (argv) => void terminals.push(argv),
      openPath: (argv) => void paths.push(argv),
    });
    const post = (sub: string, body: unknown = {}) =>
      fetch(`http://localhost:${server.port}/api/runs/r1/${sub}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    return { server, post };
  };
  const equipped = mk(on("foot", "xdg-open"), { TERMINAL: "foot" });
  const bare = mk(() => null, {});
  afterAll(() => { equipped.server.stop(true); bare.server.stop(true); });

  test("harness-login opens $TERMINAL with the login command", async () => {
    terminals.length = 0;
    const r = await equipped.post("harness-login", { harness: "claude" });
    expect(r.status).toBe(200);
    expect(terminals).toHaveLength(1);
    expect(terminals[0]!.slice(0, 5)).toEqual(["foot", "-e", "sh", "-c", SCRIPT]);
  });

  test("harness-login with no terminal answers 501 with the command, and opens nothing", async () => {
    terminals.length = 0;
    const r = await bare.post("harness-login", { harness: "codex" });
    expect(r.status).toBe(501);
    const b = (await r.json()) as { command: string; error: string };
    expect(b.command).toBe("codex login");
    expect(b.error).toContain("$TERMINAL");
    expect(terminals).toEqual([]);
  });

  test("open-run-folder goes through xdg-open, and a missing one is a 501 naming the path", async () => {
    paths.length = 0;
    expect((await equipped.post("open-run-folder")).status).toBe(200);
    expect(paths).toEqual([["xdg-open", join(runsDir, "r1")]]);
    paths.length = 0;
    const r = await bare.post("open-run-folder");
    expect(r.status).toBe(501);
    expect(((await r.json()) as { error: string }).error).toContain(join(runsDir, "r1"));
    expect(paths).toEqual([]);
  });
});
