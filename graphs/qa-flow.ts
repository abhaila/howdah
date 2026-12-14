/**
 * qa-flow — HOW-117 (Feature Canvas 3a, FC-8, R14): check ONE flow of a feature in the running
 * app. Launched from the Review tab's Proof lens (web/feature.ts, `POST /api/features/:id/flows/
 * :flow/run`), against one of the feature's registered workspaces (R15: never anything else).
 *
 *   create_worktree → qa.replay ─┬─ pending ─▶ qa.run ─┐
 *                                └──────────────────────┴─▶ cleanup ─┬─ clean ─▶ done
 *                                                                    └────────▶ cleanup_pending
 *
 * The worktree starts from what origin has (HOW-57), so the flow is checked against the merged
 * code, not the operator's local checkout. `qa.replay` and `qa.run` are implement-ticket's QA
 * pair, unchanged: the case comes in as `qa_case` (core/qa.ts flowCase over the flow's steps),
 * `qa.run` owns the workspace's QA lock and one preview for its visit, and it runs on claude
 * only. A red flow is EVIDENCE, not a failed run: the run still succeeds, and its `qa.result`
 * carries the per-step verdicts the Proof lens draws.
 *
 * `flow` (the flow's id in the feature log) and `feature` are read by nothing here; they are on
 * the run so the read model can find "the latest qa-flow run of this flow" from `run-started`
 * alone (R2-11), the same lineage `featureRuns` reads for every feature run.
 *
 * Born a GraphSpec in the feature work, so it is pinned in `fixtures/feature-shapes.json` only
 * (graphs/feature-additions.ts FEATURE_BORN); `pre-spec-shapes.json` never had it.
 */
import { buildGraph, type GraphSpec } from "../core/graph-spec";

export const QA_FLOW_GRAPH = "qa-flow";

export const spec: GraphSpec = {
  version: 1,
  name: QA_FLOW_GRAPH,
  description: "Check one feature flow in the running app: walk its steps in a browser and record a verdict per step",
  defaults: { permissionMode: "auto" },
  entry: "create_worktree",
  inputs: ["goal", "work", "qa_case", "flow"],
  optionalInputs: { feature: "" },
  fields: [
    { key: "goal", kind: "text", scope: "sticky" },
    { key: "work", kind: "text", scope: "sticky" },
    { key: "qa_case", kind: "text", scope: "sticky" },
    { key: "flow", kind: "text", scope: "sticky" },
    { key: "feature", kind: "text", scope: "sticky" },
    { key: "qa.result", kind: "json", scope: "sticky" },
    { key: "worktree.clean", kind: "boolean", scope: "per-visit" },
  ],
  nodes: [
    { id: "create_worktree", kind: "worktree", action: "create", writes: [] },
    { id: "qa.replay", kind: "command", run: "qa:replay", reads: ["qa_case"], writes: ["qa.result"], class: "qa" },
    { id: "qa.run", kind: "agent", prompt: "qa.run", reads: ["goal", "work", "qa_case"], writes: ["qa.result"], changesFiles: false, browser: true, class: "qa" },
    { id: "cleanup", kind: "worktree", action: "remove", writes: ["worktree.clean"] },
    { id: "done", kind: "terminal", outcome: "success" },
    { id: "cleanup_pending", kind: "terminal", outcome: "failed", label: "Worktree retained to preserve local work" },
  ],
  edges: [
    { from: "create_worktree", to: "qa.replay" },
    { from: "qa.replay", to: "qa.run", when: { op: "equals", key: "qa.result", path: "status", value: "pending" } },
    { from: "qa.replay", to: "cleanup" },
    { from: "qa.run", to: "cleanup" },
    { from: "cleanup", to: "done", when: { op: "is-true", key: "worktree.clean" } },
    { from: "cleanup", to: "cleanup_pending" },
  ],
};

export const qaFlow = buildGraph(spec);
