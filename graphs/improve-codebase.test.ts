/**
 * HOW-84: improve-codebase's implementation half gathers the harness's own evidence and keeps an
 * acceptance contract, as implement-ticket's does, and its delivery re-verifies a changed repair.
 * One scripted cycle over stub executors: discover → criteria → implement → verify.run → evidence
 * → local_review → publish (which discloses the rows still failing) → a CI repair that goes
 * through delivery.verify before its review → merged → cleanup → discover again.
 */
import { describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { improveCodebase } from "./improve-codebase";
import { Engine, type AttemptResult } from "../engine/run";
import type { VerifyResult } from "../core/verify";
import { replayState } from "../engine/replay";
import { trackerFacts } from "../core/tracker";

const PROMPTS = join(dirname(import.meta.dir), "prompts");
const ok = (writes: Record<string, unknown> = {}): AttemptResult => ({ status: "succeeded", writes });
const VERIFY_PASS: VerifyResult = { outcome: "pass", command: "bun test", exit_code: 0, commit: "abc123", dirty: false, output_tail: "12 pass" };
const ROW = { id: "ac-1", text: "the duplication is gone", source: "plan", check: "human", passes: false, evidence: null };

describe("improve-codebase verifies and keeps a contract (HOW-84)", () => {
  test("one cycle: evidence before the local review, disclosure at publish, verify before the repair review", async () => {
    const prompts = new Map<string, string>();
    const states = ["CI_FAILED", "MERGED"];
    let discoveries = 0;
    const engine = new Engine(improveCodebase, {
      dir: mkdtempSync(join(tmpdir(), "howdah-ic-")),
      promptsDir: PROMPTS,
      maxSteps: 40,
      executors: {
        worktree: async ({ nodeId }) =>
          ok(nodeId === "cleanup" ? { "worktree.clean": true, outcome: "removed" } : { "worktree.verify_command": "bun test", "worktree.preview_paths": "", "worktree.setup_command": "", "worktree.preview_command": "", ...trackerFacts("linear") }),
        command: async ({ nodeId }) =>
          nodeId === "delivery.auto_merge"
            ? ok()
            : nodeId === "delivery.repair_check"
            ? ok({ "repair.changed": true })
            : nodeId === "verify.run" || nodeId === "delivery.verify"
            ? ok({ "verify.result": { ...VERIFY_PASS, output_tail: `${nodeId}: 12 pass` } })
            : nodeId === "implementation.evidence"
            ? ok({ "evidence.items": { outcome: "not-checked", items: [], reason: "stub" } })
            : ok({ "pr.state": states.shift() ?? "MERGED" }),
        wait: async () => ok(),
        agent: async ({ nodeId, visit, renderedPrompt }) => {
          prompts.set(`${nodeId}@${visit}`, renderedPrompt ?? "");
          switch (nodeId) {
            case "discover":
              // one improvement, then nothing — the second cycle idles until maxSteps
              return ok(discoveries++ === 0 ? { discovery: "candidate", work: "dedupe the log readers" } : { discovery: "idle", work: "" });
            case "implementation.plan":
              return ok({ implementation_plan: "plan" });
            case "implementation.criteria":
              return ok({ acceptance: [ROW] });
            case "implementation.implement":
              return ok({ implementation_summary: "summary" });
            case "implementation.local_review":
              // a human-checked row this run cannot prove stays failing, and is disclosed
              return ok({ review_verdict: "pass", review_findings: [], acceptance: [ROW] });
            case "delivery.publish":
              return ok({ publication_summary: "pr opened" });
            case "delivery.fix_ci":
              return ok({ repair_summary: "fixed the lint" });
            case "delivery.review_repairs":
              return ok({ review_verdict: "pass", review_findings: [] });
            default:
              throw new Error(`unexpected node ${nodeId}`);
          }
        },
      },
    });
    const result = await engine.start({ goal: "keep the codebase tidy" });
    expect(result).toMatchObject({ state: "parked", code: "max-steps" });

    const order = engine.log.read().flatMap((e) => (e.type === "node-started" ? [e.node] : []));
    const cycle = order.slice(order.indexOf("create_worktree"), order.indexOf("cleanup") + 1);
    expect(cycle).toEqual([
      "create_worktree", "implementation.plan", "implementation.criteria", "implementation.implement",
      "verify.run", "implementation.evidence", "implementation.local_review",
      "delivery.publish", "delivery.auto_merge", "delivery.probe_pr",
      "delivery.fix_ci", "delivery.repair_check", "delivery.verify", "delivery.review_repairs",
      "delivery.publish", "delivery.auto_merge", "delivery.probe_pr", "cleanup",
    ]);

    // the evaluator sees the tests run against this code, and its contract
    const review = prompts.get("implementation.local_review@1") ?? "";
    expect(review).toContain("verify.run: 12 pass");
    expect(review).toContain("the duplication is gone");
    // publish discloses the row this run did not prove (HOW-72, suffix v11)
    expect(prompts.get("delivery.publish@1")).toContain("Not proven by this run");
    // the repair reviewer sees the verify that ran after the repair, not the one before publish
    const repairReview = prompts.get("delivery.review_repairs@1") ?? "";
    expect(repairReview).toContain("## Behaviour: the workspace's tests");
    expect(repairReview).toContain("delivery.verify: 12 pass");
  });
});

/**
 * HOW-108: a runaway repair loop inside one cycle used to have no limit — improve-codebase had no
 * `maxVisits`, because the engine counted visits over the whole run. Budgets now restart each
 * time a cycle starts (discover), so implement-ticket's caps (revise_repairs 3) hold per cycle.
 * One full cycle with one revise_repairs, then a second cycle whose repair review always rejects:
 * the run must park max-visits on revise_repairs at its 4th visit IN THAT CYCLE — overall visit 5,
 * not visit 4 (which a whole-run count would give) and not never (which no cap gives).
 */
describe("improve-codebase caps a repair loop per cycle (HOW-108)", () => {
  test("a repair loop inside one cycle parks at the cap, counted from the cycle's start", async () => {
    let discoveries = 0;
    let cycle = 0;
    const engine = new Engine(improveCodebase, {
      dir: mkdtempSync(join(tmpdir(), "howdah-ic-108-")),
      promptsDir: PROMPTS,
      maxSteps: 200,
      executors: {
        worktree: async ({ nodeId }) =>
          ok(nodeId === "cleanup" ? { "worktree.clean": true, outcome: "removed" } : { "worktree.verify_command": "bun test", "worktree.preview_paths": "", "worktree.setup_command": "", "worktree.preview_command": "", ...trackerFacts("linear") }),
        command: async ({ nodeId }) => {
          if (nodeId === "delivery.auto_merge") return ok();
          if (nodeId === "delivery.repair_check") return ok({ "repair.changed": true });
          if (nodeId === "verify.run" || nodeId === "delivery.verify") return ok({ "verify.result": VERIFY_PASS });
          if (nodeId === "implementation.evidence") return ok({ "evidence.items": { outcome: "not-checked", items: [], reason: "stub" } });
          // probe_pr: CI keeps failing until the cycle's repair passes review, then it merges
          return ok({ "pr.state": cycle === 1 && repairPassed ? "MERGED" : "CI_FAILED" });
        },
        wait: async () => ok(),
        agent: async ({ nodeId }) => {
          switch (nodeId) {
            case "discover":
              cycle = ++discoveries;
              repairPassed = false;
              reviews = 0;
              return ok({ discovery: "candidate", work: `improvement ${cycle}` });
            case "implementation.plan":
              return ok({ implementation_plan: "plan" });
            case "implementation.criteria":
              return ok({ acceptance: [ROW] });
            case "implementation.implement":
              return ok({ implementation_summary: "summary" });
            case "implementation.local_review":
              return ok({ review_verdict: "pass", review_findings: [], acceptance: [ROW] });
            case "delivery.publish":
              return ok({ publication_summary: "pr opened" });
            case "delivery.fix_ci":
              return ok({ repair_summary: "fixed the lint" });
            case "delivery.review_repairs": {
              // cycle 1: reject once, then pass; cycle 2: reject forever (the runaway loop)
              reviews++;
              const pass = cycle === 1 && reviews > 1;
              if (pass) repairPassed = true;
              return ok({ review_verdict: pass ? "pass" : "reject", review_findings: [] });
            }
            case "delivery.revise_repairs":
              return ok({ repair_summary: "revised" });
            default:
              throw new Error(`unexpected node ${nodeId}`);
          }
        },
      },
    });
    let repairPassed = false;
    let reviews = 0;
    const result = await engine.start({ goal: "keep the codebase tidy" });

    const started = engine.log.read().flatMap((e) => (e.type === "node-started" ? [`${e.node}@${e.visit}`] : []));
    // the first cycle completed and the second began, with one revise_repairs in cycle 1
    expect(started).toContain("discover@2");
    expect(started.indexOf("delivery.revise_repairs@1")).toBeLessThan(started.indexOf("discover@2"));
    // three revisions in cycle 2 ran; the fourth in that cycle (overall visit 5) is refused
    expect(started).toContain("delivery.revise_repairs@4");
    expect(started).not.toContain("delivery.revise_repairs@5");
    expect(result).toMatchObject({ state: "parked", code: "max-visits", node: "delivery.revise_repairs" });
  });
});

/**
 * HOW-108: many healthy cycles never park. Each scripted cycle publishes, fails CI, repairs it,
 * has the repair rejected once and revised, publishes again and merges — two publishes and one
 * revise_repairs per cycle. Seven cycles is 14 publishes (cap 5) and 7 revisions (cap 3), so a
 * whole-run count would have parked in cycle 3. The script's state lives in the closure, keyed by
 * calls, so the same script instance can drive a run that is stopped and resumed.
 */
function cycleScript(cycles: number) {
  let discoveries = 0;
  let probes = 0;
  return {
    worktree: async ({ nodeId }: { nodeId: string }) =>
      ok(nodeId === "cleanup" ? { "worktree.clean": true, outcome: "removed" } : { "worktree.verify_command": "bun test", "worktree.preview_paths": "", "worktree.setup_command": "", "worktree.preview_command": "", ...trackerFacts("linear") }),
    command: async ({ nodeId }: { nodeId: string }) => {
      if (nodeId === "delivery.auto_merge") return ok();
      if (nodeId === "delivery.repair_check") return ok({ "repair.changed": true });
      if (nodeId === "verify.run" || nodeId === "delivery.verify") return ok({ "verify.result": VERIFY_PASS });
      if (nodeId === "implementation.evidence") return ok({ "evidence.items": { outcome: "not-checked", items: [], reason: "stub" } });
      // probe_pr: the cycle's first probe sees CI fail, its second sees the PR merged
      return ok({ "pr.state": ++probes % 2 === 1 ? "CI_FAILED" : "MERGED" });
    },
    wait: async () => ok(),
    agent: async ({ nodeId }: { nodeId: string }) => {
      switch (nodeId) {
        case "discover":
          if (++discoveries > cycles) throw new Error("script over");
          return ok({ discovery: "candidate", work: `improvement ${discoveries}` });
        case "implementation.plan": return ok({ implementation_plan: "plan" });
        case "implementation.criteria": return ok({ acceptance: [ROW] });
        case "implementation.implement": return ok({ implementation_summary: "summary" });
        case "implementation.local_review": return ok({ review_verdict: "pass", review_findings: [], acceptance: [ROW] });
        case "delivery.publish": return ok({ publication_summary: "pr opened" });
        case "delivery.fix_ci": return ok({ repair_summary: "fixed the lint" });
        case "delivery.review_repairs": return ok({ review_verdict: "reject", review_findings: [] });
        case "delivery.revise_repairs": return ok({ repair_summary: "revised" });
        default: throw new Error(`unexpected node ${nodeId}`);
      }
    },
  };
}

const startedRows = (events: ReturnType<Engine["log"]["read"]>) => events.flatMap((e) => (e.type === "node-started" ? [`${e.node}@${e.visit}`] : []));

describe("improve-codebase budgets restart each cycle (HOW-108)", () => {
  test("seven cycles — past every cap — never park max-visits, visits keep climbing, replay agrees", async () => {
    const engine = new Engine(improveCodebase, { dir: mkdtempSync(join(tmpdir(), "howdah-ic-108m-")), promptsDir: PROMPTS, maxSteps: 1000, executors: cycleScript(7) });
    const result = await engine.start({ goal: "keep the codebase tidy" });
    // the run ends only because the script does: discover@8 throws
    expect(result).toMatchObject({ state: "parked", node: "discover" });
    expect(result).not.toMatchObject({ code: "max-visits" });
    const events = engine.log.read();
    expect(events.some((e) => e.type === "attention-raised" && e.code === "max-visits")).toBe(false);
    const rows = startedRows(events);
    expect(rows).toContain("delivery.publish@14");
    expect(rows).toContain("delivery.revise_repairs@7");
    expect(rows).toContain("discover@8");
    // every discover start carries the reset, and nothing else does
    const resets = events.flatMap((e) => (e.type === "node-started" && e.cycle_start ? [`${e.node}@${e.visit}`] : []));
    expect(resets).toEqual(["discover@1", "discover@2", "discover@3", "discover@4", "discover@5", "discover@6", "discover@7", "discover@8"]);
    // replay gives the live run's counts: visits climbed, floors are the counts at discover@8
    const replayed = replayState(events);
    expect(replayed.visits["delivery.publish"]).toBe(14);
    expect(replayed.visits["delivery.revise_repairs"]).toBe(7);
    expect(replayed.visits.discover).toBe(8);
    expect(replayed.floors["delivery.publish"]).toBe(14);
    expect(replayed.floors["delivery.revise_repairs"]).toBe(7);
    expect(replayed.floors["implementation.plan"]).toBe(7);
    expect(replayed.floors.discover).toBeUndefined();
  });

  test("a run stopped mid-cycle and resumed by a fresh engine takes the same path and parks the same way", async () => {
    // reference: three healthy cycles, then a fourth whose repair review never passes
    const loopingScript = () => {
      const s = cycleScript(4);
      let discoveries = 0;
      const agent = s.agent;
      const command = s.command;
      return {
        ...s,
        agent: async (a: { nodeId: string }) => {
          if (a.nodeId === "discover") discoveries++;
          return agent(a);
        },
        // in cycle 4 CI never goes green, so fix_ci → review (reject) → revise loops until the cap
        command: async (a: { nodeId: string }) => (a.nodeId === "delivery.probe_pr" && discoveries >= 4 ? ok({ "pr.state": "CI_FAILED" }) : command(a)),
      };
    };
    const whole = new Engine(improveCodebase, { dir: mkdtempSync(join(tmpdir(), "howdah-ic-108w-")), promptsDir: PROMPTS, maxSteps: 1000, executors: loopingScript() });
    const wholeResult = await whole.start({ goal: "keep the codebase tidy" });
    // cycle 4's loop: revise_repairs@4, @5, @6 run (3 in this cycle); @7 is refused
    expect(wholeResult).toMatchObject({ state: "parked", code: "max-visits", node: "delivery.revise_repairs" });
    expect(startedRows(whole.log.read())).toContain("delivery.revise_repairs@6");
    expect(startedRows(whole.log.read())).not.toContain("delivery.revise_repairs@7");

    const dir = mkdtempSync(join(tmpdir(), "howdah-ic-108r-"));
    const script = loopingScript();
    const first = new Engine(improveCodebase, { dir, promptsDir: PROMPTS, maxSteps: 50, executors: script });
    await first.start({ goal: "keep the codebase tidy" });
    const stoppedAt = startedRows(first.log.read());
    expect(stoppedAt).toContain("discover@2"); // stopped inside a later cycle, not at its start
    expect(stoppedAt.at(-1)!.startsWith("discover@")).toBe(false);
    const resumed = await new Engine(improveCodebase, { dir, promptsDir: PROMPTS, maxSteps: 1000, executors: script }).resume();

    expect(startedRows(first.log.read())).toEqual(startedRows(whole.log.read()));
    expect(resumed).toEqual(wholeResult);
    expect(replayState(first.log.read()).floors).toEqual(replayState(whole.log.read()).floors);
    expect(replayState(first.log.read()).visits).toEqual(replayState(whole.log.read()).visits);
  });
});
