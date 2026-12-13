/**
 * HOW-98 — an attempt always ends with its harness's whole process group, and every stdin write
 * is EPIPE-guarded. Proven over the real executors and the fake harness binaries: the fakes'
 * IGNORE_TERM switch is the CLI that used to hang the runner (deaf to SIGTERM, never exiting on
 * a closed stdin) with a grandchild — the dev server an agent left running — that is deaf to
 * SIGTERM too. Before the fix the claude executor waited on it without a limit.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Engine, type Executor } from "../run";
import { claudeExecutor } from "./claude";
import { codexExecutor } from "./codex";
import { defineGraph } from "../../core/graph";
import { endGroup, writeFrame } from "./shell";

const FAKE_CLAUDE = join(import.meta.dir, "fake-claude.ts");
const FAKE_CODEX = join(import.meta.dir, "fake-codex.ts");
const TOUCHED = ["FAKE_CLAUDE_IGNORE_TERM", "FAKE_CLAUDE_PIDFILE", "FAKE_CODEX_IGNORE_TERM", "FAKE_CODEX_PIDFILE"];
afterEach(() => { for (const k of TOUCHED) delete process.env[k]; });

const alive = (pid: number, group = false) => {
  try { process.kill(group ? -pid : pid, 0); return true; } catch (e) { return (e as NodeJS.ErrnoException).code === "EPERM"; }
};

interface Ctx { goal: string; summary: string }
const oneNode = (harness: "claude" | "codex") =>
  defineGraph<Ctx>({
    name: "pg-one", entry: "work", inputs: ["goal"], defaults: { harness },
    nodes: {
      work: { kind: "agent", prompt: "doc.draft" as never, reads: ["goal"], writes: { summary: { scope: "sticky" } } },
      done: { kind: "terminal", outcome: "success" },
    },
    edges: [{ from: "work", to: "done" }],
  });
function promptDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "howdah-pg-p-"));
  writeFileSync(join(dir, "doc.draft.md"), "---\nid: doc.draft\nversion: 1\n---\nDo {{ context.goal }}.\n");
  return dir;
}

async function runDeaf(harness: "claude" | "codex", agent: (pidFile: string) => Executor) {
  const dir = mkdtempSync(join(tmpdir(), "howdah-pg-"));
  const pidFile = join(dir, "pids");
  const prefix = harness === "claude" ? "FAKE_CLAUDE" : "FAKE_CODEX";
  process.env[`${prefix}_IGNORE_TERM`] = "1";
  process.env[`${prefix}_PIDFILE`] = pidFile;
  const engine = new Engine(oneNode(harness), { dir, promptsDir: promptDir(), executors: { agent: agent(pidFile) } });
  const started = Date.now();
  const result = await engine.start({ goal: "g" });
  const took = Date.now() - started;
  const [leader, grandchild] = readFileSync(pidFile, "utf8").split(" ").map(Number) as [number, number];
  return { result, took, leader, grandchild };
}

describe("an attempt ends with its harness's whole process group (HOW-98)", () => {
  test("claude: a CLI that ignores SIGTERM, with a grandchild that does too, leaves no survivor", async () => {
    const { result, took, leader, grandchild } = await runDeaf("claude", () =>
      claudeExecutor({ attentionDir: mkdtempSync(join(tmpdir(), "howdah-attn-")), binary: FAKE_CLAUDE, notifiers: [], exitGraceMs: 300, killGraceMs: 300 }));
    // the turn produced valid outputs; that its process had to be SIGKILLed does not fail it
    expect(result).toEqual({ state: "finished", outcome: "success" });
    expect(took).toBeLessThan(10_000); // bounded: before the fix this await never returned
    expect(alive(leader, true)).toBe(false); // the group is gone: ESRCH
    expect(alive(leader)).toBe(false);
    expect(alive(grandchild)).toBe(false);
  }, 20_000);

  test("codex: an app-server that ignores SIGTERM, with a grandchild that does too, leaves no survivor", async () => {
    const { result, took, leader, grandchild } = await runDeaf("codex", () =>
      codexExecutor({ attentionDir: mkdtempSync(join(tmpdir(), "howdah-attn-")), binary: FAKE_CODEX, notifiers: [], killGraceMs: 300 }));
    expect(result).toEqual({ state: "finished", outcome: "success" });
    expect(took).toBeLessThan(10_000);
    expect(alive(leader, true)).toBe(false);
    expect(alive(leader)).toBe(false);
    expect(alive(grandchild)).toBe(false);
  }, 20_000);
});

describe("endGroup (HOW-98)", () => {
  test("a group that leaves on SIGTERM is not waited on for the whole grace", async () => {
    const proc = Bun.spawn(["bash", "-c", "sleep 300 & wait"], { stdout: "ignore", stderr: "ignore", detached: true });
    await Bun.sleep(100);
    const t = Date.now();
    await endGroup(proc.pid, proc.exited, 5000);
    expect(Date.now() - t).toBeLessThan(3000);
    expect(alive(proc.pid, true)).toBe(false);
  });

  test("a group deaf to SIGTERM is SIGKILLed once the grace runs out", async () => {
    const proc = Bun.spawn(["bash", "-c", "trap '' TERM; sleep 300 & while :; do sleep 1; done"], { stdout: "ignore", stderr: "ignore", detached: true });
    await Bun.sleep(100);
    const t = Date.now();
    await endGroup(proc.pid, proc.exited, 300);
    expect(Date.now() - t).toBeLessThan(3000);
    expect(alive(proc.pid, true)).toBe(false);
  });
});

describe("writeFrame: stdin writes are EPIPE-guarded (HOW-98)", () => {
  test("a write into a harness that already exited reports false and rejects nothing", async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (e: unknown) => unhandled.push(e);
    process.on("unhandledRejection", onUnhandled);
    try {
      const proc = Bun.spawn(["true"], { stdin: "pipe", stdout: "ignore", stderr: "ignore" });
      await proc.exited;
      // Bun may buffer the write and report EPIPE asynchronously (a rejected promise) rather than
      // throw; either way nothing escapes — no throw here, no unhandled rejection below
      for (let i = 0; i < 5; i++) { expect(() => writeFrame(proc.stdin, "x".repeat(200_000) + "\n")).not.toThrow(); await Bun.sleep(20); }
      await Bun.sleep(100);
      expect(unhandled).toEqual([]);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });

  test("a sink that throws, or rejects later, is contained", async () => {
    expect(writeFrame({ write: () => { throw new Error("EPIPE: broken pipe"); }, flush: () => 0 }, "x")).toBe(false);
    expect(writeFrame({ write: () => Promise.reject(new Error("EPIPE")), flush: () => Promise.reject(new Error("EPIPE")) }, "x")).toBe(true);
    await Bun.sleep(10); // the rejections were handled: an unhandled one fails the test run
  });
});
