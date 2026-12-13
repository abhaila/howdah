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
