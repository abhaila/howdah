/**
 * HOW-15: EVERYTHING the environment contract added to the graphs it reaches, written down as
 * data, so the shape proof can take it away again and require the graph that is left to be
 * exactly the one pinned before — the HOW-115 / HOW-108 sibling pattern
 * (graphs/feature-additions.ts, graphs/cycle-budget-additions.ts).
 *
 * `fixtures/pre-spec-shapes.json` is NOT regenerated, and neither are the HOW-115 and HOW-108
 * siblings. The four graphs' current shapes are pinned in `fixtures/environment-shapes.json`, and
 * `graphs/spec-equivalence.test.ts` requires `stripEnvironmentAdditions(sibling)` to deep-equal
 * each graph's previous pin — so any difference between the two NOT listed here fails.
 *
 *   implement-ticket, implement-stacked (through stackedFrom), improve-codebase, implement-slice:
 *     create_worktree also publishes `worktree.setup_command` and `worktree.preview_command`
 *     (sticky), read from the workspace config;
 *     implementation.implement reads them, appended after its existing reads — and on
 *     improve-codebase, whose build step read neither, `worktree.verify_command` before them.
 */
import type { shapeOf } from "./spec-shape";

type Shape = ReturnType<typeof shapeOf>;

interface Additions {
  /** node id → the keys it gained as writes (sticky) */
  writes: Record<string, string[]>;
  /** node id → the keys appended to its reads */
  reads: Record<string, string[]>;
}

const ENV_KEYS = ["worktree.setup_command", "worktree.preview_command"];
const COMMON: Additions = {
  writes: { create_worktree: ENV_KEYS },
  reads: { "implementation.implement": ENV_KEYS },
};

export const ENVIRONMENT_ADDITIONS: Readonly<Record<"implement-ticket" | "implement-stacked" | "improve-codebase" | "implement-slice", Additions>> = {
  "implement-ticket": COMMON,
  "implement-stacked": COMMON,
  "implement-slice": COMMON,
  "improve-codebase": {
    writes: { create_worktree: ENV_KEYS },
    reads: { "implementation.implement": ["worktree.verify_command", ...ENV_KEYS] },
  },
};

export type EnvironmentGraph = keyof typeof ENVIRONMENT_ADDITIONS;
export const ENVIRONMENT_GRAPHS = Object.keys(ENVIRONMENT_ADDITIONS) as EnvironmentGraph[];
export const isEnvironmentGraph = (name: string): name is EnvironmentGraph => (ENVIRONMENT_GRAPHS as string[]).includes(name);

/**
 * The shape with exactly the declared additions taken away. Each removal applies only where the
 * addition is really there in the declared form — a read that is not the LAST of a node's reads,
 * a write with another scope — so a difference that only looks like an addition is left in place
 * to fail the comparison.
 */
export function stripEnvironmentAdditions(name: EnvironmentGraph, shape: Shape): Shape {
  const add = ENVIRONMENT_ADDITIONS[name];
  const out = JSON.parse(JSON.stringify(shape)) as Shape;
  const nodes = out.nodes as Record<string, { reads?: string[]; writes?: Record<string, { scope?: string }> }>;
  for (const [id, keys] of Object.entries(add.reads)) {
    const reads = nodes[id]?.reads;
    if (reads && JSON.stringify(reads.slice(-keys.length)) === JSON.stringify(keys)) nodes[id]!.reads = reads.slice(0, -keys.length);
  }
  for (const [id, keys] of Object.entries(add.writes)) {
    const writes = nodes[id]?.writes;
    if (!writes) continue;
    for (const k of keys) if (writes[k]?.scope === "sticky" && Object.keys(writes[k]!).length === 1) delete writes[k];
  }
  return out;
}
