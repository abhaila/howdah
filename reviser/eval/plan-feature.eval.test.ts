/**
 * HOW-115, R11: the plan-feature eval's rules, pinned without an agent. What is checked here is
 * the SCORER and the RENDER — the eval's own run spends tokens and is run once, by hand, before
 * merge (plan-feature.eval.ts).
 *
 * The fairness test is the one that matters: S3's reference taggings, turned into slices, must
 * cover every bound box under the three exceptions (neighbour, outside service, Before box). If
 * one does not, the rules are unfair to the fixtures and a planner would be failed for a drawing's
 * fault (docs/designs/feature-canvas-s3.md "What this means for the build").
 */
import { describe, expect, test } from "bun:test";
import { caseContext, caseFeature, loadCases, renderPropose, WORKSPACE } from "./plan-feature.eval";
import { passes, referenceAsPlan, scorePlan, totals } from "./plan-feature-score";

const CASES = loadCases();

const slice = (id: string, over: Record<string, unknown> = {}) => ({
  id, title: id, goal: "g", work: "w", verify: "v", depends_on: [], workspace: WORKSPACE, boxes: [], neighbours: [],
  qa_case: { path: "the path", steps: [{ do: "do it", expect: "see it" }] }, ...over,
});
const plan = (...slices: unknown[]) => ({ feature: "f", slices, out_of_scope: [], risks: [] });

describe("the three S3 cases load, each with its exceptions justified", () => {
  test("three cases, and every exception names a box that is on the drawing", () => {
    expect(CASES.map((c) => c.name)).toEqual(["01-pending-ci", "02-codex-turn-start", "03-reminders-slack"]);
    for (const c of CASES) {
      const slugs = c.feature.boxes.map((b) => b.slug);
      for (const s of [...c.scoring.outside_service, ...c.scoring.before_box]) expect(slugs).toContain(s);
      expect(c.scoring.why.length).toBeGreaterThan(40);
      expect(c.scoring.base_commit).toMatch(/^[0-9a-f]{7}\^$/);
    }
    expect(CASES.map((c) => [c.scoring.outside_service, c.scoring.before_box])).toEqual([[[], []], [["codex"], []], [["slack"], ["dashboard", "runs"]]]);
  });
});

describe("fairness: S3's reference tagging passes the coverage rule", () => {
  for (const c of CASES) {
    test(`${c.name}: every bound box is covered by the reference rows plus the exceptions`, () => {
      const s = scorePlan(referenceAsPlan(c.reference, WORKSPACE), caseFeature(c), c.scoring, c.reference);
      expect(s.errors).toEqual([]);
      expect(s.unknown).toEqual([]);
      expect(s.uncovered).toEqual([]);
      expect(passes(s)).toBe(true);
    });
  }

  test("without the exceptions, 03 would fail on its Before boxes — they are needed, not decoration", () => {
    const c = CASES.find((x) => x.name.startsWith("03"))!;
    const s = scorePlan(referenceAsPlan(c.reference, WORKSPACE), caseFeature(c), { outside_service: [], before_box: [] });
    expect(s.uncovered).toEqual(["dashboard", "runs"]);
  });
});

describe("the rules", () => {
  const c = CASES.find((x) => x.name.startsWith("02"))!; // codex-run, codex (outside), raise-error
  const f = caseFeature(c);

  test("an unknown slug fails, as a box or as a neighbour", () => {
    const s = scorePlan(plan(slice("a", { boxes: ["codex-run", "made-up"] })), f, c.scoring);
    expect(s.valid).toBe(false);
    expect(s.unknown).toEqual(["made-up"]);
    expect(passes(s)).toBe(false);
    expect(scorePlan(plan(slice("a", { boxes: ["codex-run"], neighbours: ["ghost"] })), f, c.scoring).unknown).toEqual(["ghost"]);
  });

  test("a slice on no box is allowed and counted; a neighbour covers a box; an outside service is excused", () => {
    const s = scorePlan(plan(slice("a", { boxes: ["codex-run"], neighbours: ["raise-error"] }), slice("b")), f, c.scoring);
    expect(s.valid).toBe(true);
    expect(s.none).toBe(1);
    expect(s.how).toEqual({ "codex-run": "changed", codex: "outside-service", "raise-error": "neighbour" });
    expect(passes(s)).toBe(true);
  });

  test("an action box nobody changes or neighbours is uncovered — only the cited exceptions excuse", () => {
    const s = scorePlan(plan(slice("a", { boxes: ["codex-run"] })), f, c.scoring);
    expect(s.uncovered).toEqual(["raise-error"]);
    expect(passes(s)).toBe(false);
  });

  test("every slice needs a usable qa_case", () => {
    const s = scorePlan(plan(slice("a", { boxes: ["codex-run", "raise-error"] }), slice("b", { qa_case: undefined })), f, c.scoring);
    expect(s.qa).toBe(1);
    expect(passes(s)).toBe(false);
    const empty = scorePlan(plan(slice("a", { boxes: ["codex-run", "raise-error"], qa_case: { path: "p", steps: [] } })), f, c.scoring);
    expect(empty.qa).toBe(0);
  });

  test("a slice must name a workspace from the feature", () => {
    const s = scorePlan(plan(slice("a", { boxes: ["codex-run", "raise-error"], workspace: undefined })), f, c.scoring);
    expect(s.valid).toBe(false);
  });

  test("an unparseable answer scores zero, never throws", () => {
    const s = scorePlan({ unparseable: "no outputs line" }, f, c.scoring);
    expect(s).toMatchObject({ valid: false, slices: 0, covered: 1 });
    expect(totals([s])).toMatchObject({ cases: 1, passed: 0 });
  });
});

describe("the render is the run's", () => {
  test("the feature block is in the prompt, with the drawing's boxes, and the outputs contract names plan.slices", () => {
    const c = CASES[0]!;
    const ctx = caseContext(c);
    const p = renderPropose({ ...ctx, "map.base": { manifest_hash: "h", fingerprint: null, commit: "c" }, "map.neighbourhood": "(map)", "plan.feedback": [] });
    expect(p).toContain("## This plan is for a feature the operator drew");
    expect(p).toContain('"slug":"gh-pr"');
    expect(p).toContain("Fix CI failures for Codex"); // the goal as drawn, wrong on purpose
    expect(p).toContain("In plain words");
    expect(p).toContain('"outputs"');
    expect(p).toContain("plan.slices");
    expect(JSON.parse(ctx.feature)).toMatchObject({ revision: 1, workspaces: [WORKSPACE], boxes: [{ slug: "run", name: "Run" }, { slug: "gh-pr", name: "GH PR" }], links: [{ from: "run", to: "gh-pr" }, { from: "gh-pr", to: "run" }] });
  });
});
