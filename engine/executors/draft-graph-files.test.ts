/**
 * HOW-136 — every refusal a draft WRITTEN AS FILES can earn, through the real outputs dispatch,
 * word for word.
 *
 * Why this is not in draft-graph.test.ts: that file is the ticket's reproduction (HOW-85), and
 * `verify:run` runs HEAD's copy of it alone on the merge-base, so it may import nothing this
 * ticket added. These tests need FILES_EDGE_CASES, which the ticket added to the fixture.
 *
 * Why they are pure: the repair turn and the park are generic over the refusal string. The
 * engine-level tests in draft-graph.test.ts prove both for a format error (the repair turn carries
 * `graph.dot:13: …`; refused twice parks quoting `review.md:3`) and for a rule over the parsed
 * spec (name taken, an approval step). What is left to prove per sentence is that `checkWrites`
 * says it — core/graph-draft-dot.test.ts holds the same sentences at the reader.
 */
import { describe, expect, test } from "bun:test";
import { checkWrites } from "./outputs";
import { CATALOG, FILES_EDGE_CASES, cleanDraft, materialiseFake } from "../../core/fixtures/graph-draft";

describe("the outputs dispatch refuses a files draft in the check's own words", () => {
  const reads = { "graphs.catalog": CATALOG, intent: "i" };

  for (const [name, c] of Object.entries(FILES_EDGE_CASES))
    test(`${name}: refused, and the refusal quotes it`, () => {
      const res = checkWrites({ "graph.draft": c.draft() }, reads, { materialise: materialiseFake });
      expect(typeof res).toBe("string");
      expect(res as string).toStartWith("the draft cannot be saved:");
      expect(res as string).toContain(`- ${c.says}`);
    });

  test("a GraphSpec in place of files is refused in one sentence", () => {
    expect(checkWrites({ "graph.draft": cleanDraft() }, reads, { materialise: materialiseFake })).toBe(
      `the draft cannot be saved:\n- ${FILES_EDGE_CASES["a GraphSpec instead of files"]!.says}`,
    );
  });
});
