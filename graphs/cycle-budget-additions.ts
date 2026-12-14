/**
 * HOW-108: EVERYTHING per-cycle budgets added to improve-codebase, written down as data, so the
 * shape proof can take it away again and require the graph that is left to be exactly the one
 * pinned before — the HOW-115 sibling pattern (graphs/feature-additions.ts).
 *
 * `fixtures/pre-spec-shapes.json` is NOT regenerated for this change. improve-codebase's current
 * shape is pinned in the sibling `fixtures/cycle-budget-shapes.json`, and
 * `graphs/spec-equivalence.test.ts` requires `stripCycleBudgetAdditions(sibling)` to deep-equal
 * the pre-spec entry — so any difference between the two that is NOT listed here fails.
 *
 *   improve-codebase:
 *     `cycleStart: "discover"` — entering discover restarts every other step's budget;
 *     implement-ticket's caps, counted per cycle: implementation.plan_review 3,
 *     delivery.publish 5, delivery.revise_repairs 3.
 */
import type { shapeOf } from "./spec-shape";

type Shape = ReturnType<typeof shapeOf>;

interface Additions {
  cycleStart: string;
  /** node id → the maxVisits it gained (it had none before) */
  maxVisits: Record<string, number>;
}

export const CYCLE_BUDGET_ADDITIONS: Readonly<Record<"improve-codebase", Additions>> = {
  "improve-codebase": {
    cycleStart: "discover",
    maxVisits: { "implementation.plan_review": 3, "delivery.publish": 5, "delivery.revise_repairs": 3 },
  },
};

export const CYCLE_BUDGET_GRAPHS = Object.keys(CYCLE_BUDGET_ADDITIONS) as Array<keyof typeof CYCLE_BUDGET_ADDITIONS>;

/**
 * The shape with exactly the declared additions taken away. Each removal applies only where the
 * addition is really there in the declared form — a different cycle start, or a cap with a
 * different number, is left in place to fail the comparison.
 */
export function stripCycleBudgetAdditions(name: keyof typeof CYCLE_BUDGET_ADDITIONS, shape: Shape): Shape {
  const add = CYCLE_BUDGET_ADDITIONS[name];
  const out = JSON.parse(JSON.stringify(shape)) as Shape & { cycleStart?: string };
  if (out.cycleStart === add.cycleStart) delete out.cycleStart;
  const nodes = out.nodes as Record<string, { maxVisits?: number }>;
  for (const [id, cap] of Object.entries(add.maxVisits)) if (nodes[id]?.maxVisits === cap) delete nodes[id]!.maxVisits;
  return out;
}
