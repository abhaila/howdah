/**
 * implement-ticket loop bounds (system-map 0.3 / T5): every agent-driven review loop parks
 * with a maxVisits reason instead of spinning to maxSteps, and an operator jump after that
 * park gets a fresh budget — visit numbers keep climbing, because they are identity.
 * Each park is asserted by its code (system-map 0.2), not only its reason text.
 */
import { describe, expect, test } from "bun:test";
import { cpSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { implementTicket, spec, type PrState } from "./implement-ticket";
import { buildGraph, type GraphSpec } from "../core/graph-spec";
import { Engine, type AttemptResult, type EngineOpts } from "../engine/run";
import type { LoggedEvent } from "../log/events";
import type { VerifyResult } from "../core/verify";
import type { Graph } from "../core/graph";
import { reconstructRender } from "../prompts/library";
import { templateReads } from "../core/template-refs";
import { pinnedBody, renderNode } from "./feature-renders";
import { implementSlice } from "./implement-slice";
import { improveCodebase } from "./improve-codebase";
import { implementStacked } from "./implement-stacked";
import { DEFAULT_CONTEXT_CAP, RENDER_VERSION, SUFFIX_VERSION, assemblePrompt, expandIncludes, renderTemplate, splitFrontMatter } from "../core/template";
import { trackerFacts } from "../core/tracker";

const VERIFY_PASS: VerifyResult = { outcome: "pass", command: "bun test", exit_code: 0, commit: "abc123", dirty: false, output_tail: "12 pass" };

const PROMPTS = join(dirname(import.meta.dir), "prompts");
const ok = (writes: Record<string, unknown> = {}): AttemptResult => ({ status: "succeeded", writes });

interface Script {
  localReview: () => "pass" | "reject";
  /** HOW-40: what verify.run publishes (default: a pass) */
  verify?: () => VerifyResult;
  /** HOW-84: what delivery.verify publishes after a changed repair (default: `verify`'s) */
  repairVerify?: () => VerifyResult;
  /** HOW-51: does the reviewer flip the criterion? default yes */
  flips?: boolean;
  repairReview?: () => "pass" | "reject";
  pr?: () => PrState;
  /** HOW-15: what create_worktree publishes from the workspace config (default: every key "") */
  env?: Partial<Record<"worktree.verify_command" | "worktree.preview_paths" | "worktree.setup_command" | "worktree.preview_command" | "tracker.linear" | "tracker.github" | "tracker.none", string>>;
}

/** stub every executor kind; agent prompts are recorded per `node@visit` */
function engineFor(dir: string, script: Script, prompts: Map<string, string>, extra: Partial<EngineOpts> = {}, graph: Graph<any> = implementTicket): Engine {
  return new Engine(graph, {
    dir,
    promptsDir: PROMPTS,
    ...extra,
    executors: {
      worktree: async ({ nodeId }) => ok(nodeId.startsWith("cleanup") ? { "worktree.clean": true } : { "worktree.verify_command": "", "worktree.preview_paths": "", "worktree.setup_command": "", "worktree.preview_command": "", ...trackerFacts("linear"), ...script.env }),
      // verify, the evidence capture, the repair check and the probe are the command steps; each
      // publishes its own fact. HOW-75: every stubbed repair "changed" something, so the loops
      // below go round through review_repairs and publish as they always did
      command: async ({ nodeId }) =>
        nodeId === "delivery.auto_merge" // HOW-82: publishes nothing
          ? ok()
          : nodeId === "delivery.repair_check"
          ? ok({ "repair.changed": true })
          : nodeId === "verify.run"
          ? ok({ "verify.result": script.verify?.() ?? VERIFY_PASS })
          : nodeId === "delivery.verify"
          ? ok({ "verify.result": script.repairVerify?.() ?? script.verify?.() ?? VERIFY_PASS })
          : nodeId === "implementation.evidence"
          ? ok({ "evidence.items": { outcome: "not-checked", items: [], reason: "stub" } })
          // HOW-117: no QA case in these scripts — qa.replay publishes not-checked and routes on
          : nodeId === "qa.replay"
          ? ok({ "qa.result": { status: "not-checked", reason: "no QA case for this slice", steps: [] } })
          : ok({ "pr.state": script.pr?.() ?? "OPEN" }),
      wait: async () => ok(),
      agent: async ({ nodeId, visit, renderedPrompt }) => {
        prompts.set(`${nodeId}@${visit}`, renderedPrompt ?? "");
        switch (nodeId) {
          case "implementation.plan":
          case "implementation.plan_review":
            return ok({ implementation_plan: "plan" });
          case "implementation.implement":
          case "implementation.implement_review":
            return ok({ implementation_summary: "summary" });
          case "implementation.criteria":
            return ok({ acceptance: [{ id: "ac-1", text: "the bug is fixed", source: "plan", passes: false, evidence: null }] });
          case "implementation.reproduce":
            // HOW-85: these scripts are not about the reproduction; the stubbed verify carries none
            return ok({ repro: { required: false, reason: "stub" } });
          case "implementation.local_review":
            // a passing review flips the one criterion on the (stubbed) passing tests
            return ok({
              review_verdict: script.localReview(), review_findings: ["nit"],
              acceptance: [script.flips === false
                ? { id: "ac-1", text: "the bug is fixed", source: "plan", passes: false, evidence: null }
                : { id: "ac-1", text: "the bug is fixed", source: "plan", passes: true, evidence: { kind: "verify.result" } }],
            });
          case "implementation.report":
            return ok({ change_map: { title: "login fix", summary: "fixes login", components: [] } });
          case "delivery.publish":
            return ok({ publication_summary: "pr opened" });
          case "delivery.review_repairs":
            return ok({ review_verdict: script.repairReview?.() ?? "pass", review_findings: ["nit"] });
          case "delivery.fix_ci":
          case "delivery.address_reviews":
          case "delivery.resolve_conflicts":
          case "delivery.revise_repairs":
            return ok({ repair_summary: "repaired" });
          case "complete_ticket":
            return ok({ completion_summary: "done" });
          default:
            throw new Error(`unexpected node ${nodeId}`);
        }
      },
    },
  });
}

const lastPark = (events: LoggedEvent[]) => events.filter((e) => e.type === "attention-raised").at(-1);

const started = (events: LoggedEvent[], node: string): number[] =>
  events.flatMap((e) => (e.type === "node-started" && e.node === node ? [e.visit] : []));

function expectNoDuplicateAttempts(events: LoggedEvent[]): void {
  const ids = events.flatMap((e) => (e.type === "node-started" ? [`${e.node}@${e.visit}`] : []));
  expect(new Set(ids).size).toBe(ids.length);
}

const INPUTS = { goal: "fix the login bug", work: "TICKET-1" };
const tmp = () => mkdtempSync(join(tmpdir(), "howdah-it-"));

describe("a repair that changed the worktree is re-verified before it is reviewed (HOW-84)", () => {
  test("fix_ci → repair_check → delivery.verify → review_repairs, whose prompt carries the repair's own verify result", async () => {
    const prompts = new Map<string, string>();
    const states: PrState[] = ["CI_FAILED", "MERGED"];
    const red: VerifyResult = { outcome: "fail", command: "bun test", exit_code: 1, commit: "def456", dirty: false, output_tail: "1 fail: login rejects a valid token" };
    const engine = engineFor(tmp(), { localReview: () => "pass", pr: () => states.shift() ?? "MERGED", repairVerify: () => red }, prompts);
    expect(await engine.start(INPUTS)).toEqual({ state: "finished", outcome: "success" });
    const order = engine.log.read().flatMap((e) => (e.type === "node-started" && e.node.startsWith("delivery.") && !["delivery.probe_pr", "delivery.auto_merge"].includes(e.node) ? [e.node] : []));
    expect(order).toEqual(["delivery.publish", "delivery.fix_ci", "delivery.repair_check", "delivery.verify", "delivery.review_repairs", "delivery.publish"]);
    const review = prompts.get("delivery.review_repairs@1") ?? "";
    expect(review).toContain("## Behaviour: the workspace's tests");
    expect(review).toContain("1 fail: login rejects a valid token");
  });
});

describe("the PR description discloses the harness's own test run (HOW-113)", () => {
  test("delivery.publish is shown verify.result: the HEAD outcome, its failing output, the base outcome and every integrity finding", async () => {
    const prompts = new Map<string, string>();
    const red: VerifyResult = {
      outcome: "fail", command: "bun test", exit_code: 1, commit: "def456", dirty: false,
      output_tail: "1 fail: HOW113 session cookie survives logout",
      base: { outcome: "pass", commit: "b45e000", ref: "origin/main", output_tail: "12 pass" },
      integrity: { checked: true, base_commit: "b45e000", findings: [{ kind: "deleted-test", file: "auth/how113-logout.test.ts", detail: "test file deleted" }] },
    };
    const engine = engineFor(tmp(), { localReview: () => "pass", pr: () => "MERGED", verify: () => red }, prompts);
    expect(await engine.start(INPUTS)).toEqual({ state: "finished", outcome: "success" });
    const publish = prompts.get("delivery.publish@1") ?? "";
    expect(publish).toContain("1 fail: HOW113 session cookie survives logout");
    expect(publish).toContain("b45e000");
    expect(publish).toContain("auth/how113-logout.test.ts");
    expect(publish).toContain("deleted-test");
  });

  test("a not-checked verify result reaches delivery.publish with its reason", async () => {
    const prompts = new Map<string, string>();
    const unrun: VerifyResult = { outcome: "not-checked", output_tail: "", reason: "HOW113: no verify command is configured for this workspace" };
    const engine = engineFor(tmp(), { localReview: () => "pass", pr: () => "MERGED", verify: () => unrun, flips: false }, prompts);
    expect(await engine.start(INPUTS)).toEqual({ state: "finished", outcome: "success" });
    expect(prompts.get("delivery.publish@1") ?? "").toContain("HOW113: no verify command is configured for this workspace");
  });

  test("the rendered publish prompt opens the testing notes with the result and reconstructs VERIFIED", async () => {
    const dir = tmp();
    const prompts = new Map<string, string>();
    const engine = engineFor(dir, { localReview: () => "pass", pr: () => "MERGED" }, prompts);
    expect(await engine.start(INPUTS)).toEqual({ state: "finished", outcome: "success" });
    const sent = prompts.get("delivery.publish@1") ?? "";
    expect(sent).toContain("## The harness's own test run");
    expect(sent).toContain("Tests run by the harness");
    const render = engine.log.read().find((e): e is Extract<LoggedEvent, { type: "prompt-rendered" }> => e.type === "prompt-rendered" && e.node === "delivery.publish")!;
    expect(render.context_read["verify.result"]).toEqual(VERIFY_PASS);
    expect(reconstructRender(dir, render.rendered_hash)).toMatchObject({ verified: true, text: sent });
  });

  test("after a changed repair, publish is shown delivery.verify's result, not the first run's", async () => {
    const prompts = new Map<string, string>();
    const states: PrState[] = ["CI_FAILED", "MERGED"];
    const repaired: VerifyResult = { outcome: "pass", command: "bun test", exit_code: 0, commit: "f1x0113", dirty: false, output_tail: "HOW113 repaired suite: 13 pass" };
    const engine = engineFor(tmp(), { localReview: () => "pass", pr: () => states.shift() ?? "MERGED", repairVerify: () => repaired }, prompts);
    expect(await engine.start(INPUTS)).toEqual({ state: "finished", outcome: "success" });
    expect(prompts.get("delivery.publish@1")).not.toContain("HOW113 repaired suite");
    const second = prompts.get("delivery.publish@2") ?? "";
    expect(second).toContain("HOW113 repaired suite: 13 pass");
    expect(second).toContain("f1x0113");
  });

  test("v6 is v5 plus exactly the new section — nothing else in the prompt moved (and v7 is v6 to a linear workspace)", () => {
    const body = (text: string) => text.replace(/^---\n[\s\S]*?\n---\n/, "");
    const v5 = readFileSync(join(import.meta.dir, "fixtures", "delivery.publish.v5.md"), "utf8");
    const v7 = readFileSync(join(PROMPTS, "delivery.publish.md"), "utf8");
    expect(v5).toContain("version: 5\n");
    expect(v7).toContain("version: 7\n");
    // HOW-143: v7 wraps the two Linear sentences in `tracker.linear` blocks and adds GitHub
    // twins. As a linear workspace renders it — that block's body kept, the others gone — it
    // is v6's text, which is what the v5 comparison below was written against
    const asLinear = (text: string) =>
      text.replace(/\{\{#if context\.tracker\.linear\}\}([\s\S]*?)\{\{\/if\}\}/g, "$1").replace(/\{\{#if context\.tracker\.(github|none)\}\}[\s\S]*?\{\{\/if\}\}/g, "");
    expect(body(v7)).toContain("{{#if context.tracker.linear}}");
    const v6 = asLinear(body(v7));
    expect(v6).not.toContain("tracker.");
    const section = /\n## The harness's own test run\n[\s\S]*?beside the findings\.\n/;
    expect(v6).toMatch(section);
    expect(v6.replace(section, "")).toBe(body(v5));
  });

  test("a run that pinned v5 still reconstructs VERIFIED from its own pinned copy", async () => {
    // a prompts dir where delivery.publish is still v5 — what a run started before HOW-113 pinned
    const old = mkdtempSync(join(tmpdir(), "howdah-it-v5-"));
    cpSync(PROMPTS, old, { recursive: true });
    // HOW-117: implement-ticket's publish now pins the QA copy, so the old text stands in for it
    writeFileSync(join(old, "delivery.publish_qa.md"), readFileSync(join(import.meta.dir, "fixtures", "delivery.publish.v5.md"), "utf8").replace("id: delivery.publish\n", "id: delivery.publish_qa\n"));
    const dir = tmp();
    const prompts = new Map<string, string>();
    const engine = engineFor(dir, { localReview: () => "pass", pr: () => "MERGED" }, prompts, { promptsDir: old });
    expect(await engine.start(INPUTS)).toEqual({ state: "finished", outcome: "success" });
    const sent = prompts.get("delivery.publish@1") ?? "";
    expect(sent).not.toContain("## The harness's own test run");
    expect(readFileSync(join(dir, "prompts", "delivery.publish_qa.md"), "utf8")).toContain("version: 5\n");
    const render = engine.log.read().find((e): e is Extract<LoggedEvent, { type: "prompt-rendered" }> => e.type === "prompt-rendered" && e.node === "delivery.publish")!;
    expect(reconstructRender(dir, render.rendered_hash)).toMatchObject({ verified: true, text: sent });
  });

  test("implement-stacked's publish pins the section through its include of delivery.publish@7", async () => {
    const { implementStacked } = await import("./implement-stacked");
    const dir = tmp();
    const engine = new Engine(implementStacked, {
      dir, promptsDir: PROMPTS,
      executors: { command: async () => ({ status: "failed", reason: "stop at the first step", writes: {} }) },
    });
    await engine.start({ ...INPUTS, deps: "[]" });
    const startedEv = engine.log.read().find((e) => e.type === "run-started");
    expect(startedEv?.type === "run-started" && startedEv.pinned_includes?.["stacked.publish_qa"]).toMatchObject({ "delivery.publish": 7 });
    const pinned = readFileSync(join(dir, "prompts", "stacked.publish_qa.md"), "utf8");
    expect(pinned).toContain("## The harness's own test run\n");
    expect(pinned).toContain("\n{{ context.verify.result }}\n");
  });
});

describe("implement-ticket loop bounds (system-map 0.3)", () => {
  test("an always-rejecting local reviewer parks the plan_review loop after 3 visits", async () => {
    const engine = engineFor(tmp(), { localReview: () => "reject" }, new Map());
    const result = await engine.start(INPUTS);
    expect(result).toMatchObject({ state: "parked", node: "implementation.plan_review", code: "max-visits" });
    expect((result as any).reason).toContain("maxVisits");
    expect(lastPark(engine.log.read())).toMatchObject({ node: "implementation.plan_review", code: "max-visits" });
    expect(started(engine.log.read(), "implementation.plan_review")).toEqual([1, 2, 3]);
  });

  test("an always-rejecting repair reviewer parks review_repairs ⇄ revise_repairs after 3 revisions", async () => {
    const engine = engineFor(tmp(), { localReview: () => "pass", repairReview: () => "reject", pr: () => "CI_FAILED" }, new Map());
    const result = await engine.start(INPUTS);
    expect(result).toMatchObject({ state: "parked", node: "delivery.revise_repairs", code: "max-visits" });
    expect((result as any).reason).toContain("maxVisits");
    expect(lastPark(engine.log.read())).toMatchObject({ node: "delivery.revise_repairs", code: "max-visits" });
    expect(started(engine.log.read(), "delivery.revise_repairs")).toEqual([1, 2, 3]);
  });

  test("CI that never goes green parks the repair → publish cycle after 5 publishes", async () => {
    const engine = engineFor(tmp(), { localReview: () => "pass", repairReview: () => "pass", pr: () => "CI_FAILED" }, new Map());
    const result = await engine.start(INPUTS);
    expect(result).toMatchObject({ state: "parked", node: "delivery.publish", code: "max-visits" });
    expect((result as any).reason).toContain("maxVisits");
    expect(lastPark(engine.log.read())).toMatchObject({ node: "delivery.publish", code: "max-visits" });
    expect(started(engine.log.read(), "delivery.publish")).toEqual([1, 2, 3, 4, 5]);
  });

  test("the probe_pr ⇄ wait poll stays unbounded by maxVisits (it waits on a human reviewer)", async () => {
    const engine = engineFor(tmp(), { localReview: () => "pass", pr: () => "OPEN" }, new Map(), { maxSteps: 60 });
    const result = await engine.start(INPUTS);
    expect(result).toMatchObject({ state: "parked", code: "max-steps" });
    expect((result as any).reason).toContain("maxSteps");
    expect(started(engine.log.read(), "delivery.probe_pr").length).toBeGreaterThan(5);
  });
});

describe("jump after a maxVisits park (system-map 0.3 budget floors)", () => {
  const JUMP = "keep the plan to the auth module only";

  async function parkedOnPlanReview(dir: string): Promise<Engine> {
    const engine = engineFor(dir, { localReview: () => "reject" }, new Map());
    expect(await engine.start(INPUTS)).toMatchObject({ state: "parked", node: "implementation.plan_review", code: "max-visits" });
    // what `howdah jump` appends (the runner is dead), before it resumes
    engine.log.append({ type: "operator-jump", to: "implementation.plan_review", message: JUMP, reset_budgets: true });
    return engine;
  }

  test("the parked node runs again with the jump message, and the run makes progress to completion", async () => {
    const dir = tmp();
    await parkedOnPlanReview(dir);
    const prompts = new Map<string, string>();
    const resumed = engineFor(dir, { localReview: () => "pass", pr: () => "MERGED" }, prompts);
    expect(await resumed.resume()).toEqual({ state: "finished", outcome: "success" });

    const events = resumed.log.read();
    // visit numbers continue upward: 1..3 before the park, 4 after the jump
    expect(started(events, "implementation.plan_review")).toEqual([1, 2, 3, 4]);
    expect(prompts.get("implementation.plan_review@4")).toContain("## Operator instruction");
    expect(prompts.get("implementation.plan_review@4")).toContain(JUMP);
    expect(prompts.get("implementation.implement_review@4")).not.toContain(JUMP); // consumed once
    expectNoDuplicateAttempts(events);
  });

  test("the jump buys exactly a fresh maxVisits budget, then parks again", async () => {
    const dir = tmp();
    await parkedOnPlanReview(dir);
    const resumed = engineFor(dir, { localReview: () => "reject" }, new Map());
    const result = await resumed.resume();
    expect(result).toMatchObject({ state: "parked", node: "implementation.plan_review", code: "max-visits" });
    expect((result as any).reason).toContain("maxVisits");

    const events = resumed.log.read();
    expect(started(events, "implementation.plan_review")).toEqual([1, 2, 3, 4, 5, 6]);
    const parks = events.filter((e) => e.type === "attention-raised");
    expect(parks.map((e: any) => `${e.node}@${e.visit}:${e.code}`)).toEqual([
      "implementation.plan_review@4:max-visits",
      "implementation.plan_review@7:max-visits",
    ]);
    expectNoDuplicateAttempts(events);
  });
});

/**
 * HOW-40: implement-ticket never ran verify:run, so its reviewer judged only the agent's own
 * claims about which checks it ran. Now every implementation pass is followed by verify.run,
 * and the reviewer reads `verify.result` through the partial implement-slice's reviewer uses.
 */
describe("implement-ticket runs verify:run before its review (HOW-40)", () => {
  test("the graph validates, and the validator proves verify.result is written on every path to the review", () => {
    const clean = implementTicket.validate();
    expect([...clean.structural, ...clean.paths]).toEqual([]);
    const withoutVerify: GraphSpec = {
      ...spec,
      nodes: spec.nodes.filter((n) => n.id !== "verify.run"),
      edges: spec.edges
        .filter((e) => e.from !== "verify.run")
        .map((e) => (e.to === "verify.run" ? { ...e, to: "implementation.local_review" } : e)),
    };
    // the MUST-analysis names the read and the path that reaches it unwritten
    expect(buildGraph(withoutVerify).validate().paths).toContainEqual(
      expect.objectContaining({ node: "implementation.local_review", key: "verify.result" }),
    );
  });

  const cases: Array<[string, VerifyResult]> = [
    ["pass", VERIFY_PASS],
    ["fail", { outcome: "fail", command: "bun test", exit_code: 1, output_tail: "1 fail" }],
    ["not-checked", { outcome: "not-checked", output_tail: "", reason: "workspace \"w\" has no verifyCommand" }],
  ];
  for (const [label, verify] of cases) {
    test(`a ${label} verify result reaches local_review, which reads it`, async () => {
      const prompts = new Map<string, string>();
      const engine = engineFor(tmp(), { localReview: () => "pass", pr: () => "MERGED", verify: () => verify }, prompts);
      expect(await engine.start(INPUTS)).toEqual({ state: "finished", outcome: "success" });
      const events = engine.log.read();
      const order = events.flatMap((e) => (e.type === "node-started" ? [e.node] : []));
      expect(order.slice(0, 9)).toEqual(["create_worktree", "implementation.criteria", "implementation.plan", "implementation.reproduce", "implementation.implement", "verify.run", "implementation.evidence", "qa.replay", "implementation.local_review"]);
      const review = events.find((e) => e.type === "prompt-rendered" && e.node === "implementation.local_review");
      expect(review?.type === "prompt-rendered" && review.context_read["verify.result"]).toEqual(verify);
      expect(prompts.get("implementation.local_review@1")).toContain(`"outcome":"${label}"`);
      expect(prompts.get("implementation.local_review@1")).toContain("## Behaviour: the workspace's tests");
    });
  }

  test("an implement_review repair is re-verified before the review sees it again", async () => {
    let reviews = 0;
    const engine = engineFor(tmp(), { localReview: () => (reviews++ === 0 ? "reject" : "pass"), pr: () => "MERGED" }, new Map());
    expect(await engine.start(INPUTS)).toEqual({ state: "finished", outcome: "success" });
    expect(started(engine.log.read(), "verify.run")).toEqual([1, 2]);
  });

  test("both reviewer prompts include the same partial, and the run pins it", async () => {
    const engine = engineFor(tmp(), { localReview: () => "pass", pr: () => "MERGED" }, new Map());
    await engine.start(INPUTS);
    const startedEv = engine.log.read().find((e) => e.type === "run-started");
    expect(startedEv?.type === "run-started" && startedEv.pinned_includes?.["ticket.local_review_qa"]).toMatchObject({ "review._verify_result": 3 });
    const raw = (id: string) => readFileSync(join(PROMPTS, `${id}.md`), "utf8");
    for (const id of ["implementation.local_review", "ticket.local_review", "slice.local_review"]) {
      expect(raw(id)).toContain("{{> review._verify_result }}");
      expect(raw(id)).not.toContain("{{ context.verify.result }}"); // only the partial carries it
    }
  });
});

describe("implement-ticket's acceptance contract is disclosed, not a gate (HOW-72)", () => {
  const publishRender = (events: LoggedEvent[]) =>
    events.find((e): e is Extract<LoggedEvent, { type: "prompt-rendered" }> => e.type === "prompt-rendered" && e.node === "delivery.publish");

  test("a review that PASSES but leaves a criterion unmet reaches delivery.publish, which is told to disclose it", async () => {
    const dir = tmp();
    const prompts = new Map<string, string>();
    const engine = engineFor(dir, { localReview: () => "pass", flips: false, pr: () => "MERGED" }, prompts);
    expect(await engine.start(INPUTS)).toEqual({ state: "finished", outcome: "success" });
    const events = engine.log.read();
    expect(started(events, "delivery.publish")).toEqual([1]);
    // informational, never attention
    expect(events.some((e) => e.type === "attention-raised" && e.code === "acceptance-unmet")).toBe(false);
    const render = publishRender(events)!;
    expect(render.not_proven).toEqual([{ id: "ac-1", text: "the bug is fixed", reason: "the reviewer found no evidence for it" }]);
    const sent = prompts.get("delivery.publish@1")!;
    expect(sent).toContain("## Not proven by this run");
    expect(sent).toContain("- the bug is fixed — the reviewer found no evidence for it");
    expect(sent).toContain("## Notes for testing / reviewing");
    const rebuilt = reconstructRender(dir, render.rendered_hash);
    expect(rebuilt).toMatchObject({ verified: true, text: sent });
    // the list is an INPUT to reconstruction, not a guess: strip it and the render is UNVERIFIED
    const path = join(dir, "run.jsonl");
    const lines = readFileSync(path, "utf8").trim().split("\n").map((l) => JSON.parse(l));
    delete lines.find((e) => e.type === "prompt-rendered" && e.node === "delivery.publish").not_proven;
    writeFileSync(path, lines.map((e) => JSON.stringify(e)).join("\n") + "\n");
    expect(reconstructRender(dir, render.rendered_hash)).toMatchObject({ verified: false });
  });

  test("when every criterion passes, publish is told nothing and logs no not_proven", async () => {
    const prompts = new Map<string, string>();
    const engine = engineFor(tmp(), { localReview: () => "pass", pr: () => "MERGED" }, prompts);
    expect(await engine.start(INPUTS)).toEqual({ state: "finished", outcome: "success" });
    expect(publishRender(engine.log.read())).not.toHaveProperty("not_proven");
    expect(prompts.get("delivery.publish@1")).not.toContain("Not proven by this run");
  });

  test("only the steps that read the contract without writing it disclose — across every built-in", async () => {
    const { disclosesAcceptance } = await import("../core/acceptance");
    const { nodeReads } = await import("../core/graph");
    const { GRAPHS } = await import("./index");
    const disclosing = Object.entries(GRAPHS).flatMap(([name, g]) =>
      Object.entries(g.def.nodes).flatMap(([id, n]) =>
        disclosesAcceptance(n.kind, nodeReads(n), Object.keys(g.writesOf(id))) ? [`${name}:${id}`] : []));
    // HOW-84: improve-codebase keeps the contract too, so its publish discloses
    expect(disclosing.sort()).toEqual(["implement-stacked:delivery.publish", "implement-ticket:delivery.publish", "improve-codebase:delivery.publish"]);
  });

  test("a run parked at the OLD gate resumes on the current graph and publishes, disclosing the row", async () => {
    // the graph before HOW-72: delivery.publish `requiresAcceptance` — named here, exactly what changed
    const gated = buildGraph({
      ...spec,
      nodes: spec.nodes.map((n) => (n.id === "delivery.publish" ? { ...n, requiresAcceptance: true as const } : n)),
    } as GraphSpec);
    const dir = tmp();
    const prompts = new Map<string, string>();
    const script: Script = { localReview: () => "pass", flips: false, pr: () => "MERGED" };
    // the fixture: a real run log parked on acceptance-unmet under the old graph
    const parked = await engineFor(dir, script, prompts, {}, gated).start(INPUTS);
    expect(parked).toMatchObject({ state: "parked", node: "delivery.publish", code: "acceptance-unmet" });
    expect(started(engineFor(dir, script, prompts).log.read(), "delivery.publish")).toEqual([]);
    // runs parked at the old gate predate HOW-90, so their run-started carries no graph_hash and
    // resume never compares graphs; a run started since would park graph-changed here instead
    const log = join(dir, "run.jsonl");
    writeFileSync(log, readFileSync(log, "utf8").replace(/,"graph_hash":"[^"]*"/, ""));

    // a fresh process on the CURRENT graph: resume() resolves the park and there is no gate
    const resumed = engineFor(dir, script, prompts);
    expect(await resumed.resume()).toEqual({ state: "finished", outcome: "success" });
    const events = resumed.log.read();
    expect(started(events, "delivery.publish")).toEqual([1]);
    expect(events.filter((e) => e.type === "attention-raised" && e.code === "acceptance-unmet")).toHaveLength(1); // the old park only
    const render = publishRender(events)!;
    expect(render.not_proven?.map((r) => r.id)).toEqual(["ac-1"]);
    expect(reconstructRender(dir, render.rendered_hash)).toMatchObject({ verified: true });
  });

  // HOW-86: the contract is the ticket's — written before the author's plan exists, and blind to it
  test("the criteria step runs once, after create_worktree and BEFORE the plan, and never reads it", async () => {
    const engine = engineFor(tmp(), { localReview: () => "pass" }, new Map());
    await engine.start(INPUTS);
    const order = engine.log.read().flatMap((e) => (e.type === "node-started" ? [e.node] : []));
    expect(order.slice(0, 9)).toEqual([
      "create_worktree", "implementation.criteria", "implementation.plan", "implementation.reproduce", "implementation.implement",
      "verify.run", "implementation.evidence", "qa.replay", "implementation.local_review",
    ]);
    expect(order.filter((n) => n === "implementation.criteria")).toHaveLength(1);
    const def = implementTicket.def.nodes["implementation.criteria"];
    expect(def?.kind === "agent" && def.prompt).toBe("ticket.criteria");
    expect(def?.kind === "agent" && def.reads).not.toContain("implementation_plan");
  });
});

describe("HOW-85: a bug ticket's reproduction test is written before the build and checked by verify.run", () => {
  test("the graph: criteria → plan → reproduce → implement; reproduce writes repro and may edit; verify.run reads it", () => {
    const node = (id: string) => spec.nodes.find((n) => n.id === id)!;
    const edgesFrom = (id: string) => spec.edges.filter((e) => e.from === id).map((e) => e.to);
    expect(edgesFrom("implementation.criteria")).toEqual(["implementation.plan"]);
    expect(edgesFrom("implementation.plan")).toEqual(["implementation.reproduce"]);
    expect(edgesFrom("implementation.reproduce")).toEqual(["implementation.implement"]);
    const reproduce = node("implementation.reproduce");
    expect(reproduce).toMatchObject({ kind: "agent", prompt: "implementation.reproduce", writes: ["repro"] });
    expect("readOnly" in reproduce && reproduce.readOnly).toBeFalsy();
    expect(node("implementation.criteria")).toMatchObject({ readOnly: true, writes: ["acceptance"] });
    expect(node("verify.run")).toMatchObject({ reads: ["repro"] });
    // the repair loop's verify is about the repair, not the reproduction
    expect(node("delivery.verify")).toMatchObject({ reads: [] });
    expect(spec.fields.find((f) => f.key === "repro")).toEqual({ key: "repro", kind: "json", scope: "sticky" });
    expect(implementTicket.validate()).toEqual({ paths: [], structural: [] });
  });

  test("the prompt reads exactly what the node declares, carries both shapes and says not to fix it", () => {
    const body = readFileSync(join(PROMPTS, "implementation.reproduce.md"), "utf8");
    const reads = [...templateReads(body)].map((r) => r.replace(/^(inputs|context)\./, "")).sort();
    expect(reads).toEqual(["goal", "implementation_plan", "work", "worktree.verify_command"]);
    expect(body).toContain('{"required": true');
    expect(body).toContain('{"required": false');
    expect(body).toContain("Do not fix the bug");
    expect(body).toContain("Commit the test on its own");
  });

  test("the reproduction is written once; verify.run runs on the first pass and after every repair", async () => {
    let reviews = 0;
    const engine = engineFor(tmp(), { localReview: () => (reviews++ === 0 ? "reject" : "pass"), pr: () => "MERGED" }, new Map());
    expect(await engine.start(INPUTS)).toEqual({ state: "finished", outcome: "success" });
    expect(started(engine.log.read(), "implementation.reproduce")).toEqual([1]);
    expect(started(engine.log.read(), "verify.run")).toEqual([1, 2]);
  });
});

describe("HOW-15: the build step is told the workspace's environment contract, from config", () => {
  const ENV = { "worktree.verify_command": "bun test", "worktree.setup_command": "bun install", "worktree.preview_command": "bun run web --port {port}" };
  const V2_INCLUDES = "{{#if context.worktree.verify_command}}\n{{/if}}{{> implementation._verify_aware }}{{> implementation._environment }}";

  test("with setup, verify and preview set, the rendered build prompt names all three", () => {
    const text = renderNode(implementTicket, "implementation.implement", { ...INPUTS, implementation_plan: "the plan", ...ENV });
    expect(text).toContain("## Setting up this workspace");
    expect(text).toContain("`bun install`");
    expect(text).toContain("## Verification happens after you");
    expect(text).toContain("`bun test`");
    expect(text).toContain("## Running the app");
    expect(text).toContain("`bun run web --port {port}`");
    expect(text).toContain("not a guess");
    // each heading starts its own paragraph, after the plan-first section
    expect(text).toMatch(/keep it to the steps, not a design document\.\n\n## Verification happens after you/i);
    expect(text).toMatch(/\n\n## Setting up this workspace/);
  });

  test("with none set, the build prompt is byte-identical to v2 — no false claim (HOW-44's edge)", () => {
    const blank = { ...INPUTS, implementation_plan: "the plan", "worktree.verify_command": "", "worktree.setup_command": "", "worktree.preview_command": "" };
    const text = renderNode(implementTicket, "implementation.implement", blank);
    expect(text).not.toContain("Setting up");
    expect(text).not.toContain("Running the app");
    expect(text).not.toContain("Verification happens after you");
    // v2's body is v3's with the HOW-15 includes taken off the plan-first line
    const bodyOf = (id: string) => splitFrontMatter(readFileSync(join(PROMPTS, `${id}.md`), "utf8")).body;
    const v3 = bodyOf("implementation.implement");
    expect(v3).toContain(V2_INCLUDES);
    const v2 = expandIncludes(v3.replace(V2_INCLUDES, ""), bodyOf, ["implementation.implement"]).text;
    const v2Text = assemblePrompt({
      body: renderTemplate(v2, (k) => (blank as Record<string, unknown>)[k], { version: RENDER_VERSION, cap: DEFAULT_CONTEXT_CAP, exempt: new Set(implementTicket.def.inputs) }).text,
      skills: [], outputKeys: ["implementation_summary"], suffixVersion: SUFFIX_VERSION,
    });
    expect(text).toBe(v2Text);
  });

  test("only one setting set: only its block renders", () => {
    const text = renderNode(implementTicket, "implementation.implement", { ...INPUTS, implementation_plan: "p", "worktree.verify_command": "", "worktree.setup_command": "npm ci", "worktree.preview_command": "" });
    expect(text).toContain("`npm ci`");
    expect(text).not.toContain("Running the app");
    expect(text).not.toContain("Verification happens after you");
  });

  test("a run carries the config values into the build prompt's context_read and reconstructs VERIFIED", async () => {
    const dir = tmp();
    const prompts = new Map<string, string>();
    const engine = engineFor(dir, { localReview: () => "pass", pr: () => "MERGED", env: ENV }, prompts);
    expect(await engine.start(INPUTS)).toEqual({ state: "finished", outcome: "success" });
    const sent = prompts.get("implementation.implement@1") ?? "";
    expect(sent).toContain("`bun install`");
    expect(sent).toContain("`bun run web --port {port}`");
    const render = engine.log.read().find((e): e is Extract<LoggedEvent, { type: "prompt-rendered" }> => e.type === "prompt-rendered" && e.node === "implementation.implement")!;
    expect(render.context_read["worktree.setup_command"]).toBe("bun install");
    expect(render.context_read["worktree.preview_command"]).toBe("bun run web --port {port}");
    expect(render.context_read["worktree.verify_command"]).toBe("bun test");
    expect(reconstructRender(dir, render.rendered_hash)).toMatchObject({ verified: true, text: sent });
  });

  test("only create_worktree writes the contract — no agent step may author it (Option B is not built)", () => {
    for (const g of [implementTicket, implementSlice, improveCodebase, implementStacked]) {
      const writers = Object.entries(g.def.nodes).filter(([, n]) => "writes" in n && n.writes && ("worktree.setup_command" in n.writes || "worktree.preview_command" in n.writes)).map(([id, n]) => [id, n.kind]);
      expect([g.def.name, writers]).toEqual([g.def.name, [["create_worktree", "worktree"]]]);
      const reader = g.def.nodes["implementation.implement"] as { reads?: string[] };
      expect([g.def.name, reader.reads?.slice(-3)]).toEqual([g.def.name, ["worktree.verify_command", "worktree.setup_command", "worktree.preview_command"]]);
    }
  });
});

// HOW-143: "A run with tracker `none` completes implement-ticket … without mentioning Linear";
// "`github` reads and creates issues through `gh`"; "`linear` renders exactly as before"
describe("HOW-143: the workspace's issue tracker reaches the prompts as context", () => {
  const TRACKER_STEPS = ["implementation.plan", "delivery.publish", "complete_ticket"];
  async function finished(tracker: "linear" | "github" | "none") {
    const dir = tmp();
    const prompts = new Map<string, string>();
    const engine = engineFor(dir, { localReview: () => "pass", pr: () => "MERGED", env: trackerFacts(tracker) }, prompts);
    expect(await engine.start(INPUTS)).toEqual({ state: "finished", outcome: "success" });
    return { dir, prompts, events: engine.log.read() };
  }

  test("none: the whole run finishes and no prompt it sent names Linear or a ticketing tool", async () => {
    const { dir, prompts, events } = await finished("none");
    expect([...prompts.entries()].filter(([, text]) => /linear|gh issue/i.test(text)).map(([k]) => k)).toEqual([]);
    expect(prompts.get("implementation.plan@1")).toContain("This workspace has no issue tracker: the goal and work scope above are the whole ticket");
    expect(prompts.get("complete_ticket@1")).toContain("there is no ticket record to update");
    // the setting is context, not a suffix: it is in context_read and the prompt reconstructs
    for (const node of TRACKER_STEPS) {
      const render = events.find((e): e is Extract<LoggedEvent, { type: "prompt-rendered" }> => e.type === "prompt-rendered" && e.node === node)!;
      expect([node, render.context_read["tracker.none"]]).toEqual([node, "none"]);
      expect(reconstructRender(dir, render.rendered_hash)).toMatchObject({ verified: true, text: prompts.get(`${node}@1`) });
    }
  });

  test("github: the ticket is read, cited and closed through `gh`, and Linear is never named", async () => {
    const { prompts } = await finished("github");
    expect(prompts.get("implementation.plan@1")).toContain("read the issue with `gh issue view <number> --comments`");
    expect(prompts.get("delivery.publish@1")).toContain("When the work scope identifies an existing GitHub issue, read it with `gh issue view <number> --comments`");
    expect(prompts.get("complete_ticket@1")).toContain("`gh issue close <number> --comment`");
    expect([...prompts.values()].some((text) => /linear/i.test(text))).toBe(false);
  });

  test("linear: the prompts say what they said before the setting, and nothing about the other two", async () => {
    const { prompts } = await finished("linear");
    expect(prompts.get("delivery.publish@1")).toContain("When the work scope identifies an existing Linear ticket, read that ticket and, where useful, the broader Linear project it belongs to");
    expect(prompts.get("implementation.plan@1")).toContain("For ticket-based work, read the identified ticket.\n\nPlan the changes");
    expect(prompts.get("complete_ticket@1")).toContain("Mark the supplied ticket done using its tracker’s workflow.\n\nIf the ticket is already complete");
    expect([...prompts.values()].some((text) => /gh issue|no issue tracker/.test(text))).toBe(false);
  });

  test("only create_worktree publishes the tracker, and a step declares exactly the keys its prompt names", () => {
    for (const g of [implementTicket, implementSlice, improveCodebase, implementStacked]) {
      const writers = Object.entries(g.def.nodes).filter(([, n]) => "writes" in n && n.writes && Object.keys(n.writes).some((k) => k.startsWith("tracker."))).map(([id, n]) => [id, n.kind]);
      expect([g.def.name, writers]).toEqual([g.def.name, [["create_worktree", "worktree"]]]);
      for (const [id, n] of Object.entries(g.def.nodes)) {
        if (n.kind !== "agent") continue;
        const named = templateReads(pinnedBody(n.prompt)).filter((k) => k.startsWith("tracker."));
        expect([g.def.name, id, (n.reads ?? []).filter((k: string) => k.startsWith("tracker.")).sort()]).toEqual([g.def.name, id, named]);
      }
    }
  });
});
