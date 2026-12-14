/**
 * question-feature — HOW-126 (docs/designs/feature-copilot.md CP-1, CP-5; eng review D1–D8): the
 * Feature co-pilot. One run per feature GENERATION (`copilot--<id>--g<n>`, core/copilot.ts), started
 * and joined only by web/feature.ts `pressCopilot` (D3, D7) with NO workspace, so the agent's working
 * directory is the run directory, where `feature:scene` puts the drawing's PNG (CP-2).
 *
 *   feature.scene ──▶ copilot.turn ──┐   (parks `awaiting-answer` after every turn: quiet, page-scoped)
 *        ▲                           │
 *        └──────── an answer ────────┘   (Send, Skip, or a press of Question my drawing = look again)
 *
 * | Node          | Kind                          | Reads                                          | Writes (scope)                                               |
 * |---------------|-------------------------------|------------------------------------------------|--------------------------------------------------------------|
 * | feature.scene | command `feature:scene`       | feature                                        | feature.scene, copilot.history, copilot.answer (per-visit)   |
 * | copilot.turn  | agent, readOnly, awaitsAnswer | feature.scene, copilot.history, copilot.answer | copilot.turn, copilot.question (per-visit)                   |
 *
 * - THE RUN NEVER FINISHES ON ITS OWN. Each question is one bounded turn that ends; between
 *   questions the run is parked with no process alive. No `maxVisits` on either step (each
 *   question is a visit, and visits only climb), and the engine's `maxSteps` counts only the steps
 *   of ONE resume — every turn parks, so a resume takes two (pinned in question-feature.test.ts).
 * - ONLY `awaiting-answer` IS QUIET (`pageScopedParks`, D4). A refused output, a logged-out harness,
 *   a crash — every other park of this run rings and shows its remedy on the Feature page.
 * - MID-TURN ASKS ARE REFUSED (`midTurnAsks: "refuse"`, D8): the question belongs in the output.
 * - TWO WRITES FOR ONE QUESTION: `copilot.question` is what the engine parks on (core/graph.ts
 *   questionKey); `copilot.turn` is CP-4's contract. The outputs check holds them equal
 *   (core/copilot.ts copilotTurnProblem).
 * - LEVELS ARE EARNED FROM TYPED WORDS (HOW-130, B1c): `copilot.answer` is the answer the turn is
 *   rendered with, made an explicit read so the levels check (core/copilot-levels.ts) judges a
 *   quote against exactly what the turn read. It is also what moves an existing co-pilot to a new
 *   generation: the graph hash covers declarations, not prompt text, so without a declared change
 *   an old generation would keep its pinned "levels: [] always" prompt forever. With it, the pinned
 *   hash differs, web/copilot.ts reads the old generation as stale, and the next press or answer
 *   opens g<n+1> quietly (D7).
 * - B2 CHANGES NO DECLARATION (HOW-131). An answer may be a drawing (its `drawn` part, written by
 *   the server), a turn answering Show me may carry `ghost`, and a turn may say what an answer
 *   settled (`decision`) — all inside `copilot.turn`, checked by copilotTurnProblem over the reads
 *   already declared. So this graph's hash did NOT move, and an existing generation is made stale
 *   by its pinned PROMPT version instead (web/copilot.ts copilotView, FeatureCtx.promptVersion).
 */
import { defineGraph } from "../core/graph";
import type { CopilotHistory, CopilotTurn, FeatureScene } from "../core/copilot";
import type { OperatorAnswer } from "../core/answer";

export interface QuestionFeatureCtx {
  /** the feature, as `featureInput(id, [])` writes it — the run's feature tag (featureRunTag) */
  feature: string;
  /**
   * D7: an answer sent to a STALE generation starts the next one carrying it, as JSON text
   * (core/answer.ts OperatorAnswer); the history fold gives it to the old generation's last
   * question. "" — the default — for a generation started by a press.
   */
  opening_answer: string;
  "feature.scene": FeatureScene;
  "copilot.history": CopilotHistory;
  /** HOW-130: the answer this turn is rendered with (core/copilot.ts answerForTurn); null = none */
  "copilot.answer": OperatorAnswer | null;
  "copilot.turn": CopilotTurn;
  "copilot.question": string;
}

const perVisit = { scope: "per-visit" } as const;

export const questionFeature = defineGraph<QuestionFeatureCtx>({
  name: "question-feature",
  description: "The Feature co-pilot: questions a feature's drawing one question at a time, on the Feature page, until the picture is complete and you can explain it",
  entry: "feature.scene",
  inputs: ["feature"],
  optionalInputs: { opening_answer: "" },
  pageScopedParks: ["awaiting-answer"],
  midTurnAsks: "refuse",
  nodes: {
    "feature.scene": {
      kind: "command",
      run: "feature:scene",
      reads: ["feature"],
      writes: { "feature.scene": perVisit, "copilot.history": perVisit, "copilot.answer": perVisit },
      changesFiles: false,
      class: "copilot",
    },
    "copilot.turn": {
      kind: "agent",
      prompt: "copilot.turn",
      readOnly: true,
      awaitsAnswer: true,
      reads: ["feature.scene", "copilot.history", "copilot.answer"],
      writes: { "copilot.turn": perVisit, "copilot.question": perVisit },
      class: "copilot",
    },
  },
  edges: [
    { from: "feature.scene", to: "copilot.turn" },
    { from: "copilot.turn", to: "feature.scene" },
  ],
});
