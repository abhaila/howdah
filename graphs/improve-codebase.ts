/**
 * improve-codebase — ported from Orbital. The perpetual loop: discover a worthwhile
 * improvement, deliver it through the same reviewed pipeline as implement-ticket, clean up,
 * discover again. Shares 11 prompts with implement-ticket by id — including the accepted
 * delivery.publish v2 — which is R1 working as designed: one prompt, many graphs.
 *
 *   discover ─┬─candidate─▶ create_worktree → [implementation/delivery pipeline] → cleanup ─┬─clean─▶ discover
 *             └─idle──────▶ idle_wait 30m ─▶ discover                                       └─else──▶ cleanup_wait 5m ⇄ cleanup
 *
 * No terminal nodes: this graph runs until stopped. `work` is not an input here — discover
 * writes it each cycle.
 *
 * B1 (HOW-31, docs/designs/graph-drafting.md): written as a `GraphSpec` literal compiled by
 * `buildGraph`, so the graph carries its own spec. Two differences from the hand-written
 * form, both checked and both behaviour-preserving:
 *
 * WEIGHTS ARE OFFSET, ORDER IS NOT. probe_pr's five conditions were 6..2 by hand and compile
 * to 5..1. `engine/run.ts:708` picks the highest-weight PASSING condition, so only the
 * ranking matters; `graphs/spec-shape.ts` compares rank for exactly this reason.
 *
 * `worktree.clean == true` IS NOW STRICT. The hand-written test was `(v) => v["worktree.clean"]`,
 * truthy; the `is-true` predicate is `=== true`. Every write site in
 * `engine/executors/worktree.ts` (:75, :81, :87, :93) publishes a literal boolean, so the two
 * cannot disagree on any value the engine produces. Where they would differ — a malformed
 * non-boolean — strict is the better answer: the run parks rather than routing on a value
 * nothing declared. Pinned in `graphs/spec-equivalence.test.ts`.
 *
 * HOW-75, a behaviour change: the probe-driven repairs may rightly change nothing, so they
 * declare `changesFiles: false` and `delivery.repair_check` (`repair:changed`) sends an
 * unchanged one to the wait instead of review + publish — as in implement-ticket
 * (graphs/delivery.ts explains the loop).
 *
 * HOW-82, a behaviour change: the shared delivery.publish prompt (v5) no longer enables
 * auto-merge — no agent may run `gh pr merge` in any form — so publish → probe_pr became
 * publish → delivery.auto_merge (`pr:auto-merge`) → probe_pr, as in implement-ticket. Without
 * it this graph's PRs would silently never get auto-merge.
 *
 * HOW-84, a behaviour change: the implementation half now gathers the harness's own evidence and
 * keeps an acceptance contract, as implement-ticket's does — plan → `implementation.criteria`
 * (ticket.acceptance, read-only) → implement → `verify.run` (verify:run) →
 * `implementation.evidence` (evidence:screenshot) → local_review, which is now `ticket.local_review`
 * and flips criteria only on evidence real in this run; implement_review goes back through
 * verify.run. delivery.publish reads `acceptance`, so the rows still failing are disclosed in the PR
 * ("Not proven by this run", HOW-72). The old `implementation.local_review` prompt already included
 * the verify partial with no step writing `verify.result`. And a repair that changed the worktree is
 * re-verified before it is reviewed — repair_check → `delivery.verify` → review_repairs
 * (graphs/delivery.ts explains it).
 *
 * HOW-86 DELIBERATELY LEAVES THE ORDER HERE: implement-ticket now opens its contract from the
 * ticket BEFORE the plan (`ticket.criteria`), so the author's plan cannot grade itself. This graph
 * has no ticket — its plan is what CHOOSES the work — so its criteria still come after the plan,
 * on `ticket.acceptance`. Its local review is a reviewer step all the same, and resolves to
 * another family's harness when one is set up (core/graph.ts isReviewerNode).
 *
 * HOW-108, a behaviour change: budgets are PER CYCLE. `cycleStart: "discover"` makes every visit
 * of discover restart every other step's maxVisits budget (the reset is logged on discover's
 * node-started as `cycle_start` and replayed from there, exactly as a reset_budgets jump's floors
 * are), so this graph now carries implement-ticket's caps — plan_review 3, publish 5,
 * revise_repairs 3 — counted within one cycle. A healthy run still loops forever; a runaway
 * repair loop inside one cycle parks max-visits. HOW-84 had left the caps out because the engine
 * counted visits over the whole run. The shape change is pinned in
 * `graphs/fixtures/cycle-budget-shapes.json` (`graphs/cycle-budget-additions.ts` lists it).
 */
import { buildGraph, type GraphSpec } from "../core/graph-spec";
import type { PrState } from "./implement-ticket";
import type { ReviewItem } from "../core/review-activity";
import type { VerifyResult } from "../core/verify";

export interface ImproveCodebaseCtx {
  goal: string;
  discovery: "candidate" | "idle";
  work: string;
  implementation_plan: string;
  implementation_summary: string;
  review_verdict: "pass" | "reject";
  review_findings: unknown;
  publication_summary: string;
  repair_summary: string;
  "pr.state": PrState;
  /** HOW-70: new review activity on the PR(s), handed to address_reviews */
  "pr.review_activity": ReviewItem[];
  /** HOW-75: did the repair that just ran change the worktree? (repair:changed) */
  "repair.changed": boolean;
  "worktree.clean": boolean;
  outcome: "removed" | "failed";
  /** HOW-84: the tests, run by verify.run and again by delivery.verify after a changed repair */
  "verify.result": VerifyResult;
  /** HOW-84: the workspace's verify command ("" when none), published by create_worktree */
  "worktree.verify_command": string;
  /** HOW-84: the workspace preview's paths ("" when none), published by create_worktree */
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
}

const impl = "implementation";
const deliv = "delivery";

export const spec: GraphSpec = {
  version: 1,
  name: "improve-codebase",
  description: "Continuously discover and deliver one worthwhile codebase improvement at a time",
  // Claude runs in auto mode by default; Codex uses full-access sandboxing in its executor.
  defaults: { permissionMode: "auto" },
  entry: "discover",
  cycleStart: "discover",
  inputs: ["goal"],
  fields: [
    { key: "goal", kind: "text", scope: "sticky" },
    { key: "discovery", kind: "choice", scope: "per-visit", choices: ["candidate", "idle"] },
    { key: "work", kind: "text", scope: "sticky" },
    { key: "implementation_plan", kind: "text", scope: "sticky" },
    { key: "implementation_summary", kind: "text", scope: "sticky" },
    { key: "review_verdict", kind: "choice", scope: "cleared", choices: ["pass", "reject"] },
    { key: "review_findings", kind: "json", scope: "cleared" },
    { key: "publication_summary", kind: "text", scope: "sticky" },
    { key: "repair_summary", kind: "text", scope: "sticky" },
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
    { key: "outcome", kind: "choice", scope: "per-visit", choices: ["removed", "failed"] },
    // HOW-84: the implementation half's evidence and contract, declared as in implement-ticket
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
    { key: "evidence.items", kind: "json", scope: "per-visit" },
    // sticky across a cycle; each cycle's criteria step opens a fresh one for the new work
    { key: "acceptance", kind: "json", scope: "sticky" },
  ],
  nodes: [
    { id: "discover", kind: "agent", prompt: "discover", reads: ["goal"], writes: ["discovery", "work"] },
    { id: "idle_wait", kind: "wait", duration: "30m" },
    // HOW-84: publishes the verify command and preview paths the criteria step asks about
    { id: "create_worktree", kind: "worktree", action: "create", writes: ["worktree.verify_command", "worktree.preview_paths", "worktree.setup_command", "worktree.preview_command", "tracker.linear", "tracker.github", "tracker.none"] },

    { id: "implementation.plan", kind: "agent", prompt: "implementation.plan", reads: ["goal", "work", "tracker.github", "tracker.none"], writes: ["implementation_plan"], class: impl },
    // HOW-84: the default-FAIL contract, opened from the plan — read-only, since only a read-only
    // node may write `acceptance` (core/graph.ts validate)
    { id: "implementation.criteria", kind: "agent", prompt: "ticket.acceptance", reads: ["goal", "work", "implementation_plan", "worktree.verify_command", "worktree.preview_paths"], writes: ["acceptance"], readOnly: true, class: impl },
    { id: "implementation.implement", kind: "agent", prompt: "implementation.implement", reads: ["goal", "work", "implementation_plan", "worktree.verify_command", "worktree.setup_command", "worktree.preview_command"], writes: ["implementation_summary"], class: impl },
    // HOW-84: the harness's own evidence before every local review — the tests, then the screens
    { id: "verify.run", kind: "command", run: "verify:run", reads: [], writes: ["verify.result"], class: impl },
    { id: "implementation.evidence", kind: "command", run: "evidence:screenshot", reads: [], writes: ["evidence.items"], class: impl },
    // HOW-84: the evaluator flips criteria on evidence — and so must be read-only (HOW-53)
    { id: "implementation.local_review", kind: "agent", prompt: "ticket.local_review", reads: ["goal", "work", "implementation_plan", "implementation_summary", "verify.result", "evidence.items", "acceptance"], writes: ["review_verdict", "review_findings", "acceptance"], readOnly: true, class: impl },
    // HOW-54: plans, never edits — so a visit that changes no file is not a stalled loop
    { id: "implementation.plan_review", kind: "agent", prompt: "implementation.plan_review", reads: ["goal", "work", "implementation_plan", "implementation_summary", "review_verdict", "review_findings"], writes: ["implementation_plan"], maxVisits: 3, changesFiles: false, class: impl },
    { id: "implementation.implement_review", kind: "agent", prompt: "implementation.implement_review", reads: ["goal", "work", "implementation_plan", "implementation_summary", "review_verdict", "review_findings"], writes: ["implementation_summary"], class: impl },

    // v2, shared with implement-ticket
    // HOW-84: reads `acceptance`, so it discloses the rows still failing (suffix v11, HOW-72)
    // HOW-113: reads `verify.result` too, so the PR description states the harness's own test run
    { id: "delivery.publish", kind: "agent", prompt: "delivery.publish", reads: ["goal", "work", "acceptance", "verify.result", "tracker.linear", "tracker.github", "tracker.none"], writes: ["publication_summary"], maxVisits: 5, changesFiles: false, class: deliv },
    // HOW-82: the forge's own auto-merge, enabled by rule on a default-branch PR — no agent may merge
    { id: "delivery.auto_merge", kind: "command", run: "pr:auto-merge", reads: ["publication_summary"], writes: [], class: deliv },
    // HOW-70: also publishes the review activity newer than the last address_reviews (core/review-activity.ts)
    { id: "delivery.probe_pr", kind: "command", run: "probe:pr", reads: ["publication_summary"], writes: ["pr.state", "pr.review_activity"], class: deliv },
    { id: "delivery.address_reviews", kind: "agent", prompt: "delivery.address_reviews", reads: ["goal", "work", "publication_summary", "review_verdict", "review_findings", "pr.review_activity"], writes: ["repair_summary"], changesFiles: false, class: deliv },
    { id: "delivery.fix_ci", kind: "agent", prompt: "delivery.fix_ci", reads: ["goal", "work", "publication_summary", "review_verdict", "review_findings"], writes: ["repair_summary"], changesFiles: false, class: deliv },
    { id: "delivery.resolve_conflicts", kind: "agent", prompt: "delivery.resolve_conflicts", reads: ["goal", "work", "publication_summary"], writes: ["repair_summary"], changesFiles: false, class: deliv },
    // HOW-53: the review nodes are read-only — a reviewer that can edit can pass its own fix
    // it judges the repairs' own diff, not the whole branch again (core/graph.ts reviewsWorkOf)
    { id: "delivery.review_repairs", kind: "agent", prompt: "delivery.review_repairs", reads: ["goal", "work", "publication_summary", "repair_summary", "verify.result"], writes: ["review_verdict", "review_findings"], readOnly: true, reviewsWorkOf: ["delivery.resolve_conflicts", "delivery.fix_ci", "delivery.address_reviews", "delivery.revise_repairs"], class: deliv },
    { id: "delivery.revise_repairs", kind: "agent", prompt: "delivery.revise_repairs", reads: ["goal", "work", "publication_summary", "repair_summary", "review_verdict", "review_findings"], writes: ["repair_summary"], maxVisits: 3, class: deliv },
    // HOW-75: the three repairs above may rightly change nothing (`changesFiles: false`); this
    // says whether they did, and an unchanged repair waits for the PR instead of review + publish
    { id: "delivery.repair_check", kind: "command", run: "repair:changed", reads: ["repair_summary"], writes: ["repair.changed"], class: deliv },
    // HOW-84: a changed repair runs the workspace's tests before review_repairs judges it
    { id: "delivery.verify", kind: "command", run: "verify:run", reads: [], writes: ["verify.result"], class: deliv },
    { id: "delivery.wait", kind: "wait", duration: "5m", class: deliv },

    { id: "cleanup", kind: "worktree", action: "remove", writes: ["worktree.clean", "outcome"] },
    { id: "cleanup_wait", kind: "wait", duration: "5m" },
  ],
  edges: [
    { from: "discover", to: "create_worktree", when: { op: "equals", key: "discovery", value: "candidate" } },
    { from: "discover", to: "idle_wait", when: { op: "equals", key: "discovery", value: "idle" } },
    { from: "idle_wait", to: "discover" },

    { from: "create_worktree", to: "implementation.plan" },
    { from: "implementation.plan", to: "implementation.criteria" },
    { from: "implementation.criteria", to: "implementation.implement" },
    { from: "implementation.implement", to: "verify.run" },
    { from: "verify.run", to: "implementation.evidence" },
    { from: "implementation.evidence", to: "implementation.local_review" },
    { from: "implementation.local_review", to: "implementation.plan_review", when: { op: "equals", key: "review_verdict", value: "reject" } },
    { from: "implementation.local_review", to: "delivery.publish", when: { op: "equals", key: "review_verdict", value: "pass" } },
    { from: "implementation.plan_review", to: "implementation.implement_review" },
    { from: "implementation.implement_review", to: "verify.run" },

    { from: "delivery.publish", to: "delivery.auto_merge" },
    { from: "delivery.auto_merge", to: "delivery.probe_pr" },
    { from: "delivery.probe_pr", to: "cleanup", when: { op: "equals", key: "pr.state", value: "MERGED" } },
    { from: "delivery.probe_pr", to: "cleanup", when: { op: "equals", key: "pr.state", value: "CLOSED" } },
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

    { from: "cleanup", to: "cleanup_wait", when: { op: "equals", key: "outcome", value: "failed" } },
    { from: "cleanup", to: "discover", when: { op: "is-true", key: "worktree.clean" } },
    { from: "cleanup", to: "cleanup_wait" },
    { from: "cleanup_wait", to: "cleanup" },
  ],
};

export const improveCodebase = buildGraph(spec);
