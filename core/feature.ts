/**
 * The Feature fold (HOW-114, T4; docs/designs/feature-canvas.md FC-1, FC-3, FC-4, FC-6).
 *
 * NODE-FREE, like core/graph-spec.ts: no `node:*`, no Bun. The browser imports this file to draw
 * the Plan panel's verdict on every edit, and the server (web/feature.ts) runs the SAME
 * functions inside the log lock before it appends anything — so "Approve revision 2" being
 * enabled and the route accepting it cannot disagree. Hashing uses Web Crypto, which Bun and the
 * browser both have; the server's hash is the authority.
 *
 * What is decided here, and the ledger row that decided it:
 *
 *   - `foldFeature`      the log is the only storage; everything else is derived (FC-1).
 *   - `resolvePicture`   a binding is the log's, not the drawing's (R4): a bound element the
 *                        scene no longer holds is MISSING, and a shape whose id nobody bound —
 *                        a duplicate included, since Excalidraw gives a copy a fresh id — is
 *                        decoration. A link's endpoints are read from the arrow's own
 *                        start/end bindings (R17), never stored.
 *   - `approvalProblems` Approve refuses a broken picture, naming each problem (R17).
 *   - `pictureGaps`      the co-pilot's Picture checks (HOW-124, feature-copilot.md CP-3): gaps a
 *                        drawing has that CODE can find — an arrow ending nowhere, drawn but not
 *                        linked, saying nothing, or looping back; a bound box with nothing
 *                        connected; text in no box; a shape with no name. Information, never a
 *                        refusal: Approve's confirm lists them and approves anyway.
 *   - `unapprovedChanges` only bound boxes and links can be "unapproved"; decoration, decisions
 *                        and flows change freely (FC-4).
 *   - `whereFold`        FC-6's drift rules as pure functions over named data, with R7 ("box
 *                        removed after build") and R8 ("link unproven"). HOW-116 draws them,
 *                        with S3's additions: the untagged share per change, the two lanes
 *                        read from `none_kind`, "reached as a neighbour" / "not touched", and a
 *                        neighbour-only link as unproven. `whereSummary`, `driftCount`,
 *                        `filesOf` and `weakestTier` are its read-outs.
 *   - `featureRunTag`    THE contract for which runs belong to a feature. HOW-115's
 *                        `runs:launch` must write exactly this shape (see the function).
 *   - `featureInput`     its one writer (HOW-122): the `feature` input New run sends. A pair
 *                        with `featureRunTag`, so the mark and its reader cannot drift.
 *   - `rollupStatus`     FCD-10's "most urgent first", shared by the Build overlay and the
 *                        Features list.
 */
import type { BoxRef, CopilotTurnRef, FeatureEvent, GhostDecision, LinkRef, LoggedFeatureEvent } from "../log/feature-events";

export type { BoxRef, CopilotTurnRef, GhostDecision, LinkRef } from "../log/feature-events";

// ---------------------------------------------------------------------------------------
// ids and slugs

/**
 * A feature id becomes a directory name (finding 2-3), so every route and the CLI refuse one
 * that does not match this. Generated ids always do (`newFeatureId`).
 */
export const FEATURE_ID = /^[a-z0-9][a-z0-9-]{0,63}$/;

/** a path-safe, lower-case slug of free text: the `graphs/slice-plan.ts` rule */
export function slugify(text: string, max = 40): string {
  const s = text.toLowerCase().normalize("NFKD").replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
  return s.slice(0, max).replace(/-+$/g, "");
}

/** a new feature id: the name's slug plus a short random suffix, always matching FEATURE_ID */
export function newFeatureId(name: string, random: () => number = Math.random): string {
  const suffix = Array.from({ length: 6 }, () => "abcdefghijklmnopqrstuvwxyz0123456789"[Math.floor(random() * 36)]).join("");
  const base = slugify(name, 48) || "feature";
  return `${base}-${suffix}`;
}

/** the slug a newly bound box gets: its name's slug, made unique against those already taken */
export function boxSlugFor(name: string, taken: Iterable<string>): string {
  const used = new Set(taken);
  const base = slugify(name) || "box";
  if (!used.has(base)) return base;
  for (let n = 2; ; n++) if (!used.has(`${base}-${n}`)) return `${base}-${n}`;
}

// ---------------------------------------------------------------------------------------
// the fold

export interface Decision {
  id: string;
  text: string;
  tradeoff: string;
  boxes: string[];
  /** HOW-131 (CP-9): the co-pilot exchange it was pinned from — lineage only */
  copilot?: CopilotTurnRef;
}

/** HOW-131 (CP-8): what the operator did with one co-pilot turn's sketch */
export interface GhostRecord extends CopilotTurnRef {
  decision: GhostDecision;
}

export interface Flow {
  id: string;
  name: string;
  links: string[];
  steps: string[];
  /** HOW-117: the URL path the flow starts from (its QA case's `path`); absent = "/" */
  path?: string;
}

export interface Revision {
  revision: number;
  scene_hash: string;
  boxes: BoxRef[];
  links: LinkRef[];
  at: string;
}

export interface PlanLaunch {
  revision: number;
  run_id: string;
  /** a `plan-launched` names this run: the spawn happened, or the run's own log was seen */
  launched: boolean;
}

export interface FeatureState {
  name: string;
  goal: string;
  /** a non-empty set, fixed at creation, in the order given (R16) */
  workspaces: string[];
  created: string | null;
  /** the latest saved scene's hash, or null before the first save */
  latestScene: string | null;
  /** earlier scenes, newest first — what "Open the previous drawing" offers (finding 2-2) */
  previousScenes: string[];
  /** bound boxes, in binding order */
  boxes: BoxRef[];
  /** bound arrows' element ids, in binding order */
  links: string[];
  decisions: Decision[];
  /** HOW-131: every decided ghost sketch; the first decision for a turn stands */
  ghosts: GhostRecord[];
  flows: Flow[];
  /** every approval, oldest first; the LAST is what everything later judges against (FC-4) */
  revisions: Revision[];
  /**
   * HOW-115 (R6): the ONE claim to launch this feature's plan, and whether its launch is proven
   * (`plan-launched`). Null until the first claim; a later claim is never accepted.
   */
  launch: PlanLaunch | null;
  closed: boolean;
  /** the last event's time */
  updated: string | null;
}

export function emptyFeature(): FeatureState {
  return {
    name: "", goal: "", workspaces: [], created: null, latestScene: null, previousScenes: [],
    boxes: [], links: [], decisions: [], ghosts: [], flows: [], revisions: [], launch: null, closed: false, updated: null,
  };
}

/** Fold the feature log. Pure; unknown event types are ignored so an older reader degrades. */
export function foldFeature(events: readonly (FeatureEvent & Partial<Pick<LoggedFeatureEvent, "ts">>)[]): FeatureState {
  const s = emptyFeature();
  for (const e of events) {
    if (e.ts) s.updated = e.ts;
    switch (e.type) {
      case "feature-created":
        s.name = e.name; s.goal = e.goal; s.workspaces = [...e.workspaces]; s.created = e.ts ?? null;
        break;
      case "scene-saved":
        if (s.latestScene !== null && s.latestScene !== e.scene_hash) s.previousScenes = [s.latestScene, ...s.previousScenes.filter((h) => h !== e.scene_hash)];
        s.latestScene = e.scene_hash;
        break;
      case "box-bound": {
        const at = s.boxes.findIndex((b) => b.slug === e.slug);
        // a second box-bound for a slug is the RE-ATTACH (R4): same slug and name, new element
        if (at >= 0) s.boxes[at] = { ...s.boxes[at]!, element_id: e.element_id };
        else s.boxes.push({ slug: e.slug, name: e.name, element_id: e.element_id });
        break;
      }
      case "box-renamed":
        s.boxes = s.boxes.map((b) => (b.slug === e.slug ? { ...b, name: e.name } : b));
        break;
      case "box-unbound":
        s.boxes = s.boxes.filter((b) => b.slug !== e.slug);
        break;
      case "link-bound":
        if (!s.links.includes(e.element_id)) s.links.push(e.element_id);
        break;
      case "link-unbound":
        s.links = s.links.filter((l) => l !== e.element_id);
        break;
      case "decision-pinned":
        s.decisions = [...s.decisions.filter((d) => d.id !== e.id), { id: e.id, text: e.text, tradeoff: e.tradeoff, boxes: [...e.boxes], ...(e.copilot ? { copilot: { generation: e.copilot.generation, visit: e.copilot.visit } } : {}) }];
        break;
      case "ghost-decided":
        if (!s.ghosts.some((g) => g.generation === e.generation && g.visit === e.visit)) s.ghosts.push({ generation: e.generation, visit: e.visit, decision: e.decision });
        break;
      case "decision-edited":
        s.decisions = s.decisions.map((d) => d.id !== e.id ? d : {
          ...d,
          ...(e.text !== undefined ? { text: e.text } : {}),
          ...(e.tradeoff !== undefined ? { tradeoff: e.tradeoff } : {}),
          ...(e.boxes !== undefined ? { boxes: [...e.boxes] } : {}),
        });
        break;
      case "decision-removed":
        s.decisions = s.decisions.filter((d) => d.id !== e.id);
        break;
      case "flow-saved": {
        const flow: Flow = { id: e.id, name: e.name, links: [...e.links], steps: [...e.steps], ...(e.path ? { path: e.path } : {}) };
        const at = s.flows.findIndex((f) => f.id === e.id);
        if (at >= 0) s.flows[at] = flow; else s.flows.push(flow);
        break;
      }
      case "flow-removed":
        s.flows = s.flows.filter((f) => f.id !== e.id);
        break;
      case "feature-approved":
        s.revisions.push({ revision: e.revision, scene_hash: e.scene_hash, boxes: e.boxes.map((b) => ({ ...b })), links: e.links.map((l) => ({ ...l })), at: e.ts ?? "" });
        break;
      case "plan-launch-claimed":
        // the first claim stands; web/feature.ts never appends a second, and a hand-edited one is ignored
        if (s.launch === null) s.launch = { revision: e.revision, run_id: e.run_id, launched: false };
        break;
      case "plan-launched":
        if (s.launch?.run_id === e.run_id) s.launch.launched = true;
        break;
      case "feature-closed":
        s.closed = true;
        break;
      case "feature-reopened":
        s.closed = false;
        break;
    }
  }
  return s;
}

export const latestRevision = (s: FeatureState): Revision | null => s.revisions[s.revisions.length - 1] ?? null;

// ---------------------------------------------------------------------------------------
// the scene, as far as the fold needs it

/**
 * The few Excalidraw element fields read here. Everything else on an element is carried through
 * untouched (`canonicalScene` keeps it), but nothing downstream may depend on it — and nothing
 * here reads `customData` (R4).
 */
export interface SceneElement {
  id: string;
  type: string;
  isDeleted?: boolean;
  x?: number;
  y?: number;
  width?: number;
  height?: number;
  fileId?: string | null;
  startBinding?: { elementId: string } | null;
  endBinding?: { elementId: string } | null;
  [k: string]: unknown;
}

export interface Scene {
  elements: readonly SceneElement[];
}

/** the shapes that can be bound as a box: closed outlines, not lines, text or freehand (FC-3) */
export const BOXABLE = new Set(["rectangle", "ellipse", "diamond"]);

const live = (scene: Scene | null, id: string): SceneElement | undefined =>
  scene?.elements.find((el) => el.id === id && el.isDeleted !== true);

export type BoxState = "in-drawing" | "missing";
export type LinkState = "ok" | "missing-arrow" | "loose-end" | "unbound-end";

export interface PictureBox extends BoxRef {
  state: BoxState;
}

export interface PictureLink {
  element_id: string;
  state: LinkState;
  /** the bound box at each end, when the drawing attaches the arrow to one */
  from: string | null;
  to: string | null;
}

export interface Picture {
  boxes: PictureBox[];
  links: PictureLink[];
  /** element id → bound slug, for the boxes that are in the drawing */
  slugOf: Record<string, string>;
}

/**
 * The element ids an arrow's two ends are attached to, read from its own start/end bindings
 * (R17) — THE one place an arrow end is resolved; `resolvePicture` and `pictureGaps` both read it.
 */
export function arrowEnds(el: Pick<SceneElement, "startBinding" | "endBinding">): { start: string | null; end: string | null } {
  return { start: el.startBinding?.elementId ?? null, end: el.endBinding?.elementId ?? null };
}

/** the text Excalidraw bound inside a container (a shape's name, an arrow's label), whitespace folded */
export function boundText(scene: Scene | null, id: string): string {
  const t = scene?.elements.find((e) => e.type === "text" && e.containerId === id && e.isDeleted !== true);
  return typeof t?.text === "string" ? t.text.replace(/\s+/g, " ").trim() : "";
}

/** Bindings against a scene (R4, R17). Pure over the scene's elements; a null scene has nothing. */
export function resolvePicture(state: Pick<FeatureState, "boxes" | "links">, scene: Scene | null): Picture {
  const slugOf: Record<string, string> = {};
  const boxes = state.boxes.map((b): PictureBox => {
    const el = live(scene, b.element_id);
    if (el) slugOf[el.id] = b.slug;
    return { ...b, state: el ? "in-drawing" : "missing" };
  });
  const links = state.links.map((id): PictureLink => {
    const el = live(scene, id);
    if (!el || el.type !== "arrow") return { element_id: id, state: "missing-arrow", from: null, to: null };
    const { start, end } = arrowEnds(el);
    const from = start !== null ? slugOf[start] ?? null : null;
    const to = end !== null ? slugOf[end] ?? null : null;
    if (start === null || end === null) return { element_id: id, state: "loose-end", from, to };
    if (from === null || to === null) return { element_id: id, state: "unbound-end", from, to };
    return { element_id: id, state: "ok", from, to };
  });
  return { boxes, links, slugOf };
}

export interface ApprovalProblem {
  kind: "box-missing" | "nothing-bound" | Exclude<LinkState, "ok">;
  slug?: string;
  element_id?: string;
  message: string;
}

/** a link named for the operator: "Billing → Queue", or as much of it as the drawing says */
export function linkLabel(state: Pick<FeatureState, "boxes">, link: Pick<PictureLink, "from" | "to">): string {
  const name = (slug: string | null) => (slug === null ? "?" : state.boxes.find((b) => b.slug === slug)?.name ?? slug);
  return `${name(link.from)} → ${name(link.to)}`;
}

/** Every reason Approve must refuse, worded for the operator and naming the box or link (R17). */
export function approvalProblems(state: FeatureState, scene: Scene | null, picture: Picture = resolvePicture(state, scene)): ApprovalProblem[] {
  const out: ApprovalProblem[] = [];
  for (const b of picture.boxes) {
    if (b.state === "missing") out.push({ kind: "box-missing", slug: b.slug, message: `"${b.name}" is bound but not in the drawing. Re-attach it to a shape, or unbind it.` });
  }
  for (const l of picture.links) {
    const label = linkLabel(state, l);
    if (l.state === "missing-arrow") {
      // the drawing no longer says what it joined; the last approval may
      const was = latestRevision(state)?.links.find((x) => x.element_id === l.element_id);
      const message = was
        ? `The link ${linkLabel(state, was)} is bound but its arrow is not in the drawing. Unbind it.`
        : "A bound link's arrow is not in the drawing. Unbind it.";
      out.push({ kind: l.state, element_id: l.element_id, message });
    }
    else if (l.state === "loose-end") out.push({ kind: l.state, element_id: l.element_id, message: `The link ${label} has an end attached to nothing. Attach both ends to bound boxes, or unbind it.` });
    else if (l.state === "unbound-end") out.push({ kind: l.state, element_id: l.element_id, message: `The link ${label} ends on a shape that is not bound. Bind that shape as a box, or unbind the link.` });
  }
  if (out.length === 0 && picture.boxes.length === 0) out.push({ kind: "nothing-bound", message: "Nothing is bound yet. Bind at least one shape as a box before approving." });
  return out;
}

/** the boxes and links a revision would freeze: what `feature-approved` snapshots */
export function snapshotOf(picture: Picture): { boxes: BoxRef[]; links: LinkRef[] } {
  return {
    boxes: picture.boxes.filter((b) => b.state === "in-drawing").map(({ slug, name, element_id }) => ({ slug, name, element_id })),
    links: picture.links.filter((l) => l.state === "ok").map((l) => ({ element_id: l.element_id, from: l.from!, to: l.to! })),
  };
}

// ---------------------------------------------------------------------------------------
// the Picture checks (HOW-124; docs/designs/feature-copilot.md CP-3)
//
// Structural gaps are found by code, on every scene change, in the browser. Each gap is about
// one element (`element_ids[0]`) and names the elements it relates to after it, so the panel can
// ring them through the overlay (FCD-7) — never by touching the scene. Arrow ends are read with
// `arrowEnds`, the resolver `resolvePicture` uses; a bound box is "in the drawing" exactly when
// `resolvePicture` says so. Containment is the element's axis-aligned box: `angle` is ignored,
// so text inside a rotated shape is judged against the shape's unrotated rectangle.

export type PictureKind =
  | "arrow-loose-end" | "arrow-not-linked" | "arrow-no-label" | "box-unconnected"
  | "arrow-self-loop" | "text-floating" | "box-unlabelled";

export interface PictureGap {
  kind: PictureKind;
  /** the element the gap is about first, then the elements it relates to (an arrow's ends) */
  element_ids: string[];
  message: string;
}

/** the structural kinds, in the panel's order, worded for the operator */
export const PICTURE_KINDS: readonly { kind: PictureKind; label: string }[] = [
  { kind: "arrow-loose-end", label: "Arrows that end nowhere" },
  { kind: "arrow-not-linked", label: "Arrows drawn but not linked" },
  { kind: "arrow-no-label", label: "Arrows that don't say what travels" },
  { kind: "box-unconnected", label: "Boxes with nothing connected" },
  { kind: "arrow-self-loop", label: "Arrows back to their own box" },
  { kind: "text-floating", label: "Text outside any box" },
  { kind: "box-unlabelled", label: "Shapes with no name" },
];

/**
 * CP-3's semantic kinds. The AI asks these as questions (B1b); code never judges them, so the
 * panel shows each as asked or not asked, never as a failure.
 */
export const QUESTION_KINDS: readonly { kind: string; label: string }[] = [
  { kind: "part-not-action", label: "Does each box name a part, not an action?" },
  { kind: "goal-matches", label: "Does the goal match the picture?" },
  { kind: "failure-owner", label: "Does each failure have someone who finds out?" },
  { kind: "how-we-know", label: "How will we know it works?" },
];

export function gapCounts(gaps: readonly PictureGap[]): Record<PictureKind, number> {
  const out = Object.fromEntries(PICTURE_KINDS.map((k) => [k.kind, 0])) as Record<PictureKind, number>;
  for (const g of gaps) out[g.kind] += 1;
  return out;
}

const centreOf = (el: SceneElement) => ({ x: (el.x ?? 0) + (el.width ?? 0) / 2, y: (el.y ?? 0) + (el.height ?? 0) / 2 });
const contains = (el: SceneElement, p: { x: number; y: number }) => {
  const x0 = Math.min(el.x ?? 0, (el.x ?? 0) + (el.width ?? 0)), x1 = Math.max(el.x ?? 0, (el.x ?? 0) + (el.width ?? 0));
  const y0 = Math.min(el.y ?? 0, (el.y ?? 0) + (el.height ?? 0)), y1 = Math.max(el.y ?? 0, (el.y ?? 0) + (el.height ?? 0));
  return p.x >= x0 && p.x <= x1 && p.y >= y0 && p.y <= y1;
};
const quoted = (text: string) => `"${text.length > 40 ? `${text.slice(0, 39)}…` : text}"`;

/** Every structural gap in the drawing (CP-3). Pure; a null scene has none. */
export function pictureGaps(state: Pick<FeatureState, "boxes" | "links">, scene: Scene | null, picture: Picture = resolvePicture(state, scene)): PictureGap[] {
  if (!scene) return [];
  const els = scene.elements.filter((e) => e.isDeleted !== true);
  const byId = new Map(els.map((e) => [e.id, e]));
  const boundName = new Map(state.boxes.map((b) => [b.element_id, b.name]));
  const inDrawing = new Set(picture.boxes.filter((b) => b.state === "in-drawing").map((b) => b.element_id));
  const nameOf = (id: string) => {
    const n = boundName.get(id) ?? boundText(scene, id);
    return n ? quoted(n) : "an unnamed shape";
  };
  const arrows = els.filter((e) => e.type === "arrow");
  const shapes = els.filter((e) => BOXABLE.has(e.type));
  const texts = els.filter((e) => e.type === "text" && typeof e.text === "string" && e.text.trim() !== "");
  const free = texts.filter((t) => typeof t.containerId !== "string" || !byId.has(t.containerId));
  const out: Record<PictureKind, PictureGap[]> = Object.fromEntries(PICTURE_KINDS.map((k) => [k.kind, []])) as unknown as Record<PictureKind, PictureGap[]>;

  const connected = new Set<string>();
  for (const a of arrows) {
    const { start, end } = arrowEnds(a);
    const s = start !== null && byId.has(start) ? start : null;
    const e = end !== null && byId.has(end) ? end : null;
    if (s) connected.add(s);
    if (e) connected.add(e);
    const ends = [s, e].filter((x): x is string => x !== null);
    const label = boundText(scene, a.id);
    const what = s && e ? `${nameOf(s)} → ${nameOf(e)}` : s ? `from ${nameOf(s)}` : e ? `to ${nameOf(e)}` : "attached to nothing";
    if (s === null || e === null) {
      const message = s === null && e === null ? "An arrow is attached to nothing at either end. Attach it to boxes, or remove it."
        : s === null ? `An arrow to ${nameOf(e!)} starts nowhere. Attach its other end to a box.`
        : `An arrow from ${nameOf(s)} ends nowhere. Attach its other end to a box.`;
      out["arrow-loose-end"].push({ kind: "arrow-loose-end", element_ids: [a.id, ...ends], message });
    } else if (!state.links.includes(a.id)) {
      out["arrow-not-linked"].push({ kind: "arrow-not-linked", element_ids: [a.id, s, e], message: `The arrow ${what} is drawn but not linked. Bind it as a link if it should count.` });
    }
    if (!label) out["arrow-no-label"].push({ kind: "arrow-no-label", element_ids: [a.id, ...ends], message: `The arrow ${what} doesn't say what travels along it. Give it a label.` });
    if (s !== null && s === e) out["arrow-self-loop"].push({ kind: "arrow-self-loop", element_ids: [a.id, s], message: `An arrow starts and ends on ${nameOf(s)}. What did you mean by it?` });
  }

  for (const b of state.boxes) {
    if (inDrawing.has(b.element_id) && !connected.has(b.element_id)) {
      out["box-unconnected"].push({ kind: "box-unconnected", element_ids: [b.element_id], message: `${quoted(b.name)} has nothing connected to it. Draw what it talks to.` });
    }
  }

  // free text names the TOPMOST shape it sits in; text bound to a container names only that one
  const named = new Set<string>();
  for (const t of free) {
    const c = centreOf(t);
    let top: SceneElement | undefined;
    for (const sh of shapes) if (contains(sh, c)) top = sh; // later in the scene is drawn on top
    if (top) named.add(top.id);
    else out["text-floating"].push({ kind: "text-floating", element_ids: [t.id], message: `${quoted(String(t.text).replace(/\s+/g, " ").trim())} sits outside any box. Is it an arrow's label, or a note?` });
  }
  for (const sh of shapes) {
    if ((sh.width ?? 0) <= 0 || (sh.height ?? 0) <= 0) continue;
    if (inDrawing.has(sh.id) || boundText(scene, sh.id) || named.has(sh.id)) continue;
    out["box-unlabelled"].push({ kind: "box-unlabelled", element_ids: [sh.id], message: `This ${sh.type} has no name. Write what it is inside it, or remove it.` });
  }

  return PICTURE_KINDS.flatMap((k) => out[k.kind]);
}

export interface UnapprovedChange {
  kind: "box-added" | "box-removed" | "box-renamed" | "box-reattached" | "link-added" | "link-removed" | "link-changed";
  message: string;
}

/**
 * What differs from the latest approved revision, in bound boxes and links only (FC-4).
 * Decoration, decisions and flows never count. Before the first approval there is nothing to
 * compare with, so nothing is "unapproved" — the feature is simply being drawn.
 */
export function unapprovedChanges(state: FeatureState, picture: Picture): UnapprovedChange[] {
  const rev = latestRevision(state);
  if (!rev) return [];
  const out: UnapprovedChange[] = [];
  // a bound box missing from the drawing is still bound: it is a problem, not a removal
  const bound = picture.boxes;
  for (const b of bound) {
    const was = rev.boxes.find((x) => x.slug === b.slug);
    if (!was) out.push({ kind: "box-added", message: `"${b.name}" was bound after revision ${rev.revision}.` });
    else {
      if (was.name !== b.name) out.push({ kind: "box-renamed", message: `"${was.name}" is now called "${b.name}".` });
      if (was.element_id !== b.element_id) out.push({ kind: "box-reattached", message: `"${b.name}" was re-attached to another shape.` });
    }
  }
  for (const was of rev.boxes) {
    if (!bound.some((b) => b.slug === was.slug)) out.push({ kind: "box-removed", message: `"${was.name}" was unbound after revision ${rev.revision}.` });
  }
  const label = (l: { from: string | null; to: string | null }) => linkLabel({ boxes: [...state.boxes, ...rev.boxes] }, l);
  for (const l of picture.links) {
    const was = rev.links.find((x) => x.element_id === l.element_id);
    if (!was) out.push({ kind: "link-added", message: `The link ${label(l)} was bound after revision ${rev.revision}.` });
    else if (l.state === "ok" && (was.from !== l.from || was.to !== l.to)) out.push({ kind: "link-changed", message: `The link ${label(was)} now joins ${label(l)}.` });
  }
  for (const was of rev.links) {
    if (!picture.links.some((l) => l.element_id === was.element_id)) out.push({ kind: "link-removed", message: `The link ${label(was)} was unbound after revision ${rev.revision}.` });
  }
  return out;
}

// ---------------------------------------------------------------------------------------
// the canonical scene and its hash

export interface FileRef {
  sha: string;
  mimeType: string;
}

/** JSON with every object's keys sorted, so two equal scenes are equal strings */
export function stableStringify(v: unknown): string {
  if (v === null || typeof v !== "object") return JSON.stringify(v) ?? "null";
  if (Array.isArray(v)) return `[${v.map((x) => (x === undefined ? "null" : stableStringify(x))).join(",")}]`;
  const o = v as Record<string, unknown>;
  return `{${Object.keys(o).sort().filter((k) => o[k] !== undefined).map((k) => `${JSON.stringify(k)}:${stableStringify(o[k])}`).join(",")}}`;
}

/**
 * The one serialisation of a drawing: what is hashed, what is stored (gzipped) and what a load
 * hands back. Elements keep their order (it is z-order); deleted ones are dropped; `files` maps
 * each image the live elements USE to its content hash. A `customData.howdah` key is stripped —
 * a binding never lives in the drawing (R4), so one arriving from a paste cannot smuggle one in.
 */
export function canonicalScene(elements: readonly SceneElement[], fileRefs: Readonly<Record<string, FileRef>>): string {
  const kept = elements.filter((e) => e.isDeleted !== true).map((e) => {
    const cd = e.customData as Record<string, unknown> | undefined;
    if (!cd || typeof cd !== "object" || !("howdah" in cd)) return e;
    const { howdah: _drop, ...rest } = cd;
    const { customData: _cd, ...el } = e;
    return Object.keys(rest).length > 0 ? { ...el, customData: rest } : el;
  });
  const used = new Set(kept.map((e) => e.fileId).filter((f): f is string => typeof f === "string"));
  const files: Record<string, FileRef> = {};
  for (const id of Object.keys(fileRefs).sort()) {
    const ref = fileRefs[id]!;
    if (used.has(id)) files[id] = { sha: ref.sha, mimeType: ref.mimeType };
  }
  return stableStringify({ elements: kept, files });
}

const hex = (buf: ArrayBuffer) => [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");

/** SHA-256 hex of bytes, through Web Crypto (Bun and the browser) */
export async function sha256Hex(data: Uint8Array | string): Promise<string> {
  const bytes = typeof data === "string" ? new TextEncoder().encode(data) : data;
  return hex(await crypto.subtle.digest("SHA-256", bytes as unknown as ArrayBuffer));
}

/** the scene hash: SHA-256 of the canonical scene */
export const sceneHash = (canonical: string): Promise<string> => sha256Hex(canonical);

/** the bytes of a `data:` URL, or null when it is not a base64 one */
export function dataUrlBytes(url: string): Uint8Array | null {
  const m = /^data:[^;,]*(?:;[^;,]*)*;base64,(.*)$/s.exec(url);
  if (!m) return null;
  try {
    const bin = atob(m[1]!);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------------------
// runs: which belong to a feature, and how urgent they are

/**
 * The statuses a run can show, mirroring web/derive.ts `RunStatus` (core/ cannot import web/;
 * web/feature.test.ts proves the two stay assignable).
 */
export type FeatureRunStatus = "queued" | "running" | "needs-input" | "waiting" | "failed-recoverable" | "failed-terminal" | "done" | "harness-dead";

/** FCD-10: waiting on you > failed > running > (waiting on something else) > queued > done */
const URGENCY: Record<FeatureRunStatus, number> = {
  "needs-input": 0, "failed-terminal": 1, "failed-recoverable": 1, "harness-dead": 1, running: 2, waiting: 3, queued: 4, done: 5,
};

export const isTerminal = (s: FeatureRunStatus): boolean => s === "done" || s === "failed-terminal";

/** The most urgent status among several, with how many there are (FCD-10). Null for none. */
export function rollupStatus(statuses: readonly FeatureRunStatus[]): { status: FeatureRunStatus; count: number } | null {
  if (statuses.length === 0) return null;
  const worst = [...statuses].sort((a, b) => URGENCY[a] - URGENCY[b])[0]!;
  return { status: worst, count: statuses.length };
}

/** sort runs most urgent first, stable otherwise */
export function byUrgency<T extends { status: FeatureRunStatus }>(runs: readonly T[]): T[] {
  return runs.map((r, i) => ({ r, i })).sort((a, b) => URGENCY[a.r.status] - URGENCY[b.r.status] || a.i - b.i).map((x) => x.r);
}

export interface FeatureRunTag {
  feature: string;
  /** this run's slice boxes: those marked `mine`, else every listed box; [] for none */
  boxes: string[];
}

/**
 * THE contract for which runs belong to a feature. It reads `run-started.feature`, else
 * `run-started.inputs.feature`. The value is a JSON string or an object of the shape
 *
 *     { "id": "<feature id>", "boxes": [{ "slug": "billing", "mine": true }, { "slug": "queue" }] }
 *
 * or a bare feature id. `boxes` may also be plain slugs. A slice's own boxes are those marked
 * `mine`; when none is marked, every listed box is the run's — unless some box carries an
 * explicit `mine: false`, which is how HOW-115's `runs:launch` says "this slice has no box of its
 * own" (it marks every box, through `featureInput`). Anything else is null, never a throw: an
 * unrelated run's inputs are not this file's business.
 */
export function featureRunTag(runStarted: { feature?: unknown; inputs?: Record<string, unknown> } | null | undefined): FeatureRunTag | null {
  if (!runStarted || typeof runStarted !== "object") return null;
  const raw = runStarted.feature ?? runStarted.inputs?.feature;
  let v: unknown = raw;
  if (typeof raw === "string") {
    const t = raw.trim();
    if (t === "") return null;
    if (t.startsWith("{")) {
      try { v = JSON.parse(t); } catch { return null; }
    } else return FEATURE_ID.test(t) ? { feature: t, boxes: [] } : null;
  }
  if (!v || typeof v !== "object" || Array.isArray(v)) return null;
  const o = v as { id?: unknown; boxes?: unknown };
  if (typeof o.id !== "string" || !FEATURE_ID.test(o.id)) return null;
  const listed: Array<{ slug: string; mine: boolean; marked: boolean }> = [];
  if (Array.isArray(o.boxes)) {
    for (const b of o.boxes) {
      if (typeof b === "string" && b) listed.push({ slug: b, mine: false, marked: false });
      else if (b && typeof b === "object" && typeof (b as { slug?: unknown }).slug === "string" && (b as { slug: string }).slug) {
        const m = (b as { mine?: unknown }).mine;
        listed.push({ slug: (b as { slug: string }).slug, mine: m === true, marked: typeof m === "boolean" });
      }
    }
  }
  const mine = listed.filter((b) => b.mine);
  // HOW-115: a child of a feature's plan marks EVERY box, mine or not — so a slice with no box of
  // its own (`mine: false` throughout) is on no box, rather than on all of them
  const marked = listed.some((b) => b.marked);
  return { feature: o.id, boxes: (mine.length > 0 || marked ? mine : listed).map((b) => b.slug) };
}

/**
 * The `feature` input that marks a run as part of a feature (HOW-122): the value New run sends
 * through POST /api/runs → core/launch-args.ts as `-i feature=…`, and the shape HOW-115's
 * `runs:launch` writes too. A CLI input is a string, so this is JSON text; `featureRunTag`
 * reads it back. Plain slugs, in the order given.
 */
export function featureInput(id: string, boxes: readonly (string | FeatureInputBox)[]): string {
  return JSON.stringify({
    id,
    boxes: boxes.map((b) => (typeof b === "string" ? b : {
      slug: b.slug,
      ...(b.name !== undefined ? { name: b.name } : {}),
      ...(b.mine !== undefined ? { mine: b.mine } : {}),
      ...(b.neighbour ? { neighbour: true } : {}),
    })),
  });
}

/**
 * HOW-115: a box in a `feature` input that says more than its slug — its name, and whether it
 * is this run's own (`mine`). `runs:launch` hands each child every approved box with ITS slice's
 * marked, through this same writer; HOW-122's New run keeps sending plain slugs.
 */
export interface FeatureInputBox {
  slug: string;
  name?: string;
  /** this run's own box; an explicit `false` on every other box lets a run own none */
  mine?: boolean;
  /** HOW-115: a box the slice touches across a boundary without changing it (S3's neighbours) */
  neighbour?: boolean;
}

// ---------------------------------------------------------------------------------------
// HOW-115 (FC-4): launching a feature's plan

/**
 * R18: plan-feature's first step, the command built-in that refuses a plan given a `feature`
 * without a launch claim naming its own run id (engine/executors/feature-claim.ts). Its contract
 * is data here because core/graph-spec.ts COMMAND_BUILTINS repeats it and core/ may import core/.
 */
export const FEATURE_CLAIM_BUILTIN = "feature:check-claim";
export const FEATURE_CLAIM_READS = ["feature"] as const;
export const FEATURE_CLAIM_PRODUCES = [] as const;

/** the plan run's id: deterministic, so a retry or a second Approve finds the same run (R6) */
export function planRunId(featureId: string, revision: number): string {
  return `feature--${featureId}--r${revision}`;
}

/**
 * The `feature` input plan-feature is launched with (FC-4): the feature, the APPROVED revision's
 * boxes and links with names, its decisions, and its flows as they stand at launch (R2-2: a flow
 * edited later does not change a case already cut from it). `featureRunTag` reads its id, so the
 * plan run is tagged exactly the way HOW-122 tags a single run; it lists every box and marks none
 * `mine`, and the read model keeps the plan run off the boxes by its graph (PLAN_GRAPH).
 */
export interface PlanFeatureInput {
  id: string;
  revision: number;
  name: string;
  goal: string;
  workspaces: string[];
  boxes: Array<{ slug: string; name: string }>;
  links: Array<{ from: string; to: string }>;
  decisions: Array<{ text: string; tradeoff: string; boxes: string[] }>;
  flows: Array<{ id: string; name: string; links: Array<{ from: string; to: string }>; steps: string[] }>;
}

export function planFeatureInput(state: FeatureState, featureId: string, revision: Revision): PlanFeatureInput {
  const byElement = new Map(revision.links.map((l) => [l.element_id, { from: l.from, to: l.to }]));
  return {
    id: featureId,
    revision: revision.revision,
    name: state.name,
    goal: state.goal,
    workspaces: [...state.workspaces],
    boxes: revision.boxes.map((b) => ({ slug: b.slug, name: b.name })),
    links: revision.links.map((l) => ({ from: l.from, to: l.to })),
    decisions: state.decisions.map((d) => ({ text: d.text, tradeoff: d.tradeoff, boxes: [...d.boxes] })),
    flows: state.flows.map((f) => ({ id: f.id, name: f.name, links: f.links.flatMap((el) => byElement.get(el) ?? []), steps: [...f.steps] })),
  };
}

/** the plan run's `work`: the brief in words, beside the structured `feature` input */
export function planWork(state: FeatureState, featureId: string, revision: Revision): string {
  const boxes = revision.boxes.map((b) => `- ${b.name} (\`${b.slug}\`)`).join("\n") || "- (none)";
  return [
    `Feature: ${state.name} (${featureId}), approved revision ${revision.revision}.`,
    "",
    state.goal,
    "",
    `Workspaces: ${state.workspaces.join(", ")}`,
    "",
    "Boxes on the approved drawing:",
    boxes,
  ].join("\n");
}

export interface FeatureRun {
  id: string;
  graph: string;
  status: FeatureRunStatus;
}

export type PhaseKind = "closed" | "drawing" | "approved" | "planning" | "building" | "ready";

export interface Phase {
  kind: PhaseKind;
  /** the word the header and the Features list show */
  word: string;
  /** a status for the phase glyph: what the feature's runs say, or a quiet default */
  status: FeatureRunStatus;
}

/** the graph whose run plans a feature; every other tagged run is a child that builds a slice */
export const PLAN_GRAPH = "plan-feature";

/**
 * Where a feature is (FCD-2's phase words). Planning, Building and Ready already work here
 * against any runs carrying the feature tag, so HOW-115 only has to start them.
 */
export function phaseOf(state: Pick<FeatureState, "closed" | "revisions">, runs: readonly FeatureRun[]): Phase {
  const rolled = rollupStatus(runs.map((r) => r.status))?.status;
  if (state.closed) return { kind: "closed", word: "Closed", status: rolled ?? "done" };
  if (state.revisions.length === 0) return { kind: "drawing", word: "Drawing", status: "queued" };
  const plans = runs.filter((r) => r.graph === PLAN_GRAPH);
  const children = runs.filter((r) => r.graph !== PLAN_GRAPH);
  if (plans.some((r) => !isTerminal(r.status)) && children.length === 0)
    return { kind: "planning", word: "Planning", status: rollupStatus(plans.map((r) => r.status))!.status };
  if (children.length > 0) {
    const done = children.filter((r) => isTerminal(r.status)).length;
    if (done === children.length && !plans.some((r) => !isTerminal(r.status))) return { kind: "ready", word: "Ready to review", status: rolled! };
    return { kind: "building", word: `Building ${done}/${children.length}`, status: rolled! };
  }
  return { kind: "approved", word: "Approved", status: "done" };
}

// ---------------------------------------------------------------------------------------
// FC-6: the Where lens, as pure rules (HOW-116 draws them; S3's "What this means for the build")

export type ChildState = "running" | "succeeded" | "failed";

/** S3: the lane a `none` component belongs to, as the report says it — never guessed from a file name */
export type Lane = "check" | "internal";

export interface WhereComponent {
  id: string;
  /** new | changed | reused | external (core/run-report.ts); a reused one only proves links (R8) */
  status?: string;
  /** a bound slug, "none" (the agent judged it outside the picture), or absent */
  feature_box?: string;
  /** HOW-115/S3: for a `none` component, its lane — `check` (tests, stand-ins) or `internal` */
  none_kind?: string;
  /** the component's name, for the panel */
  label?: string;
  /** HOW IT'S BUILT bullets: where the 2c proof finds its files (`filesOf`) */
  how?: string[];
}

export interface WhereChild {
  run: string;
  /** the slice's boxes (featureRunTag) */
  boxes: string[];
  state: ChildState;
  /** the run's change_map, when it has one */
  map: { components: WhereComponent[]; links: Array<{ from: string; to: string }> } | null;
}

export type BoxMarker = "claimed" | "in-progress" | "not-built" | "not-built-run-failed" | "not-planned" | "off-slice";
export type LinkMarker = "built" | "pending" | "drawn-not-built" | "link-unproven";
/** S3 point 3: what touched a box — a building claim, a neighbour naming it (R8), or nothing */
export type BoxTouch = "claimed" | "neighbour" | "untouched";

export interface Claim { run: string; component: string }
/** an `outside the picture` claim, with the lane the report gave it (null: an older report gave none) */
export interface OutsideClaim extends Claim { lane: Lane | null }

/** S3 point 1: one change's untagged share, counted in components from the tags as given */
export interface UntaggedShare {
  run: string;
  /** components this change builds (new or changed) */
  building: number;
  /** of those, tagged `none` (outside the picture) */
  none: number;
  /** of those, with no tag or a slug no revision ever had */
  unassigned: number;
}

export interface WhereBox {
  markers: BoxMarker[];
  claims: Claim[];
  touch: BoxTouch;
  /** FCD-3: a mark that a still-running child gave, drawn in the outlined form */
  provisional: boolean;
}

export interface WhereResult {
  boxes: Record<string, WhereBox>;
  links: Array<LinkRef & { marker: LinkMarker }>;
  builtNotDrawn: Array<{ from: string; to: string; run: string }>;
  /**
   * S3 point 4 / R8: a change_map link with a NEIGHBOUR (reused/external) end joining two boxes
   * that no bound link joins. The map names a neighbour; it does not prove a drawn link exists.
   */
  unprovenLinks: Array<{ from: string; to: string; run: string }>;
  /** R7: claims on a slug an earlier revision had and the latest does not */
  removedAfterBuild: Array<{ slug: string; claims: Claim[] }>;
  outsidePicture: OutsideClaim[];
  /** a missing tag, or a slug no revision ever had — a gap, never filed into a lane */
  unassigned: Claim[];
  /** S3 point 1: per change with a change_map */
  untagged: UntaggedShare[];
  /** finished children with no change_map: FCD-3's "Map this change" */
  unmapped: Array<{ run: string; state: ChildState }>;
  /** children not yet terminal: "N runs still building" */
  stillBuilding: number;
}

const builds = (c: WhereComponent) => c.status !== "reused" && c.status !== "external";
const laneOf = (c: WhereComponent): Lane | null => (c.none_kind === "check" || c.none_kind === "internal" ? c.none_kind : null);

export function emptyWhere(): WhereResult {
  return { boxes: {}, links: [], builtNotDrawn: [], unprovenLinks: [], removedAfterBuild: [], outsidePicture: [], unassigned: [], untagged: [], unmapped: [], stillBuilding: 0 };
}

/**
 * FC-6, row by row, against the LATEST approved revision. `children` are the runs that build
 * slices (the plan run is not one). Pure; an empty revision list judges nothing.
 *
 * Box status comes ONLY from the tags as given (FC-5): nothing here matches a component to a box
 * by its name.
 */
export function whereFold(revisions: readonly Pick<Revision, "boxes" | "links">[], children: readonly WhereChild[]): WhereResult {
  const latest = revisions[revisions.length - 1];
  const result = emptyWhere();
  if (!latest) return result;
  const slugs = new Set(latest.boxes.map((b) => b.slug));
  const everHad = new Set(revisions.flatMap((r) => r.boxes.map((b) => b.slug)));
  const terminal = (c: WhereChild) => c.state !== "running";
  result.stillBuilding = children.filter((c) => !terminal(c)).length;

  // every component's claim, sorted into its row
  const claimsOn = new Map<string, Array<Claim & { child: WhereChild }>>();
  const neighbourOf = new Set<string>();
  const removed = new Map<string, Claim[]>();
  for (const child of children) {
    if (!child.map) { if (terminal(child)) result.unmapped.push({ run: child.run, state: child.state }); continue; }
    const share: UntaggedShare = { run: child.run, building: 0, none: 0, unassigned: 0 };
    for (const comp of child.map.components) {
      const claim = { run: child.run, component: comp.id };
      const tag = comp.feature_box;
      const building = builds(comp);
      if (building) share.building++;
      if (tag === "none") { if (building) { share.none++; result.outsidePicture.push({ ...claim, lane: laneOf(comp) }); } continue; }
      if (tag === undefined || tag === "") { if (building) { share.unassigned++; result.unassigned.push(claim); } continue; }
      if (slugs.has(tag)) {
        if (building) claimsOn.set(tag, [...(claimsOn.get(tag) ?? []), { ...claim, child }]);
        else neighbourOf.add(tag);
      } else if (everHad.has(tag)) {
        if (building) removed.set(tag, [...(removed.get(tag) ?? []), claim]);
      } else if (building) { share.unassigned++; result.unassigned.push(claim); }
    }
    result.untagged.push(share);
  }
  result.removedAfterBuild = [...removed].map(([slug, claims]) => ({ slug, claims }));

  for (const b of latest.boxes) {
    const claims = claimsOn.get(b.slug) ?? [];
    const naming = children.filter((c) => c.boxes.includes(b.slug));
    const markers: BoxMarker[] = [];
    if (claims.length > 0) {
      markers.push("claimed");
      if (claims.some((c) => !c.child.boxes.includes(b.slug))) markers.push("off-slice");
    }
    if (naming.some((c) => !terminal(c))) markers.push("in-progress");
    else if (claims.length === 0) {
      if (naming.length === 0) markers.push("not-planned");
      else if (naming.some((c) => c.state === "succeeded")) markers.push("not-built");
      else markers.push("not-built-run-failed");
    }
    const touch: BoxTouch = claims.length > 0 ? "claimed" : neighbourOf.has(b.slug) ? "neighbour" : "untouched";
    result.boxes[b.slug] = { markers, claims: claims.map(({ run, component }) => ({ run, component })), touch, provisional: claims.some((c) => !terminal(c.child)) };
  }

  // links: a change_map link joins two components; each end's box is that component's tag
  const endOf = (child: WhereChild, id: string): { slug: string; building: boolean } | null => {
    const c = child.map?.components.find((x) => x.id === id);
    const t = c?.feature_box;
    return c && t && slugs.has(t) ? { slug: t, building: builds(c) } : null;
  };
  const shown: Array<{ from: string; to: string; run: string }> = [];
  const viaNeighbour: Array<{ from: string; to: string; run: string }> = [];
  for (const child of children) {
    for (const l of child.map?.links ?? []) {
      const from = endOf(child, l.from), to = endOf(child, l.to);
      if (!from || !to || from.slug === to.slug) continue;
      (from.building && to.building ? shown : viaNeighbour).push({ from: from.slug, to: to.slug, run: child.run });
    }
  }
  const joins = (a: string, b: string) => (s: { from: string; to: string }) => (s.from === a && s.to === b) || (s.from === b && s.to === a);
  const buildersOf = (slug: string) => new Set((claimsOn.get(slug) ?? []).map((c) => c.run));
  for (const link of latest.links) {
    // a link no run names either end of was never planned: its boxes say "not planned", and
    // "every run naming either end finished" would be true of nothing at all
    if (!children.some((c) => c.boxes.includes(link.from) || c.boxes.includes(link.to))) continue;
    let marker: LinkMarker;
    // R8 (A): a neighbour named across a BOUND link proves that link from one map
    if (shown.some(joins(link.from, link.to)) || viaNeighbour.some(joins(link.from, link.to))) marker = "built";
    else if (children.some((c) => (c.boxes.includes(link.from) || c.boxes.includes(link.to)) && !terminal(c))) marker = "pending";
    else {
      const a = buildersOf(link.from), b = buildersOf(link.to);
      // R8: both ends were built, but by DIFFERENT runs — no single change map can show the
      // link, so it is unproven, never "drawn, not built"
      const crossRun = a.size > 0 && b.size > 0 && ![...a].some((r) => b.has(r));
      marker = crossRun ? "link-unproven" : "drawn-not-built";
    }
    result.links.push({ ...link, marker });
  }
  for (const s of shown) {
    if (!latest.links.some(joins(s.from, s.to)) && !result.builtNotDrawn.some(joins(s.from, s.to))) result.builtNotDrawn.push(s);
  }
  // S3 point 4: a neighbour-only link with no bound link is "link unproven", never a drawn link
  for (const s of viaNeighbour) {
    if (latest.links.some(joins(s.from, s.to)) || result.builtNotDrawn.some(joins(s.from, s.to)) || result.unprovenLinks.some(joins(s.from, s.to))) continue;
    result.unprovenLinks.push(s);
  }
  return result;
}

/** S3 point 1: the figure a change's band line says, e.g. "4 of 9 parts of this change have no box (44%)" */
export function untaggedLine(s: UntaggedShare): string {
  const n = s.none + s.unassigned;
  if (s.building === 0) return "This change builds no parts of its own";
  const pct = Math.round((n / s.building) * 100);
  if (n === 0) return `Every part of this change has a box (${s.building} of ${s.building})`;
  return `${n} of ${s.building} part${s.building === 1 ? "" : "s"} of this change ${n === 1 ? "has" : "have"} no box (${pct}%)`;
}

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

/**
 * FCD-1's Review summary sentence: "6 of 7 boxes built · 1 drawn link missing · 2 unassigned".
 * Only what is true is said; a part with nothing to report is left out.
 */
export function whereSummary(w: WhereResult): string {
  const boxes = Object.values(w.boxes);
  const parts: string[] = [];
  if (boxes.length > 0) parts.push(`${boxes.filter((b) => b.markers.includes("claimed")).length} of ${plural(boxes.length, "box", "boxes")} built`);
  const missing = w.links.filter((l) => l.marker === "drawn-not-built").length;
  if (missing > 0) parts.push(`${plural(missing, "drawn link")} missing`);
  if (w.builtNotDrawn.length > 0) parts.push(`${plural(w.builtNotDrawn.length, "link")} not drawn`);
  const unproven = w.links.filter((l) => l.marker === "link-unproven").length + w.unprovenLinks.length;
  if (unproven > 0) parts.push(`${plural(unproven, "link")} unproven`);
  if (w.removedAfterBuild.length > 0) parts.push(`${plural(w.removedAfterBuild.length, "removed box", "removed boxes")} built`);
  if (w.unassigned.length > 0) parts.push(`${w.unassigned.length} unassigned`);
  if (w.stillBuilding > 0) parts.push(`${plural(w.stillBuilding, "run")} still building`);
  return parts.join(" · ");
}

/**
 * FCD-2's neutral drift count on the Features list: everything the lens flags as not matching
 * the picture — drawn links missing, links not drawn, boxes not built (either kind), removed
 * boxes that were built, and unassigned work. Unproven is not drift: nothing contradicts it.
 */
export function driftCount(w: WhereResult): number {
  const notBuilt = Object.values(w.boxes).filter((b) => b.markers.includes("not-built") || b.markers.includes("not-built-run-failed")).length;
  return w.links.filter((l) => l.marker === "drawn-not-built").length + w.builtNotDrawn.length + notBuilt + w.removedAfterBuild.length + w.unassigned.length;
}

/**
 * FC-6 phase 2c: the repo-relative files a component's HOW IT'S BUILT bullets name. Structural
 * and never fuzzy: a backticked token that looks like a path (has a `/` or a file extension),
 * never an absolute path or one that climbs out with `..`. `:line` suffixes are dropped.
 */
export function filesOf(c: Pick<WhereComponent, "how">): string[] {
  const out = new Set<string>();
  for (const line of c.how ?? []) {
    for (const m of line.matchAll(/`([^`\s]+)`/g)) {
      let t = m[1]!.replace(/[),.;]+$/, "").replace(/:\d+(?:[-:]\d+)?$/, "");
      if (t.startsWith("./")) t = t.slice(2);
      if (t.startsWith("/") || t.startsWith("~") || t.split("/").includes("..") || /^[a-z]+:\/\//i.test(t)) continue;
      const base = t.split("/").pop() ?? "";
      const ext = base.match(/\.([a-z0-9]{1,6})$/i)?.[1]?.toLowerCase();
      // a path has a file extension, and either a directory or an extension code is written in
      if (!ext || /[()]/.test(t) || (!t.includes("/") && !CODE_EXT.has(ext))) continue;
      out.add(t);
    }
  }
  return [...out];
}

const CODE_EXT = new Set(["ts", "tsx", "js", "jsx", "mjs", "cjs", "kt", "kts", "java", "py", "go", "rs", "rb", "css", "md", "json", "yml", "yaml", "toml", "sql", "sh", "html", "gradle", "swift"]);

/** SM-D4's tier order, strongest first (map/types.ts `Tier`; repeated here so this file stays node-free) */
export const TIER_ORDER = ["observed", "resolved", "syntactic", "evidence-checked", "unresolved"] as const;
export type MapTier = (typeof TIER_ORDER)[number];

/** each tier in the map's own words, printed verbatim under a claim — never upgraded */
export const TIER_WORDS: Record<MapTier, string> = {
  observed: "observed: seen running",
  resolved: "resolved: proven by a compiler index",
  syntactic: "syntactic: parsed, not run",
  "evidence-checked": "evidence-checked: matched against its evidence",
  unresolved: "unresolved: not proven",
};

/** the weakest of several tiers (a claim is only as strong as its weakest entity); null for none */
export function weakestTier(tiers: readonly string[]): MapTier | null {
  let worst = -1;
  for (const t of tiers) {
    const i = TIER_ORDER.indexOf(t as MapTier);
    // a tier this file does not know is treated as the weakest: never upgrade what is not understood
    worst = Math.max(worst, i < 0 ? TIER_ORDER.length - 1 : i);
  }
  return worst < 0 ? null : TIER_ORDER[worst]!;
}
