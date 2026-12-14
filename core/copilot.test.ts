/**
 * HOW-126: the co-pilot's node-free half — the history fold (CP-6, D5, D7), the drawing as text
 * (CP-2) and the outputs check on a turn (CP-4).
 */
import { describe, expect, test } from "bun:test";
import type { LoggedEvent } from "../log/events";
import {
  asCopilotTurn, copilotRunId, copilotTurnProblem, foldCopilotHistory, HISTORY_EXCHANGES, parseCopilotRunId, sceneText,
  type CopilotGeneration,
} from "./copilot";
import { pictureGaps, resolvePicture, type SceneElement } from "./feature";

let seq = 0;
const ev = (e: Record<string, unknown>): LoggedEvent => ({ seq: ++seq, ts: new Date(1_700_000_000_000 + seq * 1000).toISOString(), ...e }) as unknown as LoggedEvent;
const started = (inputs: Record<string, unknown> = {}) => ev({ type: "run-started", graph: "question-feature", inputs: { feature: '{"id":"f-1","boxes":[]}', opening_answer: "", ...inputs }, pinned_prompts: {} });
const scene = (visit: number, hash: string) => ev({ type: "node-finished", node: "feature.scene", visit, status: "succeeded", writes: { "feature.scene": { scene_hash: hash } } });
const turn = (visit: number, question: string, kind = "how-we-know", about: string[] = []) =>
  ev({ type: "node-finished", node: "copilot.turn", visit, status: "succeeded", writes: { "copilot.turn": { question, about, kind, levels: [] }, "copilot.question": question } });
const park = (visit: number, question: string) => ev({ type: "attention-raised", node: "copilot.turn", visit, reason: question, code: "awaiting-answer", ask: { kind: "answer", question }, page_scoped: true });
const answer = (visit: number, kind: string, typed = "", drawn = "") =>
  ev({ type: "attention-resolved", node: "copilot.turn", visit, reply: typed, source: "operator", answer: { kind, typed, drawn } });
const gen = (generation: number, events: LoggedEvent[]): CopilotGeneration => ({ generation, events });

describe("copilotRunId (D7)", () => {
  test("a generation's id round-trips, and nothing else parses as one", () => {
    expect(copilotRunId("billing-abc123", 3)).toBe("copilot--billing-abc123--g3");
    expect(parseCopilotRunId("copilot--billing-abc123--g3")).toEqual({ feature: "billing-abc123", generation: 3 });
    expect(parseCopilotRunId("feature--billing-abc123--r1")).toBeNull();
    expect(parseCopilotRunId("copilot--billing--g0")).toBeNull();
    expect(parseCopilotRunId("copilot--Billing--g1")).toBeNull();
  });
});

describe("foldCopilotHistory (CP-6, D5)", () => {
  test("an exchange is a turn joined to the operator's answer on the same visit, with the scene it was asked about", () => {
    const h = foldCopilotHistory([gen(1, [started(), scene(1, "a".repeat(64)), turn(1, "Who finds out?", "failure-owner", ["box-1"]), park(1, "Who finds out?"), answer(1, "answer", "The on-call engineer")])]);
    expect(h.exchanges).toEqual([{ generation: 1, visit: 1, question: "Who finds out?", kind: "failure-owner", about: ["box-1"], scene_hash: "a".repeat(64), complete: false, answer: { kind: "answer", typed: "The on-call engineer", drawn: "" } }]);
    expect(h.answered).toBe(true);
    expect(h.levels).toEqual({});
    expect(h.asked_kinds).toEqual(["failure-owner"]);
  });

  test("an open question has a null answer; a resume's resolution is not an answer", () => {
    const h = foldCopilotHistory([gen(1, [started(), scene(1, "a".repeat(64)), turn(1, "Q1"), park(1, "Q1"), ev({ type: "attention-resolved", node: "copilot.turn", visit: 1, source: "resume" })])]);
    expect(h.exchanges[0]!.answer).toBeNull();
    expect(h.answered).toBe(false);
  });

  test("only the last eight exchanges are kept, oldest first", () => {
    const events: LoggedEvent[] = [started()];
    for (let v = 1; v <= 11; v++) events.push(scene(v, "b".repeat(64)), turn(v, `Q${v}`), park(v, `Q${v}`), answer(v, "answer", `A${v}`));
    const h = foldCopilotHistory([gen(1, events)]);
    expect(HISTORY_EXCHANGES).toBe(8);
    expect(h.exchanges.map((x) => x.question)).toEqual(["Q4", "Q5", "Q6", "Q7", "Q8", "Q9", "Q10", "Q11"]);
  });

  test("skips are this session's: a look-again starts a new session and forgets them", () => {
    const h1 = foldCopilotHistory([gen(1, [started(), turn(1, "Q1"), answer(1, "skip"), turn(2, "Q2"), answer(2, "skip")])]);
    expect(h1.skipped).toEqual(["Q1", "Q2"]);
    expect(h1.answered).toBe(false); // a skip is not an answer: the diagnostic still runs
    const h2 = foldCopilotHistory([gen(1, [started(), turn(1, "Q1"), answer(1, "skip"), turn(2, "Q2"), answer(2, "look-again"), turn(3, "Q3"), answer(3, "skip")])]);
    expect(h2.skipped).toEqual(["Q3"]);
  });

  test("the history folds across generations, oldest first, whatever order they are given in", () => {
    const g1 = gen(1, [started(), turn(1, "Q1", "part-not-action"), answer(1, "answer", "A part")]);
    const g2 = gen(2, [started(), turn(1, "Q2", "goal-matches"), park(1, "Q2")]);
    const h = foldCopilotHistory([g2, g1]);
    expect(h.exchanges.map((x) => [x.generation, x.visit, x.question])).toEqual([[1, 1, "Q1"], [2, 1, "Q2"]]);
    expect(h.answered).toBe(true);
    expect(h.asked_kinds).toEqual(["part-not-action", "goal-matches"]);
  });

  test("a generation opened with an answer (D7) answers the old generation's last question, and keeps its session", () => {
    const g1 = gen(1, [started(), turn(1, "Q1"), answer(1, "skip"), turn(2, "Q2"), park(2, "Q2")]);
    const g2 = gen(2, [started({ opening_answer: JSON.stringify({ kind: "skip", typed: "", drawn: "" }) }), turn(1, "Q3")]);
    const h = foldCopilotHistory([g1, g2]);
    expect(h.exchanges.find((x) => x.question === "Q2")!.answer).toEqual({ kind: "skip", typed: "", drawn: "" });
    expect(h.skipped).toEqual(["Q1", "Q2"]);
    // a generation started by a press (no opening answer) is a new session
    const g2b = gen(2, [started(), turn(1, "Q3")]);
    expect(foldCopilotHistory([g1, g2b]).skipped).toEqual([]);
  });

  test("a typed marker stays in `typed`: the parts are kept apart (R6b)", () => {
    const h = foldCopilotHistory([gen(1, [started(), turn(1, "Q1"), answer(1, "answer", "(drawn: added a box)")])]);
    expect(h.exchanges[0]!.answer).toEqual({ kind: "answer", typed: "(drawn: added a box)", drawn: "" });
  });

  test("a turn whose output is not a turn is not an exchange; a completion is not an asked kind", () => {
    const h = foldCopilotHistory([gen(1, [
      started(),
      ev({ type: "node-finished", node: "copilot.turn", visit: 1, status: "succeeded", writes: { "copilot.turn": "nonsense" } }),
      ev({ type: "node-finished", node: "copilot.turn", visit: 2, status: "succeeded", writes: { "copilot.turn": { question: "Nothing more to ask", about: [], kind: "complete", levels: [], complete: true } } }),
    ])]);
    expect(h.exchanges.map((x) => x.complete)).toEqual([true]);
    expect(h.asked_kinds).toEqual([]);
  });
});

describe("copilotTurnProblem (CP-4)", () => {
  const good = { question: "Who finds out when Slack is down?", about: ["box-1"], kind: "failure-owner", levels: [] };
  const reads = { "feature.scene": { element_ids: ["box-1", "arrow-1"] } };
  const check = (t: unknown, q: unknown = (t as { question?: unknown })?.question) => copilotTurnProblem({ "copilot.turn": t, "copilot.question": q }, reads);

  test("a well-formed turn passes", () => {
    expect(check(good)).toBeNull();
    expect(check({ ...good, decision: "Slack only for urgent items" })).toBeNull();
    expect(check({ question: "Nothing more to ask", about: [], kind: "complete", levels: [], complete: true })).toBeNull();
  });

  test("HOW-130: levels must be a list, and a level fails closed without the reads that check it", () => {
    expect(check({ ...good, levels: undefined })).toContain("levels must be a list");
    // no copilot.answer read: there is nothing to quote, so nothing may be rated
    expect(check({ ...good, levels: [{ slug: "slack", level: 1, quote: "x" }] })).toContain("must be [] on this turn: this turn has no answer to quote");
    // an answer, but no bound slugs read
    expect(copilotTurnProblem({ "copilot.turn": { ...good, levels: [{ slug: "slack", level: 1, quote: "pages" }] }, "copilot.question": good.question }, { ...reads, "copilot.answer": { kind: "answer", typed: "it pages", drawn: "" } })).toContain("did not read the feature's bound boxes");
  });

  test("the question the run parks on must be the turn's question", () => {
    expect(check(good, "a different question")).toContain("copilot.question must be exactly");
    expect(copilotTurnProblem({ "copilot.turn": good }, reads)).toContain("copilot.question must be exactly");
  });

  test("shape: a question, a known kind, element ids that are in the drawing, no extra keys", () => {
    expect(check({ ...good, question: " " })).toContain("must be your one question");
    expect(check({ ...good, kind: "vibes" })).toContain("kind must be one of");
    expect(check({ ...good, about: ["box-9"] })).toContain('"box-9", which is not in the drawing');
    expect(check({ ...good, about: "box-1" })).toContain("about must be a list");
    expect(check({ ...good, answer: "the answer" })).toContain("keys the contract does not take: answer");
    expect(check({ ...good, complete: true })).toContain('"complete": true goes with kind "complete"');
    expect(copilotTurnProblem({ "copilot.turn": "Who?" })).toContain("must be an object");
  });

  test("the structural kinds and the diagnostic are kinds a turn may give", () => {
    for (const kind of ["arrow-self-loop", "part-not-action", "goal-matches", "how-we-know", "diagnostic", "follow-up"]) expect(check({ ...good, kind })).toBeNull();
  });

  test("asCopilotTurn reads a turn back tolerantly", () => {
    expect(asCopilotTurn({ question: " Q ", about: ["a", 3], kind: "goal-matches", levels: [1] })).toEqual({ question: "Q", about: ["a"], kind: "goal-matches", levels: [] });
    expect(asCopilotTurn({ about: [] })).toBeNull();
  });
});

describe("sceneText (CP-2)", () => {
  const elements: SceneElement[] = [
    { id: "box-a", type: "rectangle", x: 0, y: 0, width: 200, height: 100 },
    { id: "text-a", type: "text", text: "Billing", containerId: "box-a", x: 50, y: 40, width: 100, height: 20 },
    { id: "box-b", type: "rectangle", x: 300, y: 0, width: 200, height: 100 },
    { id: "text-b", type: "text", text: "Raise error", containerId: "box-b", x: 350, y: 40, width: 100, height: 20 },
    { id: "arrow-1", type: "arrow", x: 0, y: 0, width: 10, height: 10, startBinding: { elementId: "box-a" }, endBinding: { elementId: "box-b" } },
    { id: "arrow-1-label", type: "text", text: "invoice", containerId: "arrow-1", x: 0, y: 0, width: 10, height: 10 },
    { id: "loop", type: "arrow", x: 0, y: 0, width: 10, height: 10, startBinding: { elementId: "box-b" }, endBinding: { elementId: "box-b" } },
    { id: "note", type: "text", text: "Query", containerId: null, x: 900, y: 900, width: 40, height: 20 },
  ];
  const state = { name: "Invoices", goal: "Bill customers monthly", boxes: [{ slug: "billing", name: "Billing", element_id: "box-a" }], links: ["arrow-1"] };
  const s = { elements };
  const picture = resolvePicture(state, s);
  const gaps = pictureGaps(state, s, picture);

  test("names the goal, the bound boxes by slug, the links with labels, unbound shapes and arrows with their ends, free text and the gaps — each element with its id", () => {
    const text = sceneText(state, s, picture, gaps);
    expect(text).toContain("Goal: Bill customers monthly");
    expect(text).toContain('- billing: "Billing" [box-a]');
    expect(text).toContain('"Billing" [box-a] → "Raise error" [box-b] [arrow-1], says "invoice"');
    expect(text).toContain('a rectangle [box-b] named "Raise error"');
    expect(text).toContain('from "Raise error" [box-b] to "Raise error" [box-b] [loop], says nothing');
    expect(text).toContain('"Query" [note]');
    expect(text).toContain("arrow-self-loop: An arrow starts and ends on");
    expect(text.length).toBeLessThan(3000);
  });

  test("an empty drawing says so", () => {
    expect(sceneText(state, null, resolvePicture(state, null), [])).toContain("Nothing has been drawn yet.");
  });
});

describe("HOW-130 reproduction: understanding levels are earned only from the operator's typed words (CP-4, D5, R6b)", () => {
  const good = { question: "Who finds out when Slack is down?", about: ["box-1"], kind: "failure-owner" };
  const typed = "Billing retries the charge three times, then emails the customer";
  const reads = (current: Record<string, { level: number; quote: string }> = {}, answer: unknown = { kind: "answer", typed, drawn: "a note in the drawing" }) => ({
    "feature.scene": { element_ids: ["box-1", "arrow-1"], slugs: ["billing", "slack"] },
    "copilot.history": { levels: current, exchanges: [], skipped: [], answered: true, asked_kinds: [] },
    "copilot.answer": answer,
  });
  const check = (levels: unknown, r: Record<string, unknown> = reads()) =>
    copilotTurnProblem({ "copilot.turn": { ...good, levels }, "copilot.question": good.question }, r);

  test("a level on a bound box, quoted from the typed answer, one step from unrated, is accepted", () => {
    expect(check([{ slug: "billing", level: 1, quote: "retries the charge three times" }])).toBeNull();
    expect(check([{ slug: "billing", level: 3, quote: "then emails the customer" }], reads({ billing: { level: 2, quote: "x" } }))).toBeNull();
  });

  test("the three rules still refuse: a forged quote, a quote from the drawn part, an unbound slug, a two-step move", () => {
    expect(check([{ slug: "billing", level: 1, quote: "Billing refunds instantly" }])).not.toBeNull();
    expect(check([{ slug: "billing", level: 1, quote: "a note in the drawing" }])).not.toBeNull();
    expect(check([{ slug: "ledger", level: 1, quote: "retries the charge" }])).not.toBeNull();
    expect(check([{ slug: "billing", level: 2, quote: "retries the charge" }])).not.toBeNull();
  });

  test("asCopilotTurn keeps a turn's levels, and the history folds the latest accepted level per slug across generations", () => {
    const lv = (visit: number, levels: unknown[]) =>
      ev({ type: "node-finished", node: "copilot.turn", visit, status: "succeeded", writes: { "copilot.turn": { ...good, levels }, "copilot.question": good.question } });
    expect(asCopilotTurn({ ...good, levels: [{ slug: "billing", level: 1, quote: "retries" }] })?.levels).toEqual([{ slug: "billing", level: 1, quote: "retries" }]);
    const h = foldCopilotHistory([
      gen(1, [started(), lv(1, [{ slug: "billing", level: 1, quote: "retries the charge" }])]),
      gen(2, [started(), lv(1, [{ slug: "billing", level: 2, quote: "emails the customer" }, { slug: "slack", level: 1, quote: "pages on-call" }])]),
    ]);
    expect(h.levels.billing).toMatchObject({ level: 2, quote: "emails the customer" });
    expect(h.levels.slack).toMatchObject({ level: 1, quote: "pages on-call" });
  });
});

describe("HOW-130: levels in the history (D5) and the answer a turn is checked against", () => {
  const good = { question: "Who finds out when Slack is down?", about: ["box-1"], kind: "failure-owner" };
  const lv = (visit: number, levels: unknown[], status = "succeeded") =>
    ev({ type: "node-finished", node: "copilot.turn", visit, status, writes: status === "succeeded" ? { "copilot.turn": { ...good, levels }, "copilot.question": good.question } : {} });

  test("a refused or failed attempt's levels never reach the history; the latest accepted one per slug wins", () => {
    const h = foldCopilotHistory([gen(1, [
      started(),
      lv(1, [{ slug: "billing", level: 1, quote: "retries" }]),
      lv(2, [{ slug: "billing", level: 3, quote: "forged" }], "failed"),
      lv(3, [{ slug: "billing", level: 2, quote: "emails" }]),
    ])]);
    expect(h.levels).toEqual({ billing: { level: 2, quote: "emails", generation: 1, visit: 3 } });
  });

  test("R2-5: the first-session rule reads answered exchanges, never levels", () => {
    // explained nothing, rated nothing — yet answered, so the diagnostic is over
    const answeredNoLevel = foldCopilotHistory([gen(1, [started(), turn(1, "Q1", "diagnostic"), answer(1, "answer", "I am not sure")])]);
    expect(answeredNoLevel.levels).toEqual({});
    expect(answeredNoLevel.answered).toBe(true);
    // only skips: still the first session
    expect(foldCopilotHistory([gen(1, [started(), turn(1, "Q1", "diagnostic"), answer(1, "skip")])]).answered).toBe(false);
  });
});

describe("HOW-131 (B2): a sketch only after Show me, a decision on the answer it settles, and a drawing that earns nothing", () => {
  const good = { question: "Does this sketch say what you meant?", about: ["box-1"], kind: "follow-up", levels: [] };
  const ghost = { boxes: [{ id: "g1", label: "Retry queue" }], arrows: [{ from: "box-1", to: "g1" }] };
  const reads = (answer: unknown) => ({
    "feature.scene": { element_ids: ["box-1", "arrow-1"], slugs: ["billing"] },
    "copilot.history": { levels: {}, exchanges: [], skipped: [], answered: true, asked_kinds: [] },
    "copilot.answer": answer,
  });
  const check = (t: Record<string, unknown>, answer: unknown) => copilotTurnProblem({ "copilot.turn": { ...good, ...t }, "copilot.question": good.question }, reads(answer));

  test("CP-8: a ghost is accepted on the turn that answers Show me, and refused on any other", () => {
    expect(check({ ghost }, { kind: "show-me", typed: "", drawn: "" })).toBeNull();
    expect(check({ ghost }, { kind: "answer", typed: "show me", drawn: "" })).toContain("only when the operator's last reply was Show me");
    expect(check({ ghost }, { kind: "skip", typed: "", drawn: "" })).toContain("only when");
    expect(check({ ghost }, null)).toContain("only when");
    expect(check({ ghost: { boxes: [{ id: "g1", label: "x" }], arrows: [{ from: "box-9", to: "g1" }] } }, { kind: "show-me", typed: "", drawn: "" })).toContain("arrows[0].from must be an element id");
    // without the reads that check it, a ghost fails closed
    expect(copilotTurnProblem({ "copilot.turn": { ...good, ghost }, "copilot.question": good.question }, {})).toContain("copilot.turn.ghost");
  });

  test("asCopilotTurn keeps a well-formed ghost and drops anything else", () => {
    expect(asCopilotTurn({ ...good, ghost })!.ghost).toEqual(ghost);
    expect(asCopilotTurn({ ...good, ghost: "a box" })!.ghost).toBeUndefined();
  });

  test("CP-7: a drawing never earns a level — a quote found only in the drawn part is refused, and nothing typed admits none", () => {
    const drew = { kind: "answer", typed: "", drawn: "added box Retry queue" };
    expect(check({ levels: [{ slug: "billing", level: 1, quote: "Retry queue" }] }, drew)).not.toBeNull();
    expect(check({ levels: [{ slug: "billing", level: 1, quote: "added box" }] }, { kind: "answer", typed: "it retries", drawn: "added box Retry queue" })).not.toBeNull();
    expect(check({ levels: [] }, drew)).toBeNull();
    // the typed part of the same answer still earns one
    expect(check({ levels: [{ slug: "billing", level: 1, quote: "it retries" }] }, { kind: "answer", typed: "it retries", drawn: "added box Retry queue" })).toBeNull();
  });

  const turnWith = (visit: number, question: string, extra: Record<string, unknown>) =>
    ev({ type: "node-finished", node: "copilot.turn", visit, status: "succeeded", writes: { "copilot.turn": { question, about: [], kind: "follow-up", levels: [], ...extra }, "copilot.question": question } });

  test("CP-9: a turn's decision lands on the exchange before it, when that one was answered", () => {
    const h = foldCopilotHistory([gen(1, [
      started(), scene(1, "a".repeat(64)), turn(1, "Q1"), park(1, "Q1"), answer(1, "answer", "Slack only when urgent"),
      turnWith(2, "Q2", { decision: "Slack only for urgent items" }), park(2, "Q2"), answer(2, "skip"),
      turnWith(3, "Q3", { decision: "nothing was said" }), park(3, "Q3"),
    ])]);
    expect(h.exchanges.map((x) => x.decision)).toEqual(["Slack only for urgent items", undefined, undefined]);
  });

  test("CP-9: across a generation opened with the answer, and for an answer that was a drawing", () => {
    const h = foldCopilotHistory([
      gen(1, [started(), scene(1, "a".repeat(64)), turn(1, "Q1"), park(1, "Q1")]),
      gen(2, [started({ opening_answer: JSON.stringify({ kind: "answer", typed: "", drawn: "added box Retry queue" }) }), scene(1, "b".repeat(64)), turnWith(1, "Q2", { decision: "Failed sends are retried" }), park(1, "Q2")]),
    ]);
    expect(h.exchanges[0]).toMatchObject({ generation: 1, decision: "Failed sends are retried", answer: { drawn: "added box Retry queue" } });
  });

  test("CP-8: an exchange carries the sketch its turn drew", () => {
    const h = foldCopilotHistory([gen(1, [started(), scene(1, "a".repeat(64)), turn(1, "Q1"), park(1, "Q1"), answer(1, "show-me"), turnWith(2, "Q2", { ghost }), park(2, "Q2")])]);
    expect(h.exchanges.map((x) => x.ghost)).toEqual([undefined, ghost]);
  });
});
