/**
 * The co-pilot's ghost sketch (HOW-131, B2; docs/designs/feature-copilot.md CP-8, FCD-7).
 *
 * NODE-FREE: the outputs check (core/copilot.ts copilotTurnProblem) and the browser read the same
 * shape. A turn rendered with a Show me answer MAY set `ghost` — a few boxes by label and arrows
 * whose ends are existing element ids or the ghost's own boxes. The agent gives NO coordinates:
 * where a ghost is drawn is the page's (web/app/feature/ghost.ts), and it is drawn as an overlay,
 * never a scene element, until the operator accepts it.
 *
 *   - `ghostProblem`     the outputs check, so a malformed sketch goes back through the
 *                        same-session repair turn rather than reaching the page
 *   - `asGhost`          the tolerant reader: null for anything that is not one
 *   - `ghostMissingEnds` the ends that are no longer in a scene — a sketch pointing at something
 *                        gone is not drawn, and the card says so
 */

export interface GhostBox {
  /** the ghost's own id: g1, g2… — never an element id of the scene */
  id: string;
  label: string;
}

export interface GhostArrow {
  /** an existing element id, or a ghost box id */
  from: string;
  to: string;
  label?: string;
}

export interface Ghost {
  boxes: GhostBox[];
  arrows: GhostArrow[];
}

export const GHOST_MAX_BOXES = 6;
export const GHOST_MAX_ARROWS = 8;
export const GHOST_LABEL_MAX = 60;
const GHOST_ID = /^g[0-9]+$/;
const GHOST_KEYS = new Set(["boxes", "arrows"]);

const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);

/** a ghost as the page reads it back, or null. Malformed rows are dropped, never thrown on. */
export function asGhost(v: unknown): Ghost | null {
  if (!isObj(v)) return null;
  const boxes: GhostBox[] = [];
  for (const b of Array.isArray(v.boxes) ? v.boxes : []) {
    if (isObj(b) && typeof b.id === "string" && typeof b.label === "string" && b.label.trim() && !boxes.some((x) => x.id === b.id)) boxes.push({ id: b.id, label: b.label.trim() });
  }
  const arrows: GhostArrow[] = [];
  for (const a of Array.isArray(v.arrows) ? v.arrows : []) {
    if (isObj(a) && typeof a.from === "string" && typeof a.to === "string" && a.from !== a.to) {
      arrows.push({ from: a.from, to: a.to, ...(typeof a.label === "string" && a.label.trim() ? { label: a.label.trim() } : {}) });
    }
  }
  return boxes.length + arrows.length > 0 ? { boxes, arrows } : null;
}

/**
 * Every reason a turn's `ghost` may not be accepted, at `at` ("copilot.turn.ghost"). [] when it
 * may, or when no ghost was given. `answer` is the answer the turn was rendered with
 * (`copilot.answer`) and `elementIds` the scene's (`feature.scene.element_ids`); either missing
 * fails closed, like a level without its evidence.
 */
export function ghostProblem(value: unknown, ctx: { answer: unknown; elementIds: unknown }, at: string): string[] {
  if (value === undefined || value === null) return [];
  const kind = isObj(ctx.answer) ? ctx.answer.kind : null;
  if (kind !== "show-me") return [`${at}: leave it out — a sketch is given only when the operator's last reply was Show me`];
  if (!isObj(value)) return [`${at} must be an object {boxes, arrows}`];
  if (!Array.isArray(ctx.elementIds)) return [`${at} cannot be checked: this turn did not read the drawing's element ids`];
  const known = new Set(ctx.elementIds.filter((x): x is string => typeof x === "string"));
  const out: string[] = [];
  const extra = Object.keys(value).filter((k) => !GHOST_KEYS.has(k));
  if (extra.length) out.push(`${at} has keys the contract does not take: ${extra.join(", ")}`);
  const boxes = value.boxes ?? [];
  const arrows = value.arrows ?? [];
  if (!Array.isArray(boxes)) out.push(`${at}.boxes must be a list of {id, label}`);
  if (!Array.isArray(arrows)) out.push(`${at}.arrows must be a list of {from, to, label?}`);
  if (!Array.isArray(boxes) || !Array.isArray(arrows)) return out;
  if (boxes.length + arrows.length === 0) out.push(`${at} must sketch at least one box or arrow, or be left out`);
  if (boxes.length > GHOST_MAX_BOXES) out.push(`${at}.boxes: at most ${GHOST_MAX_BOXES} boxes — sketch the fewest that make the point`);
  if (arrows.length > GHOST_MAX_ARROWS) out.push(`${at}.arrows: at most ${GHOST_MAX_ARROWS} arrows — sketch the fewest that make the point`);
  const label = (v: unknown, where: string, required: boolean) => {
    if (v === undefined && !required) return;
    if (typeof v !== "string" || !v.trim()) out.push(`${where} must be text`);
    else if (v.trim().length > GHOST_LABEL_MAX) out.push(`${where} must be at most ${GHOST_LABEL_MAX} characters`);
  };
  const own = new Set<string>();
  boxes.forEach((b, i) => {
    const where = `${at}.boxes[${i}]`;
    if (!isObj(b)) { out.push(`${where} must be {id, label}`); return; }
    if (typeof b.id !== "string" || !GHOST_ID.test(b.id)) out.push(`${where}.id must be your own id: g1, g2, …`);
    else if (known.has(b.id)) out.push(`${where}.id ${JSON.stringify(b.id)} is already an element of the drawing — use your own id`);
    else if (own.has(b.id)) out.push(`${where}.id ${JSON.stringify(b.id)} is used twice`);
    else own.add(b.id);
    label(b.label, `${where}.label`, true);
  });
  arrows.forEach((a, i) => {
    const where = `${at}.arrows[${i}]`;
    if (!isObj(a)) { out.push(`${where} must be {from, to, label?}`); return; }
    for (const end of ["from", "to"] as const) {
      const id = a[end];
      if (typeof id !== "string" || (!own.has(id) && !known.has(id))) out.push(`${where}.${end} must be an element id shown in [brackets] in feature.scene, or one of your own boxes' ids`);
    }
    if (typeof a.from === "string" && a.from === a.to) out.push(`${where} starts and ends on the same thing`);
    label(a.label, `${where}.label`, false);
  });
  return out;
}

/** the existing-element ends of a ghost that are not in `liveIds` — non-empty means: do not draw it */
export function ghostMissingEnds(ghost: Ghost, liveIds: Iterable<string>): string[] {
  const live = new Set(liveIds);
  const own = new Set(ghost.boxes.map((b) => b.id));
  const missing: string[] = [];
  for (const a of ghost.arrows) for (const id of [a.from, a.to]) if (!own.has(id) && !live.has(id) && !missing.includes(id)) missing.push(id);
  return missing;
}
