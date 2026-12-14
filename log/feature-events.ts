/**
 * The Feature log's event union (HOW-114, FC-1; docs/designs/feature-canvas.md).
 *
 * A Feature is first-class with its own append-only log at
 * `$HOWDAH_HOME/features/<id>/feature.jsonl`, written through the same `EventLog` the runs use
 * (log/write.ts, generic since HOW-114), so the lock, fsync and torn-tail rules are shared.
 * This union is DISJOINT from `RunEvent` (log/events.ts) and lives in its own file: no run
 * reader imports it, and no feature log sits under `runs/`, so a run reader can never be handed
 * one of these.
 *
 * The rules the events encode, each from the design's decision ledger:
 *
 *   R4  a binding lives ONLY here (`box-bound {slug, name, element_id}`), never in the drawing's
 *       customData. A repeated `box-bound` for a slug that is already bound is the RE-ATTACH: the
 *       slug is immutable (children's claims key on it), the element it names may change.
 *   R17 `link-bound` carries only the arrow's element id; its endpoints are read from the arrow's
 *       own start/end bindings in the scene at fold time (core/feature.ts resolvePicture).
 *   R9  every `scene-saved` names the scene it was drawn on top of (`base_hash`); a save whose
 *       base is not the latest is refused under the log lock (web/feature.ts).
 *   R12 the scene is stored gzipped and content-addressed next to the log, and each image once
 *       by its own hash; `files` lists those hashes so the log alone says what a scene needs.
 *
 *   R6  `plan-launch-claimed {revision, run_id}` / `plan-launched {revision, run_id}` (FC-4,
 *       HOW-115) record the ONE launch of a feature's plan: the claim is appended under the log
 *       lock BEFORE the spawn (web/feature.ts claimAndLaunchPlan), and only one claim is ever
 *       accepted, so a double Approve cannot start two plans; `plan-launched` is the proof after
 *       it, or the read-repair once the run's own log is seen. A later revision does not claim a
 *       second plan. `run_id` is deterministic (`feature--<id>--r<revision>`), and plan-feature's
 *       first step (`feature:check-claim`) reads this log for a claim naming its own id.
 *
 * HOW-131 (co-pilot B2, docs/designs/feature-copilot.md CP-8, CP-9): `ghost-decided` records what
 * the operator did with a co-pilot turn's sketch — the turn is named by its generation and visit,
 * the first decision stands, and nothing about a ghost is ever in the scene or on the run.
 * `decision-pinned.copilot` is lineage only: the exchange a decision was pinned from, so the panel
 * reads "Pinned" from this log after a reload.
 *
 * `feature-reopened` is added beside `feature-closed` so FCD-3's Closed row can offer Reopen
 * without editing history.
 */
import type { Stamped } from "./events";

export interface BoxRef {
  slug: string;
  name: string;
  element_id: string;
}

/** a bound link as frozen into a revision: its endpoints as the drawing said at approval */
export interface LinkRef {
  element_id: string;
  from: string;
  to: string;
}

/** a co-pilot turn, by the generation of its run and the copilot.turn visit that asked */
export interface CopilotTurnRef {
  generation: number;
  visit: number;
}

export type GhostDecision = "accepted" | "dismissed";

export type FeatureEvent =
  | { type: "feature-created"; name: string; workspaces: string[]; goal: string }
  | { type: "scene-saved"; scene_hash: string; base_hash: string | null; files: string[] }
  | ({ type: "box-bound" } & BoxRef)
  | { type: "box-renamed"; slug: string; name: string }
  | { type: "box-unbound"; slug: string }
  | { type: "link-bound"; element_id: string }
  | { type: "link-unbound"; element_id: string }
  | { type: "decision-pinned"; id: string; text: string; tradeoff: string; boxes: string[]; copilot?: CopilotTurnRef }
  | { type: "decision-edited"; id: string; text?: string; tradeoff?: string; boxes?: string[] }
  | { type: "decision-removed"; id: string }
  /**
   * FC-8's flows. HOW-117 gives them their authoring (the Review tab's Proof lens, web/feature.ts
   * saveFlow) and an optional `path`, where the flow's QA case starts; a save is the whole flow
   */
  | { type: "flow-saved"; id: string; name: string; links: string[]; steps: string[]; path?: string }
  | { type: "flow-removed"; id: string }
  | { type: "feature-approved"; revision: number; scene_hash: string; boxes: BoxRef[]; links: LinkRef[] }
  | { type: "plan-launch-claimed"; revision: number; run_id: string }
  | { type: "plan-launched"; revision: number; run_id: string }
  | ({ type: "ghost-decided"; decision: GhostDecision } & CopilotTurnRef)
  | { type: "feature-closed" }
  | { type: "feature-reopened" };

export type LoggedFeatureEvent = FeatureEvent & Stamped;
