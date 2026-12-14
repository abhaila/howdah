/**
 * HOW-117 (R14): engine/executors/qa.ts owns the QA visit — the workspace's lock around all of it,
 * ONE preview started inside the lock and stopped in its `finally`, the browser server attached
 * through the resolved `mcpConfig`, claude only — and `qa:replay` routes an empty case on (FC-9).
 *
 * The preview is a real process: a few lines of Bun serving 200 on a free port, so "the port
 * refuses after the visit" is measured, not assumed. The agent is either a scripted inner
 * executor (to look inside the visit) or the fake claude binary through the real Engine (to prove
 * the argv and the outputs round trip).
 */
import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EventLog, readLog } from "../../log/write";
import { defineGraph, type NodeDef } from "../../core/graph";
import { NO_CASE_REASON, QA_CLAUDE_ONLY_REASON, qaCaseHash } from "../../core/qa";
import type { PreviewContract } from "../../core/evidence";
import { claudeArgs } from "../../adapter/claude";
import { Engine, type AttemptResult, type ExecArgs, type Executor } from "../run";
import { claudeExecutor } from "./claude";
import { normaliseQaResult, qaReplayExecutor, qaRunExecutor } from "./qa";
import { withQaLock } from "./qa-lock";

const FAKE = join(import.meta.dir, "fake-claude.ts");
const tmp = (p: string) => mkdtempSync(join(tmpdir(), `howdah-qa-${p}-`));
const SERVE = `bun -e 'Bun.serve({ hostname: "127.0.0.1", port: Number(process.env.PORT), fetch: () => new Response("ok") }); setInterval(() => {}, 1e6)'`;
const CASE = { path: "/", steps: [{ do: "open the home page", expect: "it says ok" }, { do: "look again", expect: "still ok" }] };
const refuses = (url: string) => fetch(url, { signal: AbortSignal.timeout(1500) }).then(() => false, () => true);

const browserNode = (extra: Partial<Extract<NodeDef<any>, { kind: "agent" }>> = {}) =>
  ({ kind: "agent", prompt: "qa.run", reads: ["qa_case"], writes: { "qa.result": { scope: "sticky" } }, changesFiles: false, browser: true, ...extra }) as NodeDef<any>;

function visit(o: { qaCase?: unknown; def?: NodeDef<any>; harness?: string } = {}) {
  const runDir = tmp("run");
  const repo = tmp("repo");
  const log = new EventLog(join(runDir, "run.jsonl"));
  const args = {
    nodeId: "qa.run", def: o.def ?? browserNode(), visit: 1, attemptId: "qa.run#1", cwd: repo, runId: "run-me", log,
    reads: { qa_case: o.qaCase === undefined ? JSON.stringify(CASE) : o.qaCase },
    agentConfig: { harness: (o.harness ?? "claude") as never },
    effects: {} as never,
  } as ExecArgs;
  return { runDir, repo, log, args };
}

function qaRun(inner: Executor, preview: PreviewContract | undefined, home = tmp("home"), extra = {}) {
  return qaRunExecutor(inner, { home, previewFor: () => preview, browser: () => "/no/browser/needed", workspaceFor: () => "howdah", lockPollMs: 20, ...extra });
}

describe("qa:replay (FC-9)", () => {
  const replay = (qa_case: unknown) => {
    const { args } = visit();
    return qaReplayExecutor()({ ...args, def: { kind: "command", run: "qa:replay", reads: ["qa_case"], writes: { "qa.result": { scope: "sticky" } } } as NodeDef<any>, reads: { qa_case } });
  };
  test("an empty case publishes not-checked — the graph routes straight on", async () => {
    expect(await replay("")).toEqual({ status: "succeeded", writes: { "qa.result": { status: "not-checked", reason: NO_CASE_REASON, steps: [] } } });
  });
  test("an unreadable case publishes not-checked with why, and is never handed on", async () => {
    const r = await replay("{oops");
    expect(r.writes["qa.result"]).toMatchObject({ status: "not-checked", steps: [] });
    expect(String((r.writes["qa.result"] as { reason: string }).reason)).toContain("not JSON");
  });
  test("a valid case is pending, named by its hash", async () => {
    expect((await replay(JSON.stringify(CASE))).writes["qa.result"]).toEqual({ status: "pending", steps: [], case_hash: qaCaseHash(CASE) });
  });
});

describe("qa.run owns the preview, the lock and the browser (R14)", () => {
  test("one preview, up for the turn and refusing after it; mcp.json points --out into the run dir and --base at the preview", async () => {
    const { runDir, log, args } = visit();
    let seen: { mcpConfig?: string; url?: string; served?: boolean } = {};
    const inner: Executor = async (a) => {
      const mcp = JSON.parse(readFileSync(a.agentConfig!.mcpConfig!, "utf8"));
      const argv = mcp.mcpServers.qa.args as string[];
      const out = argv[argv.indexOf("--out") + 1]!;
      const url = argv[argv.indexOf("--base") + 1]!;
      seen = { mcpConfig: a.agentConfig!.mcpConfig, url, served: await fetch(url).then((r) => r.ok, () => false) };
      expect(out).toBe(join(runDir, "evidence", "qa", "qa.run@1"));
      expect(argv[0]).toMatch(/qa-browser-mcp\.ts$/);
      writeFileSync(join(out, "01-step-1.png"), "png"); // the server names the file; the agent named "step-1"
      return { status: "succeeded", writes: { "qa.result": { steps: [{ step: 1, verdict: "pass", reason: "says ok", screenshot: "step-1" }, { step: 2, verdict: "pass", reason: "no picture" }] } } };
    };
    const r = await qaRun(inner, { command: SERVE, paths: ["/"] })(args);
    expect(seen.served).toBe(true);
    expect(await refuses(seen.url!)).toBe(true);
    expect(r.status).toBe("succeeded");
    expect(r.writes["qa.result"]).toEqual({
      status: "not-checked", case_hash: qaCaseHash(CASE), url: seen.url,
      steps: [
        { step: 1, do: CASE.steps[0]!.do, expect: CASE.steps[0]!.expect, verdict: "pass", reason: "says ok", screenshot: "evidence/qa/qa.run@1/01-step-1.png" },
        // a pass with no screenshot is never counted as one
        { step: 2, do: CASE.steps[1]!.do, expect: CASE.steps[1]!.expect, verdict: "not-checked", reason: expect.stringContaining("no screenshot") },
      ],
    });
    // the default ready timeout is 60s, and the visit says so
    expect(readLog(log.path).some((e) => e.type === "chunk" && e.content.includes("60s to answer"))).toBe(true);
  }, 30_000);

  for (const how of ["fails", "throws"] as const)
    test(`the preview is stopped when the turn ${how}`, async () => {
      const { args } = visit();
      let url = "";
      const inner: Executor = async (a) => {
        const argv = JSON.parse(readFileSync(a.agentConfig!.mcpConfig!, "utf8")).mcpServers.qa.args as string[];
        url = argv[argv.indexOf("--base") + 1]!;
        if (how === "throws") throw new Error("harness died");
        return { status: "failed", writes: {}, reason: "turn error" } as AttemptResult;
      };
      const run = qaRun(inner, { command: SERVE, paths: ["/"] })(args);
      if (how === "throws") await expect(run).rejects.toThrow("harness died");
      else expect(await run).toMatchObject({ status: "failed" });
      expect(url).not.toBe("");
      expect(await refuses(url)).toBe(true);
    }, 30_000);

  // HOW-118 (FC-10): the live frame exists only while the step runs, and is never logged
  for (const how of ["succeeds", "fails", "throws"] as const)
    test(`the live frame: --live points into qa-live/, a stale frame is cleared first, and none is left when the turn ${how}`, async () => {
      const { runDir, log, args } = visit();
      const frame = join(runDir, "qa-live", "frame.jpg");
      mkdirSync(join(runDir, "qa-live"), { recursive: true });
      writeFileSync(frame, "stale");
      let staleSeen = true;
      const inner: Executor = async (a) => {
        const argv = JSON.parse(readFileSync(a.agentConfig!.mcpConfig!, "utf8")).mcpServers.qa.args as string[];
        expect(argv[argv.indexOf("--live") + 1]).toBe(frame);
        staleSeen = existsSync(frame);
        mkdirSync(join(runDir, "qa-live"), { recursive: true });
        writeFileSync(frame, "live"); // what the browser server would do mid-turn
        if (how === "throws") throw new Error("harness died");
        if (how === "fails") return { status: "failed", writes: {}, reason: "turn error" } as AttemptResult;
        return { status: "succeeded", writes: { "qa.result": { steps: [] } } };
      };
      const run = qaRun(inner, { command: SERVE, paths: ["/"] })(args);
      if (how === "throws") await expect(run).rejects.toThrow("harness died");
      else await run;
      expect(staleSeen).toBe(false);
      expect(existsSync(join(runDir, "qa-live"))).toBe(false);
      expect(readLog(log.path).some((e) => JSON.stringify(e).includes("qa-live"))).toBe(false);
    }, 30_000);

  test("the ready timeout is the workspace's: a preview slower than it is not-checked", async () => {
    const { args } = visit();
    let called = false;
    const r = await qaRun(async () => ((called = true), { status: "succeeded", writes: {} }), { command: "sleep 30", paths: ["/"], qaReadyTimeoutMs: 400 })(args);
    expect(called).toBe(false);
    expect(r.writes["qa.result"]).toMatchObject({ status: "not-checked", reason: expect.stringContaining("did not answer") });
  }, 30_000);

  test("a lock held by another run: ONE qa-lock-waiting naming it, then the visit runs", async () => {
    const home = tmp("home");
    const { log, args } = visit();
    let release!: () => void;
    const held = withQaLock(home, "howdah", { holder: { run: "run-other", node: "qa.run", visit: 2 } }, () => new Promise<void>((r) => (release = r)));
    await Bun.sleep(30);
    let ran = false;
    const running = qaRun(async () => { ran = true; return { status: "succeeded", writes: { "qa.result": { steps: [] } } }; }, { command: SERVE, paths: ["/"] }, home)(args);
    await Bun.sleep(250);
    expect(ran).toBe(false);
    release();
    await held;
    expect((await running).status).toBe("succeeded");
    expect(ran).toBe(true);
    const waits = readLog(log.path).filter((e) => e.type === "qa-lock-waiting");
    expect(waits).toEqual([expect.objectContaining({ node: "qa.run", visit: 1, workspace: "howdah", holder_run: "run-other", holder_pid: process.pid })]);
  }, 30_000);

  test("claude only: on codex it is not-checked with the R2 reason, and nothing is started", async () => {
    const { log, args } = visit({ harness: "codex" });
    let called = false;
    const r = await qaRun(async () => ((called = true), { status: "succeeded", writes: {} }), { command: SERVE, paths: ["/"] })(args);
    expect(called).toBe(false);
    expect(r.writes["qa.result"]).toMatchObject({ status: "not-checked", reason: expect.stringContaining(QA_CLAUDE_ONLY_REASON) });
    expect(readLog(log.path).some((e) => e.type === "chunk" && e.content.includes("starting the preview"))).toBe(false);
  });

  test("no preview configured: not-checked saying how to configure one", async () => {
    const { args } = visit();
    const r = await qaRun(async () => ({ status: "succeeded", writes: {} }), undefined)(args);
    expect(r.writes["qa.result"]).toMatchObject({ status: "not-checked", reason: expect.stringContaining("workspace preview") });
  });

  test("a step that is not a browser step passes straight through", async () => {
    const { args } = visit({ def: browserNode({ browser: undefined }) });
    let config: unknown;
    await qaRun(async (a) => ((config = a.agentConfig), { status: "succeeded", writes: {} }), undefined)(args);
    expect(config).toEqual({ harness: "claude" });
  });
});

describe("the argv: the browser server is the agent's only tools", () => {
  test("claudeArgs: --mcp-config, --strict-mcp-config, --tools \"\" and the server's tools allowed", () => {
    const argv = claudeArgs({ sessionId: "s", mcpConfig: "/run/mcp.json", mcpServer: "qa", disallowedTools: ["Bash(gh pr merge:*)"] });
    const at = argv.indexOf("--mcp-config");
    expect(argv.slice(at, at + 5)).toEqual(["--mcp-config", "/run/mcp.json", "--strict-mcp-config", "--tools", ""]);
    expect(argv.slice(argv.indexOf("--allowedTools"), argv.indexOf("--allowedTools") + 2)).toEqual(["--allowedTools", "mcp__qa"]);
    expect(claudeArgs({ sessionId: "s" })).not.toContain("--mcp-config");
  });

  test("through the Engine and the fake claude binary: the spawn carries the flags, and qa.result is judged", async () => {
    interface Ctx { qa_case: string; "qa.result": unknown }
    const graph = defineGraph<Ctx>({
      name: "qa-argv", entry: "qa.run", inputs: ["qa_case"],
      nodes: {
        "qa.run": { kind: "agent", prompt: "t.qa" as never, reads: ["qa_case"], writes: { "qa.result": { scope: "sticky" } }, changesFiles: false, browser: true },
        done: { kind: "terminal", outcome: "success" },
      },
      edges: [{ from: "qa.run", to: "done" }],
    });
    const dir = tmp("engine");
    const repo = tmp("repo");
    const promptsDir = tmp("prompts");
    writeFileSync(join(promptsDir, "t.qa.md"), "---\nid: t.qa\nversion: 1\n---\nWalk {{ context.qa_case }}.\n");
    const argvFile = join(dir, "argv.jsonl");
    const script = join(dir, "script.json");
    writeFileSync(script, JSON.stringify({ turns: [{ match: "qa.result", outputs: { "qa.result": { steps: [{ step: 1, verdict: "fail", reason: "said nope" }] } } }] }));
    process.env.FAKE_CLAUDE_ARGV = argvFile;
    process.env.FAKE_CLAUDE_SCRIPT = script;
    try {
      const claude = claudeExecutor({ attentionDir: join(dir, "attn"), binary: FAKE, askPollMs: 30, notifiers: [] });
      const engine = new Engine(graph, {
        dir, cwd: repo, promptsDir,
        executors: { agent: qaRun(claude, { command: SERVE, paths: ["/"] }) },
      });
      expect(await engine.start({ qa_case: JSON.stringify({ path: "/", steps: [{ do: "open", expect: "ok" }] }) })).toEqual({ state: "finished", outcome: "success" });
      const argv = JSON.parse(readFileSync(argvFile, "utf8").trim().split("\n")[0]!) as string[];
      expect(argv).toContain("--strict-mcp-config");
      expect(argv[argv.indexOf("--mcp-config") + 1]).toBe(join(dir, "evidence", "qa", "qa.run@1", "mcp.json"));
      expect(argv[argv.indexOf("--tools") + 1]).toBe("");
      const finished = readLog(join(dir, "run.jsonl")).find((e) => e.type === "node-finished" && e.node === "qa.run");
      expect(finished?.type === "node-finished" && finished.writes["qa.result"]).toMatchObject({ status: "fail", steps: [{ step: 1, verdict: "fail", reason: "said nope" }] });
    } finally {
      delete process.env.FAKE_CLAUDE_ARGV;
      delete process.env.FAKE_CLAUDE_SCRIPT;
    }
  }, 60_000);
});

describe("normaliseQaResult", () => {
  test("an unreadable answer is not-checked for every step, never a pass", () => {
    const out = tmp("out");
    const r = normaliseQaResult("nonsense", CASE, { outDir: out, rel: "evidence/qa/x@1", caseHash: "h" });
    expect(r.status).toBe("not-checked");
    expect(r.steps.map((s) => s.verdict)).toEqual(["not-checked", "not-checked"]);
    expect(r.reason).toContain("no readable qa.result");
  });
  test("a screenshot is found by the name the agent gave, whatever number the server put in front", () => {
    const out = tmp("out");
    mkdirSync(out, { recursive: true });
    writeFileSync(join(out, "03-step-2.png"), "png");
    writeFileSync(join(out, "01-step-1.png"), "png");
    const r = normaliseQaResult({ steps: [{ step: 1, verdict: "pass", reason: "a", screenshot: "evidence/qa/x@1/01-step-1.png" }, { step: 2, verdict: "pass", reason: "b" }] }, CASE, { outDir: out, rel: "evidence/qa/x@1", caseHash: "h" });
    expect(r.status).toBe("pass");
    expect(r.steps.map((s) => s.screenshot)).toEqual(["evidence/qa/x@1/01-step-1.png", "evidence/qa/x@1/03-step-2.png"]);
    expect(existsSync(out)).toBe(true);
  });
});
