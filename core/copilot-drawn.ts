/**
 * "I drew it" (HOW-131, B2; docs/designs/feature-copilot.md CP-7, R6b): the DRAWN part of an
 * answer, as words.
 *
 * NODE-FREE and pure. When the operator answers a co-pilot question by drawing, the server
 * (web/copilot.ts pressCopilot) compares the scene the question was asked about with the scene
 * saved now and writes this description into `answer.drawn`. The browser never writes it — a
 * drawn part the client sent is dropped — so what the next turn reads as "what they drew" is
 * derived from the two stored scenes and nothing else.
 *
 * A DRAWING IS NEVER EVIDENCE. The description travels in the drawn part only; a level's quote
 * is taken from the typed part alone (core/copilot-levels.ts), so drawing closes picture gaps
 * and can never raise a level.
 *
 * What counts as a change is what the picture MEANS: a shape, an arrow, a label or a note that
 * appeared, went, or says something else. A move, a resize or a restyle is not a change, and a
 * shape's own text is never listed apart from its shape.
 */
import { arrowEnds, boundText, type FeatureState, type Scene, type SceneElement } from "./feature";

/** at most this many clauses; the rest are counted, never dropped silently */
export const DRAWN_MAX_CLAUSES = 20;
const LABEL_MAX = 80;

const clip = (s: string) => (s.length > LABEL_MAX ? `${s.slice(0, LABEL_MAX - 1)}…` : s);
const quote = (s: string) => `'${clip(s)}'`;
const fold = (v: unknown) => (typeof v === "string" ? v.replace(/\s+/g, " ").trim() : "");

const SHAPES = new Set(["rectangle", "ellipse", "diamond"]);

interface Side {
  scene: Scene | null;
  byId: Map<string, SceneElement>;
}

function sideOf(scene: Scene | null): Side {
  const live = (scene?.elements ?? []).filter((e) => e.isDeleted !== true);
  return { scene, byId: new Map(live.map((e) => [e.id, e])) };
}

/**
 * What changed in the drawing between `before` (the scene a question was asked about) and `after`
 * (the scene now), in one sentence of clauses joined by "; ". "" when nothing meaningful changed.
 * Bound boxes go by their bound name; anything else by its own text.
 */
export function describeSceneChange(before: Scene | null, after: Scene | null, state: Pick<FeatureState, "boxes">): string {
  const a = sideOf(before);
  const b = sideOf(after);
  const bound = new Map(state.boxes.map((x) => [x.element_id, x.name]));
  const label = (side: Side, id: string) => boundText(side.scene, id);
  /** a shape's name on one side: bound name, else its own text, else what kind of shape it is */
  const nameOf = (side: Side, id: string | null): string => {
    if (id === null) return "nothing";
    const el = side.byId.get(id);
    if (!el) return "nothing";
    const n = bound.get(id) ?? label(side, id);
    return n ? clip(n) : `an unnamed ${el.type}`;
  };
  const arrow = (side: Side, el: SceneElement) => {
    const { start, end } = arrowEnds(el);
    const says = label(side, el.id);
    return `${nameOf(side, start)} → ${nameOf(side, end)}${says ? ` labelled ${quote(says)}` : ""}`;
  };
  /** free text: a text element that sits in no live container */
  const isFree = (side: Side, el: SceneElement) =>
    el.type === "text" && fold(el.text) !== "" && (typeof el.containerId !== "string" || !side.byId.has(el.containerId));

  const out: string[] = [];
  for (const [id, el] of b.byId) {
    const was = a.byId.get(id);
    if (SHAPES.has(el.type)) {
      if (!was) out.push(`added box ${nameOf(b, id)}`);
      else if (label(a, id) !== label(b, id) && !bound.has(id)) out.push(`renamed box ${nameOf(a, id)} to ${nameOf(b, id)}`);
    } else if (el.type === "arrow") {
      if (!was) { out.push(`added arrow ${arrow(b, el)}`); continue; }
      const from = arrowEnds(was);
      const to = arrowEnds(el);
      if (from.start !== to.start || from.end !== to.end) {
        out.push(`moved an arrow from ${nameOf(a, from.start)} → ${nameOf(a, from.end)} to ${nameOf(b, to.start)} → ${nameOf(b, to.end)}`);
      } else if (label(a, id) !== label(b, id)) {
        const says = label(b, id);
        out.push(says ? `labelled the arrow ${nameOf(b, to.start)} → ${nameOf(b, to.end)} ${quote(says)}` : `removed the label from the arrow ${nameOf(b, to.start)} → ${nameOf(b, to.end)}`);
      }
    } else if (isFree(b, el)) {
      if (!was || !isFree(a, was)) out.push(`added the note ${quote(fold(el.text))}`);
      else if (fold(was.text) !== fold(el.text)) out.push(`changed the note ${quote(fold(was.text))} to ${quote(fold(el.text))}`);
    } else if (!was && (el.type === "image" || el.type === "freedraw" || el.type === "line")) {
      out.push(`added a ${el.type === "freedraw" ? "freehand sketch" : el.type}`);
    }
  }
  for (const [id, el] of a.byId) {
    if (b.byId.has(id)) continue;
    if (SHAPES.has(el.type)) out.push(`removed box ${nameOf(a, id)}`);
    else if (el.type === "arrow") out.push(`removed arrow ${arrow(a, el)}`);
    else if (isFree(a, el)) out.push(`removed the note ${quote(fold(el.text))}`);
    else if (el.type === "image" || el.type === "freedraw" || el.type === "line") out.push(`removed a ${el.type === "freedraw" ? "freehand sketch" : el.type}`);
  }
  if (out.length <= DRAWN_MAX_CLAUSES) return out.join("; ");
  const more = out.length - DRAWN_MAX_CLAUSES;
  return `${out.slice(0, DRAWN_MAX_CLAUSES).join("; ")}; and ${more} more change${more === 1 ? "" : "s"}`;
}
