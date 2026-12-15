/**
 * HOW-159: the stage table, node-free, so the BROWSER can ask "which stage is this step in".
 *
 * It was written in web/swarm.ts (HOW-146, R1), which imports `deriveStatus` at run time and so
 * cannot go into the app bundle. The Chat transcript draws a divider where a run entered a stage
 * (DESIGN.md The window), and that is a question about each step of the transcript, not about
 * the run's current one, which is all the summary carries. So the table moved here, unchanged,
 * and web/swarm.ts re-exports it: there is still ONE table, and swarm.test.ts still fails when a
 * built-in graph has a step it lacks.
 *
 * A run's stage — plan | build | review | publish | done — is its current step's. The table is
 * keyed by step id alone because a step id means the same thing in every built-in graph; a step
 * it does not name (every local graph's) is `build`.
 */
export type Stage = "plan" | "build" | "review" | "publish" | "done";

export const STAGES: readonly Stage[] = ["plan", "build", "review", "publish", "done"];

const stages = (stage: Stage, steps: string[]): Array<[string, Stage]> => steps.map((s) => [s, stage]);

/** every step id of every built-in graph → its stage (swarm.test.ts holds it complete) */
export const STEP_STAGE: Readonly<Record<string, Stage>> = Object.fromEntries([
  ...stages("plan", [
    "create_worktree", "deps.await", "deps.probe", "deps.wait", "discover", "idle_wait",
    "implementation.criteria", "implementation.plan", "implementation.plan_review",
    "slice.propose", "slice.approve", "map.extract", "plan.propose", "plan.approve",
    "feature.check_claim", "feature.scene", "doc.outline", "research.plan", "graphs.catalog",
    "checkout.pull_pr",
  ]),
  ...stages("build", [
    "implementation.reproduce", "implementation.implement", "implementation.evidence",
    "verify.run", "qa.replay", "qa.run", "map.reextract", "map.drift", "doc.draft", "doc.revise",
    "research.investigate", "research.synthesize", "quick-task.work", "graph.draft",
    "copilot.turn", "tickets.create",
  ]),
  ...stages("review", [
    "implementation.implement_review", "implementation.local_review", "implementation.report",
    "doc.review", "research.review", "review.seq_review", "review.sonarqube", "review.uncle_bob",
  ]),
  ...stages("publish", [
    "delivery.publish", "delivery.auto_merge", "delivery.probe_pr", "delivery.wait",
    "delivery.verify", "delivery.repair_check", "delivery.resolve_conflicts", "delivery.fix_ci",
    "delivery.address_reviews", "delivery.review_repairs", "delivery.revise_repairs",
    "delivery.restack", "delivery.resolve_restack", "delivery.drift", "delivery.drift_revision",
    "delivery.reextract", "delivery.reextract_revision", "report.compile", "runs.launch",
    "cleanup_closed", "cleanup_wait", "closed", "cleanup_pending",
  ]),
  ...stages("done", ["complete_ticket", "cleanup_merged", "cleanup", "complete", "done", "launched"]),
]);

/** a step's stage: the table's; `build` for a step it does not name; `plan` before any step */
export function stageOf(step: string | null): Stage {
  if (step === null) return "plan";
  return Object.hasOwn(STEP_STAGE, step) ? STEP_STAGE[step] ?? "build" : "build";
}
