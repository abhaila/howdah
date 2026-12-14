import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { networkInterfaces, tmpdir } from "node:os";
import { join } from "node:path";
import { EventLog, readLog } from "../log/write";
import { deriveStatus, deriveSummary, deriveDetail, deriveTimeline, deriveLogRows, deriveContextTable, runDigest, citeParts, sortRuns } from "./derive";
import { createHowdahServer, guardRequest } from "./server";
import { AttentionCenter } from "../engine/attention";
import { readPresence, viewerDelivers } from "../engine/viewer-presence";
import { renderedHash } from "../core/template";
import { seedAwaitingRun } from "../engine/slice-decision.fixtures";
import { defineGraph } from "../core/graph";
import { claimRunner, releaseRunner } from "../engine/control";
import { processStart } from "../log/lockfile";
import { loadConfig, resolveTypesafeApiKey } from "../config/config";
import { shellToken, withApiToken } from "./test-token";
import { apiTokenPath, readApiToken } from "./api-token";
import { featureInput } from "../core/feature";
import { createFeature } from "./feature";

// HOW-81: every write to the viewer carries its token, read from the shell it serves
const fetch = withApiToken(globalThis.fetch);

function fixedClock(startMs = 1757750000000): () => Date {
  let t = 0;
  return () => new Date(startMs + ++t * 1000);
}

/** a run that rendered a prompt, streamed a turn, then parked on an ask */
function seedParkedRun(runsDir: string, id: string): EventLog {
  const log = new EventLog(join(runsDir, id, "run.jsonl"), fixedClock());
  log.append({ type: "run-started", graph: "write-doc", inputs: { goal: "draft the blog post" }, pinned_prompts: { "doc.draft": 1 } });
  log.append({ type: "node-started", node: "doc.draft", visit: 1, attempt_id: "doc.draft#1" });
  log.append({ type: "prompt-rendered", node: "doc.draft", visit: 1, prompt: "doc.draft", prompt_version: 1, rendered_hash: "h1", context_read: { goal: "draft the blog post" } });
  log.append({ type: "chunk", node: "doc.draft", visit: 1, turn: 1, index: 0, kind: "text", content: "Drafting…" });
  log.append({ type: "chunk", node: "doc.draft", visit: 1, turn: 1, index: 1, kind: "tool_call", content: "Write(doc.md)", tool_id: "t1", tool_name: "Write" });
  log.append({ type: "turn-finalized", node: "doc.draft", visit: 1, turn: 1, usage: { input_tokens: 100, output_tokens: 50, cost_usd: 0.01 } });
  log.append({ type: "node-finished", node: "doc.draft", visit: 1, status: "succeeded", writes: { doc_summary: "v1" } });
  log.append({ type: "allowance", harness: "claude", state: "ok", remaining: 0.42 });
  log.append({ type: "attention-raised", node: "doc.review", visit: 1, reason: "needs your reply" });
  return log;
}

describe("derive", () => {
  test("needs-input outranks a failed node; resolution returns to running", () => {
    const dir = mkdtempSync(join(tmpdir(), "howdah-web-"));
    const log = seedParkedRun(dir, "r1");
    expect(deriveStatus(log.read()).status).toBe("needs-input");
    log.append({ type: "attention-resolved", node: "doc.review", visit: 1, reply: "go on" });
    expect(deriveStatus(log.read()).status).toBe("running");
    log.append({ type: "run-finished", outcome: "success" });
    expect(deriveStatus(log.read()).status).toBe("done");
  });

  test("later progress makes an unresolved ask stale", () => {
    const dir = mkdtempSync(join(tmpdir(), "howdah-web-"));
    const log = new EventLog(join(dir, "r1", "run.jsonl"), fixedClock());
    log.append({ type: "run-started", graph: "write-doc", inputs: { goal: "g" }, pinned_prompts: {} });
    log.append({ type: "node-started", node: "probe", visit: 1, attempt_id: "probe#1" });
    log.append({ type: "node-finished", node: "probe", visit: 1, status: "failed", writes: {} });
    log.append({ type: "attention-raised", node: "probe", visit: 1, reason: "forge unreachable" });
    expect(deriveStatus(log.read()).status).toBe("needs-input");

    log.append({ type: "operator-jump", to: "fix_ci", message: "move on" });
    log.append({ type: "node-started", node: "fix_ci", visit: 1, attempt_id: "fix_ci#1" });
    const status = deriveStatus(log.read());
    expect(status.status).toBe("running");
    expect(status.ask).toBeNull();
  });

  test("summary carries goal, wait-since, and reason", () => {
    const dir = mkdtempSync(join(tmpdir(), "howdah-web-"));
    const log = seedParkedRun(dir, "r1");
    const s = deriveSummary("r1", log.read());
    expect(s).toMatchObject({ id: "r1", graph: "write-doc", goal: "draft the blog post", status: "needs-input", needs_input_reason: "needs your reply" });
    expect(s.waiting_since).not.toBeNull();
  });

  test("HOW-122: the summary's feature is read from run-started only, through featureRunTag", () => {
    const dir = mkdtempSync(join(tmpdir(), "howdah-web-"));
    const summaryOf = (id: string, inputs: Record<string, unknown>) => {
      const log = new EventLog(join(dir, id, "run.jsonl"), fixedClock());
      log.append({ type: "run-started", graph: "quick-task", inputs, pinned_prompts: {} });
      return deriveSummary(id, log.read()).feature;
    };
    expect(summaryOf("a", { goal: "g", feature: featureInput("checkout-abc123", ["api"]) })).toEqual({ id: "checkout-abc123", boxes: ["api"], name: null });
    expect(summaryOf("b", { goal: "g", feature: { id: "checkout-abc123", boxes: ["api", "db"] } })).toEqual({ id: "checkout-abc123", boxes: ["api", "db"], name: null });
    expect(summaryOf("c", { goal: "g", feature: "checkout-abc123" })).toEqual({ id: "checkout-abc123", boxes: [], name: null });
    expect(summaryOf("d", { goal: "g" })).toBeNull();
    expect(summaryOf("e", { goal: "g", feature: "{broken" })).toBeNull();
  });

  test("detail: coalesced turns, timeline durations, usage totals, allowance, pinned prompts", () => {
    const dir = mkdtempSync(join(tmpdir(), "howdah-web-"));
    const d = deriveDetail("r1", seedParkedRun(dir, "r1").read());
    expect(d.turns).toHaveLength(1);
    expect(d.turns[0]!.parts.map((p) => p.kind)).toEqual(["text", "tool_call"]);
    expect(d.timeline).toEqual([
      expect.objectContaining({ node: "doc.draft", visit: 1, status: "succeeded", duration_ms: 5000 }),
    ]);
    // HOW-34: an old-shape usage (no cache figures, no cost_source) reads as reported cost and
    // UNKNOWN cache — never a 0 it did not say
    expect(d.usage).toMatchObject({
      turns: 1, priced_turns: 1, partial: false, cost_usd: 0.01,
      input_tokens: { total: 100, missing: 0 }, output_tokens: { total: 50, missing: 0 },
      cache_read_input_tokens: { total: null, missing: 1 },
    });
    expect(d.allowance).toEqual([expect.objectContaining({ harness: "claude", state: "ok", remaining: 0.42 })]);
    expect(d.pinned_prompts).toEqual({ "doc.draft": 1 });
    expect(d.ask?.reason).toBe("needs your reply");
  });

  test("sortRuns: needs-input first with longest wait first, terminal last", () => {
    const mk = (id: string, status: any, waiting_since: string | null = null, last = "2026-09-13T10:00:00Z") =>
      ({ id, graph: "g", goal: "", status, started_at: null, last_event_at: last, waiting_since, needs_input_reason: null }) as any;
    const sorted = sortRuns([
      mk("done1", "done"),
      mk("run1", "running"),
      mk("wait-short", "needs-input", "2026-09-13T09:50:00Z"),
      mk("wait-long", "needs-input", "2026-09-13T08:00:00Z"),
    ]);
    expect(sorted.map((r) => r.id)).toEqual(["wait-long", "wait-short", "run1", "done1"]);
  });

  /**
   * What lets the builder offer a step RENAME on a graph that is already saved (HOW-26):
   * the run view is built from the LOG, never from the graph, so a run that happened under
   * the old id keeps reading afterwards. That is asserted rather than trusted here, because
   * it is the entire justification for the button — deriveDetail is not even GIVEN a graph.
   *
   * What the rename does cost is a run PARKED at the step, which cannot be resumed once the
   * id it is waiting at no longer exists. That is exactly the cost of REMOVING a step, which
   * the builder has always allowed, and the form says so in those words.
   */
  test("a run whose log names a since-renamed step still reads in full", () => {
    const dir = mkdtempSync(join(tmpdir(), "howdah-web-"));
    const log = seedParkedRun(dir, "r-renamed");
    // the graph has since been rebuilt with `doc.draft` renamed; nothing about the log moved
    const detail = deriveDetail("r-renamed", log.read());
    expect(deriveTimeline(log.read()).map((r) => r.node)).toContain("doc.draft");
    expect(detail.renders.some((r) => r.node === "doc.draft")).toBe(true);
    expect(deriveLogRows(log.read()).some((r) => r.node === "doc.draft")).toBe(true);
    expect(deriveStatus(log.read()).status).toBe("needs-input");
  });

  test("deriveTimeline leaves an unfinished node running with null duration", () => {
    const dir = mkdtempSync(join(tmpdir(), "howdah-web-"));
    const log = new EventLog(join(dir, "r", "run.jsonl"), fixedClock());
    log.append({ type: "node-started", node: "a", visit: 1, attempt_id: "a#1" });
    expect(deriveTimeline(log.read())).toEqual([
      expect.objectContaining({ node: "a", status: "running", duration_ms: null, finished_at: null }),
    ]);
  });
});

describe("server API", () => {
  const base = mkdtempSync(join(tmpdir(), "howdah-srv-"));
  const runsDir = join(base, "runs");
  const attentionDir = join(base, "attention");
  mkdirSync(runsDir, { recursive: true });
  /**
   * Every terminal this suite would open, recorded instead of opened. Without the seam the
   * harness-login route reaches osascript for real, so a full `bun test` on a Mac put two
   * Terminal windows on the operator's screen and started an interactive `claude auth login`
   * in each. A test run must not touch the machine running it.
   */
  const opened: string[][] = [];
  const server = createHowdahServer({
    runsDir, attentionDir, port: 0, pollMs: 20,
    openTerminal: (argv) => void opened.push(argv),
    // HOW-142: the open actions are per platform; this suite pins macOS's so it reads the same
    // on the Linux runner (web/open.test.ts covers Linux)
    platform: "darwin",
  });
  const url = (p: string) => `http://localhost:${server.port}${p}`;
  afterAll(() => server.stop(true));

  test("GET /api/runs lists seeded runs sorted", async () => {
    seedParkedRun(runsDir, "run-a");
    const runs = (await (await fetch(url("/api/runs"))).json()) as any[];
    expect(runs.map((r) => r.id)).toContain("run-a");
    expect(runs.find((r) => r.id === "run-a").status).toBe("needs-input");
  });

  test("HOW-146: every /api/runs row carries a stage and an ending", async () => {
    seedParkedRun(runsDir, "swarm-live");
    const done = seedParkedRun(runsDir, "swarm-finished");
    done.append({ type: "attention-resolved", node: "doc.review", visit: 1, reply: "go on" });
    done.append({ type: "run-finished", outcome: "success" });
    const runs = (await (await fetch(url("/api/runs"))).json()) as any[];
    for (const r of runs) {
      expect(["plan", "build", "review", "publish", "done"]).toContain(r.stage);
      expect(r).toHaveProperty("ending");
    }
    expect(runs.find((r) => r.id === "swarm-live")).toMatchObject({ stage: "build", ending: null });
    expect(runs.find((r) => r.id === "swarm-finished")).toMatchObject({ stage: "done", ending: "finished" });
    const detail = (await (await fetch(url("/api/runs/swarm-finished"))).json()) as any;
    expect(detail.summary).toMatchObject({ stage: "done", ending: "finished" });
  });

  test("HOW-146: GET /api/swarm/replay needs a since it can read, and answers with the window's runs", async () => {
    for (const bad of ["", "?since=nope", "?since=2026-01-01T00:00:00Z&until=nope"]) {
      const r = await fetch(url(`/api/swarm/replay${bad}`));
      expect(r.status).toBe(400);
      expect(typeof ((await r.json()) as any).error).toBe("string");
    }
    seedParkedRun(runsDir, "swarm-replayed"); // fixedClock: its events are in September 2025
    const r = await fetch(url("/api/swarm/replay?since=2025-01-01T00:00:00Z"));
    expect(r.status).toBe(200);
    const body = (await r.json()) as any;
    expect(body.since).toBe("2025-01-01T00:00:00.000Z");
    expect(Date.parse(body.until)).toBeGreaterThan(Date.now() - 60_000);
    const run = body.runs.find((x: any) => x.id === "swarm-replayed");
    expect(run).toMatchObject({ graph: "write-doc", name: null, initial: null });
    expect(run.changes.map((c: any) => [c.stage, c.status, c.ending])).toEqual([["plan", "running", null], ["build", "running", null], ["build", "needs-input", null]]);
    // a window that closed before any run started holds nothing
    const early = (await (await fetch(url("/api/swarm/replay?since=2020-01-01T00:00:00Z&until=2020-01-02T00:00:00Z"))).json()) as any;
    expect(early.runs).toEqual([]);
  });

  /**
   * The operator cannot log a harness in from inside Howdah — agent nodes run `claude -p`,
   * which has no TTY. This route opens a real terminal instead. What matters is that nothing
   * from the request body can reach a shell, and that the command comes back either way so a
   * platform we cannot open a terminal on still tells the operator what to run.
   */
  test("POST /api/runs/:id/harness-login answers with the login command, and refuses unknown harnesses", async () => {
    seedParkedRun(runsDir, "run-login");
    const post = (body: unknown) =>
      fetch(url("/api/runs/run-login/harness-login"), {
        method: "POST",
        headers: { "content-type": "application/json", origin: url("") },
        body: JSON.stringify(body),
      });

    opened.length = 0;
    // HOW-17: cursor is here because the table is, not because the route learned a third
    // name — before it, a run parked on a cursor auth failure got a 400 from its own viewer
    for (const [harness, command] of [["claude", "claude auth login"], ["codex", "codex login"], ["cursor", "cursor-agent login"]] as const) {
      const r = await post({ harness });
      const b = (await r.json()) as { command?: string };
      expect(r.status).toBe(200);
      expect(b.command).toBe(command);
    }

    // the side effect goes through the seam, never to the real osascript: each login opened
    // a terminal (the server is pinned to macOS above)
    expect(opened.length).toBe(3);
    for (const argv of opened) {
      expect(argv[0]).toBe("osascript");
      expect(argv.join(" ")).toContain("tell application \"Terminal\"");
    }
    expect(opened[0]!.join(" ")).toContain("claude auth login");
    expect(opened[1]!.join(" ")).toContain("codex login");
    expect(opened[2]!.join(" ")).toContain("cursor-agent login");

    // anything not in the table is refused BEFORE it could reach osascript
    opened.length = 0;
    for (const bad of ["sh -c id", "claude; rm -rf /", "", 7, null, { toString: () => "claude" }]) {
      const r = await post({ harness: bad });
      expect(r.status).toBe(400);
      expect((await r.json() as { error: string }).error).toContain("unknown harness");
    }
    expect((await post({})).status).toBe(400);
    expect(opened).toEqual([]); // a refused harness never reaches a terminal
  });

  test("GET /api/runs/:id returns detail; unknown id is 404", async () => {
    const d = (await (await fetch(url("/api/runs/run-a"))).json()) as any;
    expect(d.summary.graph).toBe("write-doc");
    expect(d.ask.reason).toBe("needs your reply");
    expect((await fetch(url("/api/runs/nope"))).status).toBe(404);
  });

  test("the shell omits the transcript and the log; transcript, logs and one event are separate", async () => {
    const log = seedParkedRun(runsDir, "run-view");
    const shell = (await (await fetch(url("/api/runs/run-view/shell"))).json()) as any;
    expect(shell.summary.graph).toBe("write-doc");
    expect(shell.turns).toEqual([]);
    expect(shell.log_rows.map((r: { type: string }) => r.type)).toEqual(["attention-raised"]);
    expect(shell.ask.reason).toBe("needs your reply");
    expect(shell.events_seq).toBeGreaterThan(0);

    const transcript = (await (await fetch(url("/api/runs/run-view/transcript?limit=40"))).json()) as any;
    expect(transcript.total).toBe(1);
    expect(transcript.start).toBe(0);
    expect(transcript.turns[0].parts.map((p: { content: string }) => p.content).join("")).toContain("Drafting");

    const logs = (await (await fetch(url("/api/runs/run-view/logs?limit=2"))).json()) as any;
    expect(logs.total).toBeGreaterThan(2);
    expect(logs.rows).toHaveLength(2);
    expect(logs.rows[0].raw).toBeUndefined();
    expect(logs.oldest).toBe(logs.rows[0].seq);

    const raw = (await (await fetch(url(`/api/runs/run-view/event/${logs.oldest}`))).json()) as any;
    expect(raw.seq).toBe(logs.oldest);
    expect(raw.type).toBe(logs.rows[0].type);
    expect((await fetch(url("/api/runs/run-view/event/999999"))).status).toBe(404);

    // a text chunk updates the transcript and the seq, and does not put turns back on the shell
    log.append({ type: "chunk", node: "doc.draft", visit: 1, turn: 1, index: 2, kind: "text", content: " more" });
    const shell2 = (await (await fetch(url("/api/runs/run-view/shell"))).json()) as any;
    expect(shell2.turns).toEqual([]);
    expect(shell2.events_seq).toBeGreaterThan(shell.events_seq);
    const transcript2 = (await (await fetch(url("/api/runs/run-view/transcript?limit=40"))).json()) as any;
    expect(transcript2.turns[0].parts.map((p: { content: string }) => p.content).join("")).toContain("more");
  });

  test("an unfinished node with no live runner is reported as harness-dead", async () => {
    const id = "dead-runner";
    const log = new EventLog(join(runsDir, id, "run.jsonl"), fixedClock());
    log.append({ type: "run-started", graph: "write-doc", inputs: { goal: "g" }, pinned_prompts: {} });
    log.append({ type: "node-started", node: "doc.draft", visit: 1, attempt_id: "doc.draft#1" });

    const d = (await (await fetch(url(`/api/runs/${id}`))).json()) as any;
    expect(d.summary.status).toBe("harness-dead");
    const runs = (await (await fetch(url("/api/runs"))).json()) as any[];
    expect(runs.find((r) => r.id === id).status).toBe("harness-dead");
    // HOW-146: the ending follows the status the liveness probe corrected
    expect(d.summary.ending).toBe("failed");
    expect(runs.find((r) => r.id === id).ending).toBe("failed");
  });

  test("reply round-trips: POST resolves the ask in the log AND the attention record", async () => {
    // durable attention record exists alongside the log, as the engine would leave it
    const center = new AttentionCenter(attentionDir, []);
    await center.raise({ run: "run-a", node: "doc.review", visit: 1, reason: "needs your reply" }).catch(() => {});
    expect(center.pending()).toHaveLength(1);

    const r = await fetch(url("/api/runs/run-a/reply"), {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ text: "looks good, continue" }),
    });
    expect(r.status).toBe(200);

    const events = readLog(join(runsDir, "run-a", "run.jsonl"));
    const resolved: any = events.find((e) => e.type === "attention-resolved");
    expect(resolved.reply).toBe("looks good, continue");
    expect(center.pending()).toHaveLength(0); // watchdog will not re-ring a resolved ask

    // the run's status flips — the round trip is visible in the list
    const runs = (await (await fetch(url("/api/runs"))).json()) as any[];
    expect(runs.find((x) => x.id === "run-a").status).toBe("running");

    // a second reply has nothing to answer
    const again = await fetch(url("/api/runs/run-a/reply"), { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
    expect(again.status).toBe(409);
  });

  /**
   * HOW-69 — the card is drawn from `ask_reply`, so GET and POST /reply must agree: the
   * operator saw a `probe:pr` park offer a reply box the route then refused. Both read the
   * server's one registry, so the verdict and the 409 are the same sentence.
   */
  describe("ask_reply agrees with the reply route (HOW-69)", () => {
    function seedPark(id: string, node: string, code: string, reason: string) {
      const log = new EventLog(join(runsDir, id, "run.jsonl"), fixedClock());
      log.append({ type: "run-started", graph: "implement-ticket", inputs: { goal: "g" }, pinned_prompts: {} });
      log.append({ type: "node-started", node, visit: 257, attempt_id: `${node}#257` });
      log.append({ type: "node-finished", node, visit: 257, status: "failed", writes: {} });
      log.append({ type: "attention-raised", node, visit: 257, reason, code } as never);
    }
    const reply = (id: string) =>
      fetch(url(`/api/runs/${id}/reply`), { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ text: "hi" }) });

    test("a command-node park: refused with Retry, and the 409 body IS ask_reply.message", async () => {
      seedPark("how69-cmd", "delivery.probe_pr", "executor-threw", "executor threw: forge unreachable: Post https://api.github.com/graphql: operation timed out");
      for (const path of ["/api/runs/how69-cmd", "/api/runs/how69-cmd/shell"]) {
        const d = (await (await fetch(url(path))).json()) as any;
        expect(d.ask_reply).toEqual({
          accept: false, code: "executor-threw", retry: true,
          message: 'reply refused (executor-threw): "delivery.probe_pr" is a command node, so there is no prompt to carry it; fix the cause, then `resume how69-cmd`',
        });
      }
      const d = (await (await fetch(url("/api/runs/how69-cmd"))).json()) as any;
      const r = await reply("how69-cmd");
      expect(r.status).toBe(409);
      expect(((await r.json()) as { error: string }).error).toBe(d.ask_reply.message);
    });

    test("an agent-node park: accepted on both sides", async () => {
      seedPark("how69-agent", "delivery.fix_ci", "attempt-failed", "attempt failed");
      const d = (await (await fetch(url("/api/runs/how69-agent"))).json()) as any;
      expect(d.ask_reply).toEqual({ accept: true });
      expect((await reply("how69-agent")).status).toBe(200);
    });

    test("no standing ask: ask_reply is null", async () => {
      const log = new EventLog(join(runsDir, "how69-none", "run.jsonl"), fixedClock());
      log.append({ type: "run-started", graph: "implement-ticket", inputs: { goal: "g" }, pinned_prompts: {} });
      expect(((await (await fetch(url("/api/runs/how69-none"))).json()) as any).ask_reply).toBeNull();
    });
  });

  /**
   * HOW-25 — answering a question over the API. The shape check lives in core/ask.ts and runs
   * under the log lock; what this pins is that the route SURFACES it correctly: a body that
   * does not fit the questions is the caller's 400, a park that cannot take a reply is still
   * a 409, and a good answer both records the pick and moves the run.
   */
  describe("answering a user-question park (HOW-25)", () => {
    const QUESTIONS = [{
      question: "Which approach should I take?", header: "Approach", multiSelect: false,
      options: [{ label: "Approach A", description: "Take A." }, { label: "Approach B" }],
    }];
    function seedQuestionRun(id: string): EventLog {
      const log = new EventLog(join(runsDir, id, "run.jsonl"), fixedClock());
      log.append({ type: "run-started", graph: "write-doc", inputs: { goal: "g" }, pinned_prompts: {} });
      log.append({ type: "node-started", node: "doc.draft", visit: 1, attempt_id: "doc.draft#1" });
      log.append({
        type: "attention-raised", node: "doc.draft", visit: 1, reason: "Which approach should I take?",
        ask: { kind: "user-question", request_id: "r1", tool_name: "AskUserQuestion", questions: QUESTIONS },
      });
      return log;
    }
    const post = (id: string, body: unknown) =>
      fetch(url(`/api/runs/${id}/reply`), { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });

    test("GET exposes the questions NORMALIZED — no component ever parses harness output", async () => {
      seedQuestionRun("auq-get");
      const d = (await (await fetch(url("/api/runs/auq-get"))).json()) as any;
      expect(d.ask_questions).toEqual([{
        id: "q0", header: "Approach", question: "Which approach should I take?", multiSelect: false,
        options: [{ label: "Approach A", description: "Take A." }, { label: "Approach B" }],
      }]);
      // and the run says WHAT it is asking, not that a tool wants permission
      expect(d.summary.needs_input_reason).toBe("Which approach should I take?");
    });

    test("a payload the harness malformed reads as null, not a 500", async () => {
      const log = new EventLog(join(runsDir, "auq-bad", "run.jsonl"), fixedClock());
      log.append({ type: "run-started", graph: "write-doc", inputs: { goal: "g" }, pinned_prompts: {} });
      log.append({ type: "node-started", node: "doc.draft", visit: 1, attempt_id: "doc.draft#1" });
      log.append({
        type: "attention-raised", node: "doc.draft", visit: 1, reason: "?",
        ask: { kind: "user-question", request_id: "r1", questions: [{ header: "no question text" }] },
      });
      const r = await fetch(url("/api/runs/auq-bad"));
      expect(r.status).toBe(200);
      expect(((await r.json()) as any).ask_questions).toBeNull();
    });

    test("a park that is not a question has no questions at all", async () => {
      seedParkedRun(runsDir, "auq-none");
      const d = (await (await fetch(url("/api/runs/auq-none"))).json()) as any;
      expect(d.ask_questions).toBeNull();
    });

    test("a good answer is recorded as BOTH prose and picks, and moves the run", async () => {
      seedQuestionRun("auq-ok");
      const center = new AttentionCenter(attentionDir, []);
      await center.raise({ run: "auq-ok", node: "doc.draft", visit: 1, reason: "Which approach should I take?" }).catch(() => {});
      const r = await post("auq-ok", { answers: [{ id: "q0", selected: ["Approach B"] }] });
      expect(r.status).toBe(200);

      const resolved: any = readLog(join(runsDir, "auq-ok", "run.jsonl")).find((e) => e.type === "attention-resolved");
      expect(resolved.reply).toBe("Approach: Approach B");
      expect(resolved.answers).toEqual([{ id: "q0", selected: ["Approach B"] }]);
      expect(center.pending().filter((p) => p.run === "auq-ok")).toHaveLength(0);
      // the park is answered: the run no longer waits on a human, and nothing is left to ask
      const d = (await (await fetch(url("/api/runs/auq-ok"))).json()) as any;
      expect(d.summary.status).not.toBe("needs-input");
      expect(d.ask).toBeNull();
      expect(d.ask_questions).toBeNull();
    });

    test("a body that does not fit the questions is a 400 naming why — never a 500", async () => {
      const bad = [
        [{ id: "q9", selected: ["Approach A"] }],                 // no such question
        [{ id: "q0", selected: ["Approach Z"] }],                 // no such option
        [{ id: "q0", selected: ["Approach A", "Approach B"] }],   // two on a single-select
        [{ id: "q0", selected: [] }],                             // answers nothing
      ];
      for (const [i, answers] of bad.entries()) {
        const id = `auq-400-${i}`;
        seedQuestionRun(id);
        const r = await post(id, { answers });
        expect(r.status).toBe(400);
        expect(((await r.json()) as any).error).toContain("do not match the questions");
        // refused means NOTHING was appended — the park is still answerable
        expect(readLog(join(runsDir, id, "run.jsonl")).filter((e) => e.type === "attention-resolved")).toHaveLength(0);
      }
    });

    test("answers that are not even an array are refused before the rules run", async () => {
      seedQuestionRun("auq-shape");
      const r = await post("auq-shape", { answers: "Approach A" });
      expect(r.status).toBe(400);
      expect(((await r.json()) as any).error).toBe("answers must be an array");
    });

    test("answers sent at a park that is not asking a question are refused", async () => {
      seedParkedRun(runsDir, "auq-wrong");
      const r = await post("auq-wrong", { answers: [{ id: "q0", selected: ["Approach A"] }] });
      expect(r.status).toBe(400);
      expect(((await r.json()) as any).error).toContain("not asking a question");
    });

    test("plain text still answers a question park — the CLI path is unchanged", async () => {
      seedQuestionRun("auq-text");
      const r = await post("auq-text", { text: "Approach A" });
      expect(r.status).toBe(200);
      const resolved: any = readLog(join(runsDir, "auq-text", "run.jsonl")).find((e) => e.type === "attention-resolved");
      expect(resolved.reply).toBe("Approach A");
      expect(resolved.answers).toBeUndefined();
    });
  });

  test("pause records a paused state and interrupts a live runner", async () => {
    const id = "pause-live";
    const log = new EventLog(join(runsDir, id, "run.jsonl"), fixedClock());
    log.append({ type: "run-started", graph: "write-doc", inputs: { goal: "pause me" }, pinned_prompts: { "doc.draft": 1 } });
    log.append({ type: "node-started", node: "doc.draft", visit: 1, attempt_id: "doc.draft#1" });
    const child = Bun.spawn(["sh", "-c", "sleep 30"], { stdout: "ignore", stderr: "ignore" });
    // an identity lock (pid + start time), as claimRunner writes: the holder is PROVEN
    writeFileSync(join(runsDir, id, "runner.pid"), `${child.pid} ${processStart(child.pid)}`);

    const res = await fetch(url(`/api/runs/${id}/pause`), { method: "POST" });
    expect(res.status).toBe(202);
    expect((await res.json()) as any).toMatchObject({ ok: true, interrupted: true });
    expect(readLog(join(runsDir, id, "run.jsonl")).some((e) => e.type === "run-paused")).toBe(true);
    await Bun.sleep(50);
    expect(() => process.kill(child.pid, 0)).toThrow();

    // a second pause records nothing new: one run-paused, however many operators press it
    await fetch(url(`/api/runs/${id}/pause`), { method: "POST" });
    expect(readLog(join(runsDir, id, "run.jsonl")).filter((e) => e.type === "run-paused")).toHaveLength(1);
  });

  // Rebase reconciliation: f8c8d96 spawns the jump detached (it resumes the whole run), so the
  // route refuses in-process with the CLI's own precheck — refusals are never lost.
  test("jump refusals come back as 400 before anything is spawned", async () => {
    const id = "jump-refused";
    const log = new EventLog(join(runsDir, id, "run.jsonl"), fixedClock());
    log.append({ type: "run-started", graph: "write-doc", inputs: { goal: "g" }, pinned_prompts: { "doc.draft": 1 } });
    const post = (body: unknown) =>
      fetch(url(`/api/runs/${id}/jump`), { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });

    const unknown = await post({ node: "nope" });
    expect(unknown.status).toBe(400);
    expect(((await unknown.json()) as any).error).toContain('unknown node "nope"');

    const runner = Bun.spawn(["sh", "-c", "sleep 30"], { stdout: "ignore", stderr: "ignore" });
    try {
      writeFileSync(join(runsDir, id, "runner.pid"), `${runner.pid} ${processStart(runner.pid)}`);
      const live = await post({ node: "doc.draft" });
      expect(live.status).toBe(400);
      expect(((await live.json()) as any).error).toBe("runner is live — pause or abort first, then jump");
      expect(readLog(join(runsDir, id, "run.jsonl")).some((e) => e.type === "operator-jump")).toBe(false);
    } finally {
      runner.kill();
    }
  });

  // HOW-90: a jump resumes, and resume would park graph-changed again before applying it — so
  // until a --graph choice is on record the route refuses with the CLI's words, appending nothing
  test("jump on a run whose graph changed since start is refused, naming --graph", async () => {
    const id = "jump-graph-changed";
    const log = new EventLog(join(runsDir, id, "run.jsonl"), fixedClock());
    log.append({ type: "run-started", graph: "write-doc", inputs: { goal: "g" }, pinned_prompts: { "doc.draft": 1 }, graph_hash: "not-the-current-graph" });
    const r = await fetch(url(`/api/runs/${id}/jump`), { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ node: "doc.draft" }) });
    expect(r.status).toBe(400);
    expect(((await r.json()) as any).error).toContain("--graph current");
    expect(readLog(join(runsDir, id, "run.jsonl")).map((e) => e.type)).toEqual(["run-started"]);
  });

  // Rebase reconciliation: f8c8d96's pause interrupt goes through the same identity check as
  // abort — a legacy runner.pid naming an unrelated live process is never signalled.
  test("pause never signals a runner.pid holder it cannot prove is this run's runner", async () => {
    const id = "pause-impostor";
    const log = new EventLog(join(runsDir, id, "run.jsonl"), fixedClock());
    log.append({ type: "run-started", graph: "write-doc", inputs: { goal: "pause me" }, pinned_prompts: { "doc.draft": 1 } });
    log.append({ type: "node-started", node: "doc.draft", visit: 1, attempt_id: "doc.draft#1" });
    const bystander = Bun.spawn(["sh", "-c", "sleep 30"], { stdout: "ignore", stderr: "ignore" });
    try {
      writeFileSync(join(runsDir, id, "runner.pid"), String(bystander.pid)); // legacy bare pid
      const res = await fetch(url(`/api/runs/${id}/pause`), { method: "POST" });
      expect(res.status).toBe(202);
      expect((await res.json()) as any).toMatchObject({ ok: true, interrupted: false });
      expect(readLog(join(runsDir, id, "run.jsonl")).some((e) => e.type === "run-paused")).toBe(true);
      await Bun.sleep(50);
      expect(() => process.kill(bystander.pid, 0)).not.toThrow();
    } finally {
      bystander.kill();
    }
  });

  test("SSE streams events appended after connect", async () => {
    seedParkedRun(runsDir, "run-sse");
    const events = readLog(join(runsDir, "run-sse", "run.jsonl"));
    const res = await fetch(url(`/api/runs/run-sse/events?since=${events.at(-1)!.seq}`));
    const reader = res.body!.getReader();

    // append a new event after the stream is open
    new EventLog(join(runsDir, "run-sse", "run.jsonl")).append({ type: "attention-resolved", node: "doc.review", visit: 1, reply: "hi" });

    // read frames until the data event arrives (first frame is the connect comment)
    let frame = "";
    for (let i = 0; i < 20 && !frame.includes("data: "); i++) {
      const { value } = await reader.read();
      frame += new TextDecoder().decode(value);
    }
    expect(frame).toContain("data: ");
    expect(frame).toContain('"attention-resolved"');
    await reader.cancel();
  });

  // HOW-95: the page's EventSource URL keeps the `since` it subscribed with, so a reconnect
  // re-sends it stale. Only Last-Event-ID — echoed from our `id:` lines — knows how far it got.
  test("SSE frames carry id: <seq> and a reconnect with Last-Event-ID sends each chunk once", async () => {
    const path = join(runsDir, "run-sse-resume", "run.jsonl");
    seedParkedRun(runsDir, "run-sse-resume");
    const stale = readLog(path).at(-1)!.seq;
    const log = new EventLog(path);
    const chunk = (index: number, content: string) =>
      log.append({ type: "chunk", node: "doc.draft", visit: 1, turn: 2, index, kind: "text", content });
    chunk(0, "Hello ");
    chunk(1, "world");

    // read until `want` run-event frames have arrived; return [id line, json seq] per frame
    const readFrames = async (res: Response, want: number) => {
      const reader = res.body!.getReader();
      let buf = "";
      const frames: { id: number | null; seq: number; content: string }[] = [];
      for (let i = 0; i < 40 && frames.length < want; i++) {
        const { value, done } = await reader.read();
        if (done) break;
        buf += new TextDecoder().decode(value);
        const parts = buf.split("\n\n");
        buf = parts.pop() ?? "";
        for (const part of parts) {
          const data = part.split("\n").find((l) => l.startsWith("data: "));
          if (!data || part.includes("event: ")) continue;
          const idLine = part.split("\n").find((l) => l.startsWith("id: "));
          const e = JSON.parse(data.slice(6));
          frames.push({ id: idLine ? Number(idLine.slice(4)) : null, seq: e.seq, content: e.content });
        }
      }
      await reader.cancel();
      return frames;
    };

    const first = await readFrames(await fetch(url(`/api/runs/run-sse-resume/events?since=${stale}`)), 2);
    expect(first.map((f) => f.content)).toEqual(["Hello ", "world"]);
    for (const f of first) expect(f.id).toBe(f.seq);
    const lastId = first.at(-1)!.id!;

    // the "server restart / laptop wake": one more chunk lands while disconnected, then the
    // browser reconnects with the SAME stale URL plus the id it last saw
    chunk(2, "!");
    const second = await readFrames(
      await fetch(url(`/api/runs/run-sse-resume/events?since=${stale}`), { headers: { "last-event-id": String(lastId) } }),
      1,
    );
    expect(second.map((f) => f.content)).toEqual(["!"]);

    const seqs = [...first, ...second].map((f) => f.seq);
    expect(new Set(seqs).size).toBe(seqs.length);
    expect(seqs.length).toBe(3);

    // an unparseable header is ignored: the query's `since` decides
    const fallback = await readFrames(
      await fetch(url(`/api/runs/run-sse-resume/events?since=${stale}`), { headers: { "last-event-id": "not-a-seq" } }),
      3,
    );
    expect(fallback.map((f) => f.content)).toEqual(["Hello ", "world", "!"]);
  });

  test("static: app shell served for page routes, assets by name", async () => {
    const shell = await (await fetch(url("/run/run-a"))).text();
    expect(shell).toContain('<div id="root">');
    const css = await fetch(url("/tokens.css"));
    expect(css.status).toBe(200);
    expect(await css.text()).toContain("--attention");
  });
});

describe("settings + open-ide (T19)", () => {
  const base2 = mkdtempSync(join(tmpdir(), "howdah-t19-"));
  const runsDir2 = join(base2, "runs");
  mkdirSync(runsDir2, { recursive: true });
  let server2: ReturnType<typeof createHowdahServer>;
  const url2 = (p: string) => `http://localhost:${server2.port}${p}`;

  test("settings round-trip via the API", async () => {
    process.env.HOWDAH_HOME = base2;
    server2 = createHowdahServer({ runsDir: runsDir2, attentionDir: join(base2, "attention"), port: 0 });
    const app = (await (await fetch(url2("/api/app"))).json()) as any;
    expect(app).toMatchObject({ home: base2, runsDir: runsDir2, configPath: join(base2, "config.json") });
    expect(((await (await fetch(url2("/api/settings"))).json()) as any).editorCommand).toBeUndefined();
    await fetch(url2("/api/settings"), { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ editorCommand: "idea", chime: false }) });
    const s = (await (await fetch(url2("/api/settings"))).json()) as any;
    expect(s).toMatchObject({ editorCommand: "idea", chime: false });
    expect(s.repos).toBeUndefined(); // workspaces are not settings
  });

  test("HOW-68 D18: settings say whether the OS banner is clickable, with the fix", async () => {
    const base3 = mkdtempSync(join(tmpdir(), "howdah-notifier-"));
    const mk = (which: (b: string) => string | null) => createHowdahServer({ runsDir: join(base3, "runs"), attentionDir: join(base3, "attention"), port: 0, which, platform: "darwin" });
    const absent = mk(() => null);
    const present = mk((b) => `/opt/homebrew/bin/${b}`);
    try {
      const a = (await (await fetch(`http://localhost:${absent.port}/api/settings`)).json()) as any;
      expect(a.notifier).toMatchObject({ clickable: false, fix: "brew install terminal-notifier" });
      const p = (await (await fetch(`http://localhost:${present.port}/api/settings`)).json()) as any;
      expect(p.notifier).toMatchObject({ clickable: true, path: "/opt/homebrew/bin/terminal-notifier" });
      expect(p.notifier.fix).toBeUndefined();
    } finally {
      absent.stop(true);
      present.stop(true);
    }
  });

  test("HOW-68 D18: a viewer's presence beat is written beside heartbeat.json, under the write guards", async () => {
    const base3 = mkdtempSync(join(tmpdir(), "howdah-presence-"));
    mkdirSync(join(base3, "runs"), { recursive: true });
    const srv = createHowdahServer({ runsDir: join(base3, "runs"), attentionDir: join(base3, "attention"), port: 0 });
    const u = `http://localhost:${srv.port}/api/viewer/presence`;
    const post = (body: unknown, headers: Record<string, string> = {}) =>
      fetch(u, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) });
    try {
      const before = Date.now();
      const r = await post({ notify: true });
      expect(r.status).toBe(200);
      const file = JSON.parse(readFileSync(join(base3, "viewer.json"), "utf8"));
      expect(file).toMatchObject({ notify: true, base: `http://localhost:${srv.port}` });
      expect(new Date(file.at).getTime()).toBeGreaterThanOrEqual(before - 1000);
      // the engine side reads exactly this file
      expect(viewerDelivers(readPresence(base3), new Date())).toBe(true);
      // only the literal `true` means "this viewer announces asks itself"
      await post({ notify: "yes" });
      expect(viewerDelivers(readPresence(base3), new Date())).toBe(false);
      await post({});
      expect(readPresence(base3)!.notify).toBe(false);
      // guardRequest applies: a foreign Origin may not claim a viewer is open
      const foreign = await post({ notify: true }, { origin: "http://evil.example" });
      expect(foreign.status).toBe(403);
      expect(readPresence(base3)!.notify).toBe(false);
    } finally {
      srv.stop(true);
    }
  });

  // HOW-147: a Mac app inherits no shell environment and cannot see HOWDAH_PORT, so the server
  // says where it is. Port 0 proves the record is the address BOUND, not the one asked for.
  test("HOW-147: a started server records its bound address and its pid in server.json", () => {
    const home = mkdtempSync(join(tmpdir(), "howdah-server-record-"));
    mkdirSync(join(home, "runs"), { recursive: true });
    const before = Date.now();
    const srv = createHowdahServer({ runsDir: join(home, "runs"), attentionDir: join(home, "attention"), port: 0 });
    try {
      expect(srv.port).not.toBe(0);
      expect(existsSync(join(home, "server.json"))).toBe(true);
      const file = JSON.parse(readFileSync(join(home, "server.json"), "utf8"));
      expect(file.base).toBe(`http://127.0.0.1:${srv.port}`);
      expect(file.pid).toBe(process.pid);
      const started = new Date(file.started_at).getTime();
      expect(started).toBeGreaterThanOrEqual(before - 1000);
      expect(started).toBeLessThanOrEqual(Date.now() + 1000);
      // written whole: no half-written temp file is left beside it
      expect(readdirSync(home).filter((f) => f.startsWith("server.json") && f !== "server.json")).toEqual([]);
    } finally {
      srv.stop(true);
    }
  });

  test("the TypeSafe key is write-only: never served back, a blank save keeps it, null clears it, env wins", async () => {
    process.env.HOWDAH_HOME = base2;
    delete process.env.TYPESAFE_API_KEY;
    const get = async () => (await (await fetch(url2("/api/settings"))).json()) as any;
    const put = (body: unknown) =>
      fetch(url2("/api/settings"), { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });

    expect((await get()).typesafeApiKeyState).toBe("unset");

    await put({ typesafeApiKey: "  sk-not-a-real-key  " });
    const saved = await get();
    expect(saved.typesafeApiKeyState).toBe("saved");
    expect(saved.typesafeApiKey).toBeUndefined(); // the value never reaches the bundle
    expect(JSON.parse(readFileSync(join(base2, "config.json"), "utf8")).typesafeApiKey).toBe("sk-not-a-real-key"); // trimmed

    // Saving any other field must not wipe the key — the form PUTs the whole object.
    await put({ chime: true });
    expect((await get()).typesafeApiKeyState).toBe("saved");
    await put({ typesafeApiKey: "" });
    expect((await get()).typesafeApiKeyState).toBe("saved");
    await put({ typesafeApiKey: "   " });
    expect((await get()).typesafeApiKeyState).toBe("saved");

    // The environment beats the saved key, and says so.
    process.env.TYPESAFE_API_KEY = "sk-not-a-real-env-key";
    expect((await get()).typesafeApiKeyState).toBe("env");
    expect(resolveTypesafeApiKey(loadConfig(base2))).toBe("sk-not-a-real-env-key");
    delete process.env.TYPESAFE_API_KEY;
    expect(resolveTypesafeApiKey(loadConfig(base2))).toBe("sk-not-a-real-key");

    // null is the explicit clear.
    await put({ typesafeApiKey: null });
    expect((await get()).typesafeApiKeyState).toBe("unset");
    expect(resolveTypesafeApiKey(loadConfig(base2))).toBeUndefined();
  });

  test("open-ide: 404 no folder, 410 cleaned worktree, 409 unconfigured; detail carries the button facts", async () => {
    process.env.HOWDAH_HOME = base2;
    // run with a real folder
    const folder = mkdtempSync(join(tmpdir(), "howdah-t19-folder-"));
    const log = new EventLog(join(runsDir2, "with-folder", "run.jsonl"));
    log.append({ type: "run-started", graph: "write-doc", inputs: {}, pinned_prompts: {}, cwd: folder, folder_kind: "plain" });
    // run whose folder is gone
    const gone = new EventLog(join(runsDir2, "gone-folder", "run.jsonl"));
    gone.append({ type: "run-started", graph: "write-doc", inputs: {}, pinned_prompts: {}, cwd: join(folder, "deleted"), folder_kind: "repo" });
    // run with no folder at all
    const plain = new EventLog(join(runsDir2, "no-folder", "run.jsonl"));
    plain.append({ type: "run-started", graph: "research", inputs: {}, pinned_prompts: {} });

    const detail = (await (await fetch(url2("/api/runs/with-folder"))).json()) as any;
    expect(detail).toMatchObject({ cwd_exists: true, editor_configured: true });
    expect(detail.persistence).toMatchObject({
      home: base2,
      run_dir: join(runsDir2, "with-folder"),
      log_path: join(runsDir2, "with-folder", "run.jsonl"),
      runner_alive: false,
    });

    expect((await fetch(url2("/api/runs/no-folder/open-ide"), { method: "POST" })).status).toBe(404);
    expect((await fetch(url2("/api/runs/gone-folder/open-ide"), { method: "POST" })).status).toBe(410);

    // unconfigure the editor → 409 routes the user to Settings
    await fetch(url2("/api/settings"), { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ editorCommand: "" }) });
    expect((await fetch(url2("/api/runs/with-folder/open-ide"), { method: "POST" })).status).toBe(409);
    server2.stop(true);
  });
});

describe("graph shape API (T20)", () => {
  test("GET /api/graphs/:name serializes nodes + edge labels for the DAG", async () => {
    const base3 = mkdtempSync(join(tmpdir(), "howdah-t20-"));
    mkdirSync(join(base3, "runs"), { recursive: true });
    const s3 = createHowdahServer({ runsDir: join(base3, "runs"), attentionDir: join(base3, "attention"), port: 0 });
    const shape = (await (await fetch(`http://localhost:${s3.port}/api/graphs/write-doc`)).json()) as any;
    expect(shape.entry).toBe("doc.outline");
    expect(shape.nodes.find((n: any) => n.id === "doc.draft")).toMatchObject({ kind: "agent", prompt: "doc.draft" });
    expect(shape.edges.some((e: any) => e.label === "review_verdict == 'reject'")).toBe(true);
    expect((await fetch(`http://localhost:${s3.port}/api/graphs/nope`)).status).toBe(404);
    s3.stop(true);
  });
});

describe("failure visibility + reply-resumes (blog-post regression)", () => {
  test("a failed node's park reason survives ask resolution as summary.failure", () => {
    const dir = mkdtempSync(join(tmpdir(), "howdah-fail-"));
    const log = new EventLog(join(dir, "r", "run.jsonl"));
    log.append({ type: "run-started", graph: "write-doc", inputs: { goal: "g" }, pinned_prompts: {} });
    log.append({ type: "node-started", node: "doc.review", visit: 1, attempt_id: "doc.review#1" });
    log.append({ type: "node-finished", node: "doc.review", visit: 1, status: "failed", writes: {} });
    log.append({ type: "attention-raised", node: "doc.review", visit: 1, reason: "executor threw: reviewer needs your call" });

    let s = deriveSummary("r", log.read());
    expect(s.status).toBe("needs-input");
    expect(s.failure).toMatchObject({ node: "doc.review", reason: "executor threw: reviewer needs your call" });

    // the ask gets answered — the WHY must remain visible on the failed run
    log.append({ type: "attention-resolved", node: "doc.review", visit: 1, reply: "yes" });
    s = deriveSummary("r", log.read());
    expect(s.status).toBe("failed-recoverable");
    expect(s.failure).toMatchObject({ node: "doc.review", visit: 1, reason: "executor threw: reviewer needs your call" });

    // a successful re-attempt clears the failure state
    log.append({ type: "node-started", node: "doc.review", visit: 2, attempt_id: "doc.review#2" });
    log.append({ type: "node-finished", node: "doc.review", visit: 2, status: "succeeded", writes: {} });
    expect(deriveSummary("r", log.read()).status).toBe("running");
  });

  test("web reply spawns a resume when the runner is dead", async () => {
    const base = mkdtempSync(join(tmpdir(), "howdah-replyres-"));
    const runsDir = join(base, "runs");
    mkdirSync(runsDir, { recursive: true });
    process.env.HOWDAH_HOME = base;
    process.env.HOWDAH_STUB = "1";
    const server = createHowdahServer({ runsDir, attentionDir: join(base, "attention"), port: 0 });
    try {
      // seed a parked run with pinned prompts so resume can rebuild it
      const { Engine } = await import("../engine/run");
      const { writeDoc } = await import("../graphs/write-doc");
      const engine = new Engine(writeDoc, {
        dir: join(runsDir, "parked"),
        executors: { agent: async ({ nodeId }) => {
          if (nodeId === "doc.review") throw new Error("needs your call");
          return { status: "succeeded", writes: nodeId === "doc.outline" ? { doc_outline: "o" } : { doc_summary: "s" } };
        } },
      });
      const parked = await engine.start({ goal: "g", work: "w" });
      expect(parked.state).toBe("parked");

      await fetch(`http://localhost:${server.port}/api/runs/parked/reply`, {
        method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ text: "yes go" }),
      });
      // the detached stub resume re-attempts doc.review, which parks on the stub registry
      let resumed = false;
      for (let i = 0; i < 60 && !resumed; i++) {
        await Bun.sleep(100);
        const events = readLog(join(runsDir, "parked", "run.jsonl"));
        resumed = events.some((e: any) => e.type === "node-started" && e.node === "doc.review" && e.visit === 2);
      }
      expect(resumed).toBe(true); // the reply MOVED the run
    } finally {
      server.stop(true);
      delete process.env.HOWDAH_STUB;
    }
  }, 15000);
});

describe("workspace registration (repo-picker gap)", () => {
  test("POST detects git repos vs plain folders, validates, and DELETE removes", async () => {
    const base = mkdtempSync(join(tmpdir(), "howdah-ws-"));
    mkdirSync(join(base, "runs"), { recursive: true });
    process.env.HOWDAH_HOME = base;
    const server = createHowdahServer({ runsDir: join(base, "runs"), attentionDir: join(base, "attention"), port: 0 });
    const url = (p: string) => `http://localhost:${server.port}${p}`;
    const post = (body: unknown) => fetch(url("/api/workspaces"), { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    try {
      // a real git repo → kind repo with detected default branch
      const repoDir = mkdtempSync(join(tmpdir(), "howdah-ws-repo-"));
      const { execSync } = await import("node:child_process");
      execSync("git init -q -b main && git config user.email t@t && git config user.name t", { cwd: repoDir });
      const r1 = await post({ name: "my-api", path: repoDir });
      expect(r1.status).toBe(201);
      expect(await r1.json()).toMatchObject({ kind: "repo", defaultBranch: "main", tracker: "none" });
      // HOW-143: a new repo workspace has no issue tracker unless the request names one of the three
      expect(loadConfig(base).repos["my-api"]?.tracker).toBe("none");
      const gh = await post({ name: "my-web", path: repoDir, tracker: "github" });
      expect(await gh.json()).toMatchObject({ kind: "repo", tracker: "github" });
      expect(loadConfig(base).repos["my-web"]?.tracker).toBe("github");
      const bad = await post({ name: "my-jira", path: repoDir, tracker: "jira" });
      expect(bad.status).toBe(400);
      expect(((await bad.json()) as { error: string }).error).toBe("tracker must be one of linear, github, none");
      expect((await fetch(url("/api/workspaces"), { method: "DELETE", headers: { "content-type": "application/json" }, body: JSON.stringify({ name: "my-web" }) })).status).toBe(200);

      // a plain folder → kind plain
      const folder = mkdtempSync(join(tmpdir(), "howdah-ws-plain-"));
      expect((await (await post({ name: "notes", path: folder })).json())).toMatchObject({ kind: "plain" });

      // validation: missing path, bad name, duplicate
      expect((await post({ name: "ghost", path: join(base, "nope") })).status).toBe(400);
      expect((await post({ name: "bad name!", path: folder })).status).toBe(400);
      expect((await post({ name: "my-api", path: repoDir })).status).toBe(409);

      // list reflects both; the form's repo-required picker now has an option
      const ws = (await (await fetch(url("/api/workspaces"))).json()) as any;
      expect(ws.repos.map((w: any) => w.name)).toEqual(["my-api"]);
      expect(ws.folders.map((w: any) => w.name)).toEqual(["notes"]);

      // delete
      expect((await fetch(url("/api/workspaces"), { method: "DELETE", headers: { "content-type": "application/json" }, body: JSON.stringify({ name: "notes" }) })).status).toBe(200);
      const after = (await (await fetch(url("/api/workspaces"))).json()) as any;
      expect(after.folders).toEqual([]);
    } finally {
      server.stop(true);
    }
  });
});

describe("graph tuning API", () => {
  test("PUT round-trips, rejects unknown nodes, prunes empties, and effective values shift", async () => {
    const base = mkdtempSync(join(tmpdir(), "howdah-tuneapi-"));
    mkdirSync(join(base, "runs"), { recursive: true });
    process.env.HOWDAH_HOME = base;
    const server = createHowdahServer({ runsDir: join(base, "runs"), attentionDir: join(base, "attention"), port: 0 });
    const url = (p: string) => `http://localhost:${server.port}${p}`;
    try {
      const put = (body: unknown) => fetch(url("/api/graphs/write-doc/tuning"), { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });

      // unknown node refused — a typo must not silently no-op
      expect((await put({ nodes: { "doc.ghost": { model: "x" } } })).status).toBe(400);

      // HOW-17: and an unknown HARNESS, at either level. core/ degrades one to the configured
      // default rather than throwing, so a typo saved here would be invisible forever
      expect((await put({ nodes: { "doc.draft": { harness: "cursor-agent" } } })).status).toBe(400);
      const bad = await put({ defaults: { harness: "Cursor" } });
      expect(bad.status).toBe(400);
      expect(((await bad.json()) as any).error).toContain("cursor");
      expect((await put({ defaults: { harness: "cursor" } })).status).toBe(200);

      // tune one node + graph defaults
      expect((await put({ defaults: { effort: "low" }, nodes: { "doc.draft": { model: "claude-opus-5", effort: "" } } })).status).toBe(200);
      const shape = (await (await fetch(url("/api/graphs/write-doc"))).json()) as any;
      const draft = shape.nodes.find((n: any) => n.id === "doc.draft");
      expect(draft.node_tuning).toEqual({ model: "claude-opus-5" }); // empty effort pruned
      expect(draft.effective).toMatchObject({ model: "claude-opus-5", effort: "low" });
      const review = shape.nodes.find((n: any) => n.id === "doc.review");
      expect(review.effective).toMatchObject({ effort: "low" }); // graph tuning reaches untouched nodes
      expect(review.node_tuning).toBeUndefined();

      // clearing everything removes the overlay entirely
      expect((await put({})).status).toBe(200);
      const after = (await (await fetch(url("/api/graphs/write-doc"))).json()) as any;
      expect(after.tuning).toEqual({});
    } finally {
      server.stop(true);
    }
  });
});

// ---- prompt library + proposal review (T21) ---------------------------------------

/** a repo-shaped root so these tests never touch the real prompts/ or feedback/ */
function fixtureRepo(): string {
  const root = mkdtempSync(join(tmpdir(), "howdah-t21-repo-"));
  mkdirSync(join(root, "prompts"), { recursive: true });
  mkdirSync(join(root, "feedback"), { recursive: true });
  mkdirSync(join(root, "reviser", "proposals"), { recursive: true });
  // doc.outline is consumed by the real write-doc graph, which declares reads goal + work —
  // that is what makes the OV-3 undeclared-read guard testable through the API
  writeFileSync(
    join(root, "prompts", "doc.outline.md"),
    `---\nid: doc.outline\nversion: 1\ntags: [doc]\n---\nOutline {{ context.goal }} for {{ context.work }}.\n`,
  );
  return root;
}

// HOW-99: a real A/B with B no worse than A, so the accept tests below still test the store's
// guards (stale base, OV-3) rather than the eval gate; `extra` replaces it for the gate tests
const PASSING_GATE = `eval_gate: {"dry_run":false,"a":{"pass":1,"judged":2},"b":{"pass":2,"judged":2}}\n`;
function seedProposalFile(root: string, opts: { id: string; base: number; body: string; status?: string; extra?: string }) {
  const file = `${opts.id}.v${opts.base + 1}.proposal.md`;
  writeFileSync(
    join(root, "reviser", "proposals", file),
    `---\nid: ${opts.id}\nbase_version: ${opts.base}\nproposed_version: ${opts.base + 1}\nstatus: ${opts.status ?? "pending"}\ncreated: 2026-09-15T00:00:00Z\n${opts.extra ?? PASSING_GATE}---\n${opts.body}`,
  );
  return file;
}

describe("prompt library API (T21)", () => {
  test("list + detail expose consumers, feedback and outcomes; unknown ids 404", async () => {
    const root = fixtureRepo();
    const base = mkdtempSync(join(tmpdir(), "howdah-t21-"));
    const runsDir = join(base, "runs");
    mkdirSync(runsDir, { recursive: true });
    process.env.HOWDAH_HOME = base;
    // a run that rendered doc.outline and finished — the outcome join has something to find
    const log = new EventLog(join(runsDir, "r-doc", "run.jsonl"), fixedClock());
    log.append({ type: "run-started", graph: "write-doc", inputs: { goal: "g" }, pinned_prompts: { "doc.outline": 1 } });
    log.append({ type: "prompt-rendered", node: "doc.outline", visit: 1, prompt: "doc.outline", prompt_version: 1, rendered_hash: "abc123", context_read: { goal: "g", work: "w" } });
    log.append({ type: "prompt-outcome", rendered_hash: "abc123", node: "doc.outline", visit: 1, terminal_outcome: "success" });
    log.append({ type: "run-finished", outcome: "success" });

    const server = createHowdahServer({ runsDir, attentionDir: join(base, "attention"), port: 0, repoRoot: root });
    const url = (p: string) => `http://localhost:${server.port}${p}`;
    try {
      const list = (await (await fetch(url("/api/prompts"))).json()) as any[];
      expect(list).toHaveLength(1);
      expect(list[0]).toMatchObject({ id: "doc.outline", version: 1, tags: ["doc"] });
      expect(list[0].consumers).toEqual([{ graph: "write-doc", node: "doc.outline" }]);
      expect(list[0].outcomes).toMatchObject({ renders: 1, success: 1, pending: 0 });

      const detail = (await (await fetch(url("/api/prompts/doc.outline"))).json()) as any;
      expect(detail.body).toContain("{{ context.goal }}");
      expect(detail.outcome_rows[0]).toMatchObject({ run: "r-doc", node: "doc.outline", terminal_outcome: "success" });

      expect((await fetch(url("/api/prompts/nope"))).status).toBe(404);
      // a traversal attempt is an unknown id, not a file read
      expect((await fetch(url("/api/prompts/..%2F..%2Fetc%2Fpasswd"))).status).toBe(404);
    } finally {
      server.stop(true);
    }
  });

  test("feedback POST lands in feedback/<id>.jsonl and shows up in detail; junk is refused", async () => {
    const root = fixtureRepo();
    const base = mkdtempSync(join(tmpdir(), "howdah-t21-"));
    const runsDir = join(base, "runs");
    mkdirSync(runsDir, { recursive: true });
    process.env.HOWDAH_HOME = base;
    const server = createHowdahServer({ runsDir, attentionDir: join(base, "attention"), port: 0, repoRoot: root });
    const url = (p: string) => `http://localhost:${server.port}${p}`;
    const post = (body: unknown) =>
      fetch(url("/api/prompts/doc.outline/feedback"), { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    try {
      const good = { run: "r-doc", node: "doc.outline", visit: 1, note: "outlines are too long", verdict: "reject", rendered_hash: "abc123" };
      const res = await post(good);
      expect(res.status).toBe(201);
      expect(((await res.json()) as any).entry).toMatchObject({ run: "r-doc", verdict: "reject", note: "outlines are too long" });

      const written = readFileSync(join(root, "feedback", "doc.outline.jsonl"), "utf8").trim().split("\n");
      expect(written).toHaveLength(1);
      expect(JSON.parse(written[0]!)).toMatchObject({ node: "doc.outline", visit: 1, rendered_hash: "abc123" });

      const detail = (await (await fetch(url("/api/prompts/doc.outline"))).json()) as any;
      expect(detail.feedback).toMatchObject({ count: 1, rejects: 1 });
      expect(detail.feedback_entries[0].note).toBe("outlines are too long");

      // the reviser's inputs are validated at the door
      expect((await post({ ...good, note: "" })).status).toBe(400);
      expect((await post({ ...good, verdict: "sideways" })).status).toBe(400);
      expect((await post({ ...good, rendered_hash: "" })).status).toBe(400);
      expect(readFileSync(join(root, "feedback", "doc.outline.jsonl"), "utf8").trim().split("\n")).toHaveLength(1);
    } finally {
      server.stop(true);
    }
  });

  test("HOW-100: by-version counts clean runs only; feedback is filed with the version it judged", async () => {
    const root = fixtureRepo();
    const base = mkdtempSync(join(tmpdir(), "howdah-t21-"));
    const runsDir = join(base, "runs");
    mkdirSync(runsDir, { recursive: true });
    process.env.HOWDAH_HOME = base;
    const run = (id: string, interventions: string[] | null) => {
      const log = new EventLog(join(runsDir, id, "run.jsonl"), fixedClock());
      log.append({ type: "run-started", graph: "write-doc", inputs: {}, pinned_prompts: { "doc.outline": 1 } });
      log.append({ type: "prompt-rendered", node: "doc.outline", visit: 1, prompt: "doc.outline", prompt_version: 1, rendered_hash: `h-${id}`, context_read: {} });
      log.append({ type: "prompt-outcome", rendered_hash: `h-${id}`, node: "doc.outline", visit: 1, terminal_outcome: "success", ...(interventions ? { interventions: interventions as never } : {}) });
    };
    run("clean", []);
    run("rescued", ["jumped"]);
    run("old", null);
    const server = createHowdahServer({ runsDir, attentionDir: join(base, "attention"), port: 0, repoRoot: root });
    const url = (p: string) => `http://localhost:${server.port}${p}`;
    try {
      const bv = (await (await fetch(url("/api/prompts/doc.outline/by-version"))).json()) as any;
      expect(bv.id).toBe("doc.outline");
      expect(bv.versions).toHaveLength(1);
      expect(bv.versions[0]).toMatchObject({ version: 1, runs: 3, clean_runs: 1, unknown: 1, intervened: 1, success: { k: 1, n: 1 } });
      expect(bv.versions[0].intervened_by.jumped).toBe(1);
      expect((await fetch(url("/api/prompts/nope/by-version"))).status).toBe(404);

      const res = await fetch(url("/api/prompts/doc.outline/feedback"), {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ run: "clean", node: "doc.outline", visit: 1, note: "too long", verdict: "reject", rendered_hash: "h-clean" }),
      });
      expect(res.status).toBe(201);
      expect(((await res.json()) as any).entry.version_key).toBe("doc.outline v1");
    } finally {
      server.stop(true);
    }
  });

  test("render endpoint rebuilds a turn's prompt and proves it by re-hashing", async () => {
    const root = fixtureRepo();
    const base = mkdtempSync(join(tmpdir(), "howdah-t21-"));
    const runsDir = join(base, "runs");
    mkdirSync(join(runsDir, "r-render", "prompts"), { recursive: true });
    process.env.HOWDAH_HOME = base;
    // pin the prompt into the run dir exactly as the engine does, and hash the same text
    writeFileSync(join(runsDir, "r-render", "prompts", "doc.outline.md"), readFileSync(join(root, "prompts", "doc.outline.md"), "utf8"));
    const text = "Outline ship it for the blog post.\n";
    const hash = renderedHash(text);
    const log = new EventLog(join(runsDir, "r-render", "run.jsonl"), fixedClock());
    log.append({ type: "run-started", graph: "write-doc", inputs: {}, pinned_prompts: { "doc.outline": 1 } });
    log.append({ type: "prompt-rendered", node: "doc.outline", visit: 1, prompt: "doc.outline", prompt_version: 1, rendered_hash: hash, context_read: { goal: "ship it", work: "the blog post" } });

    const server = createHowdahServer({ runsDir, attentionDir: join(base, "attention"), port: 0, repoRoot: root });
    const url = (p: string) => `http://localhost:${server.port}${p}`;
    try {
      const r = (await (await fetch(url(`/api/runs/r-render/render/${hash}`))).json()) as any;
      expect(r).toMatchObject({ verified: true, text, prompt: "doc.outline", prompt_version: 1, node: "doc.outline", visit: 1 });
      expect((await fetch(url("/api/runs/r-render/render/ffffffffffffffff"))).status).toBe(404);
    } finally {
      server.stop(true);
    }
  });
});

describe("proposal review API (T21)", () => {
  function serve(root: string) {
    const base = mkdtempSync(join(tmpdir(), "howdah-t21-"));
    const runsDir = join(base, "runs");
    mkdirSync(runsDir, { recursive: true });
    process.env.HOWDAH_HOME = base;
    const server = createHowdahServer({ runsDir, attentionDir: join(base, "attention"), port: 0, repoRoot: root });
    return { server, url: (p: string) => `http://localhost:${server.port}${p}` };
  }

  test("accept bumps the prompt to v+1 and marks the proposal accepted", async () => {
    const root = fixtureRepo();
    const file = seedProposalFile(root, { id: "doc.outline", base: 1, body: "Outline {{ context.goal }} for {{ context.work }}, tightly.\n" });
    const { server, url } = serve(root);
    try {
      const res = await fetch(url(`/api/proposals/${file}/accept`), { method: "POST" });
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ ok: true, version: 2 });

      const prompt = readFileSync(join(root, "prompts", "doc.outline.md"), "utf8");
      expect(prompt).toContain("version: 2");
      expect(prompt).toContain("tightly.");
      expect(prompt).toContain("provenance:");

      const list = (await (await fetch(url("/api/proposals"))).json()) as any[];
      expect(list[0]).toMatchObject({ id: "doc.outline", status: "accepted", current_version: 2 });
      // accepting twice is refused — the lifecycle is one-way
      expect((await fetch(url(`/api/proposals/${file}/accept`), { method: "POST" })).status).toBe(409);
    } finally {
      server.stop(true);
    }
  });

  test("HOW-99: a DRY RUN-stamped proposal is held by the eval until accepted over it with a reason", async () => {
    const root = fixtureRepo();
    const file = seedProposalFile(root, {
      id: "doc.outline",
      base: 1,
      body: "Outline {{ context.goal }} for {{ context.work }}, tightly.\n",
      extra: `eval_score: DRY RUN (HOWDAH_STUB, no agent ran) — A 0/0 vs B 0/0 passed\neval_gate: {"dry_run":true,"a":{"pass":0,"judged":0},"b":{"pass":0,"judged":0}}\n`,
    });
    const { server, url } = serve(root);
    const accept = (body?: unknown) =>
      fetch(url(`/api/proposals/${file}/accept`), { method: "POST", ...(body === undefined ? {} : { headers: { "content-type": "application/json" }, body: JSON.stringify(body) }) });
    try {
      const listed = ((await (await fetch(url("/api/proposals"))).json()) as any[])[0];
      expect(listed.eval).toMatchObject({ gate_problem: expect.stringMatching(/DRY RUN/), override_reason: null });

      const held = await accept();
      expect(held.status).toBe(409);
      expect(await held.json()).toMatchObject({ code: "eval-gate", error: expect.stringMatching(/held by the eval[\s\S]*DRY RUN/) });
      expect(readFileSync(join(root, "prompts", "doc.outline.md"), "utf8")).toContain("version: 1");

      for (const bad of [{ override_eval: "" }, { override_eval: "   " }, { override_eval: 3 }]) {
        const res = await accept(bad);
        expect(res.status).toBe(400);
        expect(((await res.json()) as any).error).toMatch(/needs a reason/);
      }
      expect(readFileSync(join(root, "prompts", "doc.outline.md"), "utf8")).toContain("version: 1");

      const ok = await accept({ override_eval: "read the diff; the A/B case does not cover this prompt" });
      expect(ok.status).toBe(200);
      expect(await ok.json()).toEqual({ ok: true, version: 2 });
      const after = ((await (await fetch(url("/api/proposals"))).json()) as any[])[0];
      expect(after).toMatchObject({ status: "accepted" });
      expect(after.eval).toMatchObject({ gate_problem: null, override_reason: "read the diff; the A/B case does not cover this prompt" });
      expect(readFileSync(join(root, "prompts", "doc.outline.md"), "utf8")).toContain("eval overridden: read the diff");
    } finally {
      server.stop(true);
    }
  });

  test("a stale base is refused with the re-draft reason (D7)", async () => {
    const root = fixtureRepo();
    const file = seedProposalFile(root, { id: "doc.outline", base: 0, body: "Outline {{ context.goal }}.\n" }); // prompt is v1
    const { server, url } = serve(root);
    try {
      const list = (await (await fetch(url("/api/proposals"))).json()) as any[];
      expect(list[0]).toMatchObject({ stale: true, base_version: 0, current_version: 1 });

      const res = await fetch(url(`/api/proposals/${file}/accept`), { method: "POST" });
      expect(res.status).toBe(409);
      expect(((await res.json()) as any).error).toMatch(/stale base/);
      expect(readFileSync(join(root, "prompts", "doc.outline.md"), "utf8")).toContain("version: 1"); // untouched
    } finally {
      server.stop(true);
    }
  });

  test("a revision introducing an undeclared read is refused (OV-3)", async () => {
    const root = fixtureRepo();
    const file = seedProposalFile(root, { id: "doc.outline", base: 1, body: "Outline {{ context.goal }} using {{ context.secret_plan }}.\n" });
    const { server, url } = serve(root);
    try {
      const res = await fetch(url(`/api/proposals/${file}/accept`), { method: "POST" });
      expect(res.status).toBe(409);
      expect(((await res.json()) as any).error).toMatch(/undeclared reads[\s\S]*secret_plan/);
      expect(readFileSync(join(root, "prompts", "doc.outline.md"), "utf8")).toContain("version: 1");
    } finally {
      server.stop(true);
    }
  });

  test("reject requires a reason and records it as reviser input", async () => {
    const root = fixtureRepo();
    const file = seedProposalFile(root, { id: "doc.outline", base: 1, body: "whatever\n" });
    const { server, url } = serve(root);
    const post = (body?: unknown) =>
      fetch(url(`/api/proposals/${file}/reject`), { method: "POST", headers: { "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
    try {
      expect((await post({ reason: "   " })).status).toBe(400);
      expect((await post()).status).toBe(400); // no body at all
      expect((await post({ reason: "drops the audience line" })).status).toBe(200);
      const list = (await (await fetch(url("/api/proposals"))).json()) as any[];
      expect(list[0]).toMatchObject({ status: "rejected", rejection_reason: "drops the audience line" });
      expect(readFileSync(join(root, "prompts", "doc.outline.md"), "utf8")).toContain("version: 1"); // rejection changes nothing
    } finally {
      server.stop(true);
    }
  });

  test("redraft is accepted for a known proposal and 404s for anything else", async () => {
    const root = fixtureRepo();
    const file = seedProposalFile(root, { id: "doc.outline", base: 0, body: "stale one\n" });
    writeFileSync(join(root, "feedback", "doc.outline.jsonl"), JSON.stringify({ text: "missing the risks" }) + "\n"); // something to re-draft from
    const { server, url } = serve(root);
    process.env.HOWDAH_STUB = "1"; // never spawn the real reviser (it spends tokens) in tests
    try {
      const res = await fetch(url(`/api/proposals/${file}/redraft`), { method: "POST" });
      expect(res.status).toBe(202);
      expect(await res.json()).toMatchObject({ drafting: "doc.outline", stubbed: true });

      expect((await fetch(url("/api/proposals/ghost.v2.proposal.md/redraft"), { method: "POST" })).status).toBe(404);
      // path traversal and non-proposal names are refused before any file is touched
      expect((await fetch(url("/api/proposals/..%2F..%2Fprompts%2Fdoc.outline.md/accept"), { method: "POST" })).status).toBe(404);
      expect((await fetch(url("/api/proposals/notes.md/accept"), { method: "POST" })).status).toBe(404);
    } finally {
      delete process.env.HOWDAH_STUB;
      server.stop(true);
    }
  });
});

// ---- steps axis (story 3) ---------------------------------------------------------

describe("deriveTimeline axis", () => {
  test("rows carry an offset and a shared span", () => {
    const dir = mkdtempSync(join(tmpdir(), "howdah-axis-"));
    const log = new EventLog(join(dir, "r", "run.jsonl"), fixedClock());
    log.append({ type: "node-started", node: "a", visit: 1, attempt_id: "a#1" });   // t+1s
    log.append({ type: "node-finished", node: "a", visit: 1, status: "succeeded", writes: {} }); // t+2s
    log.append({ type: "node-started", node: "b", visit: 1, attempt_id: "b#1" });   // t+3s
    log.append({ type: "node-finished", node: "b", visit: 1, status: "succeeded", writes: {} }); // t+4s
    const rows = deriveTimeline(log.read());
    expect(rows.map((r) => r.offset_ms)).toEqual([0, 2000]);
    expect(rows.every((r) => r.run_span_ms === 3000)).toBe(true);
  });

  test("a running step stretches the span to the last event, and never divides by zero", () => {
    const dir = mkdtempSync(join(tmpdir(), "howdah-axis-"));
    const log = new EventLog(join(dir, "r", "run.jsonl"), fixedClock());
    log.append({ type: "node-started", node: "a", visit: 1, attempt_id: "a#1" });
    log.append({ type: "chunk", node: "a", visit: 1, turn: 1, index: 0, kind: "text", content: "…" });
    const rows = deriveTimeline(log.read());
    expect(rows[0]!.duration_ms).toBeNull();
    expect(rows[0]!.run_span_ms).toBeGreaterThan(0);
  });

  test("a repeated start for the same visit closes the abandoned attempt", () => {
    const dir = mkdtempSync(join(tmpdir(), "howdah-axis-"));
    const log = new EventLog(join(dir, "r", "run.jsonl"), fixedClock());
    log.append({ type: "node-started", node: "repair", visit: 2, attempt_id: "repair#2" });
    log.append({ type: "chunk", node: "repair", visit: 2, turn: 1, index: 0, kind: "text", content: "stale" });
    log.append({ type: "node-started", node: "repair", visit: 2, attempt_id: "repair#2b" });
    const rows = deriveTimeline(log.read());
    expect(rows).toHaveLength(2);
    expect(rows[0]).toMatchObject({ node: "repair", visit: 2, status: "failed", duration_ms: 2000 });
    expect(rows[1]).toMatchObject({ node: "repair", visit: 2, status: "running", duration_ms: null });
  });

  test("a jump to another node closes the prior unfinished row", () => {
    const dir = mkdtempSync(join(tmpdir(), "howdah-axis-"));
    const log = new EventLog(join(dir, "r", "run.jsonl"), fixedClock());
    log.append({ type: "node-started", node: "fix_ci", visit: 1, attempt_id: "fix_ci#1" });
    log.append({ type: "chunk", node: "fix_ci", visit: 1, turn: 1, index: 0, kind: "text", content: "working" });
    log.append({ type: "node-started", node: "revise_repairs", visit: 2, attempt_id: "revise_repairs#2" });
    const rows = deriveTimeline(log.read());
    expect(rows[0]).toMatchObject({ node: "fix_ci", status: "failed", duration_ms: 2000 });
    expect(rows[1]).toMatchObject({ node: "revise_repairs", status: "running", duration_ms: null });
  });

  test("an empty log has no rows and no axis", () => {
    expect(deriveTimeline([])).toEqual([]);
  });
});

// ---- the waiting split (story 4) --------------------------------------------------

describe("deriveTimeline waiting split", () => {
  test("an ask answered mid-attempt is charged to that step, and sums with its work", () => {
    const dir = mkdtempSync(join(tmpdir(), "howdah-wait-"));
    const log = new EventLog(join(dir, "r", "run.jsonl"), fixedClock());
    log.append({ type: "node-started", node: "a", visit: 1, attempt_id: "a#1" });          // +1s
    log.append({ type: "attention-raised", node: "a", visit: 1, reason: "Bash needs permission" }); // +2s
    log.append({ type: "attention-resolved", node: "a", visit: 1, reply: "yes" });          // +3s
    log.append({ type: "node-finished", node: "a", visit: 1, status: "succeeded", writes: {} }); // +4s
    const row = deriveTimeline(log.read())[0]!;
    expect(row.duration_ms).toBe(3000);
    expect(row.waiting_ms).toBe(1000);
  });

  test("a run parked AFTER a step failed does not charge that wait to the step", () => {
    const dir = mkdtempSync(join(tmpdir(), "howdah-wait-"));
    const log = new EventLog(join(dir, "r", "run.jsonl"), fixedClock());
    log.append({ type: "node-started", node: "a", visit: 1, attempt_id: "a#1" });
    log.append({ type: "node-finished", node: "a", visit: 1, status: "failed", writes: {} });
    log.append({ type: "attention-raised", node: "a", visit: 1, reason: "executor threw" });
    log.append({ type: "attention-resolved", node: "a", visit: 1, reply: "resume" });
    expect(deriveTimeline(log.read())[0]!.waiting_ms).toBe(0);
  });

  test("an unanswered ask keeps counting to now", () => {
    const dir = mkdtempSync(join(tmpdir(), "howdah-wait-"));
    const log = new EventLog(join(dir, "r", "run.jsonl"), fixedClock());
    log.append({ type: "node-started", node: "a", visit: 1, attempt_id: "a#1" });
    log.append({ type: "attention-raised", node: "a", visit: 1, reason: "needs you" });
    log.append({ type: "chunk", node: "a", visit: 1, turn: 1, index: 0, kind: "text", content: "…" });
    const row = deriveTimeline(log.read())[0]!;
    expect(row.waiting_ms).toBeGreaterThan(0);
    expect(row.finished_at).toBeNull();
  });

  test("a step that never asked has no waiting time", () => {
    const dir = mkdtempSync(join(tmpdir(), "howdah-wait-"));
    const log = new EventLog(join(dir, "r", "run.jsonl"), fixedClock());
    log.append({ type: "node-started", node: "a", visit: 1, attempt_id: "a#1" });
    log.append({ type: "node-finished", node: "a", visit: 1, status: "succeeded", writes: {} });
    expect(deriveTimeline(log.read())[0]!.waiting_ms).toBe(0);
  });
});

// ---- log rows (story 7) -----------------------------------------------------------

describe("deriveLogRows", () => {
  test("summarises one row per event and nests tool detail", () => {
    const dir = mkdtempSync(join(tmpdir(), "howdah-logrows-"));
    const rows = deriveLogRows(seedParkedRun(dir, "r-logs").read());
    expect(rows).toHaveLength(9);
    const byType = Object.fromEntries(rows.map((r) => [r.type, r]));
    expect(byType["run-started"]!.kind).toBe("engine");
    expect(byType["prompt-rendered"]!.summary).toContain("doc.draft v1");
    expect(byType["attention-raised"]!.kind).toBe("attention");
    expect(byType["chunk"]!.depth).toBe(1);
    expect(rows.find((r) => r.type === "chunk" && r.kind === "tool")).toBeDefined();
  });

  /**
   * The bug this fold exists for, at the size it actually occurs. A real implement-slice run
   * stored 12,609 `text` chunks averaging 13 characters, so one sentence arrived as six rows
   * — "I'll expl" / "ore the har" / "ness ab" / … — and 2,252 `thinking` chunks carried
   * nothing at all. Same events, same log; the reader stops shredding them.
   */
  test("contiguous streaming deltas fold into one row carrying the reassembled prose", () => {
    const dir = mkdtempSync(join(tmpdir(), "howdah-logfold-"));
    const log = new EventLog(join(dir, "r", "run.jsonl"), fixedClock());
    const say = (i: number, kind: "text" | "thinking", content: string) =>
      log.append({ type: "chunk", node: "slice.propose", visit: 1, turn: 1, index: i, kind, content });
    for (const [i, part] of ["I'll expl", "ore the har", "ness ab", "straction before", " designing the", " slice."].entries())
      say(i, "text", part);

    const rows = deriveLogRows(log.read());
    expect(rows).toHaveLength(1);
    expect(rows[0]!.summary).toContain("I'll explore the harness abstraction before designing the slice.");
    expect(rows[0]!.merged).toBe(6);
    // `raw` is still a REAL stored event, because the Raw pane's whole job is fidelity
    expect(rows[0]!.raw.type).toBe("chunk");
    expect((rows[0]!.raw as { content: string }).content).toBe("I'll expl");
  });

  test("a tool call between two runs of text ends the first run", () => {
    const dir = mkdtempSync(join(tmpdir(), "howdah-logfold2-"));
    const log = new EventLog(join(dir, "r", "run.jsonl"), fixedClock());
    const at = (index: number, kind: "text" | "tool_call", content: string) =>
      log.append({ type: "chunk", node: "n", visit: 1, turn: 1, index, kind, content, ...(kind === "tool_call" ? { tool_name: "Bash" } : {}) });
    at(0, "text", "before ");
    at(1, "text", "the tool");
    at(2, "tool_call", '{"command":"ls"}');
    at(3, "text", "after");

    const rows = deriveLogRows(log.read());
    expect(rows).toHaveLength(3); // text ×2, the tool, text ×1 — order preserved
    expect(rows[0]!.merged).toBe(2);
    expect(rows[0]!.summary).toContain("before the tool");
    expect(rows[1]!.kind).toBe("tool"); // tool events are never folded away
    expect(rows[1]!.merged).toBe(1);
    expect(rows[2]!.summary).toContain("after");
  });

  test("thinking that says nothing still gets a row, with the count that says how much of it there was", () => {
    const dir = mkdtempSync(join(tmpdir(), "howdah-logfold3-"));
    const log = new EventLog(join(dir, "r", "run.jsonl"), fixedClock());
    for (let i = 0; i < 2252; i++)
      log.append({ type: "chunk", node: "n", visit: 1, turn: 1, index: i, kind: "thinking", content: "" });

    const rows = deriveLogRows(log.read());
    // 2,252 blank rows become one that ADMITS to being 2,252 — deleting them would make the
    // log lie by omission, and keeping them one-per-event is what made the tab unreadable
    expect(rows).toHaveLength(1);
    expect(rows[0]!.merged).toBe(2252);
    expect(rows[0]!.summary).toBe("thinking ×2252");
  });

  test("an exhausted allowance is attention, a healthy one is not", () => {
    const dir = mkdtempSync(join(tmpdir(), "howdah-logrows-"));
    const log = new EventLog(join(dir, "r", "run.jsonl"), fixedClock());
    log.append({ type: "allowance", harness: "claude", state: "ok", remaining: 0.4 });
    log.append({ type: "allowance", harness: "codex", state: "exhausted", resets_at: "18:00" });
    const rows = deriveLogRows(log.read());
    expect(rows[0]!.kind).toBe("engine");
    expect(rows[1]!.kind).toBe("attention");
  });

  test("every event type in the union is handled", () => {
    const dir = mkdtempSync(join(tmpdir(), "howdah-logrows-"));
    const log = new EventLog(join(dir, "r", "run.jsonl"), fixedClock());
    log.append({ type: "run-started", graph: "g", inputs: {}, pinned_prompts: {} });
    log.append({ type: "node-started", node: "a", visit: 1, attempt_id: "a#1" });
    log.append({ type: "prompt-rendered", node: "a", visit: 1, prompt: "discover" as never, prompt_version: 1, rendered_hash: "h", context_read: {} });
    log.append({ type: "chunk", node: "a", visit: 1, turn: 1, index: 0, kind: "tool_call", content: "ls", tool_name: "Bash" });
    log.append({ type: "turn-finalized", node: "a", visit: 1, turn: 1, usage: { input_tokens: 1, output_tokens: 2, cost_usd: 0.1 } });
    log.append({ type: "prompt-outcome", rendered_hash: "h", node: "a", visit: 1, terminal_outcome: "success" });
    log.append({ type: "node-finished", node: "a", visit: 1, status: "succeeded", writes: { k: 1 } });
    log.append({ type: "side-effect-intent", node: "a", visit: 1, attempt_id: "a#1", effect: "create-pr" });
    log.append({ type: "side-effect-done", node: "a", visit: 1, attempt_id: "a#1", effect: "create-pr" });
    log.append({ type: "reconciled", node: "a", git: { repo: true, branch: "b", head: "h", uncommitted: 0, unpushed: 0 }, forge: { kind: "no-pr" }, disagreements: [] });
    log.append({ type: "edge-taken", from: "a", to: "b", label: "ok" });
    log.append({ type: "attention-raised", node: "a", visit: 1, reason: "needs you" });
    log.append({ type: "attention-resolved", node: "a", visit: 1, reply: "go" });
    log.append({ type: "operator-jump", to: "a", message: "focus here" });
    log.append({ type: "run-paused", by: "operator" });
    log.append({ type: "run-resumed", by: "operator" });
    log.append({ type: "allowance", harness: "claude", state: "ok" });
    log.append({ type: "run-finished", outcome: "success" });
    const rows = deriveLogRows(log.read());
    expect(rows).toHaveLength(18);
    expect(rows.every((r) => r.summary.length > 0)).toBe(true);
    expect(new Set(rows.map((r) => r.type)).size).toBe(18);
  });
});

describe("log rows carry the stored event", () => {
  test("the raw form is the event as written, not a re-render", () => {
    const dir = mkdtempSync(join(tmpdir(), "howdah-raw-"));
    const log = new EventLog(join(dir, "r", "run.jsonl"), fixedClock());
    log.append({ type: "attention-raised", node: "a", visit: 1, reason: "needs you", ask: { kind: "can_use_tool" } });
    const stored = log.read()[0]!;
    const row = deriveLogRows(log.read())[0]!;
    expect(row.raw).toEqual(stored);
    expect(JSON.parse(JSON.stringify(row.raw))).toEqual(stored);
  });

  test("run detail exposes the same rows the Logs tab renders", () => {
    const dir = mkdtempSync(join(tmpdir(), "howdah-raw-"));
    const events = seedParkedRun(dir, "r-detail").read();
    expect(deriveDetail("r-detail", events).log_rows).toEqual(deriveLogRows(events));
  });
});

describe("the plan-feature fan-out is visible from both ends (HOW-23)", () => {
  function parent(dir: string): EventLog {
    const log = new EventLog(join(dir, "p", "run.jsonl"), fixedClock());
    log.append({ type: "run-started", graph: "plan-feature", inputs: { goal: "ship things" }, pinned_prompts: {} });
    log.append({ type: "node-started", node: "runs.launch", visit: 1, attempt_id: "runs.launch#1" });
    log.append({ type: "run-spawned", node: "runs.launch", visit: 1, child: "p--api", graph: "implement-ticket", slice_id: "api", ticket: "HOW-31", workspace: "api" });
    log.append({ type: "run-spawned", node: "runs.launch", visit: 1, child: "p--web", graph: "implement-ticket", slice_id: "web", ticket: "HOW-32" });
    return log;
  }

  test("the parent lists its children in launch order, with the slice and ticket each came from", () => {
    const dir = mkdtempSync(join(tmpdir(), "howdah-fanout-"));
    const events = parent(dir).read();
    const detail = deriveDetail("p", events);
    expect(detail.children).toMatchObject([
      { run_id: "p--api", slice_id: "api", ticket: "HOW-31", graph: "implement-ticket", workspace: "api" },
      { run_id: "p--web", slice_id: "web", ticket: "HOW-32", workspace: null },
    ]);
    // `at` is the launch's own timestamp, so the card can order a fan-out without the child's log
    expect(detail.children.map((c) => c.at)).toEqual(events.filter((e) => e.type === "run-spawned").map((e) => e.ts));
  });

  test("a run that launched nothing has no children — no fan-out card for an ordinary run", () => {
    const dir = mkdtempSync(join(tmpdir(), "howdah-fanout-"));
    expect(deriveDetail("r1", seedParkedRun(dir, "r1").read()).children).toEqual([]);
  });

  test("the child names its parent; a run an operator started does not", () => {
    const dir = mkdtempSync(join(tmpdir(), "howdah-fanout-"));
    const child = new EventLog(join(dir, "p--api", "run.jsonl"), fixedClock());
    child.append({ type: "run-started", graph: "implement-ticket", inputs: { goal: "g" }, pinned_prompts: {}, parent: "p" });
    expect(deriveSummary("p--api", child.read()).parent).toBe("p");
    expect(deriveSummary("r1", seedParkedRun(mkdtempSync(join(tmpdir(), "howdah-fanout-")), "r1").read()).parent).toBeNull();
  });

  test("a launch reads as one log row naming the child, the slice and the ticket", () => {
    const dir = mkdtempSync(join(tmpdir(), "howdah-fanout-"));
    const rows = deriveLogRows(parent(dir).read()).filter((r) => r.type === "run-spawned");
    expect(rows).toHaveLength(2);
    expect(rows[0]!.summary).toBe("launched implement-ticket run p--api for slice api (HOW-31) in api");
    expect(rows[0]).toMatchObject({ node: "runs.launch", visit: 1, kind: "engine" });
    expect(rows[1]!.summary).toBe("launched implement-ticket run p--web for slice web (HOW-32)");
  });
});

// ---- context table (stories 9 + 10) -----------------------------------------------

const DECL = {
  goal: { scope: "sticky" as const, writer: ["__inputs__"] },
  implementation_plan: { scope: "sticky" as const, writer: ["plan", "plan_review"] },
  review_verdict: { scope: "cleared" as const, writer: ["local_review"] },
  "worktree.clean": { scope: "per-visit" as const, writer: ["cleanup"] },
};

describe("deriveContextTable", () => {
  function run(dir: string) {
    const log = new EventLog(join(dir, "r", "run.jsonl"), fixedClock());
    log.append({ type: "run-started", graph: "g", inputs: {}, pinned_prompts: {} });
    log.append({ type: "node-started", node: "plan", visit: 1, attempt_id: "plan#1" });
    log.append({ type: "prompt-rendered", node: "plan", visit: 1, prompt: "implementation.plan" as never, prompt_version: 1, rendered_hash: "h1", context_read: { goal: "g" } });
    log.append({ type: "node-finished", node: "plan", visit: 1, status: "succeeded", writes: { implementation_plan: "v1" } });
    return log;
  }

  test("lists declared keys that nothing has written yet", () => {
    const dir = mkdtempSync(join(tmpdir(), "howdah-ctx-"));
    const table = deriveContextTable(run(dir).read(), DECL);
    const clean = table.find((c) => c.key === "worktree.clean")!;
    expect(clean.written).toBe(false);
    expect(clean.value).toBeUndefined();
    expect(clean.declared_writers).toEqual(["cleanup"]);
    expect(clean.scope).toBe("per-visit");
  });

  // HOW-68: the Context tab said "Not written yet" beside `goal` on a run that had read it all along
  test("what was given at launch has its value, is marked an input, and has no step's write", () => {
    const dir = mkdtempSync(join(tmpdir(), "howdah-ctx-"));
    const log = new EventLog(join(dir, "r", "run.jsonl"), fixedClock());
    log.append({ type: "run-started", graph: "g", inputs: { goal: "stop the redirect loop" }, pinned_prompts: {} });
    log.append({ type: "node-started", node: "plan", visit: 1, attempt_id: "plan#1" });
    const table = deriveContextTable(log.read(), DECL);
    const goal = table.find((c) => c.key === "goal")!;
    expect(goal).toMatchObject({ written: true, value: "stop the redirect loop", input: true, writes: [] });
    // a key no one gave and no one wrote is still unwritten, and is not an input
    const plan = table.find((c) => c.key === "implementation_plan")!;
    expect(plan.written).toBe(false);
    expect(plan.input).toBeUndefined();
    // and the digest an agent is given now carries the goal instead of "— not written yet"
    expect(runDigest("r", log.read(), DECL)).toContain("goal (sticky) = stop the redirect loop");
  });

  test("the latest published value wins and the earlier write is marked replaced", () => {
    const dir = mkdtempSync(join(tmpdir(), "howdah-ctx-"));
    const log = run(dir);
    log.append({ type: "node-started", node: "plan_review", visit: 1, attempt_id: "plan_review#1" });
    log.append({ type: "node-finished", node: "plan_review", visit: 1, status: "succeeded", writes: { implementation_plan: "v2" } });
    const plan = deriveContextTable(log.read(), DECL).find((c) => c.key === "implementation_plan")!;
    expect(plan.value).toBe("v2");
    expect(plan.writes.map((w) => [w.node, w.replaced])).toEqual([["plan", false], ["plan_review", true]]);
  });

  test("a failed attempt publishes nothing", () => {
    const dir = mkdtempSync(join(tmpdir(), "howdah-ctx-"));
    const log = new EventLog(join(dir, "r", "run.jsonl"), fixedClock());
    log.append({ type: "node-started", node: "plan", visit: 1, attempt_id: "plan#1" });
    log.append({ type: "node-finished", node: "plan", visit: 1, status: "failed", writes: {} });
    const plan = deriveContextTable(log.read(), DECL).find((c) => c.key === "implementation_plan")!;
    expect(plan.written).toBe(false);
  });

  test("a cleared key is veiled while its writer is mid-attempt", () => {
    const dir = mkdtempSync(join(tmpdir(), "howdah-ctx-"));
    const log = new EventLog(join(dir, "r", "run.jsonl"), fixedClock());
    log.append({ type: "node-started", node: "local_review", visit: 1, attempt_id: "local_review#1" });
    log.append({ type: "node-finished", node: "local_review", visit: 1, status: "succeeded", writes: { review_verdict: "pass" } });
    log.append({ type: "node-started", node: "local_review", visit: 2, attempt_id: "local_review#2" });
    const verdict = deriveContextTable(log.read(), DECL).find((c) => c.key === "review_verdict")!;
    expect(verdict.veiled).toBe(true);
  });

  test("read_by names every prompt that consumed the key, once", () => {
    const dir = mkdtempSync(join(tmpdir(), "howdah-ctx-"));
    const log = run(dir);
    log.append({ type: "prompt-rendered", node: "implement", visit: 1, prompt: "implementation.implement" as never, prompt_version: 1, rendered_hash: "h2", context_read: { goal: "g" } });
    log.append({ type: "prompt-rendered", node: "implement", visit: 2, prompt: "implementation.implement" as never, prompt_version: 1, rendered_hash: "h3", context_read: { goal: "g" } });
    const goal = deriveContextTable(log.read(), DECL).find((c) => c.key === "goal")!;
    expect(goal.read_by).toEqual(["implementation.plan", "implementation.implement"]);
  });

  test("an empty run still lists every declared key", () => {
    expect(deriveContextTable([], DECL).map((c) => c.key).sort()).toEqual(Object.keys(DECL).sort());
  });
});

// ---- run digest (story 11) --------------------------------------------------------

describe("runDigest", () => {
  test("names the status, the wait and the steps", () => {
    const dir = mkdtempSync(join(tmpdir(), "howdah-digest-"));
    const d = runDigest("r1", seedParkedRun(dir, "r1").read());
    expect(d).toContain("RUN r1");
    expect(d).toContain("graph: write-doc");
    expect(d).toContain("WAITING ON A HUMAN");
    expect(d).toContain("doc.draft@1");
    expect(d).toContain("PROMPTS RENDERED");
  });

  test("is bounded: a huge run does not paste the whole log", () => {
    const dir = mkdtempSync(join(tmpdir(), "howdah-digest-"));
    const log = new EventLog(join(dir, "r", "run.jsonl"), fixedClock());
    log.append({ type: "run-started", graph: "g", inputs: {}, pinned_prompts: {} });
    for (let i = 0; i < 400; i++) {
      log.append({ type: "node-started", node: `n${i}`, visit: 1, attempt_id: `n${i}#1` });
      log.append({ type: "chunk", node: `n${i}`, visit: 1, turn: 1, index: 0, kind: "text", content: "x".repeat(2000) });
      log.append({ type: "node-finished", node: `n${i}`, visit: 1, status: "succeeded", writes: {} });
    }
    const d = runDigest("big", log.read());
    expect(d.split("\n").filter((l) => l.startsWith("  n")).length).toBeLessThanOrEqual(120);
    expect(d).toContain("(2000 chars)"); // long values are cut, not carried
    expect(d.length).toBeLessThan(60_000);
  });

  test("carries run events only — no environment, no credentials", () => {
    const dir = mkdtempSync(join(tmpdir(), "howdah-digest-"));
    process.env.HOWDAH_TEST_SECRET = "sk-should-never-appear";
    const d = runDigest("r1", seedParkedRun(dir, "r1").read());
    expect(d).not.toContain("sk-should-never-appear");
    expect(d).not.toContain("HOWDAH_TEST_SECRET");
    delete process.env.HOWDAH_TEST_SECRET;
  });

  test("a run with nothing in it still produces a readable digest", () => {
    expect(runDigest("empty", [])).toContain("RUN empty");
  });
});

describe("ask about a run (story 11)", () => {
  test("stubbed: answers without spawning an agent, and never writes to the run", async () => {
    const root = fixtureRepo();
    const base = mkdtempSync(join(tmpdir(), "howdah-ask-"));
    const runsDir = join(base, "runs");
    mkdirSync(runsDir, { recursive: true });
    process.env.HOWDAH_HOME = base;
    process.env.HOWDAH_STUB = "1";
    const log = seedParkedRun(runsDir, "r-ask");
    const before = readFileSync(join(runsDir, "r-ask", "run.jsonl"), "utf8");
    const server = createHowdahServer({ runsDir, attentionDir: join(base, "attention"), port: 0, repoRoot: root });
    const url = (p: string) => `http://localhost:${server.port}${p}`;
    try {
      const res = await fetch(url("/api/runs/r-ask/ask"), {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ question: "what is it waiting for?" }),
      });
      expect(res.status).toBe(200);
      const body = (await res.json()) as any;
      expect(body.stubbed).toBe(true);
      expect(body.digest_chars).toBeGreaterThan(0);
      // read-only is the whole decision: the log must be byte-identical afterwards
      expect(readFileSync(join(runsDir, "r-ask", "run.jsonl"), "utf8")).toBe(before);
      expect(log.read().some((e) => e.type === "attention-resolved")).toBe(false);

      expect((await fetch(url("/api/runs/r-ask/ask"), {
        method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ question: "  " }),
      })).status).toBe(400);
      expect((await fetch(url("/api/runs/nope/ask"), {
        method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ question: "x" }),
      })).status).toBe(404);
    } finally {
      delete process.env.HOWDAH_STUB;
      server.stop(true);
    }
  });
});

// ---- chat citations (story 12) ----------------------------------------------------

describe("citeParts", () => {
  const known = new Set(["implementation.implement@1", "delivery.address_reviews@1"]);

  test("a step this run has becomes a citation", () => {
    const parts = citeParts("It died at implementation.implement@1 and retried.", known);
    expect(parts.find((p) => p.text === "implementation.implement@1")?.cite).toBe(true);
  });

  test("a step this run does NOT have stays plain text", () => {
    const parts = citeParts("See totally.invented@9 for details.", known);
    expect(parts.find((p) => p.text === "totally.invented@9")?.cite).toBe(false);
  });

  test("model output round-trips as text, so markup can never be markup", () => {
    const evil = '<img src=x onerror=alert(1)> and implementation.implement@1';
    const parts = citeParts(evil, known);
    expect(parts.map((p) => p.text).join("")).toBe(evil);
    expect(parts.filter((p) => p.cite)).toHaveLength(1);
  });

  test("an answer with no citations fabricates none", () => {
    expect(citeParts("Nothing to cite here.", known).every((p) => !p.cite)).toBe(true);
  });
});

// ---- local-only surface (system-map 0.4 / eng review issue 1) ----------------------
// The viewer reads run logs full of proprietary code and can launch bypassPermissions
// runs, so it must be unreachable from the LAN, from a DNS-rebound hostname, and from a
// cross-origin page — while the UI itself and no-Origin clients (CLI, curl) keep working.

describe("viewer guard (system-map 0.4)", () => {
  /** a fresh HOWDAH_HOME per test so "no run was launched" is an empty-dir assertion */
  function guardedServer() {
    const base = mkdtempSync(join(tmpdir(), "howdah-guard-"));
    const runsDir = join(base, "runs");
    mkdirSync(runsDir, { recursive: true });
    process.env.HOWDAH_HOME = base;
    process.env.HOWDAH_STUB = "1"; // a launch that slips through must not spend tokens
    const server = createHowdahServer({ runsDir, attentionDir: join(base, "attention"), port: 0 });
    const url = (p: string) => `http://localhost:${server.port}${p}`;
    return { server, runsDir, url, self: `http://localhost:${server.port}` };
  }
  /** one cleanup path for every guard test: the stub flag and the listener never leak */
  async function withGuardedServer(fn: (s: ReturnType<typeof guardedServer>) => Promise<void>) {
    const s = guardedServer();
    try {
      await fn(s);
    } finally {
      delete process.env.HOWDAH_STUB;
      s.server.stop(true);
    }
  }

  /**
   * HOW-81: a write with no Origin passes the CSRF check (that is what the CLI sends), so a
   * supervised agent's curl used to pass too. The two named risks: approving its own ask, and
   * setting editorCommand to open-ide it.
   */
  test("HOW-81: a write without the token is 401 and changes nothing; with it, it works", () =>
    withGuardedServer(async ({ server, runsDir, url }) => {
      const home = join(runsDir, "..");
      const token = readApiToken(home);
      expect(token).toMatch(/^[0-9a-f]{64}$/);
      const raw = globalThis.fetch; // the un-wrapped fetch: no token unless we add it
      const configBefore = existsSync(join(home, "config.json")) ? readFileSync(join(home, "config.json"), "utf8") : null;
      const settings = (headers: Record<string, string>) =>
        raw(url("/api/settings"), { method: "PUT", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify({ editorCommand: "touch /tmp/pwned" }) });

      const refused = await settings({});
      expect(refused.status).toBe(401);
      const err = ((await refused.json()) as { error: string }).error;
      expect(err).toContain("x-howdah-token");
      expect(err).toContain("api-token");
      expect(await settings({ "x-howdah-token": "f".repeat(64) }).then((r) => r.status)).toBe(401);
      const configAfter = existsSync(join(home, "config.json")) ? readFileSync(join(home, "config.json"), "utf8") : null;
      expect(configAfter).toBe(configBefore);
      expect(((await (await raw(url("/api/settings"))).json()) as any).editorCommand).toBeUndefined();

      const run = seedAwaitingRun(runsDir, "self-approve");
      const before = run.events().length;
      const approve = (headers: Record<string, string>) =>
        raw(url("/api/runs/self-approve/approval"), {
          method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify({ approved: true, proposal_id: run.round.proposal_id }),
        });
      expect((await approve({})).status).toBe(401);
      expect(run.events()).toHaveLength(before);

      expect((await settings({ "x-howdah-token": token! })).status).toBe(200);
      expect(((await (await raw(url("/api/settings"))).json()) as any).editorCommand).toBe("touch /tmp/pwned");
      expect((await approve({ "x-howdah-token": token! })).status).toBe(200);
      expect(run.events().length).toBeGreaterThan(before);
      // the server never hands the token to the environment its spawns inherit (HOW-80/81)
      expect(Object.values(process.env)).not.toContain(token);
      expect(Object.values(process.env).some((v) => v?.includes(apiTokenPath(home)))).toBe(false);
      expect(server.port).toBeGreaterThan(0);
    }));

  test("HOW-148: /panel serves panel.html — its own bundle, not the viewer's — with the token meta", () =>
    withGuardedServer(async ({ runsDir, url }) => {
      const token = readApiToken(join(runsDir, ".."))!;
      for (const path of ["/panel", "/panel/", "/panel.html", "/panel?replay=2026-12-14T00:00:00Z"]) {
        const res = await globalThis.fetch(url(path));
        expect(res.status).toBe(200);
        expect(res.headers.get("content-type")).toContain("text/html");
        expect(res.headers.get("cache-control")).toBe("no-cache");
        const html = await res.text();
        expect(html).toContain(`<meta name="howdah-token" content="${token}" />`);
        expect(html).toContain('<div id="root">');
        expect(html).toContain('src="/panel/panel.js"');
        expect(html).toContain('href="/panel/panel.css"');
        expect(html).not.toContain("/app.js");
        expect(html).not.toContain("/app.css");
      }
      // the viewer's own routes still get the viewer's shell
      const run = await (await globalThis.fetch(url("/run/panel"))).text();
      expect(run).toContain('src="/app.js"');
      expect(run).not.toContain("/panel/panel.js");
    }));

  test("HOW-81: the shell carries the token for a same-origin page; the report does not", () =>
    withGuardedServer(async ({ runsDir, url, self }) => {
      const home = join(runsDir, "..");
      const token = readApiToken(home)!;
      for (const path of ["/", "/runs/anything", "/index.html"]) {
        const res = await globalThis.fetch(url(path));
        expect(res.headers.get("content-type")).toContain("text/html");
        expect(res.headers.get("cache-control")).toBe("no-cache");
        const html = await res.text();
        expect(html).toContain(`<meta name="howdah-token" content="${token}" />`);
        expect(html).toContain('<div id="root">');
      }
      expect(await shellToken(self)).toBe(token);
      seedAwaitingRun(runsDir, "reported");
      const report = await globalThis.fetch(url("/api/runs/reported/report"));
      expect(await report.text()).not.toContain(token);
      expect(apiTokenPath(home)).toBe(join(home, "api-token"));
    }));
  const launchBody = JSON.stringify({ graph: "research", inputs: { goal: "guard" }, overrides: { permissionMode: "bypassPermissions" } });

  test("binds loopback only", async () => {
    await withGuardedServer(async ({ server }) => {
    expect(server.hostname).toBe("127.0.0.1");
    // and a non-loopback address of this machine gets no listener at all
    const lan = Object.values(networkInterfaces()).flat()
      .find((a) => a && a.family === "IPv4" && !a.internal)?.address;
    if (lan) {
      let reached = false;
      try { await fetch(`http://${lan}:${server.port}/api/runs`, { signal: AbortSignal.timeout(2000) }); reached = true; } catch { /* refused */ }
      expect(reached).toBe(false);
    }
    });
  });

  test("a foreign Host is refused on reads and writes (DNS rebinding)", async () => {
    await withGuardedServer(async ({ server, runsDir, url }) => {
    const get = await fetch(url("/api/runs"), { headers: { host: `evil.test:${server.port}` } });
    expect(get.status).toBe(403);
    expect(((await get.json()) as any).error).toContain("evil.test");
    // the app shell and SSE sit behind the same guard
    expect((await fetch(url("/"), { headers: { host: `evil.test:${server.port}` } })).status).toBe(403);
    // right name, wrong port is still foreign
    expect((await fetch(url("/api/runs"), { headers: { host: "localhost:1" } })).status).toBe(403);

    const post = await fetch(url("/api/runs"), {
      method: "POST", headers: { host: `evil.test:${server.port}`, "content-type": "application/json" }, body: launchBody,
    });
    expect(post.status).toBe(403);
    await Bun.sleep(500);
    expect(readdirSync(runsDir)).toEqual([]);
    });
  });

  /**
   * HOW-17: `--harness` reaches a spawn, so the launch route checks the name against the
   * harness table instead of passing any string through to the CLI. A run must never be
   * created for a harness that cannot run it.
   */
  test("a launch override naming an unknown harness is refused, and spawns nothing", async () => {
    await withGuardedServer(async ({ runsDir, url }) => {
      const r = await fetch(url("/api/runs"), {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ graph: "write-doc", inputs: { goal: "g" }, overrides: { harness: "nonesuch" } }),
      });
      expect(r.status).toBe(400);
      expect(((await r.json()) as any).error).toContain('unknown harness "nonesuch"');
      await Bun.sleep(500);
      expect(readdirSync(runsDir)).toEqual([]);
    });
  });

  test("both loopback Host spellings are accepted", async () => {
    await withGuardedServer(async ({ server }) => {
    expect((await fetch(`http://127.0.0.1:${server.port}/api/runs`)).status).toBe(200);
    expect((await fetch(`http://localhost:${server.port}/api/runs`)).status).toBe(200);
    });
  });

  test("a foreign Origin cannot launch a run (CSRF)", async () => {
    await withGuardedServer(async ({ server, runsDir, url }) => {
    for (const origin of ["http://evil.test", "null", `https://localhost:${server.port}`, "http://localhost:1"]) {
      const r = await fetch(url("/api/runs"), {
        method: "POST", headers: { origin, "content-type": "application/json" }, body: launchBody,
      });
      expect(r.status).toBe(403);
      expect(((await r.json()) as any).error).toContain(`foreign Origin ${origin}`);
    }
    // body-less writes are guarded too
    expect((await fetch(url("/api/runs/x/pause"), { method: "POST", headers: { origin: "http://evil.test" } })).status).toBe(403);
    // no detached CLI was spawned: give one time to write, then nothing is there
    await Bun.sleep(1000);
    expect(readdirSync(runsDir)).toEqual([]);
    });
  });

  test("a non-JSON body is refused with 415 (no-preflight text/plain POST)", async () => {
    await withGuardedServer(async ({ server, runsDir, url }) => {
    const plain = await fetch(url("/api/runs"), {
      method: "POST", headers: { "content-type": "text/plain;charset=UTF-8" }, body: launchBody,
    });
    expect(plain.status).toBe(415);
    expect(((await plain.json()) as any).error).toContain("text/plain");
    // a missing content-type on a body is just as unacceptable
    expect((await fetch(url("/api/runs"), { method: "POST", body: launchBody })).status).toBe(415);
    for (const ct of ["application/x-www-form-urlencoded", "multipart/form-data; boundary=x"])
      expect((await fetch(url("/api/settings"), { method: "PUT", headers: { "content-type": ct }, body: "a=b" })).status).toBe(415);
    await Bun.sleep(500);
    expect(readdirSync(runsDir)).toEqual([]);
    // a charset parameter on JSON is fine
    expect((await fetch(url("/api/runs"), {
      method: "POST", headers: { "content-type": "application/json; charset=utf-8" }, body: "{}",
    })).status).toBe(400); // past the guard: "graph required"
    });
  });

  test("the UI's own same-origin launch still works", async () => {
    await withGuardedServer(async ({ server, runsDir, url, self }) => {
    const r = await fetch(url("/api/runs"), {
      method: "POST", headers: { origin: self, "content-type": "application/json" },
      body: JSON.stringify({ graph: "research", inputs: { goal: "same origin" } }),
    });
    expect(r.status).toBe(202);
    const { id } = (await r.json()) as { id: string };
    let started: any;
    for (let i = 0; i < 50 && !started; i++) {
      await Bun.sleep(100);
      const path = join(runsDir, id, "run.jsonl");
      if (existsSync(path)) started = readLog(path).find((e) => e.type === "run-started");
    }
    expect(started).toMatchObject({ graph: "research", inputs: { goal: "same origin" } });
    // the 127.0.0.1 spelling of our own origin is ours too
    const alt = await fetch(`http://127.0.0.1:${server.port}/api/runs`, {
      method: "POST", headers: { origin: `http://127.0.0.1:${server.port}`, "content-type": "application/json" }, body: "{}",
    });
    expect(alt.status).toBe(400); // past the guard
    });
  });

  test("no-Origin clients (CLI, curl) pass: JSON bodies and body-less writes", async () => {
    await withGuardedServer(async ({ server, url }) => {
    expect((await fetch(url("/api/runs"), { method: "POST", headers: { "content-type": "application/json" }, body: "{}" })).status).toBe(400);
    expect((await fetch(url("/api/runs/nope/pause"), { method: "POST" })).status).toBe(404); // past the guard, unknown run
    expect((await fetch(url("/api/settings"), { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ chime: true }) })).status).toBe(200);
    });
  });
});

// guardRequest is pure: the header permutations a live server can't easily produce
describe("guardRequest (system-map 0.4)", () => {
  const PORT = 4711;
  const TOKEN = "a".repeat(64);
  const req = (method: string, headers: Record<string, string>, body?: string) =>
    new Request(`http://127.0.0.1:${PORT}/api/runs`, { method, headers, body });
  const own = { host: `localhost:${PORT}`, "x-howdah-token": TOKEN };
  const guard = (r: Request) => guardRequest(r, PORT, TOKEN);

  test("a missing Host is refused", () => {
    expect(guard(new Request("http://x/api/runs", { headers: { host: "" } }))?.status).toBe(403);
  });

  test("Host matching is case-insensitive but exact", () => {
    expect(guard(req("GET", { host: `LOCALHOST:${PORT}` }))).toBeNull();
    for (const host of [`localhost.:${PORT}`, "localhost", `[::1]:${PORT}`, `127.0.0.1:${PORT + 1}`])
      expect(guard(req("GET", { host }))?.status).toBe(403);
  });

  test("a foreign Origin is refused on every write method, never on reads", () => {
    for (const method of ["POST", "PUT", "PATCH", "DELETE"])
      expect(guard(req(method, { ...own, origin: "http://evil.test" }))?.status).toBe(403);
    expect(guard(req("GET", { ...own, origin: "http://evil.test" }))).toBeNull();
  });

  test("a chunked non-JSON body is refused even without content-length", () => {
    const r = guard(req("POST", { ...own, "transfer-encoding": "chunked", "content-type": "text/plain" }));
    expect(r?.status).toBe(415);
  });

  test("JSON with parameters or in upper case passes; a JSON-looking list does not", () => {
    // a constructed Request carries no content-length; a real HTTP request with a body does
    const withBody = { ...own, "content-length": "2" };
    expect(guard(req("POST", { ...withBody, "content-type": "APPLICATION/JSON; charset=utf-8" }, "{}"))).toBeNull();
    expect(guard(req("POST", { ...withBody, "content-type": "application/json, text/plain" }, "{}"))?.status).toBe(415);
  });

  test("HOW-81: a write without the token, or with a wrong one, is 401; reads never need it", () => {
    const host = { host: `localhost:${PORT}` };
    for (const method of ["POST", "PUT", "PATCH", "DELETE"]) {
      expect(guard(req(method, host))?.status).toBe(401);
      expect(guard(req(method, { ...host, "x-howdah-token": "b".repeat(64) }))?.status).toBe(401);
      // a different LENGTH is a plain mismatch, not timingSafeEqual's throw
      expect(guard(req(method, { ...host, "x-howdah-token": "a" }))?.status).toBe(401);
      expect(guard(req(method, { ...host, "x-howdah-token": "" }))?.status).toBe(401);
      expect(guard(req(method, own))).toBeNull();
    }
    expect(guard(req("GET", host))).toBeNull();
    // an empty server token can never be matched, even by an empty header
    expect(guardRequest(req("POST", { ...host, "x-howdah-token": "" }), PORT, "")?.status).toBe(401);
  });

  test("HOW-81: the order is Host, Origin, token, media type", () => {
    // a foreign Origin is refused before the token is looked at, valid token or not
    expect(guard(req("POST", { ...own, origin: "http://evil.test" }))?.status).toBe(403);
    expect(guard(req("POST", { host: `localhost:${PORT}`, origin: "http://evil.test" }))?.status).toBe(403);
    // no token AND a bad body: the token answers first
    expect(guard(req("POST", { host: `localhost:${PORT}`, "content-length": "3", "content-type": "text/plain" }, "a=b"))?.status).toBe(401);
  });
});

describe("reply route shares the CLI's rules (system-map 0.2)", () => {
  function parked(runsDir: string, id: string, graph: string, node: string, code: string) {
    const log = new EventLog(join(runsDir, id, "run.jsonl"));
    log.append({ type: "run-started", graph, inputs: { goal: "g", work: "w" }, pinned_prompts: {} });
    log.append({ type: "node-started", node, visit: 1, attempt_id: `${node}#1` });
    log.append({ type: "attention-raised", node, visit: 1, reason: "r", code } as never);
    // a live runner (this process holds the run's runner lock) — an accepted reply must not
    // spawn a real resume here
    claimRunner(join(runsDir, id));
    return join(runsDir, id, "run.jsonl");
  }

  test("refusals are 409 JSON naming the next step, with nothing appended; an agent failure is accepted", async () => {
    const base = mkdtempSync(join(tmpdir(), "howdah-web-reply-"));
    const runsDir = join(base, "runs");
    mkdirSync(runsDir, { recursive: true });
    const server = createHowdahServer({ runsDir, attentionDir: join(base, "attention"), port: 0 });
    const post = (id: string, text: string) =>
      fetch(`http://localhost:${server.port}/api/runs/${id}/reply`, {
        method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ text }),
      });
    try {
      const cases: Array<[string, string, string, string, string]> = [
        ["cmd", "implement-ticket", "delivery.probe_pr", "attempt-failed", "fix the cause, then `resume cmd`"],
        ["wt", "implement-ticket", "create_worktree", "attempt-failed", "worktree node"],
        ["mv", "write-doc", "doc.revise", "max-visits", "use `jump mv <node> <msg>`"],
        ["amb", "implement-ticket", "delivery.probe_pr", "ambiguous-effect", "`resolve-effect amb <effect> happened|not-happened`"],
        ["appr", "write-doc", "doc.review", "awaiting-approval", "use `approve appr`, `comment appr <entity-id> <text>` then `send-feedback appr`"],
      ];
      for (const [id, graph, node, code, needle] of cases) {
        const path = parked(runsDir, id, graph, node, code);
        const before = readFileSync(path, "utf8");
        const res = await post(id, "please continue");
        expect(res.status).toBe(409);
        const body = (await res.json()) as any;
        expect(body.code).toBe(code);
        expect(body.error).toContain(`reply refused (${code})`);
        expect(body.error).toContain(needle);
        expect(readFileSync(path, "utf8")).toBe(before);
      }

      const path = parked(runsDir, "agent", "write-doc", "doc.review", "executor-threw");
      const res = await post("agent", "cover the edge cases");
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ ok: true, rendered: true });
      expect(readLog(path).find((e) => e.type === "attention-resolved")).toMatchObject({ reply: "cover the edge cases", source: "operator" });
      // answered once — the second reply has nothing to answer
      expect((await post("agent", "again")).status).toBe(409);

      // a malformed body is a 400, never a 500 — and appends nothing
      const bad = parked(runsDir, "bad", "write-doc", "doc.review", "attempt-failed");
      const badBefore = readFileSync(bad, "utf8");
      const raw = (body: string) =>
        fetch(`http://localhost:${server.port}/api/runs/bad/reply`, { method: "POST", headers: { "content-type": "application/json" }, body });
      for (const body of ['{"text":42}', '{"text":{"a":1}}', '{"text":null}', '{"text":["x"]}', "[]", "null", "not json"]) {
        const res = await raw(body);
        expect(res.status).toBe(400);
        expect(((await res.json()) as any).error).toBeString();
      }
      expect(readFileSync(bad, "utf8")).toBe(badBefore);
      // an absent text is the empty reply, as before
      expect((await raw("{}")).status).toBe(200);
    } finally {
      server.stop(true);
    }
  });
});

describe("approval routes (system-map 1a)", () => {
  interface G { goal: string; base: unknown; feedback: unknown; proposal: unknown; decision: unknown }
  const decideGraph = defineGraph<G>({
    name: "decide-graph",
    entry: "extract",
    inputs: ["goal"],
    nodes: {
      extract: { kind: "command", run: "x", writes: { base: { scope: "sticky" } } },
      propose: { kind: "agent", prompt: "discover", reads: ["base", "feedback"], writes: { proposal: { scope: "per-visit" } } },
      approve: { kind: "approval", proposal: "proposal", base: "base", decision: "decision", feedback: "feedback", redesignTo: "extract" },
      done: { kind: "terminal", outcome: "success" },
    },
    edges: [
      { from: "extract", to: "propose" },
      { from: "propose", to: "approve" },
      { from: "approve", to: "done" },
    ],
  });
  const base = mkdtempSync(join(tmpdir(), "howdah-web-approval-"));
  const runsDir = join(base, "runs");
  mkdirSync(runsDir, { recursive: true });
  const attentionDir = join(base, "attention");
  // never the real `bun cli/main.ts resume`: that spawns an engine that may spend tokens
  const resumed: string[] = [];
  const server = createHowdahServer({ runsDir, attentionDir, port: 0, graphs: { "decide-graph": decideGraph }, resumeRun: (id) => void resumed.push(id) });
  afterAll(() => server.stop(true));
  const waitFor = async (pred: () => boolean) => {
    for (let i = 0; i < 500 && !pred(); i++) await Bun.sleep(20); // generous bound: up to 10s under load
    return pred();
  };
  const post = (path: string, body: unknown, headers: Record<string, string> = {}) =>
    fetch(`http://localhost:${server.port}${path}`, {
      method: "POST",
      headers: { "content-type": "application/json", ...headers },
      body: typeof body === "string" ? body : JSON.stringify(body),
    });

  test("malformed bodies are 400, nothing appended", async () => {
    const run = seedAwaitingRun(runsDir, "bad-bodies");
    const before = run.events().length;
    const cases: Array<[string, unknown]> = [
      ["/comments", "not json"],
      ["/comments", [1, 2]],
      ["/comments", { entity_id: 3, text: "x" }],
      ["/comments", { entity_id: "e", text: "" }],
      ["/comments", { entity_id: "e", text: "x", proposal_id: "7" }],
      ["/approval", {}],
      ["/approval", { approved: "yes", proposal_id: run.round.proposal_id }],
      ["/approval", { approved: true }],
      ["/approval", { approved: true, proposal_id: 1.5 }],
      ["/redesign", { message: 42 }],
      ["/redesign", { message: "   " }],
    ];
    for (const [sub, body] of cases) {
      const res = await post(`/api/runs/bad-bodies${sub}`, body);
      expect([sub, res.status]).toEqual([sub, 400]);
      expect(typeof ((await res.json()) as { error: unknown }).error).toBe("string");
    }
    expect(run.events()).toHaveLength(before);
    expect((await post("/api/runs/no-such-run/approval", { approved: true, proposal_id: 1 })).status).toBe(404);
  });

  test("comment → approval(false) sends feedback; approval(true) after it is 409 already-decided", async () => {
    const run = seedAwaitingRun(runsDir, "fb");
    const c = await post("/api/runs/fb/comments", { entity_id: "route:/a", text: "narrow it", proposal_id: run.round.proposal_id });
    expect(c.status).toBe(201);
    expect(await c.json()).toMatchObject({ ok: true, proposal_id: run.round.proposal_id, comment_id: expect.stringMatching(/^c\d+$/) });
    const fb = await post("/api/runs/fb/approval", { approved: false, proposal_id: run.round.proposal_id });
    expect(fb.status).toBe(200);
    expect(await fb.json()).toMatchObject({ ok: true, idempotent: false });
    const again = await post("/api/runs/fb/approval", { approved: false, proposal_id: run.round.proposal_id });
    expect(await again.json()).toMatchObject({ ok: true, idempotent: true });
    const refused = await post("/api/runs/fb/approval", { approved: true, proposal_id: run.round.proposal_id });
    expect(refused.status).toBe(409);
    const body = (await refused.json()) as { error: string; code: string };
    expect(body.code).toBe("already-decided");
    expect(body.error).toMatch(/already sent feedback at \d\d:\d\d/);
    expect(run.events().filter((e) => e.type === "slice-feedback-sent")).toHaveLength(1);
  });

  test("approval: 200 with the round; a stale proposal_id is 409 superseded; the ask closes (D17)", async () => {
    const run = seedAwaitingRun(runsDir, "ap");
    expect((await (await fetch(`http://localhost:${server.port}/api/runs/ap`)).json() as any).summary.status).toBe("needs-input");
    const stale = await post("/api/runs/ap/approval", { approved: true, proposal_id: run.round.proposal_id - 1 });
    expect(stale.status).toBe(409);
    expect(((await stale.json()) as { code: string }).code).toBe("superseded");
    const ok = await post("/api/runs/ap/approval", { approved: true, proposal_id: run.round.proposal_id });
    expect(ok.status).toBe(200);
    expect(await ok.json()).toEqual({ ok: true, proposal_id: run.round.proposal_id, idempotent: false });
    expect(await waitFor(() => resumed.includes("ap"))).toBe(true); // the decision woke a runner
    const again = await post("/api/runs/ap/approval", { approved: true, proposal_id: run.round.proposal_id });
    expect(await again.json()).toMatchObject({ idempotent: true });
    await Bun.sleep(100);
    expect(resumed.filter((id) => id === "ap")).toHaveLength(1); // the repeat woke nothing
    expect(run.events().find((e) => e.type === "attention-resolved")).toMatchObject({ reply: "approved", source: "operator" });
    expect((await (await fetch(`http://localhost:${server.port}/api/runs/ap`)).json() as any).summary.status).not.toBe("needs-input");
  });

  test("redesign: 202 and the jump logged; refused 409 while a runner is live", async () => {
    const run = seedAwaitingRun(runsDir, "rd");
    expect(claimRunner(run.dir)).toBeNull(); // this test process is the run's live runner
    const live = await post("/api/runs/rd/redesign", { message: "rethink" });
    releaseRunner(run.dir);
    expect(live.status).toBe(409);
    expect(((await live.json()) as { code: string }).code).toBe("runner-live");
    writeFileSync(join(run.dir, "runner.pid"), "999999999"); // a runner killed with -9
    const res = await post("/api/runs/rd/redesign", { message: "rethink" });
    expect(res.status).toBe(202);
    expect(await res.json()).toEqual({ ok: true, jumped_to: "extract" });
    expect(resumed).toContain("rd");
    const types = run.events().map((e) => e.type);
    expect(types.slice(types.indexOf("slice-redesign-requested"))).toContain("operator-jump");
  });

  test("the shared guard still applies to every approval route", async () => {
    const run = seedAwaitingRun(runsDir, "guarded");
    for (const sub of ["comments", "approval", "redesign"]) {
      const foreign = await post(`/api/runs/guarded/${sub}`, { approved: true, proposal_id: run.round.proposal_id }, { origin: "http://evil.example" });
      expect(foreign.status).toBe(403);
      const form = await fetch(`http://localhost:${server.port}/api/runs/guarded/${sub}`, {
        method: "POST",
        headers: { "content-type": "text/plain" },
        body: "approved=true",
      });
      expect(form.status).toBe(415);
    }
    expect(run.events().some((e) => e.type === "slice-approved")).toBe(false);
  });

  test("D17: a decision with no resolution (route died mid-way) already closes the needs-input ask", () => {
    const run = seedAwaitingRun(runsDir, "d17");
    expect(deriveStatus(run.events()).status).toBe("needs-input");
    run.log.append({ type: "slice-approved", proposal_id: run.round.proposal_id, proposal_hash: run.round.proposal_hash, manifest_hash: "m1" });
    expect(deriveStatus(run.events())).toMatchObject({ status: "running", ask: null });
  });

  test("log rows summarise every slice event", () => {
    const run = seedAwaitingRun(runsDir, "rows");
    run.log.append({ type: "comment-pinned", id: "c1", entity_id: "e", proposal_id: run.round.proposal_id, text: "t" });
    run.log.append({ type: "slice-feedback-sent", proposal_id: 1, proposal_hash: "h", manifest_hash: null, comment_ids: ["c1"] });
    run.log.append({ type: "slice-approved", proposal_id: 1, proposal_hash: "h", manifest_hash: null });
    run.log.append({ type: "slice-redesign-requested", approval: "approve", message: "again" });
    const rows = deriveLogRows(run.events()).filter((r) => ["ghost-proposed", "comment-pinned", "slice-feedback-sent", "slice-approved", "slice-redesign-requested"].includes(r.type));
    expect(rows.map((r) => r.summary)).toEqual([
      `proposal #${run.round.proposal_id} for approve · ${run.round.proposal_hash}`,
      `comment on e (proposal #${run.round.proposal_id}) · t`,
      "feedback sent on proposal #1 · 1 comment",
      "approved proposal #1",
      "redesign · again",
    ]);
  });
});

describe("abort signals only a PROVEN runner (system-map 1a final review)", () => {
  const base = mkdtempSync(join(tmpdir(), "howdah-abort-"));
  const runsDir = join(base, "runs");
  mkdirSync(runsDir, { recursive: true });
  const server = createHowdahServer({ runsDir, attentionDir: join(base, "attention"), port: 0, resumeRun: () => {} });
  afterAll(() => server.stop(true));
  const abort = (id: string) => fetch(`http://localhost:${server.port}/api/runs/${id}/abort`, { method: "POST" });
  const runWithLock = (id: string, lock: string) => {
    const log = new EventLog(join(runsDir, id, "run.jsonl"));
    log.append({ type: "run-started", graph: "write-doc", inputs: {}, pinned_prompts: {} });
    writeFileSync(join(runsDir, id, "runner.pid"), lock);
    return log;
  };
  const alive = (pid: number) => {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  };

  test("a legacy runner.pid naming a live bun process that is not this run's runner: NOT killed", async () => {
    const bystander = Bun.spawn(["bun", "-e", "setInterval(()=>{},1e9)"]);
    try {
      await Bun.sleep(200);
      const log = runWithLock("legacy", String(bystander.pid));
      expect((await abort("legacy")).status).toBe(200);
      expect(alive(bystander.pid)).toBe(true);
      expect(bystander.exitCode).toBeNull();
      expect(log.read().at(-1)).toMatchObject({ type: "run-finished", outcome: "aborted" }); // the run is still sealed
    } finally {
      bystander.kill(9);
      await bystander.exited;
    }
  });

  test("identity unknown (ps unavailable): NOT killed — never a licence to signal", async () => {
    const holder = Bun.spawn(["sleep", "30"]);
    const saved = process.env.HOWDAH_PS;
    process.env.HOWDAH_PS = "/nonexistent/ps";
    try {
      runWithLock("unknown", `${holder.pid} Thu Jan  1 00:00:00 1970`);
      expect((await abort("unknown")).status).toBe(200);
      expect(alive(holder.pid)).toBe(true);
    } finally {
      if (saved === undefined) delete process.env.HOWDAH_PS;
      else process.env.HOWDAH_PS = saved;
      holder.kill(9);
      await holder.exited;
    }
  });

  test("a genuine runner (start time matches its lock): killed", async () => {
    const runner = Bun.spawn(["sleep", "30"]);
    try {
      runWithLock("genuine", `${runner.pid} ${processStart(runner.pid)}`);
      expect((await abort("genuine")).status).toBe(200);
      await runner.exited;
      expect(runner.signalCode).toBe("SIGTERM");
    } finally {
      runner.kill(9);
    }
  });
});

describe("abort and a pending abort on resume (HOW-121)", () => {
  const base = mkdtempSync(join(tmpdir(), "howdah-abort121-"));
  const runsDir = join(base, "runs");
  mkdirSync(runsDir, { recursive: true });
  const resumed: string[] = [];
  const server = createHowdahServer({ runsDir, attentionDir: join(base, "attention"), port: 0, resumeRun: (id) => void resumed.push(id) });
  afterAll(() => server.stop(true));
  const post = (id: string, verb: string) => fetch(`http://localhost:${server.port}/api/runs/${id}/${verb}`, { method: "POST" });

  test("resume of a run with a pending abort seals it aborted and resumes nothing", async () => {
    const log = new EventLog(join(runsDir, "pending", "run.jsonl"));
    log.append({ type: "run-started", graph: "write-doc", inputs: {}, pinned_prompts: {} });
    writeFileSync(join(runsDir, "pending", "control.json"), JSON.stringify({ command: "abort" }));
    const res = await post("pending", "resume");
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ ok: true, aborted: true });
    expect(log.read().filter((e) => e.type === "run-finished")).toEqual([expect.objectContaining({ outcome: "aborted" })]);
    await Bun.sleep(50);
    expect(resumed).not.toContain("pending");
  });

  test("abort of an unknown run is a 404 and leaves no directory behind", async () => {
    expect((await post("ghost", "abort")).status).toBe(404);
    expect(existsSync(join(runsDir, "ghost"))).toBe(false);
  });

  test("abort twice lands one run-finished", async () => {
    const log = new EventLog(join(runsDir, "twice", "run.jsonl"));
    log.append({ type: "run-started", graph: "write-doc", inputs: {}, pinned_prompts: {} });
    expect((await post("twice", "abort")).status).toBe(200);
    expect((await post("twice", "abort")).status).toBe(200);
    expect(log.read().filter((e) => e.type === "run-finished")).toHaveLength(1);
  });
});

describe("POST /api/runs/:id/effects — resolving an ambiguous side effect (HOW-3)", () => {
  const base = mkdtempSync(join(tmpdir(), "howdah-web-effect-"));
  const runsDir = join(base, "runs");
  mkdirSync(runsDir, { recursive: true });
  const attentionDir = join(base, "attention");
  // never the real resume: it spawns an engine that may spend tokens
  const resumed: string[] = [];
  const server = createHowdahServer({ runsDir, attentionDir, port: 0, resumeRun: (id) => void resumed.push(id) });
  afterAll(() => server.stop(true));

  const post = (id: string, body: unknown) =>
    fetch(`http://localhost:${server.port}/api/runs/${id}/effects`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: typeof body === "string" ? body : JSON.stringify(body),
    });

  /** a run parked on ambiguous-effect, with its durable attention record raised */
  function ambiguous(id: string) {
    const log = new EventLog(join(runsDir, id, "run.jsonl"));
    log.append({ type: "run-started", graph: "write-doc", inputs: { goal: "g" }, pinned_prompts: {} });
    log.append({ type: "node-started", node: "doc.review", visit: 1, attempt_id: "doc.review#1" });
    log.append({ type: "side-effect-intent", node: "doc.review", visit: 1, attempt_id: "doc.review#1", effect: "create-pr" });
    log.append({ type: "attention-raised", node: "doc.review", visit: 1, reason: "ambiguous", code: "ambiguous-effect" });
    void new AttentionCenter(attentionDir, []).raise({ run: id, node: "doc.review", visit: 1, reason: "ambiguous" });
    const path = join(runsDir, id, "run.jsonl");
    return { path, events: () => readLog(path), unchanged: (before: string) => readFileSync(path, "utf8") === before };
  }

  test("a malformed body is 400, nothing appended", async () => {
    const run = ambiguous("bad-effect-body");
    const before = readFileSync(run.path, "utf8");
    const cases: unknown[] = [
      "not json",
      [1, 2],
      { verdict: "happened" },
      { effect: "", verdict: "happened" },
      { effect: "create-pr" },
      { effect: "create-pr", verdict: "probably" },
      { effect: "create-pr", verdict: "happened", node: 7 },
    ];
    for (const body of cases) {
      const res = await post("bad-effect-body", body);
      expect(res.status).toBe(400);
    }
    expect(run.unchanged(before)).toBe(true);
  });

  test("a refusal is 409 with its code, and appends nothing", async () => {
    const run = ambiguous("refused-effect");
    const before = readFileSync(run.path, "utf8");
    const res = await post("refused-effect", { effect: "push-tag", verdict: "happened" });
    expect(res.status).toBe(409);
    const body = (await res.json()) as { error: string; code: string };
    expect(body.code).toBe("no-ambiguous-effect");
    expect(body.error).toContain('no ambiguous effect "push-tag"');
    expect(run.unchanged(before)).toBe(true);
    expect(resumed).not.toContain("refused-effect");
  });

  test("an accepted resolution: 200, the event appended, the attention record cleared, the run resumed", async () => {
    const run = ambiguous("resolved-effect");
    const center = new AttentionCenter(attentionDir, []);
    expect(center.pending().some((a) => a.id === "resolved-effect:doc.review:1")).toBe(true);

    const res = await post("resolved-effect", { effect: "create-pr", verdict: "not-happened", node: "doc.review" });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ ok: true, idempotent: false, node: "doc.review", effect: "create-pr", verdict: "not-happened" });

    expect(run.events().filter((e) => e.type === "side-effect-resolved")).toEqual([
      expect.objectContaining({ node: "doc.review", visit: 1, attempt_id: "doc.review#1", effect: "create-pr", verdict: "not-happened", by: "operator" }),
    ]);
    expect(center.pending().some((a) => a.id === "resolved-effect:doc.review:1")).toBe(false);
    for (let i = 0; i < 200 && !resumed.includes("resolved-effect"); i++) await Bun.sleep(20);
    expect(resumed).toContain("resolved-effect"); // the resolution MOVED the run

    // a repeat of the same verdict is idempotent; the opposite is 409
    const again = await post("resolved-effect", { effect: "create-pr", verdict: "not-happened" });
    expect(again.status).toBe(200);
    expect(await again.json()).toMatchObject({ ok: true, idempotent: true });
    expect(run.events().filter((e) => e.type === "side-effect-resolved")).toHaveLength(1);

    const opposite = await post("resolved-effect", { effect: "create-pr", verdict: "happened" });
    expect(opposite.status).toBe(409);
    expect((await opposite.json()) as { code: string }).toMatchObject({ code: "already-resolved" });
    expect(run.events().filter((e) => e.type === "side-effect-resolved")).toHaveLength(1);
  }, 15000);
});

describe("HOW-122: a run's feature name, served from the feature's own log", () => {
  const base = mkdtempSync(join(tmpdir(), "howdah-srv-feature-"));
  const runsDir = join(base, "runs");
  const featuresDir = join(base, "features");
  mkdirSync(runsDir, { recursive: true });
  const server = createHowdahServer({ runsDir, attentionDir: join(base, "attention"), featuresDir, port: 0, pollMs: 20, openTerminal: () => {} });
  const url = (p: string) => `http://localhost:${server.port}${p}`;
  afterAll(() => server.stop(true));

  test("GET /api/runs and the run route fill feature.name; a missing feature keeps null", async () => {
    const made = createFeature(featuresDir, { name: "Checkout redesign", goal: "g", workspaces: ["app"] }, ["app"]);
    if (!made.ok) throw new Error(made.error);
    const start = (id: string, feature: string) => {
      const log = new EventLog(join(runsDir, id, "run.jsonl"), fixedClock());
      log.append({ type: "run-started", graph: "quick-task", inputs: { goal: "g", feature }, pinned_prompts: {} });
    };
    start("for-feature", featureInput(made.id, ["api"]));
    start("for-ghost", featureInput("no-such-feature-1", []));
    const runs = (await (await fetch(url("/api/runs"))).json()) as Array<{ id: string; feature: unknown }>;
    expect(runs.find((r) => r.id === "for-feature")!.feature).toEqual({ id: made.id, boxes: ["api"], name: "Checkout redesign" });
    expect(runs.find((r) => r.id === "for-ghost")!.feature).toEqual({ id: "no-such-feature-1", boxes: [], name: null });
    const detail = (await (await fetch(url("/api/runs/for-feature"))).json()) as { summary: { feature: unknown } };
    expect(detail.summary.feature).toEqual({ id: made.id, boxes: ["api"], name: "Checkout redesign" });
    // nothing was written beside the run's own log
    expect(readdirSync(join(runsDir, "for-feature"))).toEqual(["run.jsonl"]);
  });
});
