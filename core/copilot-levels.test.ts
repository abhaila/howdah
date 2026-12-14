/**
 * HOW-130: understanding levels, earned only from the operator's typed words (CP-4's three rules,
 * R6b), and the rows and summary the panel and Approve draw from them.
 */
import { describe, expect, test } from "bun:test";
import { asLevels, levelsProblem, levelsSummary, quotes, understandingRows, type LevelRecord } from "./copilot-levels";

const typed = "Billing retries the charge three times,\n then  emails the customer";
const answer = (over: Record<string, unknown> = {}) => ({ kind: "answer", typed, drawn: "added an arrow from Billing to Email", ...over });
const ctx = (over: Partial<{ answer: unknown; boundSlugs: unknown; current: unknown }> = {}) => ({
  answer: answer(), boundSlugs: ["billing", "email", "slack"], current: {}, ...over,
});
const rec = (level: number, quote = "x"): LevelRecord => ({ level, quote, generation: 1, visit: 1 });

describe("levelsProblem: CP-4's three rules", () => {
  test("a level on a bound box, quoted from the typed part, one step from its current level, passes", () => {
    expect(levelsProblem([], ctx())).toEqual([]);
    expect(levelsProblem([{ slug: "billing", level: 1, quote: "retries the charge three times" }], ctx())).toEqual([]);
    // whitespace runs collapse, both sides trimmed
    expect(levelsProblem([{ slug: "billing", level: 1, quote: "  three times, then emails " }], ctx())).toEqual([]);
    expect(levelsProblem([{ slug: "billing", level: 3, quote: "emails the customer" }], ctx({ current: { billing: rec(2) } }))).toEqual([]);
    expect(levelsProblem([{ slug: "billing", level: 2, quote: "emails the customer" }], ctx({ current: { billing: rec(3) } }))).toEqual([]);
    // re-stating the same level is not a move
    expect(levelsProblem([{ slug: "billing", level: 3, quote: "emails the customer" }], ctx({ current: { billing: rec(3) } }))).toEqual([]);
  });

  test("QUOTE: a forged quote is refused", () => {
    expect(levelsProblem([{ slug: "billing", level: 1, quote: "Billing refunds instantly" }], ctx()).join("\n")).toContain("is not in the operator's typed answer");
  });

  test("QUOTE: case matters — it is the operator's words, not a paraphrase", () => {
    expect(levelsProblem([{ slug: "billing", level: 1, quote: "billing retries" }], ctx())).toHaveLength(1);
  });

  test("QUOTE: a quote from the drawn part is refused by name (R6b, CP-7)", () => {
    expect(levelsProblem([{ slug: "billing", level: 1, quote: "an arrow from Billing to Email" }], ctx()).join("\n")).toContain("drawn part of the answer, which is never evidence");
  });

  test("QUOTE: nothing may be rated on a skip, a look-again, a drawn-only answer or no answer", () => {
    const entry = [{ slug: "billing", level: 1, quote: "retries" }];
    expect(levelsProblem(entry, ctx({ answer: answer({ kind: "skip", typed: "retries" }) })).join("")).toContain("was a skip");
    expect(levelsProblem(entry, ctx({ answer: answer({ kind: "look-again" }) })).join("")).toContain("was a look-again");
    expect(levelsProblem(entry, ctx({ answer: answer({ typed: "  " }) })).join("")).toContain("typed nothing");
    expect(levelsProblem(entry, ctx({ answer: null })).join("")).toContain("no answer to quote");
    // and [] stays fine on all of them
    expect(levelsProblem([], ctx({ answer: null }))).toEqual([]);
  });

  test("SLUG: an unbound slug is refused", () => {
    expect(levelsProblem([{ slug: "ledger", level: 1, quote: "retries" }], ctx()).join("")).toContain('"ledger" is not a box bound in this feature');
  });

  test("STEP: a level moves at most one step per turn, up or down", () => {
    expect(levelsProblem([{ slug: "billing", level: 2, quote: "retries" }], ctx()).join("")).toContain("from 0 to 2");
    expect(levelsProblem([{ slug: "billing", level: 1, quote: "retries" }], ctx({ current: { billing: rec(3) } })).join("")).toContain("from 3 to 1 — a level moves at most one step per turn, so give 2");
    expect(levelsProblem([{ slug: "billing", level: 5, quote: "retries" }], ctx({ current: { billing: rec(3) } }))).toHaveLength(1);
  });

  test("shape: a whole level 1-5, one entry per box, no extra keys, a non-empty quote", () => {
    const one = (e: unknown) => levelsProblem([e], ctx()).join("\n");
    expect(one({ slug: "billing", level: 0, quote: "retries" })).toContain("whole number from 1 to 5");
    expect(one({ slug: "billing", level: 6, quote: "retries" })).toContain("whole number from 1 to 5");
    expect(one({ slug: "billing", level: 1.5, quote: "retries" })).toContain("whole number from 1 to 5");
    expect(one({ slug: "billing", level: 1, quote: " " })).toContain("must be the operator's own words");
    expect(one({ slug: "billing", level: 1, quote: "retries", box: "billing" })).toContain("keys the contract does not take: box");
    expect(one("billing")).toContain("must be an object");
    expect(levelsProblem([{ slug: "billing", level: 1, quote: "retries" }, { slug: "billing", level: 1, quote: "emails" }], ctx()).join("")).toContain('rates "billing" twice');
    expect(levelsProblem({}, ctx()).join("")).toContain("must be a list");
  });
});

describe("reading levels back", () => {
  test("asLevels keeps well-formed entries and drops the rest", () => {
    expect(asLevels([{ slug: " billing ", level: 2, quote: " retries " }, { slug: "x", level: 9, quote: "q" }, 3, null])).toEqual([{ slug: "billing", level: 2, quote: "retries" }]);
    expect(asLevels(undefined)).toEqual([]);
  });

  test("quotes matches modulo whitespace, never an empty quote", () => {
    expect(quotes("a  b\nc", "b c")).toBe(true);
    expect(quotes("abc", "  ")).toBe(false);
  });
});

describe("understandingRows and levelsSummary (the panel, Approve)", () => {
  const boxes = [
    { slug: "billing", name: "Billing", element_id: "e-1", state: "in-drawing" as const },
    { slug: "email", name: "Email", element_id: "e-2", state: "in-drawing" as const },
    { slug: "gone", name: "Gone", element_id: "e-3", state: "missing" as const },
  ];
  test("one row per bound box in the drawing; a level whose box is not drawn is hidden", () => {
    const rows = understandingRows(boxes, { billing: rec(2, "retries"), gone: rec(4), ledger: rec(1) });
    expect(rows).toEqual([
      { slug: "billing", name: "Billing", element_id: "e-1", level: 2, quote: "retries" },
      { slug: "email", name: "Email", element_id: "e-2", level: 0, quote: null },
    ]);
  });
  test("the summary counts explained boxes and names the lowest; nothing to say when nothing is rated", () => {
    expect(levelsSummary(understandingRows(boxes, {}))).toBeNull();
    expect(levelsSummary(understandingRows(boxes, { billing: rec(2) }))).toEqual({ headline: "Explained in your own words: 1 of 2 boxes", lowest: ["Email 0/5", "Billing 2/5"] });
  });
});
