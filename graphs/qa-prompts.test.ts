/**
 * HOW-117: the QA pair in the built-in graphs.
 *
 *   - THE COPIES ARE THE ORIGINALS PLUS ONE BLOCK. `ticket.local_review_qa`, `delivery.publish_qa`
 *     and `stacked.publish_qa` minus their trailing `{{#if context.qa_case}}…{{/if}}` equal their
 *     originals byte for byte, so an empty case renders exactly as before (the render half is held
 *     in feature-additive.test.ts against the unregenerated fixture).
 *   - WITH a case the PR description is asked for "QA run by this PR", fed the result.
 *   - implement-ticket routes evidence → qa.replay → local_review with no case (qa.run never
 *     starts), through qa.run with one, and skips it for a case it cannot read — with the REAL
 *     `qa:replay` built-in deciding.
 *   - qa-flow: an empty or garbage case is not-checked and the run still finishes.
 *   - `browser` is validated, carried through a spec, and refused when a draft adds one.
 */
import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { splitFrontMatter } from "../core/template";
import { defineGraph } from "../core/graph";
import { buildGraph, draftRuleProblems, parseGraphSpec, type GraphSpec } from "../core/graph-spec";
import { Engine, type AttemptResult, type ExecArgs } from "../engine/run";
import { qaReplayExecutor } from "../engine/executors/qa";
import { NO_CASE_REASON } from "../core/qa";
import { inputDefaults } from "../core/graph";
import { renderContext, renderNode } from "./feature-renders";
import { implementTicket, spec as ticketSpec } from "./implement-ticket";
import { implementStacked } from "./implement-stacked";
import { qaFlow } from "./qa-flow";
import { trackerFacts } from "../core/tracker";

const PROMPTS = join(import.meta.dir, "..", "prompts");
const body = (id: string) => splitFrontMatter(readFileSync(join(PROMPTS, `${id}.md`), "utf8")).body;
const QA_BLOCK = /\{\{#if context\.qa_case\}\}(?:(?!\{\{#if)[\s\S])*\{\{\/if\}\}$/;

describe("the QA prompt copies", () => {
  for (const [copy, original] of [["ticket.local_review_qa", "ticket.local_review"], ["delivery.publish_qa", "delivery.publish"], ["stacked.publish_qa", "stacked.publish"]] as const)
    test(`${copy} is ${original} plus exactly one trailing QA block`, () => {
      const b = body(copy);
      expect(b).toMatch(QA_BLOCK);
      expect(b.replace(QA_BLOCK, "")).toBe(body(original));
    });

  test("with a case, publish asks for 'QA run by this PR' and is given the result; local_review is given it as evidence", () => {
    const qaCase = JSON.stringify({ path: "/", steps: [{ do: "open", expect: "ok" }] });
    const result = { status: "fail", steps: [{ step: 1, do: "open", expect: "ok", verdict: "fail", reason: "blank page" }] };
    const defaults = { ...inputDefaults(implementTicket.def), qa_case: qaCase };
    const values = (id: string) => ({ ...renderContext(implementTicket, id, "01-slugify", "filled", new Set(Object.keys(defaults))), "qa.result": result });
    const publish = renderNode(implementTicket, "delivery.publish", values("delivery.publish"), defaults);
    expect(publish).toContain("## QA run by this PR");
    expect(publish).toContain('"reason":"blank page"');
    const review = renderNode(implementTicket, "implementation.local_review", values("implementation.local_review"), defaults);
    expect(review).toContain("## The QA case, run by the harness");
    expect(review).toContain('"verdict":"fail"');
    const stacked = renderNode(implementStacked, "delivery.publish", { ...renderContext(implementStacked, "delivery.publish", "01-slugify", "filled", new Set(Object.keys(defaults))), "qa.result": result }, defaults);
    expect(stacked).toContain("## QA run by this PR");
  });
});

const ok = (writes: Record<string, unknown> = {}): AttemptResult => ({ status: "succeeded", writes });

/** implement-ticket driven to its first local review, with the real qa:replay */
async function toReview(qa_case: string) {
  const dir = mkdtempSync(join(tmpdir(), "howdah-qa-route-"));
  const order: string[] = [];
  let reviewSaw: unknown;
  const replay = qaReplayExecutor();
  const engine = new Engine(implementTicket, {
    dir, promptsDir: PROMPTS,
    executors: {
      worktree: async (a) => (order.push(a.nodeId), ok({ "worktree.verify_command": "", "worktree.preview_paths": "", "worktree.setup_command": "", "worktree.preview_command": "", ...trackerFacts("linear") })),
      command: async (a: ExecArgs) => {
        order.push(a.nodeId);
        if (a.nodeId === "qa.replay") return replay(a);
        if (a.nodeId === "verify.run") return ok({ "verify.result": { outcome: "not-checked", output_tail: "", reason: "stub" } });
        return ok({ "evidence.items": { outcome: "not-checked", items: [], reason: "stub" } });
      },
      agent: async (a: ExecArgs) => {
        order.push(a.nodeId);
        switch (a.nodeId) {
          case "implementation.criteria": return ok({ acceptance: [] });
          case "implementation.plan": return ok({ implementation_plan: "p" });
          case "implementation.reproduce": return ok({ repro: { required: false, reason: "stub" } });
          case "implementation.implement": return ok({ implementation_summary: "s" });
          case "qa.run": return ok({ "qa.result": { status: "pass", steps: [] } });
          case "implementation.local_review": reviewSaw = a.reads["qa.result"]; return { status: "failed", writes: {}, reason: "stop here" };
          default: throw new Error(`unexpected ${a.nodeId}`);
        }
      },
    },
  });
  await engine.start({ goal: "g", work: "w", qa_case });
  return { order, reviewSaw };
}

describe("implement-ticket routes on the QA case (FC-9)", () => {
  test("no case: evidence → qa.replay → local_review, qa.run never starts, and the review sees not-checked", async () => {
    const { order, reviewSaw } = await toReview("");
    expect(order.slice(-3)).toEqual(["implementation.evidence", "qa.replay", "implementation.local_review"]);
    expect(order).not.toContain("qa.run");
    expect(reviewSaw).toEqual({ status: "not-checked", reason: NO_CASE_REASON, steps: [] });
  });
  test("a case: qa.run runs before the review", async () => {
    const { order } = await toReview(JSON.stringify({ path: "/", steps: [{ do: "open", expect: "ok" }] }));
    expect(order.slice(-4)).toEqual(["implementation.evidence", "qa.replay", "qa.run", "implementation.local_review"]);
  });
  test("a case it cannot read: not-checked with why, and qa.run is skipped", async () => {
    const { order, reviewSaw } = await toReview("{broken");
    expect(order).not.toContain("qa.run");
    expect(reviewSaw).toMatchObject({ status: "not-checked", reason: expect.stringContaining("not JSON") });
  });
});

describe("qa-flow", () => {
  for (const [label, qa_case] of [["empty", ""], ["garbage", "{nope"]] as const)
    test(`an ${label} case is not-checked, and the run cleans up and finishes`, async () => {
      const dir = mkdtempSync(join(tmpdir(), "howdah-qa-flow-"));
      const seen: string[] = [];
      const replay = qaReplayExecutor();
      const engine = new Engine(qaFlow, {
        dir, promptsDir: PROMPTS,
        executors: {
          worktree: async (a) => (seen.push(a.nodeId), ok(a.nodeId === "cleanup" ? { "worktree.clean": true } : {})),
          command: async (a) => (seen.push(a.nodeId), replay(a)),
          agent: async (a) => { throw new Error(`no agent should run (${a.nodeId})`); },
        },
      });
      expect(await engine.start({ goal: "Open a run", work: "w", qa_case, flow: "f-1" })).toEqual({ state: "finished", outcome: "success" });
      expect(seen).toEqual(["create_worktree", "qa.replay", "cleanup"]);
    });

  test("its QA step is implement-ticket's: the same prompt, browser, changing no files", () => {
    expect(qaFlow.def.nodes["qa.run"]).toMatchObject({ kind: "agent", prompt: "qa.run", browser: true, changesFiles: false });
    expect(qaFlow.def.optionalInputs).toEqual({ feature: "" });
    expect([...qaFlow.def.inputs].sort()).toEqual(["flow", "goal", "qa_case", "work"]);
  });
});

describe("the browser flag", () => {
  interface Ctx { goal: string; out: string }
  const g = (extra: object) => defineGraph<Ctx>({
    name: "b", entry: "qa", inputs: ["goal"],
    nodes: { qa: { kind: "agent", prompt: "qa.run", reads: ["goal"], writes: { out: { scope: "sticky" } }, browser: true, ...extra } as never, done: { kind: "terminal", outcome: "success" } },
    edges: [{ from: "qa", to: "done" }],
  }).validate().structural;

  test("a browser step must change no files, and may be neither read-only nor restricted to tools", () => {
    expect(g({ changesFiles: false })).toEqual([]);
    expect(g({}).join("\n")).toContain("must declare changesFiles: false");
    expect(g({ changesFiles: false, readOnly: true }).join("\n")).toContain("cannot be readOnly");
    expect(g({ changesFiles: false, tools: { allow: ["Read"] } }).join("\n")).toContain("cannot declare tools");
  });

  test("a spec carries it both ways, and a draft may keep its base's QA step but not add one", () => {
    const parsed = parseGraphSpec(JSON.parse(JSON.stringify(ticketSpec)));
    expect(parsed.ok && parsed.spec.nodes.find((n) => n.id === "qa.run")).toMatchObject({ browser: true });
    expect(buildGraph(ticketSpec).def.nodes["qa.run"]).toMatchObject({ browser: true });
    const browserProblem = (spec: GraphSpec) => draftRuleProblems(spec, ticketSpec).filter((p) => p.message.includes("browser"));
    expect(browserProblem(ticketSpec)).toEqual([]);
    const renamed: GraphSpec = { ...ticketSpec, nodes: ticketSpec.nodes.map((n) => (n.id === "qa.run" ? { ...n, id: "qa.mine" } : n)) };
    expect(browserProblem(renamed).map((p) => p.node)).toEqual(["qa.mine"]);
  });
});
