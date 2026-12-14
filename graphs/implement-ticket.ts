/**
 * implement-ticket — ported from Orbital's DOT export (research/graphs/orb-implement-ticket.txt).
 *
 * The port collapses Orbital's fork problem: `implement-ticket-areeb` existed only to change
 * one prompt. Here the graph references `delivery.publish` by id and gets whatever version
 * the prompt store holds (v6 since HOW-113, which discloses `verify.result` in the PR).
 *
 *   create_worktree → criteria → plan → reproduce → implement → verify.run → evidence → local_review ─┬─reject─▶ plan_review → implement_review ─┐
 *            ▲                                          ▲                                 └─pass───▶ report → publish → auto_merge → probe_pr ─┬─ MERGED ─▶ complete_ticket → cleanup_merged ─▶ complete
 *            │                                          └────────────────────────────────────────────────────────────────┘(loop)                 ├─ CLOSED ─▶ cleanup_closed ─▶ closed
 *                                                                                                   ├─ CONFLICTS/CI/CHANGES ─▶ repairs → repair_check ─┬─changed─▶ delivery.verify → review_repairs ─┬─pass─▶ publish
 *                                                                                                   │                                    └─no change─▶ wait 5m                        └─reject─▶ revise ─▶ publish
 *                                                                                                   └─ (fallback) wait 5m ─▶ probe_pr
 *
 * Loop bounds (system-map 0.3): every agent-driven loop parks for the operator instead of
 * spinning to maxSteps — plan_review ≤ 3 (local review keeps rejecting), revise_repairs ≤ 3
 * (repair review keeps rejecting, across repair cycles), publish ≤ 5 (repairs → publish →
 * probe keeps failing).
 * The probe_pr ⇄ wait poll is deliberately unbounded except by maxSteps: it waits on a
 * human reviewer, and time passing is not a failure. `howdah jump` resets these budgets.
 *
 * B1 (HOW-31, docs/designs/graph-drafting.md): written as a `GraphSpec` literal compiled by
 * `buildGraph`, so the graph carries its own spec and the builder can open it. The compiled
 * `Graph` is identical, pinned against the pre-conversion snapshot by
 * `graphs/spec-equivalence.test.ts`.
 *
 * THE DELIVERY HALF IS INLINED, and that is the cost of the conversion. It used to come from
 * `deliveryGraph({ verifyAfterRepair: false })` in `graphs/delivery.ts`, shared with
 * implement-slice. A `GraphSpec` is literal data with no call in it, so these nine nodes and
 * fourteen edges (HOW-75: ten nodes, sixteen; HOW-84: eleven, seventeen) are now written out here. `graphs/delivery.ts` stays: implement-slice still
 * builds from it, and `improve-codebase` already carried its own copy of the same shape.
 * Operator decision, 2026-10-11: accept the duplication rather than add codegen.
 *
 * HOW-40: `verify.run` runs the workspace's verifyCommand after every implementation pass —
 * the first one and every implement_review repair — so local_review judges behavioural
 * evidence (`verify.result`, read through the shared `review._verify_result` partial) rather
 * than only the agent's own claims about which checks it ran. A failing suite still SUCCEEDS
 * the node (core/verify.ts): a red result is evidence for the reviewer, not a park. This is a
 * behaviour change, not a conversion, so `fixtures/pre-spec-shapes.json`'s implement-ticket
 * entry was updated on purpose (see spec-equivalence.test.ts).
 *
 * HOW-52: `implementation.evidence` (`evidence:screenshot`) runs after `verify.run`, before
 * EVERY local review — after the first implementation and after each repair — so the reviewer judges the screens of
 * the code it is reviewing. The review uses `ticket.local_review`, a copy of
 * `implementation.local_review` that reads the evidence. HOW-84 gave improve-codebase the same
 * evidence and contract steps, and it now uses `ticket.local_review` too; the original prompt is
 * kept for the runs that pinned it.
 *
 * HOW-51: the default-FAIL acceptance contract. `implementation.criteria` (read-only) opens it
 * from the ticket's checkboxes — or proposes criteria from the plan when there are none — with
 * every row failing; `implementation.local_review` (read-only, HOW-53) is the only node that
 * flips a row, and only on evidence real in this run (engine/executors/outputs.ts checkWrites);
 * HOW-72: the contract is the agents', not a gate on the operator — `delivery.publish` no longer
 * `requiresAcceptance`; it is handed the rows still failing and lists them in the PR description
 * as "Not proven by this run". The pressure to meet a row is the review → repair loop's. HOW-40's
 * `implementation.verify` (verify:run) runs before every review so the contract has the test
 * verdict to cite. The repair-side reviewer (delivery.review_repairs) does not write the contract:
 * its prompt is shared with improve-codebase, and the list it would re-judge was already settled
 * before the first publish, which is where it is disclosed.
 *
 * HOW-86: the criteria step runs FIRST, straight after create_worktree and before the plan, and
 * no longer reads `implementation_plan` (prompt `ticket.criteria`). When the ticket has no
 * checkboxes the criteria used to be proposed from the author's own plan, so the contract the
 * reviewer held the work to was the plan grading itself; now they come from the ticket text.
 * The local review on this graph is also a REVIEWER step (core/graph.ts isReviewerNode), which
 * resolves to another family's harness when one is set up. A behaviour change, so
 * `fixtures/pre-spec-shapes.json`'s entry moved on purpose.
 *
 * HOW-54: on the two cycles, a step expected to change files (implement_review and
 * revise_repairs) that finishes with the worktree exactly as its previous visit left it parks
 * `no-progress` instead of sending the same code back round the loop. plan_review and publish
 * declare `changesFiles: false` — they plan and push, they do not edit — and the reviewers are
 * read-only, so none of those is ever mistaken for a stall.
 *
 * HOW-75: the three probe-driven repairs (resolve_conflicts, fix_ci, address_reviews) declare
 * `changesFiles: false` too, because changing nothing can be the RIGHT answer — every thread
 * already fixed, one answered and waiting on the reviewer. `delivery.repair_check`
 * (`repair:changed`) follows each: an unchanged repair skips review_repairs and publish and
 * waits for the PR to move; a probe that then asks for the same repair with nothing new on the
 * PR parks `repair-stalled` (core/repair-stall.ts), naming what is outstanding. This is a
 * behaviour change, so `fixtures/pre-spec-shapes.json`'s entry moved on purpose.
 *
 * HOW-84: a repair that changed the worktree is re-verified before it is reviewed —
 * repair_check → `delivery.verify` (verify:run) → review_repairs, whose prompt (v3) includes the
 * shared `review._verify_result` partial. Before this a conflict resolution or a review fix was
 * judged on its diff alone and pushed with auto-merge on. A separate node from `verify.run`,
 * whose only way on is the local review. A behaviour change, so `fixtures/pre-spec-shapes.json`'s
 * entry moved on purpose.
 *
 * HOW-78: `implementation.report` (read-only) runs once the local review passes, before publish,
 * and writes `change_map` — what the change is, as data. Howdah renders the run report from it
 * and the log (core/run-report.ts); no harness needs an artifact channel. A behaviour change, so
 * `fixtures/pre-spec-shapes.json`'s entry moved on purpose.
 *
 * HOW-85: `implementation.reproduce` runs after the criteria and before the build. On a bug or
 * behaviour ticket it writes ONE reproduction test, confirms it fails, commits it alone and
 * publishes `repro` (core/repro.ts); otherwise it changes nothing and publishes
 * `{required: false, reason}`. `verify.run` reads `repro` and runs that test at HEAD and at the
 * merge-base (HEAD's copy of the test placed into the base checkout), and while a reproduction
 * is required a `tests` criterion may flip only on `verify.result` with `repro.fail_to_pass`
 * (core/acceptance.ts) — so a bug ticket cannot reach publish with a passing tests row unless
 * its reproduction failed at base and passed at HEAD. The criteria step stays read-only (only a
 * read-only node may write `acceptance`), which is why the test is written by a step of its own,
 * and `ticket.acceptance` is untouched because improve-codebase shares it. `delivery.verify`
 * reads no `repro`: the repair loop's verdict is about the repair. A behaviour change, so
 * `fixtures/pre-spec-shapes.json`'s entry moved on purpose.
 *
 * HOW-117 (Feature Canvas 3a, FC-8, FC-9, R13, R14): the QA pair runs between
 * `implementation.evidence` and the local review, after the first build and after every repair.
 * `qa.replay` (qa:replay) always runs, so `qa.result` has a writer on every path: with no
 * `qa_case` it publishes not-checked and routes straight on (FC-9); with one it publishes
 * `pending` and routes to `qa.run`, the agent that walks the case in a browser against the
 * worktree's preview (engine/executors/qa.ts owns the preview, the workspace's QA lock and the
 * browser server; claude only). local_review and delivery.publish move to COPIES of their
 * prompts (`ticket.local_review_qa`, `delivery.publish_qa`), each the original plus one trailing
 * block shown only when a case exists, because improve-codebase shares the originals and has no
 * `qa_case`. Without a case every prompt renders byte-identically
 * (graphs/feature-additive.test.ts), and graphs/feature-additions.ts declares the whole change.
 *
 * `worktree.clean` IS NOW STRICT, as in improve-codebase: the hand-written edges tested
 * truthiness, `is-true` tests `=== true`. Every write site in `engine/executors/worktree.ts`
 * publishes a literal boolean, so they cannot disagree on a value the engine produces.
 */
import { buildGraph, type GraphSpec } from "../core/graph-spec";
import type { PrState } from "./delivery";
import type { ReviewItem } from "../core/review-activity";
import type { VerifyResult } from "../core/verify";

export type { PrState };

export interface ImplementTicketCtx {
  goal: string;
  work: string;
  implementation_plan: string;
  implementation_summary: string;
  review_verdict: "pass" | "reject";
  review_findings: unknown;
  publication_summary: string;
  repair_summary: string;
  completion_summary: string;
  "pr.state": PrState;
  /** HOW-70: new review activity on the PR(s), handed to address_reviews */
  "pr.review_activity": ReviewItem[];
  /** HOW-75: did the repair that just ran change the worktree? (repair:changed) */
  "repair.changed": boolean;
  "worktree.clean": boolean;
  "verify.result": VerifyResult;
  /** HOW-44: the workspace's verify command ("" when none), published by create_worktree */
  "worktree.verify_command": string;
  /** HOW-59: the workspace preview's paths ("" when none), published by create_worktree */
  "worktree.preview_paths": string;
  /** HOW-15: the workspace's setup command ("" when none), published by create_worktree */
  "worktree.setup_command": string;
  /** HOW-15: the workspace's preview (start-the-app) command ("" when none), published by create_worktree */
  "worktree.preview_command": string;
  /**
   * HOW-143: the workspace's issue tracker, published by create_worktree — exactly one of the
   * three holds the tracker's name and the other two are "" (core/tracker.ts)
   */
  "tracker.linear": string;
  "tracker.github": string;
  "tracker.none": string;
  "evidence.items": unknown;
  acceptance: unknown;
  /** HOW-78: what the change is, as data — the run report (core/run-report.ts) draws it */
  change_map: unknown;
  /** HOW-85: the reproduction test the build must turn from failing to passing (core/repro.ts) */
  repro: unknown;
  /** HOW-115 (FC-5): the feature this run builds a slice of (core/feature.ts featureInput), or "" */
  feature: string;
  /** HOW-115 (FC-8): the slice's QA case as JSON text, or "" — HOW-117's QA pair reads it */
  qa_case: string;
  /** HOW-117: what the QA pair found (core/qa.ts QaResult) — not-checked without a case */
  "qa.result": unknown;
}

const impl = "implementation";
const deliv = "delivery";

export const spec: GraphSpec = {
  version: 1,
  name: "implement-ticket",
  description: "Deliver one ticket through reviewed implementation and a merged PR",
  // Claude runs in auto mode by default; Codex uses full-access sandboxing in its executor.
  defaults: { permissionMode: "auto" },
  entry: "create_worktree",
  inputs: ["goal", "work"],
  // HOW-115 (FC-5): "" is the value {{#if}} and is-empty read as absent, so a run with no
  // feature renders and routes exactly as before (R10); runs:launch passes both to a feature's child
  optionalInputs: { feature: "", qa_case: "" },
  fields: [
    { key: "goal", kind: "text", scope: "sticky" },
    { key: "work", kind: "text", scope: "sticky" },
    { key: "implementation_plan", kind: "text", scope: "sticky" },
    { key: "implementation_summary", kind: "text", scope: "sticky" },
    { key: "review_verdict", kind: "choice", scope: "cleared", choices: ["pass", "reject"] },
    { key: "review_findings", kind: "json", scope: "cleared" },
    { key: "publication_summary", kind: "text", scope: "sticky" },
    { key: "repair_summary", kind: "text", scope: "sticky" },
    { key: "completion_summary", kind: "text", scope: "sticky" },
    {
      key: "pr.state",
      kind: "choice",
      scope: "per-visit",
      choices: ["OPEN", "MERGED", "CLOSED", "CONFLICTS", "CI_FAILED", "CHANGES_REQUIRED"],
    },
    // HOW-70: the review items probe_pr found newer than the last address_reviews, for that step
    { key: "pr.review_activity", kind: "json", scope: "per-visit" },
    // HOW-75: whether the repair that just ran changed anything (repair:changed)
    { key: "repair.changed", kind: "boolean", scope: "per-visit" },
    { key: "worktree.clean", kind: "boolean", scope: "per-visit" },
    { key: "verify.result", kind: "json", scope: "per-visit" },
    { key: "worktree.verify_command", kind: "text", scope: "sticky" },
    { key: "worktree.preview_paths", kind: "text", scope: "sticky" },
    // HOW-15: the environment contract the build step is told, from the workspace config
    { key: "worktree.setup_command", kind: "text", scope: "sticky" },
    { key: "worktree.preview_command", kind: "text", scope: "sticky" },
    // HOW-143: the workspace's issue tracker, one key non-empty — the prompts' {{#if}} blocks read them
    { key: "tracker.linear", kind: "text", scope: "sticky" },
    { key: "tracker.github", kind: "text", scope: "sticky" },
    { key: "tracker.none", kind: "text", scope: "sticky" },
    // HOW-52: what the reviewer LOOKS at — screenshots of the worktree's preview, per review
    { key: "evidence.items", kind: "json", scope: "per-visit" },
    // HOW-51: the default-FAIL contract — opened by the criteria step, flipped only by the evaluator
    { key: "acceptance", kind: "json", scope: "sticky" },
    // HOW-78: the change map the run report draws, re-written each time the build passes review
    { key: "change_map", kind: "json", scope: "sticky" },
    // HOW-85: the reproduction test (or the decision that none is needed), written once before the build
    { key: "repro", kind: "json", scope: "sticky" },
    // HOW-115: optional run inputs — the feature (for implementation.report's feature_box) and the QA case
    { key: "feature", kind: "text", scope: "sticky" },
    { key: "qa_case", kind: "text", scope: "sticky" },
    // HOW-117: the QA pair's verdict, rewritten before every local review (qa.replay always runs)
    { key: "qa.result", kind: "json", scope: "sticky" },
  ],
  nodes: [
    // HOW-44: publishes the verify command so the build prompt can say the harness verifies after it
    { id: "create_worktree", kind: "worktree", action: "create", writes: ["worktree.verify_command", "worktree.preview_paths", "worktree.setup_command", "worktree.preview_command", "tracker.linear", "tracker.github", "tracker.none"] },

    // HOW-51: the criteria, from the ticket's checkboxes or proposed from the ticket — all failing.
    // Read-only, because only a read-only node may write `acceptance` (core/graph.ts validate).
    // HOW-86: written BEFORE the plan and without reading it, so the contract is the ticket's,
    // not the author's plan grading itself
    { id: "implementation.criteria", kind: "agent", prompt: "ticket.criteria", reads: ["goal", "work", "worktree.verify_command", "worktree.preview_paths"], writes: ["acceptance"], readOnly: true, class: impl },
    { id: "implementation.plan", kind: "agent", prompt: "implementation.plan", reads: ["goal", "work", "tracker.github", "tracker.none"], writes: ["implementation_plan"], class: impl },
    // HOW-85: on a bug or behaviour ticket, a test that fails now for the reported reason,
    // committed alone before the build; verify.run runs it at base and at HEAD
    { id: "implementation.reproduce", kind: "agent", prompt: "implementation.reproduce", reads: ["goal", "work", "implementation_plan", "worktree.verify_command"], writes: ["repro"], class: impl },
    { id: "implementation.implement", kind: "agent", prompt: "implementation.implement", reads: ["goal", "work", "implementation_plan", "worktree.verify_command", "worktree.setup_command", "worktree.preview_command"], writes: ["implementation_summary"], class: impl },
    // HOW-40/HOW-52: the harness's own evidence, gathered before every review — the tests, run
    // in the worktree (`not-checked` with a reason when none), then the screens, captured from
    // the worktree's preview
    { id: "verify.run", kind: "command", run: "verify:run", reads: ["repro"], writes: ["verify.result"], class: impl },
    { id: "implementation.evidence", kind: "command", run: "evidence:screenshot", reads: [], writes: ["evidence.items"], class: impl },
    // HOW-117 (FC-9): read the QA case — not-checked without one, else `pending` and on to qa.run
    { id: "qa.replay", kind: "command", run: "qa:replay", reads: ["qa_case"], writes: ["qa.result"], class: impl },
    // HOW-117 (R14): walk the case in a browser against the worktree's preview — claude only;
    // the executor owns the preview, the workspace's QA lock and the browser server (qa.ts)
    { id: "qa.run", kind: "agent", prompt: "qa.run", reads: ["goal", "work", "qa_case"], writes: ["qa.result"], changesFiles: false, browser: true, class: impl },
    // HOW-51: the evaluator flips criteria on evidence — and so must be read-only (HOW-53)
    { id: "implementation.local_review", kind: "agent", prompt: "ticket.local_review_qa", reads: ["goal", "work", "implementation_plan", "implementation_summary", "verify.result", "evidence.items", "acceptance", "qa_case", "qa.result"], writes: ["review_verdict", "review_findings", "acceptance"], readOnly: true, class: impl },
    // bounds local_review → plan_review → implement_review
    { id: "implementation.plan_review", kind: "agent", prompt: "implementation.plan_review", reads: ["goal", "work", "implementation_plan", "implementation_summary", "review_verdict", "review_findings"], writes: ["implementation_plan"], maxVisits: 3, changesFiles: false, class: impl },
    // HOW-78: map the change for the run report — read-only, after the build passes review and
    // before it is published, so the report describes the code that was judged
    // HOW-115: with a feature, it also tags each component with the box it belongs to (feature_box)
    { id: "implementation.report", kind: "agent", prompt: "implementation.report", reads: ["goal", "work", "implementation_plan", "implementation_summary", "feature"], writes: ["change_map"], readOnly: true, class: impl },
    { id: "implementation.implement_review", kind: "agent", prompt: "implementation.implement_review", reads: ["goal", "work", "implementation_plan", "implementation_summary", "review_verdict", "review_findings"], writes: ["implementation_summary"], class: impl },

    // ---- the delivery half, inlined from deliveryGraph({ verifyAfterRepair: false }) ----
    // HOW-72: the criteria do not gate publication — a row still failing is DISCLOSED: reading
    // `acceptance` makes this the step the engine hands the "Not proven by this run" list to
    // (suffix v11), and the PR description carries it
    // HOW-113: reads `verify.result` too, so the PR description states the harness's own test run
    // HOW-117 (R13): with a QA case, the PR description gains a "QA run by this PR" section
    { id: "delivery.publish", kind: "agent", prompt: "delivery.publish_qa", reads: ["goal", "work", "acceptance", "verify.result", "qa_case", "qa.result", "tracker.linear", "tracker.github", "tracker.none"], writes: ["publication_summary"], maxVisits: 5, changesFiles: false, class: deliv },
    // HOW-82: the forge's own auto-merge, enabled by rule on a default-branch PR — no agent may merge
    { id: "delivery.auto_merge", kind: "command", run: "pr:auto-merge", reads: ["publication_summary"], writes: [], class: deliv },
    // HOW-70: also publishes the review activity newer than the last address_reviews (core/review-activity.ts)
    { id: "delivery.probe_pr", kind: "command", run: "probe:pr", reads: ["publication_summary"], writes: ["pr.state", "pr.review_activity"], class: deliv },
    { id: "delivery.address_reviews", kind: "agent", prompt: "delivery.address_reviews", reads: ["goal", "work", "publication_summary", "review_verdict", "review_findings", "pr.review_activity"], writes: ["repair_summary"], changesFiles: false, class: deliv },
    { id: "delivery.fix_ci", kind: "agent", prompt: "delivery.fix_ci", reads: ["goal", "work", "publication_summary", "review_verdict", "review_findings"], writes: ["repair_summary"], changesFiles: false, class: deliv },
    { id: "delivery.resolve_conflicts", kind: "agent", prompt: "delivery.resolve_conflicts", reads: ["goal", "work", "publication_summary"], writes: ["repair_summary"], changesFiles: false, class: deliv },
    // HOW-53: read-only like local_review — a reviewer that can edit can pass its own fix
    // it judges the repairs' own diff, not the whole branch again (core/graph.ts reviewsWorkOf)
    { id: "delivery.review_repairs", kind: "agent", prompt: "delivery.review_repairs", reads: ["goal", "work", "publication_summary", "repair_summary", "verify.result"], writes: ["review_verdict", "review_findings"], readOnly: true, reviewsWorkOf: ["delivery.resolve_conflicts", "delivery.fix_ci", "delivery.address_reviews", "delivery.revise_repairs"], class: deliv },
    { id: "delivery.revise_repairs", kind: "agent", prompt: "delivery.revise_repairs", reads: ["goal", "work", "publication_summary", "repair_summary", "review_verdict", "review_findings"], writes: ["repair_summary"], maxVisits: 3, class: deliv },
    // HOW-75: the three repairs above may rightly change nothing (`changesFiles: false`); this
    // says whether they did, and an unchanged repair waits for the PR instead of review + publish
    { id: "delivery.repair_check", kind: "command", run: "repair:changed", reads: ["repair_summary"], writes: ["repair.changed"], class: deliv },
    // HOW-84: a changed repair runs the workspace's tests before review_repairs judges it
    { id: "delivery.verify", kind: "command", run: "verify:run", reads: [], writes: ["verify.result"], class: deliv },
    { id: "delivery.wait", kind: "wait", duration: "5m", class: deliv },

    { id: "complete_ticket", kind: "agent", prompt: "complete_ticket", reads: ["goal", "work", "publication_summary", "tracker.github", "tracker.none"], writes: ["completion_summary"] },
    { id: "cleanup_merged", kind: "worktree", action: "remove", writes: ["worktree.clean"] },
    { id: "cleanup_closed", kind: "worktree", action: "remove", writes: ["worktree.clean"] },
    { id: "complete", kind: "terminal", outcome: "success" },
    { id: "closed", kind: "terminal", outcome: "aborted" },
    { id: "cleanup_pending", kind: "terminal", outcome: "failed", label: "Worktree retained to preserve local work" },
  ],
  edges: [
    { from: "create_worktree", to: "implementation.criteria" },
    { from: "implementation.criteria", to: "implementation.plan" },
    { from: "implementation.plan", to: "implementation.reproduce" },
    { from: "implementation.reproduce", to: "implementation.implement" },
    { from: "implementation.implement", to: "verify.run" },
    { from: "verify.run", to: "implementation.evidence" },
    { from: "implementation.evidence", to: "qa.replay" },
    { from: "qa.replay", to: "qa.run", when: { op: "equals", key: "qa.result", path: "status", value: "pending" } },
    { from: "qa.replay", to: "implementation.local_review" },
    { from: "qa.run", to: "implementation.local_review" },
    { from: "implementation.local_review", to: "implementation.plan_review", when: { op: "equals", key: "review_verdict", value: "reject" } },
    { from: "implementation.local_review", to: "implementation.report", when: { op: "equals", key: "review_verdict", value: "pass" } },
    { from: "implementation.report", to: "delivery.publish" },
    { from: "implementation.plan_review", to: "implementation.implement_review" },
    { from: "implementation.implement_review", to: "verify.run" },

    { from: "delivery.publish", to: "delivery.auto_merge" },
    { from: "delivery.auto_merge", to: "delivery.probe_pr" },
    { from: "delivery.probe_pr", to: "complete_ticket", when: { op: "equals", key: "pr.state", value: "MERGED" } },
    { from: "delivery.probe_pr", to: "cleanup_closed", when: { op: "equals", key: "pr.state", value: "CLOSED" } },
    { from: "delivery.probe_pr", to: "delivery.resolve_conflicts", when: { op: "equals", key: "pr.state", value: "CONFLICTS" } },
    { from: "delivery.probe_pr", to: "delivery.address_reviews", when: { op: "equals", key: "pr.state", value: "CHANGES_REQUIRED" } },
    { from: "delivery.probe_pr", to: "delivery.fix_ci", when: { op: "equals", key: "pr.state", value: "CI_FAILED" } },
    { from: "delivery.probe_pr", to: "delivery.wait" },

    { from: "delivery.address_reviews", to: "delivery.repair_check" },
    { from: "delivery.fix_ci", to: "delivery.repair_check" },
    { from: "delivery.resolve_conflicts", to: "delivery.repair_check" },
    { from: "delivery.repair_check", to: "delivery.wait", when: { op: "is-false", key: "repair.changed" } },
    { from: "delivery.repair_check", to: "delivery.verify" },
    { from: "delivery.verify", to: "delivery.review_repairs" },
    { from: "delivery.review_repairs", to: "delivery.revise_repairs", when: { op: "equals", key: "review_verdict", value: "reject" } },
    { from: "delivery.review_repairs", to: "delivery.publish", when: { op: "equals", key: "review_verdict", value: "pass" } },
    { from: "delivery.revise_repairs", to: "delivery.publish" },
    { from: "delivery.wait", to: "delivery.probe_pr" },

    { from: "complete_ticket", to: "cleanup_merged" },
    { from: "cleanup_merged", to: "complete", when: { op: "is-true", key: "worktree.clean" } },
    { from: "cleanup_merged", to: "cleanup_pending" },
    { from: "cleanup_closed", to: "closed", when: { op: "is-true", key: "worktree.clean" } },
    { from: "cleanup_closed", to: "cleanup_pending" },
  ],
};

export const implementTicket = buildGraph(spec);
