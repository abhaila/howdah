/**
 * Where an overlay glyph sits over the drawing (HOW-114, FCD-7, FCD-12). Pure and import-free,
 * because BOTH sides use it: the canvas host bundle (feature/excalidraw-host.tsx), which may
 * import nothing from the app at run time that carries state, and the app's tests. A module
 * with no imports and no state cannot be a second copy of anything.
 *
 * The geometry is Excalidraw's own viewport transform — `(scene + scroll) × zoom` — measured by
 * S1 against `sceneCoordsToViewportCoords` to under 1 px.
 */

/** what the transform needs from Excalidraw's app state */
export interface ViewState {
  scrollX: number;
  scrollY: number;
  zoom: { value: number };
}

export interface Box {
  id: string;
  x?: number;
  y?: number;
  width?: number;
  height?: number;
  isDeleted?: boolean;
  /** an arrow's or line's points, relative to (x, y); Excalidraw keeps width/height as their extent */
  points?: unknown;
}

/**
 * The glyph's CENTRE relative to the box's top-right corner, in screen px: just outside it, so
 * the 24px target never covers Excalidraw's corner resize handle (S1).
 */
export const GLYPH_OFFSET = { x: 16, y: -16 };

/** the glyph centre for an element, in px from the canvas's top-left; null when it is not drawn */
export function glyphPoint(el: Box | undefined, view: ViewState): { x: number; y: number } | null {
  if (!el || el.isDeleted === true) return null;
  const x = (el.x ?? 0) + Math.max(0, el.width ?? 0);
  const y = el.y ?? 0;
  return { x: (x + view.scrollX) * view.zoom.value + GLYPH_OFFSET.x, y: (y + view.scrollY) * view.zoom.value + GLYPH_OFFSET.y };
}

/** FCD-12: overlay items in reading order, top-left to bottom-right, by their element's place */
export function readingOrder<T extends { elementId: string }>(items: readonly T[], elements: readonly Box[]): T[] {
  const at = (id: string) => elements.find((e) => e.id === id && e.isDeleted !== true);
  return [...items].sort((a, b) => {
    const ea = at(a.elementId), eb = at(b.elementId);
    // rows first (a 24px band, so boxes on one line read left to right), then columns
    const ra = Math.round((ea?.y ?? 0) / 24), rb = Math.round((eb?.y ?? 0) / 24);
    return ra - rb || (ea?.x ?? 0) - (eb?.x ?? 0);
  });
}

/**
 * HOW-115 (FCD-4): the outline around a box a proposed slice names — the element's screen
 * rectangle grown by `pad` px on every side, so the ring sits just outside the operator's ink.
 * null when the element is not drawn.
 */
export function outlineRect(el: Box | undefined, view: ViewState, pad = 6): { x: number; y: number; width: number; height: number } | null {
  if (!el || el.isDeleted === true) return null;
  const z = view.zoom.value;
  const b = elementBounds(el);
  return {
    x: (b.x + view.scrollX) * z - pad,
    y: (b.y + view.scrollY) * z - pad,
    width: b.width * z + 2 * pad,
    height: b.height * z + 2 * pad,
  };
}

/**
 * HOW-124: an element's scene rectangle. A shape is (x, y, width, height); an arrow's (x, y) is
 * its FIRST point, so one drawn leftward or upward extends to the left of or above it — its
 * rectangle is the extent of its `points`, or a ring around a gap arrow would sit beside it.
 */
export function elementBounds(el: Box): { x: number; y: number; width: number; height: number } {
  const x = el.x ?? 0, y = el.y ?? 0;
  const pts = Array.isArray(el.points)
    ? el.points.filter((p): p is [number, number] => Array.isArray(p) && Number.isFinite(p[0]) && Number.isFinite(p[1]))
    : [];
  if (pts.length === 0) return { x, y, width: Math.max(0, el.width ?? 0), height: Math.max(0, el.height ?? 0) };
  const xs = pts.map((p) => p[0]), ys = pts.map((p) => p[1]);
  const minX = Math.min(...xs), minY = Math.min(...ys);
  return { x: x + minX, y: y + minY, width: Math.max(...xs) - minX, height: Math.max(...ys) - minY };
}

// ---------------------------------------------------------------------------------------
// HOW-116 (FCD-9): the Where lens's marks — paths, edge lines, ghosts and their captions.
// Mirrors builder/routing.ts's caption rule (placed for the whole canvas at once, never on a box
// or on another caption) rather than importing it: the host bundle may import nothing that is not
// import-free, and routing.ts reads the graph spec.

export interface Point { x: number; y: number }
export interface Rect { x: number; y: number; width: number; height: number }

/** an arrow as Excalidraw stores it: an origin and points relative to it */
export interface PathLike extends Box {
  points?: ReadonlyArray<readonly [number, number] | readonly number[]>;
}

const toScreen = (x: number, y: number, view: ViewState): Point => ({ x: (x + view.scrollX) * view.zoom.value, y: (y + view.scrollY) * view.zoom.value });

/** a scene rectangle on screen (a ghost box, R7) */
export function sceneRect(r: Rect, view: ViewState): Rect {
  const p = toScreen(r.x, r.y, view);
  return { x: p.x, y: p.y, width: r.width * view.zoom.value, height: r.height * view.zoom.value };
}

/** an arrow's path on screen, in order; null when it is not drawn or has fewer than two points */
export function pathPoints(el: PathLike | undefined, view: ViewState): Point[] | null {
  if (!el || el.isDeleted === true || !Array.isArray(el.points) || el.points.length < 2) return null;
  return el.points.map((p) => toScreen((el.x ?? 0) + Number(p[0] ?? 0), (el.y ?? 0) + Number(p[1] ?? 0), view));
}

/** the point halfway ALONG a polyline (a freehand arrow's caption anchors here, FCD-9) */
export function polylineMidpoint(pts: readonly Point[]): Point | null {
  if (pts.length === 0) return null;
  const seg = pts.slice(1).map((p, i) => Math.hypot(p.x - pts[i]!.x, p.y - pts[i]!.y));
  let half = seg.reduce((a, b) => a + b, 0) / 2;
  for (let i = 0; i < seg.length; i++) {
    const len = seg[i]!;
    if (half <= len && len > 0) {
      const a = pts[i]!, b = pts[i + 1]!, t = half / len;
      return { x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t };
    }
    half -= len;
  }
  return pts[pts.length - 1]!;
}

export const pathMidpoint = (el: PathLike | undefined, view: ViewState): Point | null => {
  const pts = pathPoints(el, view);
  return pts ? polylineMidpoint(pts) : null;
};

/** where the ray from a rect's centre towards `to` leaves the rect */
function exitPoint(r: Rect, to: Point): Point {
  const c = { x: r.x + r.width / 2, y: r.y + r.height / 2 };
  const dx = to.x - c.x, dy = to.y - c.y;
  if (dx === 0 && dy === 0) return c;
  const sx = dx === 0 ? Infinity : r.width / 2 / Math.abs(dx);
  const sy = dy === 0 ? Infinity : r.height / 2 / Math.abs(dy);
  const s = Math.min(sx, sy);
  return { x: c.x + dx * s, y: c.y + dy * s };
}

/** FCD-9 "built, not drawn": a straight line between two boxes' EDGES, on screen; null if either is not drawn */
export function edgeSegment(a: Box | undefined, b: Box | undefined, view: ViewState): [Point, Point] | null {
  const ra = outlineRect(a, view, 0), rb = outlineRect(b, view, 0);
  if (!ra || !rb) return null;
  const ca = { x: ra.x + ra.width / 2, y: ra.y + ra.height / 2 }, cb = { x: rb.x + rb.width / 2, y: rb.y + rb.height / 2 };
  return [exitPoint(ra, cb), exitPoint(rb, ca)];
}

const overlaps = (a: Rect, b: Rect, gap = 2) => a.x < b.x + b.width + gap && b.x < a.x + a.width + gap && a.y < b.y + b.height + gap && b.y < a.y + a.height + gap;

export interface CaptionRequest { id: string; anchor: Point; width: number; height: number }

/** does the segment a→b cross (or lie inside) rect r, grown by `gap`? Liang–Barsky clip. */
export function segmentHitsRect(a: Point, b: Point, r: Rect, gap = 2): boolean {
  const x0 = r.x - gap, x1 = r.x + r.width + gap, y0 = r.y - gap, y1 = r.y + r.height + gap;
  const dx = b.x - a.x, dy = b.y - a.y;
  let t0 = 0, t1 = 1;
  for (const [p, q] of [[-dx, a.x - x0], [dx, x1 - a.x], [-dy, a.y - y0], [dy, y1 - a.y]] as const) {
    if (p === 0) { if (q < 0) return false; continue; }
    const t = q / p;
    if (p < 0) { if (t > t1) return false; if (t > t0) t0 = t; }
    else { if (t < t0) return false; if (t < t1) t1 = t; }
  }
  return true;
}

const onLine = (c: Rect, lines: readonly (readonly Point[])[]) =>
  lines.some((l) => l.some((p, i) => i > 0 && segmentHitsRect(l[i - 1]!, p, c)));
const inside = (c: Rect, b: Rect | undefined) =>
  !b || (c.x >= b.x && c.y >= b.y && c.x + c.width <= b.x + b.width && c.y + c.height <= b.y + b.height);

/**
 * FCD-9: every caption placed at once. Each starts centred on its anchor and, if that would sit
 * on a box (an obstacle), on a wire (`lines` — a caption on its own arrow cannot be read), on a
 * caption already placed, or past the canvas's edge (`bounds`), tries the nearest free offset —
 * above, below, right, left, then the diagonals, further out each ring. When nothing is free the
 * rules give way in order — the wires first, then the edge — never a box or another caption
 * before those. Earlier requests win, so the caller orders by importance. Returns each
 * caption's TOP-LEFT. Pure.
 */
export function placeCaptions(requests: readonly CaptionRequest[], obstacles: readonly Rect[], lines: readonly (readonly Point[])[] = [], bounds?: Rect): Record<string, Point> {
  const placed: Rect[] = [];
  const out: Record<string, Point> = {};
  for (const r of requests) {
    const at = (dx: number, dy: number): Rect => ({ x: r.anchor.x - r.width / 2 + dx, y: r.anchor.y - r.height / 2 + dy, width: r.width, height: r.height });
    const candidates: Rect[] = [at(0, 0)];
    for (let ring = 1; ring <= 4; ring++) {
      const v = (r.height / 2 + 10) * ring, h = (r.width / 2 + 12) * ring;
      candidates.push(at(0, -v), at(0, v), at(h, 0), at(-h, 0), at(h, -v), at(-h, -v), at(h, v), at(-h, v));
    }
    const clear = (c: Rect) => !obstacles.some((o) => overlaps(c, o)) && !placed.some((p) => overlaps(c, p));
    const free = candidates.find((c) => clear(c) && inside(c, bounds) && !onLine(c, lines))
      ?? candidates.find((c) => clear(c) && inside(c, bounds))
      ?? candidates.find(clear)
      ?? candidates[0]!;
    placed.push(free);
    out[r.id] = { x: free.x, y: free.y };
  }
  return out;
}
