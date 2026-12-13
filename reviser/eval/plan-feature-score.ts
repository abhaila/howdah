/**
 * HOW-115, R11: the plan-feature eval's scoring, pure (docs/designs/feature-canvas.md R11,
 * docs/designs/feature-canvas-s3.md "What this means for the build").
 *
 * R11 asks three things of a plan proposed FOR a feature:
 *
 *   1. every slice names only boxes that exist — an unknown slug is a hard failure, and
 *      `boxes: []` (`none`) is allowed and counted, never a failure: a slice whose work sits
 *      outside the picture says so rather than forcing it into the nearest box (S3);
 *   2. every bound box is covered — and S3 found that rule unfair without three exceptions, so a
 *      box counts as covered when some slice CHANGES it, when some slice names it as a
 *      NEIGHBOUR (it is read, not changed), when the case marks it an OUTSIDE SERVICE (Slack,
 *      Codex — a plan cannot change another company's program), or when the case marks it a
 *      BEFORE box the work leaves alone (a Before/After drawing). The last two come from each
 *      case's `scoring.json`, each with the S3 finding that justifies it;
 *   3. every slice carries a non-empty `qa_case` (a path, and at least one step with both `do`
 *      and `expect`).
 *
 * Plus the gate every plan already passes: the plan validates with the feature
 * (graphs/slice-plan.ts — a workspace from the feature's own, known slugs, a well-formed
 * qa_case). The reference tagging (one agent's S3 table, not ground truth) is reported as
 * overlap only, never scored.
 *
 * `fair()` is the check that the RULES are fair: scored against the reference tagging turned
 * into slices, every case must reach full coverage — otherwise the exceptions are wrong, not the
 * planner (plan-feature.eval.test.ts).
 */
import { validateSlicePlan, type PlanFeature } from "../../graphs/slice-plan";

export interface CaseFeature {
  boxes: Array<{ slug: string; name: string }>;
  workspaces: string[];
}

export interface CaseScoring {
  outside_service: string[];
  before_box: string[];
}

export interface ReferenceRow {
  box: string;
  neighbours?: string[];
  is_test?: boolean;
}

export interface PlanScore {
  /** the plan validates with the feature (graphs/slice-plan.ts) */
  valid: boolean;
  errors: string[];
  slices: number;
  /** slugs a slice named (as a box or a neighbour) that the drawing does not have — must be 0 */
  unknown: string[];
  /** slices that name no box — allowed (S3), reported */
  none: number;
  /** bound boxes covered by a change, a neighbour, or one of the case's exceptions */
  covered: number;
  total: number;
  uncovered: string[];
  /** how each covered box was covered */
  how: Record<string, "changed" | "neighbour" | "outside-service" | "before-box">;
  /** slices with a usable qa_case */
  qa: number;
  /** info only: boxes the plan changes that the reference tagging also gave work to */
  referenceOverlap: { plan: string[]; reference: string[]; both: string[] };
}

const strs = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : []);

function usableQa(v: unknown): boolean {
  if (!v || typeof v !== "object") return false;
  const q = v as { path?: unknown; steps?: unknown };
  if (typeof q.path !== "string" || q.path.trim() === "") return false;
  const steps = Array.isArray(q.steps) ? q.steps : [];
  return steps.length > 0 && steps.every((s) => {
    const o = s as { do?: unknown; expect?: unknown } | null;
    return !!o && typeof o.do === "string" && o.do.trim() !== "" && typeof o.expect === "string" && o.expect.trim() !== "";
  });
}

export function scorePlan(plan: unknown, feature: CaseFeature, scoring: CaseScoring, reference: readonly ReferenceRow[] = []): PlanScore {
  const pf: PlanFeature = { boxes: feature.boxes.map((b) => b.slug), workspaces: feature.workspaces };
  const v = validateSlicePlan(plan, { knownWorkspaces: feature.workspaces, parentWorkspace: feature.workspaces[0] ?? null, feature: pf });
  const raw = plan && typeof plan === "object" ? (plan as { slices?: unknown }).slices : undefined;
  const slices = (Array.isArray(raw) ? raw : []).filter((s): s is Record<string, unknown> => !!s && typeof s === "object");
  const known = new Set(feature.boxes.map((b) => b.slug));
  const changed = new Set(slices.flatMap((s) => strs(s.boxes)));
  const neighbours = new Set(slices.flatMap((s) => strs(s.neighbours)));
  const unknown = [...new Set([...changed, ...neighbours])].filter((s) => !known.has(s)).sort();
  const how: PlanScore["how"] = {};
  for (const { slug } of feature.boxes) {
    if (changed.has(slug)) how[slug] = "changed";
    else if (neighbours.has(slug)) how[slug] = "neighbour";
    else if (scoring.outside_service.includes(slug)) how[slug] = "outside-service";
    else if (scoring.before_box.includes(slug)) how[slug] = "before-box";
  }
  const uncovered = feature.boxes.map((b) => b.slug).filter((s) => !(s in how));
  const refBoxes = [...new Set(reference.filter((r) => r.box !== "none").map((r) => r.box))].sort();
  const planBoxes = [...changed].filter((s) => known.has(s)).sort();
  return {
    valid: v.ok,
    errors: v.ok ? [] : v.errors,
    slices: slices.length,
    unknown,
    none: slices.filter((s) => strs(s.boxes).length === 0).length,
    covered: feature.boxes.length - uncovered.length,
    total: feature.boxes.length,
    uncovered,
    how,
    qa: slices.filter((s) => usableQa(s.qa_case)).length,
    referenceOverlap: { plan: planBoxes, reference: refBoxes, both: planBoxes.filter((s) => refBoxes.includes(s)) },
  };
}

/** a case passes when the plan is valid, names no unknown box, covers every bound box and gives every slice a qa_case */
export function passes(s: PlanScore): boolean {
  return s.valid && s.unknown.length === 0 && s.uncovered.length === 0 && s.slices > 0 && s.qa === s.slices;
}

/**
 * The reference tagging as a plan: one slice per non-test row (a test row gives no neighbours,
 * S3), its box (or none) and its neighbours. Used only to prove the scoring rules are fair.
 */
export function referenceAsPlan(rows: readonly ReferenceRow[], workspace: string): unknown {
  return {
    feature: "reference",
    slices: rows.filter((r) => !r.is_test).map((r, i) => ({
      id: `ref-${i + 1}`, title: `reference row ${i + 1}`, goal: "g", work: "w", verify: "v", depends_on: [],
      workspace, boxes: r.box === "none" ? [] : [r.box], neighbours: r.neighbours ?? [],
      qa_case: { path: "reference", steps: [{ do: "d", expect: "e" }] },
    })),
    out_of_scope: [], risks: [],
  };
}

export interface Totals {
  cases: number;
  passed: number;
  valid_pct: number;
  coverage_pct: number;
  qa_pct: number;
  unknown_slugs: number;
  none_slices: number;
}

export function totals(scores: readonly PlanScore[]): Totals {
  const pct = (a: number, b: number) => (b === 0 ? 0 : Math.round((1000 * a) / b) / 10);
  const sum = (f: (s: PlanScore) => number) => scores.reduce((n, s) => n + f(s), 0);
  return {
    cases: scores.length,
    passed: scores.filter(passes).length,
    valid_pct: pct(scores.filter((s) => s.valid).length, scores.length),
    coverage_pct: pct(sum((s) => s.covered), sum((s) => s.total)),
    qa_pct: pct(sum((s) => s.qa), sum((s) => s.slices)),
    unknown_slugs: sum((s) => s.unknown.length),
    none_slices: sum((s) => s.none),
  };
}
