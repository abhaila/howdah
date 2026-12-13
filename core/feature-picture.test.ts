/**
 * HOW-124: the co-pilot's Picture checks (docs/designs/feature-copilot.md CP-3), a positive and a
 * negative case per kind, plus the 2026-12-13 vision-trial drawing (unnamed rectangles stacked
 * behind a named box). The S3 drawings are pinned in feature-picture-s3.test.ts.
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { gapCounts, PICTURE_KINDS, pictureGaps, QUESTION_KINDS, type BoxRef, type PictureKind, type Scene, type SceneElement } from "./feature";

const rect = (id: string, x = 0, y = 0, extra: Partial<SceneElement> = {}): SceneElement => ({ id, type: "rectangle", x, y, width: 100, height: 60, ...extra });
const text = (id: string, t: string, x: number, y: number, containerId: string | null = null, extra: Partial<SceneElement> = {}): SceneElement => ({ id, type: "text", text: t, x, y, width: 40, height: 20, containerId, ...extra });
const arrow = (id: string, from: string | null, to: string | null, extra: Partial<SceneElement> = {}): SceneElement => ({
  id, type: "arrow", x: 0, y: 0, width: 10, height: 10, startBinding: from ? { elementId: from } : null, endBinding: to ? { elementId: to } : null, ...extra,
});
const bx = (slug: string, element_id: string, name = slug): BoxRef => ({ slug, name, element_id });
const of = (kind: PictureKind, state: { boxes: BoxRef[]; links: string[] }, elements: SceneElement[]) =>
  pictureGaps(state, { elements }).filter((g) => g.kind === kind);

/** two bound boxes, a bound labelled link: a drawing with no gaps */
const clean = () => ({
  state: { boxes: [bx("api", "e-api", "API"), bx("queue", "e-queue", "Queue")], links: ["a-1"] },
  elements: [rect("e-api", 0, 0), text("t-api", "API", 30, 20, "e-api"), rect("e-queue", 300, 0), text("t-queue", "Queue", 330, 20, "e-queue"), arrow("a-1", "e-api", "e-queue"), text("t-a1", "jobs", 200, 20, "a-1")],
});

describe("pictureGaps", () => {
  test("a clean drawing has no gaps, and a null scene has none", () => {
    const c = clean();
    expect(pictureGaps(c.state, { elements: c.elements })).toEqual([]);
    expect(pictureGaps(c.state, null)).toEqual([]);
  });

  test("arrow-loose-end: an end on nothing, or on a deleted element", () => {
    const c = clean();
    const gaps = of("arrow-loose-end", c.state, [...c.elements, arrow("a-2", "e-api", null), arrow("a-3", "e-api", "gone"), rect("gone", 600, 0, { isDeleted: true }), arrow("a-4", null, null)]);
    expect(gaps.map((g) => g.element_ids)).toEqual([["a-2", "e-api"], ["a-3", "e-api"], ["a-4"]]);
    expect(gaps[0]!.message).toContain('"API"');
    expect(of("arrow-loose-end", c.state, c.elements)).toEqual([]);
  });

  test("arrow-not-linked: drawn between boxes but not bound; a bound link is not", () => {
    const c = clean();
    const gaps = of("arrow-not-linked", c.state, [...c.elements, arrow("a-2", "e-queue", "e-api")]);
    expect(gaps.map((g) => g.element_ids)).toEqual([["a-2", "e-queue", "e-api"]]);
    expect(gaps[0]!.message).toBe('The arrow "Queue" → "API" is drawn but not linked. Bind it as a link if it should count.');
  });

  test("arrow-no-label: only text BOUND to the arrow is its label, not text beside it", () => {
    const c = clean();
    const els = c.elements.filter((e) => e.id !== "t-a1");
    expect(of("arrow-no-label", c.state, els).map((g) => g.element_ids)).toEqual([["a-1", "e-api", "e-queue"]]);
    expect(of("arrow-no-label", c.state, [...els, text("t-beside", "jobs", 200, 40)]).map((g) => g.element_ids[0])).toEqual(["a-1"]);
    expect(of("arrow-no-label", c.state, c.elements)).toEqual([]);
    expect(of("arrow-no-label", c.state, [...els, text("t-empty", "  ", 200, 20, "a-1")])).toHaveLength(1);
  });

  test("box-unconnected: a bound box no arrow touches; an unbound arrow connects it", () => {
    const c = clean();
    const state = { ...c.state, boxes: [...c.state.boxes, bx("slack", "e-slack", "Slack")] };
    const els = [...c.elements, rect("e-slack", 600, 0)];
    const gaps = of("box-unconnected", state, els);
    expect(gaps.map((g) => g.element_ids)).toEqual([["e-slack"]]);
    expect(gaps[0]!.message).toContain('"Slack"');
    expect(of("box-unconnected", state, [...els, arrow("a-9", "e-queue", "e-slack")])).toEqual([]);
    // a bound box that is not in the drawing is approvalProblems' business, not this check's
    expect(of("box-unconnected", state, c.elements)).toEqual([]);
  });

  test("arrow-self-loop: both ends on the same box", () => {
    const c = clean();
    const gaps = pictureGaps(c.state, { elements: [...c.elements, arrow("loop", "e-api", "e-api")] });
    expect(gaps.filter((g) => g.kind === "arrow-self-loop").map((g) => g.element_ids)).toEqual([["loop", "e-api"]]);
    expect(gaps.filter((g) => g.kind === "arrow-not-linked").map((g) => g.element_ids[0])).toEqual(["loop"]);
    expect(of("arrow-self-loop", c.state, c.elements)).toEqual([]);
  });

  test("text-floating: text in no box and on no arrow; inside a box, bound, or an arrow label is not", () => {
    const c = clean();
    const els = [...c.elements, text("t-free", "Query", 200, 300), text("t-inside", "note", 20, 10), text("t-orphan", "was in a deleted box", 900, 900, "deleted-box")];
    const gaps = of("text-floating", c.state, els);
    expect(gaps.map((g) => g.element_ids)).toEqual([["t-free"], ["t-orphan"]]);
    expect(gaps[0]!.message).toBe('"Query" sits outside any box. Is it an arrow\'s label, or a note?');
    expect(of("text-floating", c.state, [...c.elements, text("t-blank", "  ", 900, 900)])).toEqual([]);
  });

  test("box-unlabelled: a shape with no name; zero-size, bound, or named by text is not", () => {
    const c = clean();
    const els = [...c.elements, rect("blank", 600, 0), rect("zero", 600, 200, { width: 0, height: 0 }), rect("named", 800, 0), text("t-named", "Cache", 820, 20), { ...rect("ell", 600, 400), type: "ellipse" }];
    const gaps = of("box-unlabelled", c.state, els);
    expect(gaps.map((g) => g.element_ids)).toEqual([["blank"], ["ell"]]);
    expect(gaps[1]!.message).toBe("This ellipse has no name. Write what it is inside it, or remove it.");
    // a bound box without bound text still has its bound name
    expect(of("box-unlabelled", c.state, c.elements.filter((e) => e.id !== "t-api"))).toEqual([]);
  });

  test("the vision-trial pattern: unnamed rectangles stacked behind a named box are unlabelled", () => {
    // anonymised geometry from the 2026-12-13 trial: two rectangles drawn first, each ~17px up and
    // left of the next, then the bound Runs box on top; Runs' bound text sits inside all three
    const state = { boxes: [bx("runs", "e-runs", "Runs"), bx("dash", "e-dash", "Dashboard")], links: [] as string[] };
    const elements: SceneElement[] = [
      rect("back", 466, 183, { width: 180, height: 90 }),
      rect("middle", 483, 200, { width: 180, height: 90 }),
      rect("e-runs", 500, 217, { width: 180, height: 90 }),
      text("t-runs", "Runs", 570, 252, "e-runs"),
      rect("e-dash", 900, 217, { width: 180, height: 90 }),
      text("t-dash", "Dashboard", 950, 252, "e-dash"),
      arrow("a-back", "back", "e-dash"),
      rect("dot", 300, 300, { width: 0, height: 0 }),
    ];
    const gaps = pictureGaps(state, { elements });
    expect(gaps.filter((g) => g.kind === "box-unlabelled").map((g) => g.element_ids[0])).toEqual(["back", "middle"]);
    expect(gaps.filter((g) => g.kind === "arrow-not-linked").map((g) => g.element_ids)).toEqual([["a-back", "back", "e-dash"]]);
    expect(gaps.filter((g) => g.kind === "arrow-not-linked")[0]!.message).toContain('an unnamed shape → "Dashboard"');
    expect(gaps.some((g) => g.element_ids[0] === "dot")).toBe(false);
    expect(gaps.filter((g) => g.element_ids[0] === "e-runs").map((g) => g.kind)).toEqual(["box-unconnected"]);
  });

  test("gaps come in the panel's kind order, and gapCounts counts every kind", () => {
    const c = clean();
    const gaps = pictureGaps(c.state, { elements: [...c.elements, text("t-free", "Query", 200, 300), arrow("a-2", null, null)] });
    const order = PICTURE_KINDS.map((k) => k.kind);
    expect(gaps.map((g) => order.indexOf(g.kind))).toEqual([...gaps.map((g) => order.indexOf(g.kind))].sort((a, b) => a - b));
    const counts = gapCounts(gaps);
    expect(Object.keys(counts)).toEqual(order);
    expect(counts["arrow-loose-end"]).toBe(1);
    expect(counts["arrow-no-label"]).toBe(1);
    expect(counts["text-floating"]).toBe(1);
    expect(counts["box-unlabelled"]).toBe(0);
    expect(QUESTION_KINDS).toHaveLength(4);
  });

  test("the checks are node-free, like the rest of core/feature.ts", () => {
    const src = readFileSync(join(import.meta.dir, "feature.ts"), "utf8");
    expect(src).not.toMatch(/from\s+["']node:|from\s+["']bun|require\(/);
  });

  test("a scene with only deleted elements has no gaps", () => {
    const s: Scene = { elements: [rect("x", 0, 0, { isDeleted: true }), arrow("y", null, null, { isDeleted: true }), text("z", "hi", 0, 0, null, { isDeleted: true })] };
    expect(pictureGaps({ boxes: [], links: [] }, s)).toEqual([]);
  });
});
