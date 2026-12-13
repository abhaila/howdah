/**
 * HOW-125 (CP-5, R6b): the operator's answer to an `awaiting-answer` park — the question an
 * `awaitsAnswer` step asked. Node-free, because the browser will draw and send it (HOW-126).
 *
 * An answer is STRUCTURED: its kind, the words the operator typed, and a description of what
 * they drew. It travels on `attention-resolved.answer`, additive like HOW-25's `answers`, and
 * `reply` carries the same answer as prose (answerReplyText) so every existing reader of `reply`
 * is untouched. The parts stay apart all the way to the prompt (suffix v12), so text typed to
 * LOOK like the drawn part is still quoted as typed text — it can never pose as a drawing.
 *
 * Every parser returns null instead of throwing: a malformed body is refused by name, never a
 * crash inside the reply route or a render.
 */

/** answer: the operator answered; skip / show-me / look-again: a kind-only reply (R6b) */
export const ANSWER_KINDS = ["answer", "skip", "show-me", "look-again"] as const;
export type AnswerKind = (typeof ANSWER_KINDS)[number];

export interface OperatorAnswer {
  kind: AnswerKind;
  /** what the operator typed; "" when nothing */
  typed: string;
  /** what the operator changed in the drawing, described; "" when nothing */
  drawn: string;
}

export function isAnswerKind(value: unknown): value is AnswerKind {
  return typeof value === "string" && (ANSWER_KINDS as readonly string[]).includes(value);
}

/**
 * A structured answer, or null when it is not one: an unknown kind, a non-string part, or an
 * `answer` with nothing typed and nothing drawn (an empty answer is a Skip, and should say so).
 * Missing parts read as "".
 */
export function parseOperatorAnswer(value: unknown): OperatorAnswer | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  const v = value as Record<string, unknown>;
  if (!isAnswerKind(v.kind)) return null;
  const typed = v.typed ?? "";
  const drawn = v.drawn ?? "";
  if (typeof typed !== "string" || typeof drawn !== "string") return null;
  if (v.kind === "answer" && typed.trim() === "" && drawn.trim() === "") return null;
  return { kind: v.kind, typed, drawn };
}

const KIND_PROSE: Record<AnswerKind, string> = {
  "answer": "Answer",
  "skip": "Skip",
  "show-me": "Show me",
  "look-again": "Look again",
};

/** The answer as the prose written to `reply` — what the thread and the digest show. */
export function answerReplyText(a: OperatorAnswer): string {
  const parts = [a.typed.trim(), a.drawn.trim() ? `(drawn: ${a.drawn.trim()})` : ""].filter(Boolean);
  if (a.kind === "answer") return parts.join(" ");
  return [`[${KIND_PROSE[a.kind]}]`, ...parts].join(" ");
}

/**
 * D8: what an executor answers a mid-turn harness ask with on a graph that refuses them
 * (GraphDef.midTurnAsks). The question belongs in the step's output, where the engine parks it.
 */
export const ASK_IN_OUTPUT_REFUSAL =
  "Do not ask the operator mid-turn: this step cannot wait for an answer while it runs. " +
  "Put your question in your output instead — the run will park on it and your next visit will carry the operator's answer.";
