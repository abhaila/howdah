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
 *
 * HOW-117 (Feature Canvas 3a, FC-8, FC-9, R13, R14) added, to implement-ticket and implement-stacked:
 *     a field `qa.result` (json, sticky);
 *     two steps spliced between `implementation.evidence` and `implementation.local_review` —
 *     `qa.replay` (qa:replay) and `qa.run` (the browser agent). The old route evidence →
 *     local_review becomes evidence → qa.replay AT THE SAME INDEX, and the pair adds
 *     qa.replay → qa.run (when pending), qa.replay → local_review and qa.run → local_review;
 *     `implementation.local_review` and `delivery.publish` read `qa_case` and `qa.result`, as one
 *     contiguous run (stacked appends `deps.*` after it on publish, so it is not always the last);
 *     their prompts move to the QA copies (`ticket.local_review_qa`, `delivery.publish_qa`, and
 *     stacked's `stacked.publish_qa`), each the original plus one block shown only with a case.
 *   and a graph born in the feature work, `qa-flow` (FEATURE_BORN): it has no pre-spec entry at
 *   all, so it is pinned only in the sibling fixture.
 */
import type { shapeOf } from "./spec-shape";

type Shape = ReturnType<typeof shapeOf>;

interface Additions {
  optionalInputs: Record<string, string>;
  /** node id → the keys appended to its reads, as one contiguous run */
  reads: Record<string, string[]>;
  /** a step added as the new entry, with one unconditional route to the old entry */
  entry?: { added: string; was: string };
  /** HOW-117: fields the spec gained (a spec has fields, a shape does not) */
  fields?: string[];
  /**
   * HOW-117: steps spliced into the unconditional route `after → before`. The route's slot is
   * kept by `after → nodes[0]`; every other route touching the added steps runs between them,
   * `after` and `before`.
   */
  splice?: { after: string; before: string; nodes: string[] };
  /** HOW-117: node id → the prompt it ran (`was`) and the one it runs now */
  prompts?: Record<string, { was: string; now: string }>;
}

const QA_SPLICE = { after: "implementation.evidence", before: "implementation.local_review", nodes: ["qa.replay", "qa.run"] };
const QA_READS = ["qa_case", "qa.result"];

const TICKET: Additions = {
  optionalInputs: { feature: "", qa_case: "" },
  reads: { "implementation.report": ["feature"], "implementation.local_review": QA_READS, "delivery.publish": QA_READS },
  fields: ["qa.result"],
  splice: QA_SPLICE,
  prompts: {
    "implementation.local_review": { was: "ticket.local_review", now: "ticket.local_review_qa" },
    "delivery.publish": { was: "delivery.publish", now: "delivery.publish_qa" },
  },
};

export const FEATURE_ADDITIONS: Readonly<Record<"implement-ticket" | "implement-stacked" | "plan-feature", Additions>> = {
  "implement-ticket": TICKET,
  "implement-stacked": {
    ...TICKET,
    prompts: { ...TICKET.prompts, "delivery.publish": { was: "stacked.publish", now: "stacked.publish_qa" } },
  },
  "plan-feature": {
    optionalInputs: { feature: "" },
    reads: { "plan.propose": ["feature"], "tickets.create": ["feature"] },
    entry: { added: "feature.check_claim", was: "create_worktree" },
  },
};

export const FEATURE_GRAPHS = Object.keys(FEATURE_ADDITIONS) as Array<keyof typeof FEATURE_ADDITIONS>;

/** HOW-117: graphs the feature work created — pinned in the sibling fixture alone, absent from the pre-spec one */
export const FEATURE_BORN = ["qa-flow"] as const;

/** where `run` sits in `list` as one contiguous run (the last such place), or -1 */
export function contiguousAt(list: readonly string[], run: readonly string[]): number {
  for (let i = list.length - run.length; i >= 0; i--) if (run.every((k, j) => list[i + j] === k)) return i;
  return -1;
}

/**
 * The shape with exactly the declared additions taken away. Each removal applies only where the
 * addition is really there in the declared form — an optional input with a different default, a
 * read run that is not contiguous, an entry step with more than its one route, a splice whose
 * routes reach anything but its own ends, a prompt that is not the declared `now` — so a
 * difference that only looks like an addition is left in place to fail the comparison.
 */
export function stripFeatureAdditions(name: keyof typeof FEATURE_ADDITIONS, shape: Shape): Shape {
  const add = FEATURE_ADDITIONS[name];
  const out = JSON.parse(JSON.stringify(shape)) as Shape & { optionalInputs?: Record<string, string> };
  if (JSON.stringify(out.optionalInputs) === JSON.stringify(add.optionalInputs)) delete out.optionalInputs;
  const nodes = out.nodes as Record<string, { reads?: string[]; prompt?: string }>;
  for (const [id, keys] of Object.entries(add.reads)) {
    const reads = nodes[id]?.reads;
    const at = reads ? contiguousAt(reads, keys) : -1;
    if (reads && at >= 0) nodes[id]!.reads = [...reads.slice(0, at), ...reads.slice(at + keys.length)];
  }
  for (const [id, { was, now }] of Object.entries(add.prompts ?? {}))
    if (nodes[id]?.prompt === now) nodes[id]!.prompt = was;
  if (add.splice) {
    const { after, before, nodes: added } = add.splice;
    const inSplice = new Set(added);
    const ends = new Set([...added, after, before]);
    const touching = out.edges.filter((e) => inSplice.has(e.from) || inSplice.has(e.to));
    const slot = out.edges.findIndex((e) => e.from === after && e.to === added[0] && e.label === undefined);
    const declared = added.every((id) => id in nodes) && slot >= 0 && touching.every((e) => ends.has(e.from) && ends.has(e.to))
      && touching.filter((e) => e.from === after).length === 1;
    if (declared) {
      out.edges = out.edges.flatMap((e, i) => (i === slot ? [{ from: after, to: before }] : inSplice.has(e.from) || inSplice.has(e.to) ? [] : [e])) as Shape["edges"];
      for (const id of added) delete nodes[id];
    }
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
