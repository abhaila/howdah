/**
 * HOW-134: every spec problem has a sentence that makes sense OUTSIDE the builder, and giving it
 * one changed nothing the builder shows.
 *
 * `SpecProblem.message` is the builder's wording and may name a pane or a control ("in
 * Branching", "Untick it"). `neutralSentence(p)` is what every other reader gets — the
 * draft-graph agent through checkGraphDraft, a hand-written graph file through its compiler — and
 * it names the step, the field or the route. Three things are held here:
 *
 *   1. over the corpus (core/fixtures/spec-problem-cases.ts, one case per report site), no
 *      neutral sentence uses a builder word, and a `message` that does carries a `neutral`;
 *   2. the corpus is COMPLETE: the report sites in core/graph-spec.ts are counted in its source,
 *      so a new problem fails here until it has a case — which (1) then judges;
 *   3. the builder's side is untouched: message, where, node, severity and kind of every case
 *      equal core/fixtures/pre-neutral-problems.json, taken before `neutral` existed.
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { SCOPE_LABELS, checkGraphDraft, neutralSentence, type SpecProblem } from "./graph-spec";
import { CASES, CLEAN, PROBLEM_SITES } from "./fixtures/spec-problem-cases";
import { CATALOG, cleanDraft, materialiseFake } from "./fixtures/graph-draft";
import before from "./fixtures/pre-neutral-problems.json";

/** words that only mean something to a person sitting in the graph builder */
const BUILDER_WORDS: RegExp[] = [
  /\bBranching\b/, /What it works with/, /\bunticks?\b/i, /\bticks?\b/i, /\brows?\b/i,
  /"go to"/, /"Otherwise"/, /"ask for changes"/, /"Get my approval"/, /"one of a few choices"/, /"has a value"/,
  /built here/, /Pick the built-in again/, /Save the instructions again/, /Insert a field/, /\bType a\b/,
  /switch the step/,
  ...Object.values(SCOPE_LABELS).map((label) => new RegExp(label.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))),
];
const builderWords = (s: string) => BUILDER_WORDS.filter((w) => w.test(s)).map(String);

const all = CASES.map((c) => ({ name: c.name, problems: c.problems() }));

describe("HOW-134: a neutral sentence for every spec problem", () => {
  test("the corpus's starting graphs are clean, so each case reports only what it breaks", () => {
    for (const c of CLEAN) expect({ name: c.name, problems: c.problems() }).toEqual({ name: c.name, problems: [] });
  });

  test("every case reports at least one problem", () => {
    expect(all.filter((c) => c.problems.length === 0).map((c) => c.name)).toEqual([]);
  });

  test("no neutral sentence names a builder pane or control", () => {
    const bad = all.flatMap((c) =>
      c.problems.flatMap((p) => {
        const said = neutralSentence(p);
        const words = builderWords(said);
        return said.trim() === "" || words.length ? [{ case: c.name, said, words }] : [];
      }),
    );
    expect(bad).toEqual([]);
  });

  test("a builder-worded message carries a neutral sentence about the same step, and a neutral one says nothing twice", () => {
    for (const c of all)
      for (const p of c.problems) {
        if (builderWords(p.message).length) expect({ case: c.name, neutral: typeof p.neutral }).toEqual({ case: c.name, neutral: "string" });
        if (p.neutral === undefined) continue;
        expect(p.neutral).not.toBe(p.message);
        // the same markers, so the same step titles and field keys are named in both
        const marks = (s: string) => [...s.matchAll(/\*\*[^*]+\*\*/g)].map((m) => m[0]).sort();
        expect({ case: c.name, marks: marks(p.neutral) }).toEqual({ case: c.name, marks: marks(p.message) });
      }
  });

  test("the corpus has a case for every report site in core/graph-spec.ts", () => {
    const src = readFileSync(join(import.meta.dir, "graph-spec.ts"), "utf8");
    const sites = (src.match(/\bmessage:(?!\s*string\b)/g) ?? []).length + (src.match(/\bstep\([ab],/g) ?? []).length;
    if (sites !== PROBLEM_SITES)
      throw new Error(
        `core/graph-spec.ts has ${sites} problem report sites; the corpus was written for ${PROBLEM_SITES}. ` +
          `A problem was added or removed: add (or drop) the case in core/fixtures/spec-problem-cases.ts that produces it, ` +
          `give it a \`neutral\` sentence if its message names a builder pane or control, then update PROBLEM_SITES.`,
      );
  });

  test("the builder's wording, attribution and severity are exactly what they were before", () => {
    const now = Object.fromEntries(
      all.map((c) => [c.name, c.problems.map(({ node, where, message, severity, kind }: SpecProblem) => JSON.parse(JSON.stringify({ node, where, message, severity, kind })))]),
    );
    expect(now).toEqual(before as unknown as typeof now);
  });

  test("checkGraphDraft sends the drafter the neutral sentences, for the same problems", () => {
    const d = cleanDraft();
    d.spec.edges = d.spec.edges.filter((e) => e.from !== "quick-review.review");
    d.spec.inputs = ["goal", "ticket"];
    const said = checkGraphDraft(d, CATALOG, materialiseFake);
    expect(said).toEqual([
      "`ticket` is asked for at launch but is not a field. Add it to the graph's fields.",
    ]);
    d.spec.inputs = ["goal"];
    expect(checkGraphDraft(d, CATALOG, materialiseFake)).toEqual([
      "**quick-review.review** has nowhere to go next. Give it a route to another step, or make it a Finish step.",
    ]);
  });
});
