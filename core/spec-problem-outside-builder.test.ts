/**
 * HOW-134 reproduction: a spec problem read OUTSIDE the builder must not send its reader to a
 * builder pane or control.
 *
 * checkGraphDraft is the outputs check of a draft-graph run: its sentences are quoted to the
 * drafting agent in the repair turn and in the park. That reader has no "Branching" pane, no
 * "What it works with" list and nothing to save again — yet the sentences it got were the
 * builder's, word for word. Each case below is one such sentence; the same problem must still be
 * reported (same step or field named), in words that name the step, the field or the route.
 *
 * Kept self-contained on purpose (it needs only checkGraphDraft and the draft fixture), so it
 * runs unchanged at the commit this branch started from.
 */
import { describe, expect, test } from "bun:test";
import { checkGraphDraft } from "./graph-spec";
import { CATALOG, cleanDraft, materialiseFake } from "./fixtures/graph-draft";

/** words that only mean something to a person sitting in the graph builder */
const BUILDER_WORDS = /\bin Branching\b|What it works with|"go to"|"Otherwise"|\bunticks?\b|\brows?\b|Save the instructions again|Pick the built-in again|built here/i;

const check = (draft: ReturnType<typeof cleanDraft>) => checkGraphDraft(draft, CATALOG, materialiseFake);

describe("HOW-134: a spec problem makes sense outside the builder", () => {
  test("the fixture draft is clean, so each case below reports only what it breaks", () => {
    expect(check(cleanDraft())).toEqual([]);
  });

  test("a step with no route out is reported without naming the Branching pane", () => {
    const d = cleanDraft();
    d.spec.edges = d.spec.edges.filter((e) => e.from !== "quick-review.review");
    const said = check(d).filter((s) => s.includes("nowhere to go next"));
    expect(said).toHaveLength(1);
    expect(said[0]).toContain("**quick-review.review**");
    expect(said[0]).not.toMatch(BUILDER_WORDS);
  });

  test("a launch input that is not a field is reported without naming the fields pane", () => {
    const d = cleanDraft();
    d.spec.inputs = ["goal", "ticket"];
    const said = check(d).filter((s) => s.includes("`ticket`"));
    expect(said).toHaveLength(1);
    expect(said[0]).toContain("is not a field");
    expect(said[0]).not.toMatch(BUILDER_WORDS);
  });

  test("a step whose reads do not match its instructions is not told to save them again", () => {
    const d = cleanDraft();
    const work = d.spec.nodes[0]!;
    if (work.kind === "agent") work.reads = ["summary"]; // quick-task.work's text reads goal
    const said = check(d).filter((s) => s.includes("does not match its instructions"));
    expect(said).toHaveLength(1);
    expect(said[0]).toContain("**quick-review.work**");
    expect(said[0]).not.toMatch(BUILDER_WORDS);
  });
});
