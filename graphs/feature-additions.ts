/**
 * HOW-115 (R10 narrowed by R13, docs/designs/feature-canvas.md T11): EVERYTHING the feature work
 * added to the three graphs it reaches, written down as data, so the additive proof can take it
 * away again and require the graph that is left to be exactly the one pinned before.
 *
 * `fixtures/pre-spec-shapes.json` is NOT regenerated for this change (R10 (2)). The three graphs'
 * current shapes are pinned in the sibling `fixtures/feature-shapes.json`, and
 * `graphs/spec-equivalence.test.ts` requires `stripFeatureAdditions(sibling)` to deep-equal the
 * pre-spec entry — so any difference between the two that is NOT listed here fails.
 *
 *   implement-ticket, implement-stacked (through stackedFrom):
 *     optional inputs `feature` and `qa_case`, both defaulting to "" (FC-5);
 *     `implementation.report` reads `feature` (it tags each component with its box).
 *   plan-feature:
 *     optional input `feature`, default "";
 *     a new entry step `feature.check_claim` (feature:check-claim, R18) with one unconditional
 *     route to `create_worktree`, the old entry;
 *     `plan.propose` and `tickets.create` read `feature`.
 */
import type { shapeOf } from "./spec-shape";

type Shape = ReturnType<typeof shapeOf>;

interface Additions {
  optionalInputs: Record<string, string>;
  /** node id → the keys appended to its reads */
  reads: Record<string, string[]>;
  /** a step added as the new entry, with one unconditional route to the old entry */
  entry?: { added: string; was: string };
}

const TICKET: Additions = { optionalInputs: { feature: "", qa_case: "" }, reads: { "implementation.report": ["feature"] } };

export const FEATURE_ADDITIONS: Readonly<Record<"implement-ticket" | "implement-stacked" | "plan-feature", Additions>> = {
  "implement-ticket": TICKET,
  "implement-stacked": TICKET,
  "plan-feature": {
    optionalInputs: { feature: "" },
    reads: { "plan.propose": ["feature"], "tickets.create": ["feature"] },
    entry: { added: "feature.check_claim", was: "create_worktree" },
  },
};

export const FEATURE_GRAPHS = Object.keys(FEATURE_ADDITIONS) as Array<keyof typeof FEATURE_ADDITIONS>;

/**
 * The shape with exactly the declared additions taken away. Each removal applies only where the
 * addition is really there in the declared form — an optional input with a different default, a
 * read that is not the LAST of a node's reads, an entry step with more than its one route — so a
 * difference that only looks like an addition is left in place to fail the comparison.
 */
export function stripFeatureAdditions(name: keyof typeof FEATURE_ADDITIONS, shape: Shape): Shape {
  const add = FEATURE_ADDITIONS[name];
  const out = JSON.parse(JSON.stringify(shape)) as Shape & { optionalInputs?: Record<string, string> };
  if (JSON.stringify(out.optionalInputs) === JSON.stringify(add.optionalInputs)) delete out.optionalInputs;
  const nodes = out.nodes as Record<string, { reads?: string[] }>;
  for (const [id, keys] of Object.entries(add.reads)) {
    const reads = nodes[id]?.reads;
    if (reads && JSON.stringify(reads.slice(-keys.length)) === JSON.stringify(keys)) nodes[id]!.reads = reads.slice(0, -keys.length);
  }
  if (add.entry && out.entry === add.entry.added) {
    const routes = out.edges.filter((e) => e.from === add.entry!.added);
    if (routes.length === 1 && routes[0]!.to === add.entry.was && routes[0]!.label === undefined) {
      out.entry = add.entry.was;
      delete nodes[add.entry.added];
      out.edges = out.edges.filter((e) => e.from !== add.entry!.added);
    }
  }
  return out;
}
