/**
 * HOW-131 (CP-8): where a sketch goes. The agent gives no coordinates, so the layout is the
 * page's — deterministic, clear of the drawing, and the same for the overlay and for Accept.
 */
import { describe, expect, test } from "bun:test";
import { ghostCount, ghostInsert, ghostLayout, ghostMarks, GHOST_BOX } from "./ghost";

const els = [
  { id: "a", type: "rectangle", x: 0, y: 0, width: 200, height: 100 },
  { id: "b", type: "rectangle", x: 290, y: 0, width: 200, height: 100 },
  { id: "t", type: "text", x: 40, y: 40, width: 80, height: 20, containerId: "a" },
  { id: "arrow", type: "arrow", x: 200, y: 50, width: 90, height: 0, points: [[0, 0], [90, 0]] },
];
const hits = (r: { x: number; y: number; width: number; height: number }, o: { x: number; y: number; width: number; height: number }) =>
  r.x < o.x + o.width && o.x < r.x + r.width && r.y < o.y + o.height && o.y < r.y + r.height;

describe("ghostLayout (CP-8)", () => {
  test("a sketched box goes to the right of what it is connected to, or straight below it when that place is taken", () => {
    const l = ghostLayout({ boxes: [{ id: "g1", label: "Retry queue" }], arrows: [{ from: "a", to: "g1" }] }, els);
    const r = l.boxes[0]!.rect;
    expect([r.width, r.height]).toEqual([GHOST_BOX.width, GHOST_BOX.height]);
    expect([r.x, r.y]).toEqual([10, 220]); // "b" stands to the right of "a", so: below "a", centred on it
    for (const e of els.filter((e) => e.type === "rectangle")) expect(hits(r, e as never)).toBe(false);
    // the arrow runs edge to edge: it starts on a's outline and ends on the sketch's
    const [from, to] = l.arrows[0]!.line;
    expect(from.x >= 0 && from.x <= 200 && from.y >= 0 && from.y <= 100).toBe(true);
    expect(to.x >= r.x && to.x <= r.x + r.width && to.y >= r.y && to.y <= r.y + r.height).toBe(true);
  });

  test("a box connected to nothing goes right of the whole drawing; two sketched boxes never overlap; it is deterministic", () => {
    const ghost = { boxes: [{ id: "g1", label: "One" }, { id: "g2", label: "Two" }], arrows: [{ from: "g1", to: "g2", label: "then" }] };
    const l = ghostLayout(ghost, els);
    expect(l.boxes[0]!.rect.x).toBe(690);
    expect(hits(l.boxes[0]!.rect, l.boxes[1]!.rect)).toBe(false);
    expect(ghostLayout(ghost, els)).toEqual(l);
    expect(ghostLayout({ boxes: [{ id: "g1", label: "Alone" }], arrows: [] }, []).boxes[0]!.rect).toEqual({ x: 0, y: 0, ...GHOST_BOX });
  });

  test("an arrow between two existing shapes needs no box; one whose end is nowhere is left out", () => {
    const l = ghostLayout({ boxes: [], arrows: [{ from: "b", to: "a", label: "confirms" }, { from: "a", to: "gone" }] }, els);
    expect(l.boxes).toEqual([]);
    expect(l.arrows.map((a) => [a.from, a.to, a.label])).toEqual([["b", "a", "confirms"]]);
  });

  test("one layout feeds the overlay and Accept; a deleted element is not an obstacle or an end", () => {
    const l = ghostLayout({ boxes: [{ id: "g1", label: "Retry queue" }], arrows: [{ from: "a", to: "g1", label: "after three failures" }] }, [...els.slice(0, 1), { ...els[1]!, isDeleted: true }]);
    expect([l.boxes[0]!.rect.x, l.boxes[0]!.rect.y]).toEqual([400, 10]); // beside "a", centred on it: nothing is in the way now
    const marks = ghostMarks(l, (id) => (id === "a" ? "Billing" : id));
    expect(marks.map((m) => [m.kind, m.text])).toEqual([["sketch-box", "Retry queue"], ["sketch-line", "after three failures"]]);
    expect(marks[0]!.rect).toEqual(l.boxes[0]!.rect);
    expect(marks[1]!.label).toBe("Sketched by the co-pilot, not in your drawing: an arrow from Billing to Retry queue, labelled after three failures");
    const insert = ghostInsert(l);
    expect(insert.boxes).toEqual([{ key: "g1", rect: l.boxes[0]!.rect, label: "Retry queue" }]);
    expect(insert.arrows).toEqual([{ from: "a", to: "g1", line: l.arrows[0]!.line, label: "after three failures" }]);
  });

  test("ghostCount says what was sketched", () => {
    expect(ghostCount({ boxes: [{ id: "g1", label: "x" }], arrows: [] })).toBe("1 box");
    expect(ghostCount({ boxes: [{ id: "g1", label: "x" }, { id: "g2", label: "y" }], arrows: [{ from: "g1", to: "g2" }] })).toBe("2 boxes, 1 arrow");
    expect(ghostCount({ boxes: [], arrows: [{ from: "a", to: "b" }, { from: "b", to: "a" }] })).toBe("2 arrows");
  });
});
