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
 * `plan-launch-claimed` / `plan-launched` (FC-4) are NOT here yet: HOW-115 adds them together
 * with the launch they record. `feature-reopened` is added beside `feature-closed` so FCD-3's
 * Closed row can offer Reopen without editing history.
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

export type FeatureEvent =
  | { type: "feature-created"; name: string; workspaces: string[]; goal: string }
  | { type: "scene-saved"; scene_hash: string; base_hash: string | null; files: string[] }
  | ({ type: "box-bound" } & BoxRef)
  | { type: "box-renamed"; slug: string; name: string }
  | { type: "box-unbound"; slug: string }
  | { type: "link-bound"; element_id: string }
  | { type: "link-unbound"; element_id: string }
  | { type: "decision-pinned"; id: string; text: string; tradeoff: string; boxes: string[] }
  | { type: "decision-edited"; id: string; text?: string; tradeoff?: string; boxes?: string[] }
  | { type: "decision-removed"; id: string }
  /** FC-8's flows: typed and folded so the union matches FC-1; no authoring UI until phase 3 */
  | { type: "flow-saved"; id: string; name: string; links: string[]; steps: string[] }
  | { type: "flow-removed"; id: string }
  | { type: "feature-approved"; revision: number; scene_hash: string; boxes: BoxRef[]; links: LinkRef[] }
  | { type: "feature-closed" }
  | { type: "feature-reopened" };

export type LoggedFeatureEvent = FeatureEvent & Stamped;
