/**
 * HOW-125 (CP-5; eng review D1, D2, D4, R6a, R6b) — the engine waits quietly for an answer.
 *
 * An `awaitsAnswer` agent step asks one question per visit. After a successful visit the run
 * parks `awaiting-answer` BEFORE routing (D1); an operator's answer routes on from the finished
 * step (R6a) and reaches the step's next visit through suffix v12, kind-only replies included
 * (R6b); a resume carrying no answer re-parks the same question with no turn and no routing
 * (D2); and a graph that declares the park page-scoped gets a durable but quiet park (D4).
 *
 * The test graph is the co-pilot's loop in miniature: prep (a command, standing in for
 * feature:scene) → turn (asks) → prep … so "routes on" is visible as prep running again before
 * the turn's next visit.
 */
import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Engine, type AttemptResult } from "./run";
import { defineGraph, type GraphDef } from "../core/graph";
import { EventLog, readLog } from "../log/write";
import { replayState, rendersReply } from "./replay";
import { resolveReply, supervisorShouldResume } from "./control";
import { reconstructRender } from "../prompts/library";
import { isPageScoped } from "../core/page-scope";
import { parseOperatorAnswer, answerReplyText } from "../core/answer";
import { deriveStatus, deriveSummary } from "../web/derive";
import { rollupStatus } from "../core/feature";
import { parkSummary } from "../core/park-summary";
import type { LoggedEvent } from "../log/events";

type C = { goal: string; "copilot.scene": string; "copilot.question": string };
const ok = (writes: Record<string, unknown> = {}): AttemptResult => ({ status: "succeeded", writes });

function graphDef(opts: { quiet?: boolean } = {}): GraphDef<C> {
  return {
    name: "asker", entry: "prep", inputs: ["goal"],
    ...(opts.quiet === false ? {} : { pageScopedParks: ["awaiting-answer"] as const }),
    nodes: {
      prep: { kind: "command", run: "true", writes: { "copilot.scene": { scope: "sticky" } } },
      turn: { kind: "agent", prompt: "doc.draft", reads: ["goal", "copilot.scene"], writes: { "copilot.question": { scope: "sticky" } }, awaitsAnswer: true },
      done: { kind: "terminal", outcome: "success" },
    },
    edges: [
      { from: "prep", to: "turn" },
      { from: "turn", to: "done", condition: { reads: ["copilot.question"], test: (v) => v["copilot.question"] === "bye", label: "bye" }, weight: 1 },
      { from: "turn", to: "prep" },
    ],
  };
}

/** a run of the asker graph; `question(visit)` is what the turn asks on that visit */
function setup(opts: { quiet?: boolean; question?: (visit: number) => unknown } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "howdah-asker-"));
  const prompts = mkdtempSync(join(tmpdir(), "howdah-asker-p-"));
  writeFileSync(join(prompts, "doc.draft.md"), `---\nid: doc.draft\nversion: 1\n---\nAsk one question about {{ context.goal }} given {{ context.copilot.scene }}.\n`);
  const graph = defineGraph<C>(graphDef(opts));
  const sent = new Map<string, string>();
  let preps = 0;
  const engine = () => new Engine(graph, {
    dir, promptsDir: prompts,
    executors: {
      command: async () => ok({ "copilot.scene": `scene ${++preps}` }),
      agent: async ({ nodeId, visit, renderedPrompt }) => {
        sent.set(`${nodeId}@${visit}`, renderedPrompt ?? "");
        return ok({ "copilot.question": (opts.question ?? ((v) => `Question ${v}?`))(visit) });
      },
    },
  });
  const path = join(dir, "run.jsonl");
  return { engine, dir, graph, sent, path, events: () => readLog(path), graphs: { asker: graph } };
}

const types = (events: LoggedEvent[]) => events.map((e) => e.type);
const starts = (events: LoggedEvent[], node: string) => events.filter((e) => e.type === "node-started" && e.node === node).map((e) => (e as { visit: number }).visit);

describe("the park (D1)", () => {
  test("after a successful visit the run parks awaiting-answer with the question, in the same write as the finish, before routing", async () => {
    const run = setup();
    const res = await run.engine().start({ goal: "g" });
    expect(res).toEqual({ state: "parked", node: "turn", reason: "Question 1?", code: "awaiting-answer" });
    const ev = run.events();
    const finish = ev.findIndex((e) => e.type === "node-finished" && e.node === "turn");
    expect(ev[finish + 1]).toMatchObject({ type: "attention-raised", node: "turn", visit: 1, code: "awaiting-answer", reason: "Question 1?", ask: { kind: "answer", question: "Question 1?" }, page_scoped: true });
    expect(ev[finish]!.ts).toBe(ev[finish + 1]!.ts); // one appendAll
    expect(ev.slice(finish).some((e) => e.type === "edge-taken")).toBe(false);
    // the finish is published and the park keeps the visit "finished, not routed"
    const replayed = replayState(ev);
    expect(replayed.position).toEqual({ node: "turn", midFlight: false, finishedVisit: 1 });
    expect(replayed.parked?.code).toBe("awaiting-answer");
    // howdah up never resumes a question nobody answered
    expect(supervisorShouldResume(replayed, null)).toBe(false);
  });

  test("an undeclared graph's awaiting-answer park is NOT page-scoped — it rings like any park", async () => {
    const run = setup({ quiet: false });
    await run.engine().start({ goal: "g" });
    const park = run.events().find((e) => e.type === "attention-raised");
    expect(park).toMatchObject({ code: "awaiting-answer" });
    expect(isPageScoped(park as never)).toBe(false);
    expect(deriveStatus(run.events()).status).toBe("needs-input");
  });

  test("a blank question is not a question: the visit fails, and that park is NOT page-scoped even on a quiet graph", async () => {
    const run = setup({ question: () => "  " });
    const res = await run.engine().start({ goal: "g" });
    expect(res).toMatchObject({ state: "parked", node: "turn", code: "attempt-failed" });
    const park = run.events().find((e) => e.type === "attention-raised");
    expect((park as { reason: string }).reason).toContain("must ask one question");
    expect(isPageScoped(park as never)).toBe(false);
    expect(deriveStatus(run.events()).status).toBe("needs-input");
  });
});

describe("validate() for awaitsAnswer", () => {
  const withTurn = (writes: Record<string, unknown>, extra: Partial<GraphDef<any>> = {}) => {
    const d = graphDef() as GraphDef<any>;
    return defineGraph<any>({ ...d, ...extra, nodes: { ...d.nodes, turn: { ...(d.nodes.turn as object), writes } as never } }).validate().structural;
  };
  test("exactly one write named question or ending in .question", () => {
    expect(withTurn({ "copilot.question": { scope: "sticky" } })).toEqual([]);
    expect(withTurn({ question: { scope: "sticky" } }).filter((p) => p.includes("question write"))).toEqual([]);
    expect(withTurn({ summary: { scope: "sticky" } }).join("\n")).toContain('node "turn" awaits an answer but declares no question write');
    expect(withTurn({ question: { scope: "sticky" }, "copilot.question": { scope: "sticky" } }).join("\n")).toContain("declares 2 question writes");
  });
  test("only awaiting-answer may be page-scoped", () => {
    expect(withTurn({ "copilot.question": { scope: "sticky" } }, { pageScopedParks: ["attempt-failed"] as never }).join("\n"))
      .toContain('park code "attempt-failed" cannot be page-scoped');
  });
  test("an asking step may not be a parallel branch", () => {
    const g = defineGraph<any>({
      name: "par", entry: "fan", inputs: [],
      nodes: {
        fan: { kind: "parallel", branches: ["a", "b"], join: "done" },
        a: { kind: "agent", prompt: "doc.draft", readOnly: true, writes: { "a.question": { scope: "sticky" } }, awaitsAnswer: true },
        b: { kind: "agent", prompt: "doc.draft", readOnly: true, writes: { "b.x": { scope: "sticky" } } },
        done: { kind: "terminal", outcome: "success" },
      },
      edges: [],
    });
    expect(g.validate().structural.join("\n")).toContain('node "a" awaits an answer but is a branch of a parallel step');
  });
  test("an asking step is never progress-checked: a question loop changes no files", () => {
    expect(setup().graph.progressChecked().has("turn")).toBe(false);
  });
});

describe("a bare resume re-parks (D2)", () => {
  test("resume with no answer: the same park stands on the same visit — nothing appended, no turn, no routing", async () => {
    const run = setup();
    await run.engine().start({ goal: "g" });
    const before = run.events().length;
    const res = await run.engine().resume();
    expect(res).toEqual({ state: "parked", node: "turn", reason: "Question 1?", code: "awaiting-answer" });
    expect(run.events()).toHaveLength(before);
    expect(run.events().some((e) => e.type === "attention-resolved")).toBe(false); // never a resume-sourced resolution
    // and again (a crash-recovery resume in a fresh process is the same call)
    expect(await run.engine().resume()).toMatchObject({ state: "parked", code: "awaiting-answer" });
    expect(run.events()).toHaveLength(before);
    expect(run.sent.has("turn@2")).toBe(false);
  });

  test("a log torn between the finish and its park re-asks through continueAfterFinish instead of routing", async () => {
    const run = setup();
    await run.engine().start({ goal: "g" });
    const lines = readFileSync(run.path, "utf8").trimEnd().split("\n");
    writeFileSync(run.path, lines.slice(0, -1).join("\n") + "\n"); // drop the attention-raised
    expect(replayState(run.events()).parked).toBeNull();
    const res = await run.engine().resume();
    expect(res).toMatchObject({ state: "parked", node: "turn", code: "awaiting-answer", reason: "Question 1?" });
    const tail = run.events().at(-1);
    expect(tail).toMatchObject({ type: "attention-raised", node: "turn", visit: 1, code: "awaiting-answer", page_scoped: true });
    expect(run.events().some((e) => e.type === "edge-taken" && e.from === "turn")).toBe(false);
    expect(starts(run.events(), "turn")).toEqual([1]);
  });

  test("a resume-sourced resolution (not an answer) never routes the question on", async () => {
    const run = setup();
    await run.engine().start({ goal: "g" });
    new EventLog(run.path).append({ type: "attention-resolved", node: "turn", visit: 1, reply: "resume", source: "resume" });
    const res = await run.engine().resume();
    expect(res).toMatchObject({ state: "parked", code: "awaiting-answer" });
    expect(starts(run.events(), "prep")).toEqual([1]);
  });
});

describe("the answer (R6b) and its routing (R6a)", () => {
  test("an answer routes on from the finished step — prep runs again, then the turn's NEXT visit carries the answer", async () => {
    const run = setup();
    await run.engine().start({ goal: "g" });
    const r = resolveReply(run.dir, { text: "", answer: { kind: "answer", typed: "It is a cache.", drawn: "added a box Cache" } }, { graphs: run.graphs });
    expect(r).toMatchObject({ ok: true, node: "turn", visit: 1, code: "awaiting-answer", rendered: true });
    const resolved = run.events().findLast((e) => e.type === "attention-resolved");
    expect(resolved).toMatchObject({ source: "operator", answer: { kind: "answer", typed: "It is a cache.", drawn: "added a box Cache" }, reply: "It is a cache. (drawn: added a box Cache)" });

    const res = await run.engine().resume();
    expect(res).toMatchObject({ state: "parked", node: "turn", code: "awaiting-answer", reason: "Question 2?" });
    const ev = run.events();
    expect(starts(ev, "prep")).toEqual([1, 2]); // routed through prep (feature:scene's place)
    expect(starts(ev, "turn")).toEqual([1, 2]); // never a second turn#1
    expect(ev.find((e) => e.type === "edge-taken" && e.from === "turn")).toMatchObject({ to: "prep" });
    const prompt = run.sent.get("turn@2")!;
    expect(prompt).toContain("## The operator answered your question\nThe operator answered your question: they answered it.");
    expect(prompt).toContain("Typed part (the operator's own words):\n> It is a cache.");
    expect(prompt).toContain("Drawn part (what they changed in the drawing):\n> added a box Cache");
    expect(prompt).not.toContain("The previous attempt at this step failed"); // not the v2 retry wording
    expect(run.sent.get("turn@1")).not.toContain("operator answered");
    const render = ev.find((e) => e.type === "prompt-rendered" && e.node === "turn" && e.visit === 2);
    expect(render).toMatchObject({ suffix_version: 14, answered: resolved!.seq });
  });

  test("Skip with blank text is a kind-only answer: accepted, and the next visit is told it was skipped", async () => {
    const run = setup();
    await run.engine().start({ goal: "g" });
    const r = resolveReply(run.dir, { text: "", answer: { kind: "skip" } }, { graphs: run.graphs });
    expect(r).toMatchObject({ ok: true, rendered: true });
    expect(run.events().findLast((e) => e.type === "attention-resolved")).toMatchObject({ reply: "[Skip]", answer: { kind: "skip", typed: "", drawn: "" } });
    await run.engine().resume();
    const prompt = run.sent.get("turn@2")!;
    expect(prompt).toContain("The operator answered your question: they skipped it");
    expect(prompt).toContain("Kind: skip");
    expect(prompt).toContain("Typed part (the operator's own words):\n(none)");
  });

  test("a plain text reply is a typed answer", async () => {
    const run = setup();
    await run.engine().start({ goal: "g" });
    expect(resolveReply(run.dir, "Because it is shared", { graphs: run.graphs })).toMatchObject({ ok: true, rendered: true });
    expect(run.events().findLast((e) => e.type === "attention-resolved")).toMatchObject({ answer: { kind: "answer", typed: "Because it is shared", drawn: "" } });
  });

  test("refused by name: a kind outside the four, a blank answer, and a structured answer to any other park", async () => {
    const run = setup();
    await run.engine().start({ goal: "g" });
    const before = run.events().length;
    const bad = resolveReply(run.dir, { text: "", answer: { kind: "maybe" } }, { graphs: run.graphs });
    expect(bad).toMatchObject({ ok: false, malformed: true, code: "awaiting-answer" });
    expect((bad as { message: string }).message).toContain("kind must be one of answer, skip, show-me, look-again");
    expect(resolveReply(run.dir, { text: "  ", answer: { kind: "answer", typed: " " } }, { graphs: run.graphs })).toMatchObject({ ok: false, malformed: true });
    expect(resolveReply(run.dir, "", { graphs: run.graphs })).toMatchObject({ ok: false, message: "an answer must say something — or skip the question" });
    expect(run.events()).toHaveLength(before);

    const failed = setup({ question: () => "" });
    await failed.engine().start({ goal: "g" }); // parks attempt-failed
    const wrong = resolveReply(failed.dir, { text: "x", answer: { kind: "skip" } }, { graphs: failed.graphs });
    expect(wrong).toMatchObject({ ok: false, malformed: true, code: "attempt-failed", message: "this park is not waiting for an answer to a question — reply with text" });
  });

  test("a jump drops an answer the run has moved away from", async () => {
    const run = setup();
    await run.engine().start({ goal: "g" });
    resolveReply(run.dir, { text: "", answer: { kind: "show-me" } }, { graphs: run.graphs });
    expect(replayState(run.events()).answerNote).toMatchObject({ node: "turn", answer: { kind: "show-me" } });
    new EventLog(run.path).append({ type: "operator-jump", to: "prep", by: "operator" } as never);
    expect(replayState(run.events()).answerNote).toBeNull();
  });

  test("an answer survives a crash inside the next visit of the asking step", async () => {
    const run = setup();
    await run.engine().start({ goal: "g" });
    resolveReply(run.dir, { text: "", answer: { kind: "look-again" } }, { graphs: run.graphs });
    const seq = run.events().at(-1)!.seq;
    // the runner got as far as turn#2's node-started and died
    const log = new EventLog(run.path);
    log.append({ type: "edge-taken", from: "turn", to: "prep" });
    log.append({ type: "node-started", node: "prep", visit: 2, attempt_id: "prep#2" });
    log.append({ type: "node-finished", node: "prep", visit: 2, status: "succeeded", writes: { "copilot.scene": "s2" } });
    log.append({ type: "edge-taken", from: "prep", to: "turn" });
    log.append({ type: "node-started", node: "turn", visit: 2, attempt_id: "turn#2" });
    expect(replayState(run.events()).answerNote).toMatchObject({ node: "turn", seq });
    await run.engine().resume();
    expect(run.sent.get("turn@2")).toContain("they asked you to look again");
  });
});

describe("reconstruction stays VERIFIED", () => {
  test("the answered visit's prompt reconstructs verified; a tampered answer does not", async () => {
    const run = setup();
    await run.engine().start({ goal: "g" });
    resolveReply(run.dir, { text: "", answer: { kind: "answer", typed: "line one\nline two", drawn: "" } }, { graphs: run.graphs });
    await run.engine().resume();
    const render = run.events().find((e) => e.type === "prompt-rendered" && e.node === "turn" && e.visit === 2) as Extract<LoggedEvent, { type: "prompt-rendered" }>;
    const rebuilt = reconstructRender(run.dir, render.rendered_hash)!;
    expect(rebuilt.verified).toBe(true);
    expect(rebuilt.text).toBe(run.sent.get("turn@2")!);
    const first = run.events().find((e) => e.type === "prompt-rendered" && e.node === "turn" && e.visit === 1) as Extract<LoggedEvent, { type: "prompt-rendered" }>;
    expect(reconstructRender(run.dir, first.rendered_hash)!.verified).toBe(true);

    writeFileSync(run.path, readFileSync(run.path, "utf8").replace('"typed":"line one\\nline two"', '"typed":"something else"'));
    expect(reconstructRender(run.dir, render.rendered_hash)!.verified).toBe(false);
  });
});

describe("the reply rule (rendersReply)", () => {
  const ask = (code: string) => ({ type: "attention-raised", node: "turn", visit: 1, reason: "Q?", code, seq: 1, ts: "" }) as never;
  test("an operator's kind-only reply to awaiting-answer renders as an answer; resume's never does", () => {
    expect(rendersReply(ask("awaiting-answer"), { node: "turn", reply: "[Skip]", source: "operator", answer: { kind: "skip", typed: "", drawn: "" } }))
      .toEqual({ answer: { kind: "skip", typed: "", drawn: "" } });
    expect(rendersReply(ask("awaiting-answer"), { node: "turn", reply: "resume", source: "resume" })).toBeNull();
    expect(rendersReply(ask("awaiting-answer"), { node: "other", reply: "x", source: "operator" })).toBeNull();
    // the retry rule is unchanged
    expect(rendersReply(ask("attempt-failed"), { node: "turn", reply: "do it", source: "operator" })).toEqual({ message: "do it" });
    expect(rendersReply(ask("attempt-failed"), { node: "turn", reply: "", source: "operator" })).toBeNull();
  });
  test("parseOperatorAnswer never throws and refuses what is not an answer", () => {
    expect(parseOperatorAnswer({ kind: "show-me" })).toEqual({ kind: "show-me", typed: "", drawn: "" });
    expect(parseOperatorAnswer({ kind: "answer", drawn: "a box" })).toEqual({ kind: "answer", typed: "", drawn: "a box" });
    for (const bad of [null, "skip", [], { kind: "nope" }, { kind: "answer" }, { kind: "skip", typed: 3 }]) expect(parseOperatorAnswer(bad)).toBeNull();
    expect(answerReplyText({ kind: "look-again", typed: "", drawn: "" })).toBe("[Look again]");
  });
});

describe("quiet on every log-derived surface (D4)", () => {
  test("a page-scoped question is waiting, not needs-input — Runs list, run page and the feature rollup", async () => {
    const run = setup();
    await run.engine().start({ goal: "g" });
    const status = deriveStatus(run.events());
    expect(status.status).toBe("waiting");
    expect(status.ask?.code).toBe("awaiting-answer"); // kept, so the run page can still answer it
    const summary = deriveSummary("r", run.events());
    expect(summary).toMatchObject({ status: "waiting", waiting_since: null, needs_input_reason: null });
    expect(rollupStatus([summary.status, "running"])?.status).not.toBe("needs-input");
    expect(parkSummary({ code: "awaiting-answer", node: "turn", ask: status.ask!.ask })).toMatchObject({ label: "Question", title: "Question 1?" });
  });

  test("another park on the same quiet graph still turns the run amber", async () => {
    const run = setup({ question: () => "" });
    await run.engine().start({ goal: "g" });
    expect(deriveSummary("r", run.events())).toMatchObject({ status: "needs-input" });
  });

  test("isPageScoped is the one predicate", () => {
    expect(isPageScoped({ page_scoped: true })).toBe(true);
    for (const x of [{}, { page_scoped: false }, null, undefined]) expect(isPageScoped(x as never)).toBe(false);
  });
});

// ---- through the real entrypoint: CLI resume, CLI reply --kind, and the viewer's Retry ----------

const MAIN = join(import.meta.dir, "..", "cli", "main.ts");
const CORE = join(import.meta.dir, "..", "core", "graph");

/** a HOWDAH_HOME holding the asker graph as a LOCAL graph and one run parked on its question */
function cliRun() {
  const home = mkdtempSync(join(tmpdir(), "howdah-asker-cli-"));
  mkdirSync(join(home, "graphs"), { recursive: true });
  mkdirSync(join(home, "prompts"), { recursive: true });
  writeFileSync(join(home, "prompts", "asker.turn.md"), `---\nid: asker.turn\nversion: 1\n---\nAsk about {{ context.goal }}.\n`);
  writeFileSync(join(home, "graphs", "asker.ts"), `import { defineGraph } from ${JSON.stringify(CORE)};
export const g = defineGraph<any>({
  name: "asker", entry: "turn", inputs: ["goal"], pageScopedParks: ["awaiting-answer"],
  nodes: {
    turn: { kind: "agent", prompt: "asker.turn", reads: ["goal"], writes: { question: { scope: "sticky" } }, awaitsAnswer: true },
    done: { kind: "terminal", outcome: "success" },
  },
  edges: [{ from: "turn", to: "turn" }],
});
`);
  const runDir = join(home, "runs", "r1");
  const path = join(runDir, "run.jsonl");
  const log = new EventLog(path);
  // pinned at start, as a real start does (otherwise resume late-pins it, HOW-78)
  mkdirSync(join(runDir, "prompts"), { recursive: true });
  writeFileSync(join(runDir, "prompts", "asker.turn.md"), readFileSync(join(home, "prompts", "asker.turn.md"), "utf8"));
  log.append({ type: "run-started", graph: "asker", inputs: { goal: "g" }, pinned_prompts: { "asker.turn": 1 } as never });
  log.append({ type: "node-started", node: "turn", visit: 1, attempt_id: "turn#1" });
  log.appendAll([
    { type: "node-finished", node: "turn", visit: 1, status: "succeeded", writes: { question: "What is it for?" } },
    { type: "attention-raised", node: "turn", visit: 1, reason: "What is it for?", code: "awaiting-answer", ask: { kind: "answer", question: "What is it for?" }, page_scoped: true },
  ]);
  return { home, runDir, path, events: () => readLog(path) };
}

async function cli(home: string, args: string[]) {
  const proc = Bun.spawn(["bun", MAIN, ...args], { env: { ...process.env, HOWDAH_HOME: home, HOWDAH_STUB: "1" }, stdout: "pipe", stderr: "pipe" });
  await proc.exited;
  return { code: proc.exitCode, stdout: await new Response(proc.stdout).text(), stderr: await new Response(proc.stderr).text() };
}

describe("through the entrypoint", () => {
  test("CLI resume re-parks the same question — no turn, no edge, no resume resolution — and its record is quiet", async () => {
    const run = cliRun();
    const before = run.events().length;
    const r = await cli(run.home, ["resume", "r1"]);
    expect(r.code).toBe(0);
    expect(run.events()).toHaveLength(before);
    const { AttentionCenter } = await import("./attention");
    const records = new AttentionCenter(join(run.home, "attention"), []).pending();
    expect(records).toEqual([expect.objectContaining({ id: "r1:turn:1", page_scoped: true })]);
    const { inboxItems } = await import("./attention-inbox");
    expect(inboxItems({ runsDir: join(run.home, "runs"), attentionDir: join(run.home, "attention") })).toEqual([]);
  }, 30000);

  test("CLI reply --kind skip with no text is an answer", async () => {
    const run = cliRun();
    writeFileSync(join(run.runDir, "runner.pid"), String(process.pid)); // a live runner: no resume is kicked
    const r = await cli(run.home, ["reply", "r1", "--kind", "skip"]);
    expect(r.code).toBe(0);
    expect(run.events().at(-1)).toMatchObject({ type: "attention-resolved", source: "operator", reply: "[Skip]", answer: { kind: "skip", typed: "", drawn: "" } });
  }, 30000);

  test("the viewer's Retry (POST /resume) re-parks the same visit", async () => {
    const run = cliRun();
    const before = run.events().length;
    const { createHowdahServer } = await import("../web/server");
    const { withApiToken } = await import("../web/test-token");
    const fetch = withApiToken(globalThis.fetch);
    let resumed: Promise<unknown> = Promise.resolve();
    const server = createHowdahServer({
      runsDir: join(run.home, "runs"), attentionDir: join(run.home, "attention"), port: 0,
      // the route's own launch, made awaitable: the same CLI resume it spawns
      resumeRun: (id) => { resumed = cli(run.home, ["resume", id]); },
    });
    try {
      const res = await fetch(`http://localhost:${server.port}/api/runs/r1/resume`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
      expect(res.status).toBe(202);
      await resumed;
      expect(run.events()).toHaveLength(before);
      expect(replayState(run.events()).parked).toMatchObject({ node: "turn", visit: 1, code: "awaiting-answer" });
      // and GET /api/attention — the nav count, the browser Notification and the chime — leaves it out
      expect(await (await fetch(`http://localhost:${server.port}/api/attention`)).json()).toEqual([]);
    } finally {
      server.stop(true);
    }
  }, 30000);
});
