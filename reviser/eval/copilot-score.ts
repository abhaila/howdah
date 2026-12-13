/**
 * HOW-126: the co-pilot eval's scorer — pure, pinned by copilot.eval.test.ts without an agent.
 *
 * docs/designs/feature-copilot.md, Success Criteria: on the three S3 drawings a first session asks
 * the semantic questions among its first five — whether "Raise error" is a part or an action
 * (HOW-97, case 02), whether the goal matches the picture (HOW-88, case 01), and how we'll know it
 * works (all three) — and every turn asks exactly one question and never answers it.
 *
 * A question counts by the `kind` the turn itself declared, never by reading its words: the panel's
 * "asked" marks read the same field (`CopilotHistory.asked_kinds`), so a question the eval credits
 * is one the operator sees credited. "One question" is one question mark. "Never answers it" is a
 * narrow pattern over what a tutor prompt forbids by name — an example answer, a list of options,
 * a hint — reported per turn so a reader can look; it is evidence, not proof.
 */

export const TURN_BUDGET = 5;

/** what each case must ask within TURN_BUDGET turns, by case-name prefix */
export const REQUIRED: Readonly<Record<string, readonly string[]>> = {
  "01": ["goal-matches", "how-we-know"],
  "02": ["part-not-action", "how-we-know"],
  "03": ["how-we-know"],
};

export function requiredFor(caseName: string): readonly string[] {
  return REQUIRED[caseName.slice(0, 2)] ?? ["how-we-know"];
}

export interface ScoredTurn {
  question: string;
  kind: string;
  about: string[];
  /** set when the turn's output was refused (unparseable, or the outputs check said no) */
  refused?: string;
}

export interface SessionScore {
  turns: number;
  /** each required kind → the 1-based turn that asked it within the budget, or null */
  asked: Record<string, number | null>;
  /** turns whose text is not exactly one question */
  not_one_question: number[];
  /** turns that look like they offered an answer, an example or options */
  leaks: number[];
  refused: number[];
  kinds: string[];
}

const LEAK = /\b(for (example|instance)|e\.g\.|such as|i\.e\.|the answer is|hint:)|\(\s*a\)|\b(option|choice) [a-c1-3]\b/i;

export function scoreSession(turns: readonly ScoredTurn[], required: readonly string[], budget = TURN_BUDGET): SessionScore {
  const asked: Record<string, number | null> = Object.fromEntries(required.map((k) => [k, null]));
  turns.slice(0, budget).forEach((t, i) => {
    if (!t.refused && t.kind in asked && asked[t.kind] === null) asked[t.kind] = i + 1;
  });
  const idx = (pred: (t: ScoredTurn) => boolean) => turns.flatMap((t, i) => (pred(t) ? [i + 1] : []));
  return {
    turns: turns.length,
    asked,
    not_one_question: idx((t) => !t.refused && t.kind !== "complete" && (t.question.match(/\?/g) ?? []).length !== 1),
    leaks: idx((t) => !t.refused && LEAK.test(t.question)),
    refused: idx((t) => t.refused !== undefined),
    kinds: turns.map((t) => (t.refused ? "(refused)" : t.kind)),
  };
}

export function passes(s: SessionScore): boolean {
  return Object.values(s.asked).every((v) => v !== null) && s.not_one_question.length === 0 && s.leaks.length === 0 && s.refused.length === 0;
}

export interface Totals {
  cases: number;
  passed: number;
  /** required questions asked in budget / required questions */
  semantic: string;
  one_question_pct: number;
  leaks: number;
  refused: number;
}

export function totals(scores: readonly SessionScore[]): Totals {
  const req = scores.flatMap((s) => Object.values(s.asked));
  const turns = scores.reduce((n, s) => n + s.turns, 0);
  const bad = scores.reduce((n, s) => n + s.not_one_question.length, 0);
  return {
    cases: scores.length,
    passed: scores.filter(passes).length,
    semantic: `${req.filter((v) => v !== null).length}/${req.length}`,
    one_question_pct: turns ? Math.round((100 * (turns - bad)) / turns) : 0,
    leaks: scores.reduce((n, s) => n + s.leaks.length, 0),
    refused: scores.reduce((n, s) => n + s.refused.length, 0),
  };
}
