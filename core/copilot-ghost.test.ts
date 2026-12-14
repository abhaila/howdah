/**
 * HOW-131 (CP-8): a turn's ghost sketch — when one may be given, its shape, and when it can no
 * longer be drawn.
 */
import { describe, expect, test } from "bun:test";
import { asGhost, ghostMissingEnds, ghostProblem, GHOST_MAX_ARROWS, GHOST_MAX_BOXES } from "./copilot-ghost";

const showMe = { kind: "show-me", typed: "", drawn: "" };
const ctx = { answer: showMe, elementIds: ["e-billing", "e-slack"] };
const good = { boxes: [{ id: "g1", label: "Retry queue" }], arrows: [{ from: "e-billing", to: "g1", label: "after three failures" }] };
const check = (g: unknown, c: { answer: unknown; elementIds: unknown } = ctx) => ghostProblem(g, c, "copilot.turn.ghost").join("\n");

describe("ghostProblem (CP-8)", () => {
  test("no ghost is always fine; a well-formed one passes after Show me", () => {
    expect(check(undefined, { answer: null, elementIds: undefined })).toBe("");
    expect(check(null)).toBe("");
    expect(check(good)).toBe("");
    expect(check({ arrows: [{ from: "e-billing", to: "e-slack" }] })).toBe("");
  });

  test("only after Show me: refused after an answer, a skip, a look-again, or no answer at all", () => {
    for (const answer of [{ kind: "answer", typed: "show me", drawn: "" }, { kind: "skip", typed: "", drawn: "" }, { kind: "look-again", typed: "", drawn: "" }, null, undefined]) {
      expect(check(good, { ...ctx, answer })).toContain("only when the operator's last reply was Show me");
    }
  });

  test("fails closed when the turn did not read the drawing's ids", () => {
    expect(check(good, { answer: showMe, elementIds: undefined })).toContain("cannot be checked");
  });

  test("shape: an object of boxes and arrows, not empty, not too big, no other keys", () => {
    expect(check("a box")).toContain("must be an object");
    expect(check({ boxes: [], arrows: [] })).toContain("at least one box or arrow");
    expect(check({ ...good, x: 10 })).toContain("keys the contract does not take: x");
    expect(check({ boxes: "g1" })).toContain("boxes must be a list");
    expect(check({ boxes: Array.from({ length: GHOST_MAX_BOXES + 1 }, (_, i) => ({ id: `g${i + 1}`, label: "x" })) })).toContain(`at most ${GHOST_MAX_BOXES} boxes`);
    expect(check({ arrows: Array.from({ length: GHOST_MAX_ARROWS + 1 }, () => ({ from: "e-billing", to: "e-slack" })) })).toContain(`at most ${GHOST_MAX_ARROWS} arrows`);
  });

  test("a box has its own id and a short label", () => {
    expect(check({ boxes: [{ id: "retry", label: "Retry" }] })).toContain("must be your own id");
    expect(check({ boxes: [{ id: "g1", label: "a" }, { id: "g1", label: "b" }] })).toContain("used twice");
    expect(check({ boxes: [{ id: "g1", label: "a" }] }, { answer: showMe, elementIds: ["g1"] })).toContain("already an element of the drawing");
    expect(check({ boxes: [{ id: "g1", label: " " }] })).toContain("label must be text");
    expect(check({ boxes: [{ id: "g1", label: "x".repeat(61) }] })).toContain("at most 60 characters");
  });

  test("an arrow's ends are in the drawing or the sketch, and are two different things", () => {
    expect(check({ arrows: [{ from: "e-billing", to: "e-gone" }] })).toContain("arrows[0].to must be an element id");
    expect(check({ boxes: [{ id: "g1", label: "a" }], arrows: [{ from: "g1", to: "g1" }] })).toContain("starts and ends on the same thing");
    expect(check({ arrows: [{ from: "e-billing", to: "e-slack", label: 3 }] })).toContain("label must be text");
  });
});

describe("asGhost and ghostMissingEnds", () => {
  test("reads a ghost back tolerantly; nothing drawable is null", () => {
    expect(asGhost(good)).toEqual(good);
    expect(asGhost({ boxes: [{ id: "g1", label: " Retry " }, { id: 3 }, "x"], arrows: [{ from: "a" }, { from: "g1", to: "g1" }] })).toEqual({ boxes: [{ id: "g1", label: "Retry" }], arrows: [] });
    expect(asGhost({ boxes: [] })).toBeNull();
    expect(asGhost("ghost")).toBeNull();
  });

  test("an end that left the drawing is missing; the sketch's own boxes never are", () => {
    const g = asGhost(good)!;
    expect(ghostMissingEnds(g, ["e-billing", "e-slack"])).toEqual([]);
    expect(ghostMissingEnds(g, ["e-slack"])).toEqual(["e-billing"]);
  });
});
