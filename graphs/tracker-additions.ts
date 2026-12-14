/**
 * HOW-143: EVERYTHING the optional issue tracker added to the graphs it reaches, written down as
 * data, so the shape proof can take it away again and require the graph that is left to be
 * exactly the one pinned before — HOW-15's pattern (graphs/environment-additions.ts).
 *
 * No earlier fixture is regenerated: not `fixtures/pre-spec-shapes.json`, and none of the
 * siblings. The five graphs' current shapes are pinned in `fixtures/tracker-shapes.json`, and
 * `graphs/spec-equivalence.test.ts` requires `stripTrackerAdditions(sibling)` to deep-equal each
 * graph's previous pin — so any difference between the two NOT listed here fails.
 *
 * The tracker reaches a prompt as three context keys of which exactly one is non-empty
 * (core/tracker.ts). A step declares only the keys its prompt names:
 *
 *   implement-ticket, implement-stacked (through stackedFrom), improve-codebase, implement-slice:
 *     create_worktree also publishes `tracker.linear`, `tracker.github`, `tracker.none` (sticky);
 *     delivery.publish reads all three (its Linear sentences now sit in a linear block);
 *     implementation.plan and complete_ticket, where the graph has them, read `tracker.github`
 *     and `tracker.none` (their existing text is tracker-neutral and stays unconditional).
 *   plan-feature:
 *     create_worktree publishes `tracker.github` and `tracker.none` (sticky);
 *     tickets.create reads both; runs.launch reads `tracker.none`, so a ticket with no url is
 *     launchable only when nothing could have been filed.
 *
 * Every read is appended after the step's existing reads, as one contiguous run (stacked appends
 * `deps.*` after it on publish, so it is not always the last).
 */
import type { shapeOf } from "./spec-shape";
import { contiguousAt } from "./feature-additions";
import { TRACKER_KEYS } from "../core/tracker";

type Shape = ReturnType<typeof shapeOf>;

interface Additions {
  /** node id → the keys it gained as writes (sticky) */
  writes: Record<string, string[]>;
  /** node id → the keys appended to its reads, as one contiguous run */
  reads: Record<string, string[]>;
}

const ALL = [...TRACKER_KEYS];
/** what a prompt whose existing text already is the linear case reads */
const OTHERS = ["tracker.github", "tracker.none"];

const TICKET: Additions = {
  writes: { create_worktree: ALL },
  reads: { "implementation.plan": OTHERS, "delivery.publish": ALL, complete_ticket: OTHERS },
};

export const TRACKER_ADDITIONS: Readonly<Record<"implement-ticket" | "implement-stacked" | "improve-codebase" | "implement-slice" | "plan-feature", Additions>> = {
  "implement-ticket": TICKET,
  "implement-stacked": TICKET,
  // no complete_ticket: a merged improvement goes straight to cleanup
  "improve-codebase": { writes: { create_worktree: ALL }, reads: { "implementation.plan": OTHERS, "delivery.publish": ALL } },
  // its own plan and build prompts; only the shared delivery half reads a tracker
  "implement-slice": { writes: { create_worktree: ALL }, reads: { "delivery.publish": ALL, complete_ticket: OTHERS } },
  "plan-feature": { writes: { create_worktree: OTHERS }, reads: { "tickets.create": OTHERS, "runs.launch": ["tracker.none"] } },
};

export type TrackerGraph = keyof typeof TRACKER_ADDITIONS;
export const TRACKER_GRAPHS = Object.keys(TRACKER_ADDITIONS) as TrackerGraph[];
export const isTrackerGraph = (name: string): name is TrackerGraph => (TRACKER_GRAPHS as string[]).includes(name);

/** `reads` with the declared run taken out — unchanged when the run is not there as declared */
export function dropTrackerReads(name: TrackerGraph, nodeId: string, reads: readonly string[]): string[] {
  const keys = TRACKER_ADDITIONS[name].reads[nodeId];
  const at = keys ? contiguousAt(reads, keys) : -1;
  return keys && at >= 0 ? [...reads.slice(0, at), ...reads.slice(at + keys.length)] : [...reads];
}

/**
 * The shape with exactly the declared additions taken away. Each removal applies only where the
 * addition is really there in the declared form — a read run that is not contiguous, a write
 * with another scope — so a difference that only looks like an addition is left in place to fail
 * the comparison.
 */
export function stripTrackerAdditions(name: TrackerGraph, shape: Shape): Shape {
  const add = TRACKER_ADDITIONS[name];
  const out = JSON.parse(JSON.stringify(shape)) as Shape;
  const nodes = out.nodes as Record<string, { reads?: string[]; writes?: Record<string, { scope?: string }> }>;
  for (const id of Object.keys(add.reads)) {
    const reads = nodes[id]?.reads;
    if (reads) nodes[id]!.reads = dropTrackerReads(name, id, reads);
  }
  for (const [id, keys] of Object.entries(add.writes)) {
    const writes = nodes[id]?.writes;
    if (!writes) continue;
    for (const k of keys) if (writes[k]?.scope === "sticky" && Object.keys(writes[k]!).length === 1) delete writes[k];
  }
  return out;
}
