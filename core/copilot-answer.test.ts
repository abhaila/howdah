/**
 * HOW-130: answerForTurn — which answer this co-pilot turn may earn a level from (R6b). Kept out of
 * copilot.test.ts so that file imports only exports its base already had, and HOW-130's
 * reproduction there fails at base on an assertion rather than on a missing import.
 */
import { describe, expect, test } from "bun:test";
import type { LoggedEvent } from "../log/events";
import { answerForTurn, foldCopilotHistory, type CopilotGeneration } from "./copilot";

let seq = 0;
const ev = (e: Record<string, unknown>): LoggedEvent => ({ seq: ++seq, ts: new Date(1_700_000_000_000 + seq * 1000).toISOString(), ...e }) as unknown as LoggedEvent;
const started = (inputs: Record<string, unknown> = {}) => ev({ type: "run-started", graph: "question-feature", inputs: { feature: '{"id":"f-1","boxes":[]}', opening_answer: "", ...inputs }, pinned_prompts: {} });
const turn = (visit: number, question: string, kind = "how-we-know", about: string[] = []) =>
  ev({ type: "node-finished", node: "copilot.turn", visit, status: "succeeded", writes: { "copilot.turn": { question, about, kind, levels: [] }, "copilot.question": question } });
const park = (visit: number, question: string) => ev({ type: "attention-raised", node: "copilot.turn", visit, reason: question, code: "awaiting-answer", ask: { kind: "answer", question }, page_scoped: true });
const answer = (visit: number, kind: string, typed = "", drawn = "") =>
  ev({ type: "attention-resolved", node: "copilot.turn", visit, reply: typed, source: "operator", answer: { kind, typed, drawn } });
const gen = (generation: number, events: LoggedEvent[]): CopilotGeneration => ({ generation, events });

describe("answerForTurn (R6b)", () => {
  test("answerForTurn is the newest exchange's answer — the resume's, or a new generation's opening answer", () => {
    expect(answerForTurn(foldCopilotHistory([]))).toBeNull();
    expect(answerForTurn(foldCopilotHistory([gen(1, [started(), turn(1, "Q1"), park(1, "Q1")])]))).toBeNull();
    expect(answerForTurn(foldCopilotHistory([gen(1, [started(), turn(1, "Q1"), answer(1, "answer", "it retries", "a box")])]))).toEqual({ kind: "answer", typed: "it retries", drawn: "a box" });
    const opened = foldCopilotHistory([
      gen(1, [started(), turn(1, "Q1"), park(1, "Q1")]),
      gen(2, [started({ opening_answer: JSON.stringify({ kind: "answer", typed: "on-call is paged", drawn: "" }) })]),
    ]);
    expect(answerForTurn(opened)).toEqual({ kind: "answer", typed: "on-call is paged", drawn: "" });
  });
});
