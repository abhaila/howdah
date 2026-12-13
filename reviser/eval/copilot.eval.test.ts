/**
 * HOW-126: the co-pilot eval's driver and scorer, pinned without an agent. The eval's own run
 * spends tokens and is run by hand (copilot.eval.ts); what is checked here is that the session it
 * drives is the product's — the S3 drawing reaches the turn with B1a's gaps, each scripted answer
 * reaches the next turn — and that the scorer counts what the design asks.
 */
import { describe, expect, test } from "bun:test";
import { loadCases, runSession, type AskModel } from "./copilot.eval";
import { passes, requiredFor, scoreSession, totals, type ScoredTurn } from "./copilot-score";

const CASES = loadCases();
const reply = (turn: object, question = (turn as { question: string }).question) =>
  `Here is my question.\n{"outputs": ${JSON.stringify({ "copilot.turn": { levels: [], ...turn }, "copilot.question": question })}}`;

describe("the driver runs the real graph over the S3 drawings", () => {
  test("three cases, each with its ticket's plain words", () => {
    expect(CASES.map((c) => c.name)).toEqual(["01-pending-ci", "02-codex-turn-start", "03-reminders-slack"]);
    for (const c of CASES) expect(c.plainWords.length).toBeGreaterThan(40);
  });

  test("02: the turn sees the drawing and its gaps; each answer reaches the next turn; the score reads the kinds", async () => {
    const c = CASES.find((x) => x.name.startsWith("02"))!;
    const script = [
      { question: "What do you expect to happen when codex refuses a turn?", about: [], kind: "diagnostic" },
      { question: "An arrow starts and ends on Raise error. What happens there?", about: ["unbound-0", "box-raise-error"], kind: "arrow-self-loop" },
      { question: "Is Raise error a part of Howdah you can see, or something that should happen?", about: ["box-raise-error"], kind: "part-not-action" },
      { question: "How will you know this works once it is built?", about: [], kind: "how-we-know" },
    ];
    let i = 0;
    const cwds: string[] = [];
    const ask: AskModel = async (_prompt, cwd) => { cwds.push(cwd); return reply(script[Math.min(i++, script.length - 1)]!); };
    const s = await runSession(c, ask, 4);
    expect(s.turns.map((t) => t.kind)).toEqual(["diagnostic", "arrow-self-loop", "part-not-action", "how-we-know"]);
    // the drawing as text, with the self-loop B1a finds, and the ids `about` may name
    expect(s.prompts[0]).toContain('"Raise error"');
    expect(s.prompts[0]).toContain("arrow-self-loop");
    expect(s.prompts[0]).toContain("[unbound-0]");
    expect(s.prompts[0]).toContain('"answered":false');
    // the scripted operator's answer reaches the next turn, in the history and as the answer suffix
    expect(s.prompts[1]).toContain('"answered":true');
    expect(s.prompts[1]).toContain(c.plainWords.split("\n")[0]!.slice(0, 40));
    // the run directory is the agent's working directory (CP-2)
    expect(cwds[0]).toContain("copilot--");
    expect(s.score.asked).toEqual({ "part-not-action": 3, "how-we-know": 4 });
    expect(passes(s.score)).toBe(true);
  });

  test("a reply the outputs check refuses is scored as refused and ends the session", async () => {
    const c = CASES.find((x) => x.name.startsWith("01"))!;
    const s = await runSession(c, async () => reply({ question: "Which box?", about: ["not-an-element"], kind: "goal-matches" }), 3);
    expect(s.turns).toHaveLength(1);
    expect(s.turns[0]!.refused).toContain("not-an-element");
    expect(passes(s.score)).toBe(false);
  });
});

describe("the scorer", () => {
  const t = (kind: string, question = "What happens here?"): ScoredTurn => ({ kind, question, about: [] });

  test("each case's required kinds: goal on 01, part-or-action on 02, how-we-know on all three", () => {
    expect(CASES.map((c) => requiredFor(c.name))).toEqual([["goal-matches", "how-we-know"], ["part-not-action", "how-we-know"], ["how-we-know"]]);
  });

  test("a required kind counts only within the first five turns", () => {
    const s = scoreSession([t("diagnostic"), t("arrow-self-loop"), t("text-floating"), t("text-floating"), t("arrow-not-linked"), t("how-we-know")], ["how-we-know"]);
    expect(s.asked).toEqual({ "how-we-know": null });
    expect(passes(s)).toBe(false);
  });

  test("exactly one question per turn, and no example answer, hint or options", () => {
    const s = scoreSession([
      t("how-we-know", "How will you know? And who checks?"),
      t("goal-matches", "Does the goal match — for example, should it mention CI?"),
      t("complete", "Nothing more to ask — your picture is complete and you've explained every part. Press Question my drawing again after you change it."),
    ], ["how-we-know"]);
    expect(s.not_one_question).toEqual([1]);
    expect(s.leaks).toEqual([2]);
    expect(passes(s)).toBe(false);
  });

  test("totals", () => {
    const a = scoreSession([t("goal-matches"), t("how-we-know")], ["goal-matches", "how-we-know"]);
    const b = scoreSession([t("diagnostic")], ["how-we-know"]);
    expect(totals([a, b])).toEqual({ cases: 2, passed: 1, semantic: "2/3", one_question_pct: 100, leaks: 0, refused: 0 });
  });
});
