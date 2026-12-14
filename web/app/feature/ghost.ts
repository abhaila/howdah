/**
 * Where the co-pilot's sketch goes (HOW-131, B2; docs/designs/feature-copilot.md CP-8, FCD-7).
 *
 * The agent gives a ghost no coordinates (core/copilot-ghost.ts), so the page lays it out — pure,
 * and deterministic for a given drawing, so the overlay the operator looked at is exactly what
 * Accept inserts:
 *
 *   - a sketched box goes to the RIGHT of the thing it is connected to (an element of the
 *     drawing, or a sketched box placed before it) when that place is free, else straight BELOW
 *     it; a box connected to nothing goes to the right of the whole drawing;
 *   - it never sits on an element of the drawing or on another sketched box: it steps downward
 *     until it is clear;
 *   - an arrow runs edge to edge between its two ends, and the gaps are wide enough that an
 *     arrow's label does not cover the arrow once it is a real one.
 *
 * One layout feeds both readers: `ghostMarks` (the overlay — never scene elements, so the scene
 * hash cannot move) and `ghostInsert` (what Accept hands to the canvas, CanvasApi.insert).
 */
import type { Ghost } from "../../../core/copilot-ghost";
import type { Mark, SketchInsert } from "./excalidraw-host";
import { edgeSegment, elementBounds, type Box, type Point, type Rect } from "./overlay-place";

export const GHOST_BOX = { width: 180, height: 80 };
const GAP_X = 200;
const GAP_Y = 120;
const SCENE = { scrollX: 0, scrollY: 0, zoom: { value: 1 } };

export interface GhostLayout {
  boxes: Array<{ id: string; label: string; rect: Rect }>;
  arrows: Array<{ from: string; to: string; label?: string; line: [Point, Point] }>;
}

type SceneEl = Box & { type?: string; containerId?: unknown };

const overlaps = (a: Rect, b: Rect, gap = 12) => a.x < b.x + b.width + gap && b.x < a.x + a.width + gap && a.y < b.y + b.height + gap && b.y < a.y + a.height + gap;

/**
 * The sketch in scene coordinates. An arrow whose end is neither in the drawing nor in the sketch
 * is left out — the caller decides beforehand whether the sketch may be drawn at all
 * (core/copilot-ghost.ts ghostMissingEnds).
 */
export function ghostLayout(ghost: Ghost, elements: readonly SceneEl[]): GhostLayout {
  const live = elements.filter((e) => e.isDeleted !== true);
  const byId = new Map(live.map((e) => [e.id, e]));
  // what a sketched box must not sit on: every shape, picture and loose note (not arrows, not a shape's own text)
  const solid = live.filter((e) => e.type !== "arrow" && e.type !== "line" && !(e.type === "text" && typeof e.containerId === "string" && byId.has(e.containerId))).map(elementBounds);
  const placed = new Map<string, Rect>();
  const rectOf = (id: string): Rect | null => placed.get(id) ?? (byId.has(id) ? elementBounds(byId.get(id)!) : null);
  const all = live.map(elementBounds);
  const right = all.length ? Math.max(...all.map((r) => r.x + r.width)) : 0;
  const top = all.length ? Math.min(...all.map((r) => r.y)) : 0;

  for (const box of ghost.boxes) {
    // the first thing already placed that an arrow ties this box to
    let anchor: Rect | null = null;
    for (const a of ghost.arrows) {
      const other = a.from === box.id ? a.to : a.to === box.id ? a.from : null;
      if (other !== null && other !== box.id && (anchor = rectOf(other))) break;
    }
    const taken = (r: Rect) => [...solid, ...placed.values()].some((o) => overlaps(r, o));
    let rect: Rect = anchor
      ? { x: anchor.x + anchor.width + GAP_X, y: anchor.y + anchor.height / 2 - GHOST_BOX.height / 2, ...GHOST_BOX }
      : { x: right + (all.length ? GAP_X : 0), y: top, ...GHOST_BOX };
    // beside it is taken: straight below it, then further down until clear
    if (anchor && taken(rect)) rect = { x: anchor.x + anchor.width / 2 - GHOST_BOX.width / 2, y: anchor.y + anchor.height + GAP_Y, ...GHOST_BOX };
    for (let tries = 0; tries < 60 && taken(rect); tries++) rect.y += GHOST_BOX.height + GAP_Y;
    placed.set(box.id, rect);
  }

  const arrows: GhostLayout["arrows"] = [];
  for (const a of ghost.arrows) {
    const from = rectOf(a.from), to = rectOf(a.to);
    if (!from || !to) continue;
    const seg = edgeSegment({ id: a.from, ...from }, { id: a.to, ...to }, SCENE);
    if (seg) arrows.push({ from: a.from, to: a.to, ...(a.label ? { label: a.label } : {}), line: seg });
  }
  return { boxes: ghost.boxes.map((b) => ({ id: b.id, label: b.label, rect: placed.get(b.id)! })), arrows };
}

/** the sketch as overlay marks: dashed lavender, each named for a screen reader (CP-8) */
export function ghostMarks(layout: GhostLayout, nameOf: (id: string) => string): Mark[] {
  const label = new Map(layout.boxes.map((b) => [b.id, b.label]));
  const name = (id: string) => label.get(id) ?? nameOf(id);
  return [
    ...layout.boxes.map((b): Mark => ({ id: `ghost-box-${b.id}`, kind: "sketch-box", rect: b.rect, text: b.label, label: `Sketched by the co-pilot, not in your drawing: a box, ${b.label}` })),
    ...layout.arrows.map((a, i): Mark => ({
      id: `ghost-arrow-${i}`, kind: "sketch-line", line: a.line, ...(a.label ? { text: a.label } : {}),
      label: `Sketched by the co-pilot, not in your drawing: an arrow from ${name(a.from)} to ${name(a.to)}${a.label ? `, labelled ${a.label}` : ""}`,
    })),
  ];
}

/** the sketch as Accept inserts it (excalidraw-host.tsx CanvasApi.insert) */
export function ghostInsert(layout: GhostLayout): SketchInsert {
  return {
    boxes: layout.boxes.map((b) => ({ key: b.id, rect: b.rect, label: b.label })),
    arrows: layout.arrows.map((a) => ({ from: a.from, to: a.to, line: a.line, ...(a.label ? { label: a.label } : {}) })),
  };
}

/** "1 box, 2 arrows" */
export function ghostCount(ghost: Ghost): string {
  const n = (count: number, one: string) => `${count} ${one}${count === 1 ? "" : (one === "box" ? "es" : "s")}`;
  return [ghost.boxes.length ? n(ghost.boxes.length, "box") : "", ghost.arrows.length ? n(ghost.arrows.length, "arrow") : ""].filter(Boolean).join(", ");
}
