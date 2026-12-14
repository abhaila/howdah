/**
 * The feature canvas host — the real Excalidraw component inside the viewer (HOW-110 spike S1,
 * made the Feature page's canvas by HOW-114; docs/designs/feature-canvas.md FC-2, FC-3,
 * FCD-6/7/8/12; S1's findings in docs/designs/feature-canvas-s1.md).
 *
 * This file is the ONLY importer of `@excalidraw/excalidraw` (FC-2), and it is NOT part of the
 * app bundle. `buildApp` (web/server.ts) builds it as a SECOND, separate bundle under
 * public/canvas/, and `feature/canvas-loader.tsx` loads it by URL. A code-split chunk was tried
 * first and measured: with splitting on, the modules the entry shares with the chunk
 * (@floating-ui, React interop, cross-chunk glue) were hoisted into a shared chunk the entry
 * imports statically, and the entry grew by 33 KB raw / 9.6 KB gzip for a screen nobody else
 * opens. Built separately, nothing can be shared INTO the entry; `web/bundle-split.test.ts`
 * holds that the entry gains only the feature screens.
 *
 * Two consequences shape this file:
 *
 *   - React is the APP's. The host build resolves `react`, `react-dom` and the JSX runtimes to
 *     a shim that reads `globalThis.__howdahHost`, which the loader fills before loading this
 *     file. Two Reacts would break every hook.
 *   - Nothing from web/app that carries state is imported at RUN time. The primitives used here
 *     arrive in one `host` prop (typed with `import type`, which is erased); the overlay's
 *     nodes are the app's own React elements, handed in. A bundled copy of Base UI,
 *     lib/layer.ts or the shortcut registry would be a second layer stack and an EMPTY registry
 *     — `isBoundChord` would see no chords and Esc would close the wrong layer. The one runtime
 *     import is `overlay-place.ts`, which has no imports and no state.
 *
 * Its stylesheet and fonts are not imported here either: the loader links
 * `/excalidraw/index.css` and `/feature-canvas.css` itself (server.ts `buildApp`).
 *
 * What it holds, each against one rule:
 *
 *   R4     a binding is NOT in the drawing. This file never writes `customData`; it reports the
 *          scene (`onSceneChange`) and the selection (`onSelection`) and the app decides.
 *   FCD-6  Excalidraw's own interface is trimmed: no main menu, library, collaboration, share,
 *          help or welcome screen. The props do most of it (no `WelcomeScreen`/`MainMenu`
 *          children, no `renderTopRightUI`, every `canvasActions` off, `aiEnabled={false}`);
 *          feature-canvas.css hides the triggers that have no prop.
 *   FCD-7  Status is an HTML overlay, never a scene element. Each overlay node sits at its bound
 *          element's top-right, positioned from Excalidraw's scroll/zoom on every
 *          `onScrollChange`/`onChange` by a DIRECT style write (no React render in the path).
 *          A rAF loop measures how far the first glyph is from where the LIVE app state says it
 *          should be and publishes it as `data-drift` / `data-drift-max` (px) for tools/visual.
 *   FCD-8  The theme follows the viewer's toggle (the `data-theme` attribute, else the OS).
 *          The current-item defaults are already neutral (near-black stroke, transparent
 *          fill) and 0.18.1 has no palette prop, so amber swatches are hidden by CSS.
 *   FCD-12 Esc, innermost first, ONE step per press: text editing → open popup → selection →
 *          tool back to select → focus out to the region frame → Howdah's layers. See
 *          `useEscapeOrder`. Overlay glyphs are buttons in reading order.
 *   FC-2   The frame carries `data-keys="canvas"`, so the shortcut registry suspends its
 *          single keys inside it (lib/shortcuts.ts `SUSPENDS_SINGLE_KEYS`). Howdah's ⌘-chords
 *          still work: Excalidraw stops ⌘K for its link editor even with nothing selected, so
 *          a chord a live row would run is kept from Excalidraw and handed to the registry
 *          (`isBoundChord`). ONE single key is handed over too: `b`, "Bind as box", which
 *          0.18.1 binds to nothing (its KEYS table has no B) — and only while no text is being
 *          edited and no colour picker is open. Tab walks Excalidraw's own toolbar and
 *          zoom/undo, then leaves.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { CaptureUpdateAction, convertToExcalidrawElements, Excalidraw, exportToBlob } from "@excalidraw/excalidraw";
import type { AppState, BinaryFiles, ExcalidrawImperativeAPI } from "@excalidraw/excalidraw/types";
import type { Button } from "@/components/ui/button";
import type { Tooltip } from "@/components/ui/tooltip";
import type { isBoundChord, isTextEntry } from "@/lib/shortcuts";
import type { StatusGlyph } from "../status";
import { edgeSegment, glyphPoint, outlineRect, pathPoints, placeCaptions, polylineMidpoint, readingOrder, sceneRect, type Box, type CaptionRequest, type PathLike, type Point, type Rect } from "./overlay-place";

/** the app's own primitives, handed in so this bundle never carries a second copy (see header) */
export interface CanvasHost {
  Button: typeof Button;
  Tooltip: typeof Tooltip;
  StatusGlyph: typeof StatusGlyph;
  isBoundChord: typeof isBoundChord;
  isTextEntry: typeof isTextEntry;
}

/** a drawing as the app holds it: Excalidraw's elements and its `files` map, untyped on purpose */
export interface CanvasScene {
  elements: readonly Record<string, unknown>[];
  files: Record<string, unknown>;
}

/** what the app may ask of the canvas (FC-2: the panel lists select and scroll to an element) */
export interface CanvasApi {
  select: (id: string) => void;
  scrollTo: (id: string) => void;
  /** the live drawing, deleted elements left out */
  getScene: () => CanvasScene;
  /** HOW-116 (FC-7, FCD-7): Excalidraw's own PNG of the bare drawing — no overlay, no status */
  exportPng: () => Promise<Blob>;
  /**
   * HOW-131 (CP-8): Accept a sketch — insert ordinary Excalidraw elements, as one undoable edit.
   * The ordinary change follows (`onSceneChange`), so autosave stores them as the operator's
   * own; nothing is bound. Returns the new elements' ids.
   */
  insert: (sketch: SketchInsert) => string[];
}

/** what Accept inserts: rectangles with a name, and arrows between them or existing elements */
export interface SketchInsert {
  boxes: ReadonlyArray<{ key: string; rect: Rect; label: string }>;
  /** `from` / `to`: a box `key` above, or the id of an element already in the drawing */
  arrows: ReadonlyArray<{ from: string; to: string; line: readonly [Point, Point]; label?: string }>;
}

const NO_ITEMS: readonly OverlayItem[] = [];
const NO_OUTLINES: readonly OutlineItem[] = [];
const NO_MARKS: readonly Mark[] = [];

/**
 * HOW-116 (FCD-9): a Where-lens mark. Like a glyph it is drawn OVER the canvas and never into the
 * scene. Shapes are pointer-transparent; a `caption` is the app's own node (a focusable Button
 * with a Tooltip), placed with every other caption at once so none sits on a box or another.
 *
 *   dim             a box veiled to 60% (not planned)                       elementId
 *   dashed-outline  a dashed 1px muted outline on a box (not built)         elementId
 *   ghost           a dashed outline where a removed box last was (R7)      rect (scene coords)
 *   path-dash       a dashed line along an arrow's path (drawn, not built)  elementId
 *   path-strong     the arrow Present is on, drawn strong                   elementId
 *   edge-line       a straight line between two boxes' edges (not drawn)    between
 *   caption         a caption alone at an arrow's midpoint (unproven)       elementId
 *   note            a caption beside a box (Present's decisions)            elementId
 *   sketch-box      HOW-131 (CP-8): a box the co-pilot sketched             rect (scene coords), text
 *   sketch-line     HOW-131 (CP-8): an arrow the co-pilot sketched          line (scene coords), text
 *
 * The two sketch kinds are the co-pilot's ghost: dashed, lavender (`--primary`, never amber), and
 * like every mark an overlay — they are not elements, raise no change and never reach a save.
 */
export type MarkKind = "dim" | "dashed-outline" | "ghost" | "path-dash" | "path-strong" | "edge-line" | "caption" | "note" | "sketch-box" | "sketch-line";

export interface Mark {
  /** stable across renders */
  id: string;
  kind: MarkKind;
  elementId?: string;
  between?: readonly [string, string];
  rect?: Rect;
  /** a sketched arrow's two ends, in scene coordinates */
  line?: readonly [Point, Point];
  /** the words a sketch carries: a box's name, an arrow's label */
  text?: string;
  caption?: React.ReactNode;
  /** what the shape means, for a screen reader */
  label: string;
}

/** one overlay node: the app's own React element, placed beside a bound element (FCD-7) */
export interface OverlayItem {
  elementId: string;
  node: React.ReactNode;
}

/**
 * HOW-115 (FCD-4): a ring around a box that the plan's open proposal names. Like a glyph it is an
 * app-drawn element over the canvas, never a scene element; `strong` is the slice selected in the
 * panel. Never interactive — the pointer passes through to the drawing.
 */
export interface OutlineItem {
  elementId: string;
  strong?: boolean;
  /** what the ring means, for a screen reader: "Proposed by: Add the billing endpoint" */
  label: string;
  /**
   * HOW-124: a gap the co-pilot's Picture list selected. Drawn like a strong ring (primary, never
   * amber: the list is information) but tagged `gap-outline`, so a proposal ring is told apart.
   */
  kind?: "gap";
}

export interface FeatureCanvasProps {
  host: CanvasHost;
  initialScene: CanvasScene;
  /** Excalidraw's view mode: Build, and a closed feature */
  readOnly?: boolean;
  /** HOW-116: open with the whole picture in view (Review), never zoomed past 100% */
  fit?: boolean;
  /** every change Excalidraw reports; the app's autosave decides whether it is one worth saving */
  onSceneChange?: (scene: CanvasScene) => void;
  onSelection?: (ids: string[]) => void;
  overlay?: readonly OverlayItem[];
  /** HOW-115: rings around the boxes the plan proposes to change; keep its identity across renders */
  outlines?: readonly OutlineItem[];
  /** HOW-116: the Where lens's marks and captions; keep its identity across renders */
  marks?: readonly Mark[];
  onReady?: (api: CanvasApi) => void;
  /** "Bind as box" (`b`), handed to the registry from inside the canvas */
  onBindKey?: () => void;
}

/** the viewer's resolved theme: its explicit toggle, else the OS (FCD-8) */
function resolvedTheme(): "light" | "dark" {
  const t = document.documentElement.dataset.theme;
  if (t === "light" || t === "dark") return t;
  return typeof matchMedia === "function" && matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light";
}

function useViewerTheme(): "light" | "dark" {
  const [theme, setTheme] = useState(resolvedTheme);
  useEffect(() => {
    const update = () => setTheme(resolvedTheme());
    const mo = new MutationObserver(update);
    mo.observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme"] });
    const mq = typeof matchMedia === "function" ? matchMedia("(prefers-color-scheme: dark)") : null;
    mq?.addEventListener("change", update);
    return () => { mo.disconnect(); mq?.removeEventListener("change", update); };
  }, []);
  return theme;
}

/** Excalidraw's popups: the colour picker (a Radix popover) and its dropdown menus */
const POPUP = "[data-radix-popper-content-wrapper], .color-picker-content, .dropdown-menu";

/** what an Esc can still unwind inside the canvas, innermost first (FCD-12) */
type Level = "text" | "popup" | "selection" | "tool" | null;
function innermost(s: AppState): Level {
  if (s.editingTextElement) return "text";
  if (s.openPopup || s.openMenu || s.openDialog) return "popup";
  if (Object.keys(s.selectedElementIds).length > 0) return "selection";
  if (s.activeTool.type !== "selection") return "tool";
  return null;
}

/**
 * FCD-12's Esc order. Excalidraw listens on its own container (`handleKeyboardGlobally` is
 * false), Howdah on `window`, so an Esc pressed inside the canvas reaches Excalidraw first
 * and then, unless stopped, would close Howdah's topmost layer (a drawer) as well — two steps
 * for one press. What the spike measured Excalidraw 0.18.1 itself doing with Esc:
 *
 *   - an active tool goes back to select, and the key does NOT reach `window`;
 *   - a SELECTION is left as it is (Esc does not deselect), and the key does not reach `window`;
 *   - text editing ends (the text is kept, its box is selected), and the key DOES reach
 *     `window`, from a textarea that has already left the DOM;
 *   - an open colour picker closes (Radix, from a document capture listener, so before any
 *     listener here), with the selection it was about still standing.
 *
 * So the order is enforced here, not trusted:
 *
 *   capture, on the frame: read what is open. Nothing left and focus is inside the canvas →
 *     move focus to the frame and stop the key (step 4). Focus ON the frame → do nothing: the
 *     key goes on to `useEscapeLayer` as on any other screen. Otherwise remember this event
 *     and, a task later (once Excalidraw's state has settled), make it exactly ONE step: clear
 *     the level if Excalidraw left it, and put back an outer level it cleared with it.
 *   bubble, on `document` (after Excalidraw's container listener, before Howdah's `window`
 *     one): the remembered event is stopped, so Howdah's layers never also see it. Matched by
 *     identity, not by `contains(target)` — the text editor's textarea is gone by then.
 *
 * `?` is stopped in the capture as well (unless it is being typed): it opens Excalidraw's own
 * help dialog, which FCD-6 removes and no prop disables.
 */
function useEscapeOrder(host: CanvasHost, frame: React.RefObject<HTMLDivElement | null>, api: ExcalidrawImperativeAPI | null, onStep: (what: string) => void, onBindKey?: () => void) {
  const { isBoundChord, isTextEntry } = host;
  useEffect(() => {
    const el = frame.current;
    if (!el || !api) return;
    let unwinding: KeyboardEvent | null = null;
    const capture = (e: KeyboardEvent) => {
      // typed text — a label being edited, the picker's hex field — is never a command
      const typing = isTextEntry(e.target);
      if (e.key === "?" && !typing) { e.stopPropagation(); e.preventDefault(); return; }
      // FC-2: Howdah's chords still work over the canvas. Excalidraw stops ⌘K (its link
      // editor) whether or not anything is selected, so a chord a live row would run is kept
      // from it and handed to the registry on `window` as a fresh event.
      if ((e.metaKey || e.ctrlKey) && isBoundChord(e)) {
        e.stopPropagation();
        e.preventDefault();
        window.dispatchEvent(new KeyboardEvent("keydown", { key: e.key, metaKey: e.metaKey, ctrlKey: e.ctrlKey, altKey: e.altKey, shiftKey: e.shiftKey, bubbles: true, cancelable: true }));
        return;
      }
      // FCD-8: the full colour picker binds a letter to every hue, and CSS only hid the
      // amber swatches — c (yellow), v (orange) and t (bronze) would still pick them
      if (!typing && !e.metaKey && !e.ctrlKey && !e.altKey && ["c", "v", "t"].includes(e.key.toLowerCase()) && (e.target as Element | null)?.closest?.(".color-picker-content, .color-picker__popover")) {
        e.stopPropagation(); e.preventDefault(); return;
      }
      // FC-2's one single key handed back: `b` binds the selection (0.18.1 binds no B). Not
      // while text is being edited or the colour picker is open, where a letter is a letter.
      if (!typing && !e.metaKey && !e.ctrlKey && !e.altKey && e.key.toLowerCase() === "b" && !api.getAppState().editingTextElement && !(e.target as Element | null)?.closest?.(".color-picker-content, .color-picker__popover, " + POPUP)) {
        e.stopPropagation(); e.preventDefault();
        onBindKey?.();
        return;
      }
      if (e.key !== "Escape" || e.target === el) return; // on the frame: Howdah's layers own it
      const was = api.getAppState();
      // a Radix popover (the colour picker) closes itself on Esc from a DOCUMENT capture
      // listener, before this one runs and before `openPopup` says so — the focus is the tell
      const inPopup = !!(e.target as Element | null)?.closest?.(POPUP);
      const level = inPopup ? "popup" : innermost(was);
      if (level === null) {
        e.preventDefault();
        e.stopPropagation();
        el.focus();
        onStep("focus out to the frame");
        return;
      }
      unwinding = e;
      setTimeout(() => {
        const now = api.getAppState();
        const had = Object.keys(was.selectedElementIds).length > 0;
        const has = Object.keys(now.selectedElementIds).length > 0;
        if (level === "popup") {
          if (now.openPopup || now.openMenu) api.updateScene({ appState: { openPopup: null, openMenu: null } as Partial<AppState> as AppState });
          // closing a popup must not also drop the selection it was about
          if (had && !has) api.updateScene({ appState: { selectedElementIds: was.selectedElementIds } as AppState });
        }
        if (level === "selection") {
          if (has) api.updateScene({ appState: { selectedElementIds: {} } as Partial<AppState> as AppState });
          // clearing the selection must not also reset the tool: that is the NEXT press
          if (was.activeTool.type !== "selection" && now.activeTool.type === "selection") api.setActiveTool({ type: was.activeTool.type as "rectangle" });
        }
        if (level === "tool" && now.activeTool.type !== "selection") api.setActiveTool({ type: "selection" });
        onStep(level === "text" ? "text editing ended" : level === "popup" ? "popup closed" : level === "selection" ? "selection cleared" : "tool back to select");
      }, 0);
    };
    const bubble = (e: KeyboardEvent) => {
      if (e !== unwinding) return;
      unwinding = null;
      e.stopPropagation(); // Howdah's window listener must not also close a layer
    };
    el.addEventListener("keydown", capture, true);
    document.addEventListener("keydown", bubble);
    return () => { el.removeEventListener("keydown", capture, true); document.removeEventListener("keydown", bubble); };
  }, [host, frame, api, onStep, onBindKey]);
}

/**
 * Excalidraw's chrome, trimmed. A CONSTANT, not a literal at the call site: Excalidraw re-renders
 * when its props change identity, and every re-render raises `onChange` from componentDidUpdate.
 * A literal here made each page render (a save state, a selection) re-render Excalidraw, whose
 * onChange set the save state again — "Maximum update depth exceeded" on the first stroke.
 */
const UI_OPTIONS = {
  canvasActions: { changeViewBackgroundColor: false, clearCanvas: false, export: false, loadScene: false, saveToActiveFile: false, toggleTheme: null, saveAsImage: false },
  tools: { image: false },
} as const;

const rectOfEl = (el: PathLike | undefined, view: Pick<AppState, "scrollX" | "scrollY" | "zoom">): Rect | null => outlineRect(el, view, 0);

/**
 * FCD-9, by direct DOM writes like the glyphs (no React render in the scroll path): each shape is
 * placed from its element, then every caption is placed AT ONCE — anchored at its arrow's path
 * midpoint, its edge line's midpoint, its ghost's top or beside its box — clear of every box and
 * glyph on screen and of each other (`placeCaptions`).
 */
function placeMarks(layer: HTMLDivElement | null, elements: readonly PathLike[] | undefined, view: Pick<AppState, "scrollX" | "scrollY" | "zoom">) {
  if (!layer || !elements) return;
  const byId = (id: string | undefined) => (id ? elements.find((e) => e.id === id && e.isDeleted !== true) : undefined);
  const anchors = new Map<string, Point>();
  for (const n of layer.querySelectorAll<HTMLElement>("div[data-mark]")) {
    const kind = n.dataset.markKind;
    const ghost = kind === "ghost" || kind === "sketch-box" ? n.dataset.rect : undefined;
    const r = ghost ? sceneRect(JSON.parse(ghost) as Rect, view) : rectOfEl(byId(n.dataset.elementId), view);
    if (!r) { n.hidden = true; continue; }
    n.hidden = false;
    n.style.transform = `translate(${Math.round(r.x)}px, ${Math.round(r.y)}px)`;
    n.style.width = `${Math.round(r.width)}px`;
    n.style.height = `${Math.round(r.height)}px`;
    if (ghost) anchors.set(n.dataset.mark!, { x: r.x + r.width / 2, y: r.y + r.height / 2 });
  }
  const lines: Point[][] = [];
  for (const n of layer.querySelectorAll<SVGPolylineElement>("polyline[data-mark]")) {
    const kind = n.dataset.markKind;
    let pts: Point[] | null = null;
    if (kind === "edge-line") {
      const [a, b] = (n.dataset.between ?? "").split(" ");
      const seg = edgeSegment(byId(a), byId(b), view);
      pts = seg ? [...seg] : null;
    } else if (kind === "sketch-line") {
      // scene coordinates of its own, like a ghost's rect: a sketch is tied to no element
      const z = view.zoom.value;
      pts = (JSON.parse(n.dataset.line ?? "[]") as Point[]).map((p) => ({ x: (p.x + view.scrollX) * z, y: (p.y + view.scrollY) * z }));
      if (pts.length < 2) pts = null;
      const words = layer.querySelector<HTMLElement>(`[data-sketch-label-for="${n.dataset.mark}"]`);
      const mid = pts ? polylineMidpoint(pts) : null;
      if (words) {
        words.hidden = !mid;
        if (mid) words.style.transform = `translate(${Math.round(mid.x - words.offsetWidth / 2)}px, ${Math.round(mid.y - words.offsetHeight / 2)}px)`;
      }
    } else pts = pathPoints(byId(n.dataset.elementId), view);
    if (!pts) { n.setAttribute("visibility", "hidden"); continue; }
    lines.push(pts);
    n.setAttribute("visibility", "visible");
    n.setAttribute("points", pts.map((p) => `${Math.round(p.x)},${Math.round(p.y)}`).join(" "));
    const mid = polylineMidpoint(pts);
    if (mid) anchors.set(n.dataset.mark!, mid);
  }
  // a caption with no shape of its own: at an arrow's midpoint, or beside a box
  const requests: CaptionRequest[] = [];
  const caps = [...layer.querySelectorAll<HTMLElement>("[data-caption-for]")];
  for (const c of caps) {
    const id = c.dataset.captionFor!;
    let at = anchors.get(id) ?? null;
    if (!at && c.dataset.anchorKind === "caption") {
      const pts = pathPoints(byId(c.dataset.elementId), view);
      at = pts ? polylineMidpoint(pts) : null;
    }
    if (!at && c.dataset.anchorKind === "note") {
      const r = rectOfEl(byId(c.dataset.elementId), view);
      at = r ? { x: r.x + r.width + 16 + c.offsetWidth / 2, y: r.y + r.height / 2 } : null;
    }
    if (!at) { c.hidden = true; continue; }
    c.hidden = false;
    requests.push({ id, anchor: at, width: c.offsetWidth || 64, height: c.offsetHeight || 24 });
  }
  const obstacles: Rect[] = [];
  for (const e of elements) {
    if (e.isDeleted === true) continue;
    const type = (e as { type?: string }).type ?? "";
    if (type === "arrow" || type === "line") {
      const pts = pathPoints(e, view);
      if (pts) lines.push(pts);
      continue;
    }
    if (!OBSTACLE_TYPES.has(type)) continue;
    const r = rectOfEl(e, view);
    if (r) obstacles.push(r);
  }
  // a glyph and the words beside it, as laid out (a flipped row runs leftwards)
  const origin = layer.getBoundingClientRect();
  for (const g of layer.querySelectorAll<HTMLElement>("[data-overlay-for]")) {
    if (g.hidden) continue;
    const b = g.getBoundingClientRect();
    if (b.width > 0) { obstacles.push({ x: b.left - origin.left, y: b.top - origin.top, width: b.width, height: b.height }); continue; }
    const p = glyphPoint(byId(g.dataset.overlayFor), view);
    if (p) obstacles.push({ x: p.x - 12, y: p.y - 12, width: 24, height: 24 });
  }
  const bounds = layer.clientWidth > 0 ? { x: 0, y: 0, width: layer.clientWidth, height: layer.clientHeight } : undefined;
  const at = placeCaptions(requests, obstacles, lines, bounds);
  for (const c of caps) {
    const p = at[c.dataset.captionFor!];
    if (p) c.style.transform = `translate(${Math.round(p.x)}px, ${Math.round(p.y)}px)`;
  }
}

/** the shapes a caption must not sit on: every closed outline in the drawing (FCD-9) */
const OBSTACLE_TYPES = new Set(["rectangle", "ellipse", "diamond", "image", "frame"]);

export default function FeatureCanvas({ host, initialScene, readOnly = false, fit = false, onSceneChange, onSelection, overlay = NO_ITEMS, outlines = NO_OUTLINES, marks = NO_MARKS, onReady, onBindKey }: FeatureCanvasProps) {
  const theme = useViewerTheme();
  const [api, setApi] = useState<ExcalidrawImperativeAPI | null>(null);
  const frame = useRef<HTMLDivElement>(null);
  const layer = useRef<HTMLDivElement>(null);
  const [lastStep, setLastStep] = useState("none yet");
  const onStep = useCallback((what: string) => {
    setLastStep(what);
    if (frame.current) frame.current.dataset.escStep = what;
  }, []);
  // the latest callbacks, read at call time: Excalidraw's subscriptions are made once
  const cb = useRef({ onSceneChange, onSelection, onBindKey });
  cb.current = { onSceneChange, onSelection, onBindKey };
  const bindKey = useCallback(() => cb.current.onBindKey?.(), []);
  useEscapeOrder(host, frame, api, onStep, bindKey);

  // FCD-12: the glyphs are buttons in reading order, top-left to bottom-right
  const ordered = useMemo(() => readingOrder(overlay, initialScene.elements as unknown as Box[]), [overlay, initialScene]);

  const elementById = useCallback((id: string): Box | undefined => api?.getSceneElements().find((e) => e.id === id) as Box | undefined, [api]);

  // FCD-7: a direct style write on every scroll/zoom/scene change — no React render in the path
  const place = useCallback((state: Pick<AppState, "scrollX" | "scrollY" | "zoom">) => {
    const nodes = layer.current?.querySelectorAll<HTMLElement>("[data-overlay-for]") ?? [];
    for (const n of nodes) {
      const p = glyphPoint(elementById(n.dataset.overlayFor ?? ""), state);
      if (!p) { n.hidden = true; continue; }
      n.hidden = false;
      // HOW-116: a glyph carrying words (Review's "off-slice", "not touched") that would run past
      // the canvas's right edge reads leftwards instead — the glyph keeps its corner, the words
      // stay whole (DESIGN.md: nothing cut without a way to read it)
      const row = n.firstElementChild as HTMLElement | null;
      const room = layer.current?.clientWidth ?? 0;
      const flip = row !== null && n.offsetWidth > 24 && room > 0 && p.x - 12 + n.offsetWidth > room;
      if (row) row.style.flexDirection = flip ? "row-reverse" : "";
      n.style.transform = `translate(${Math.round(flip ? p.x + 12 - n.offsetWidth : p.x - 12)}px, ${Math.round(p.y - 12)}px)`;
    }
    for (const n of layer.current?.querySelectorAll<HTMLElement>("[data-outline-for]") ?? []) {
      const r = outlineRect(elementById(n.dataset.outlineFor ?? ""), state);
      if (!r) { n.hidden = true; continue; }
      n.hidden = false;
      n.style.transform = `translate(${Math.round(r.x)}px, ${Math.round(r.y)}px)`;
      n.style.width = `${Math.round(r.width)}px`;
      n.style.height = `${Math.round(r.height)}px`;
    }
    placeMarks(layer.current, api?.getSceneElements() as unknown as readonly PathLike[] | undefined, state);
  }, [elementById, api]);

  useEffect(() => {
    if (!api) return;
    onReady?.({
      select: (id) => api.updateScene({ appState: { selectedElementIds: { [id]: true } } as Partial<AppState> as AppState }),
      scrollTo: (id) => {
        const el = api.getSceneElements().find((e) => e.id === id);
        if (el) api.scrollToContent(el, { fitToContent: false, animate: false });
      },
      getScene: () => ({ elements: api.getSceneElements() as unknown as Record<string, unknown>[], files: api.getFiles() as unknown as Record<string, unknown> }),
      insert: (sketch) => {
        const current = api.getSceneElements();
        const fresh = () => `sk-${Date.now().toString(36)}${Math.random().toString(36).slice(2, 10)}`;
        const idOf = new Map(sketch.boxes.map((b) => [b.key, fresh()]));
        const arrows = sketch.arrows.map((a) => ({ ...a, id: fresh(), fromId: idOf.get(a.from) ?? a.from, toId: idOf.get(a.to) ?? a.to }));
        const made = convertToExcalidrawElements([
          ...sketch.boxes.map((b) => ({ type: "rectangle" as const, id: idOf.get(b.key)!, x: b.rect.x, y: b.rect.y, width: b.rect.width, height: b.rect.height, roundness: { type: 3 as const }, label: { text: b.label } })),
          ...arrows.map((a) => ({
            type: "arrow" as const, id: a.id, x: a.line[0].x, y: a.line[0].y,
            // the points themselves, not a width and height: the converter reads a zero width as
            // "none given" and substitutes 100, which turned a straight-down arrow into a diagonal
            points: [[0, 0], [a.line[1].x - a.line[0].x, a.line[1].y - a.line[0].y]] as never,
            ...(a.label ? { label: { text: a.label } } : {}),
          })),
        ], { regenerateIds: false });
        // A skeleton arrow binds only to elements made in the same call, and these arrows may end
        // on a box already in the drawing — so every binding is written here, both ways: the
        // arrow names its ends, and each end lists the arrow. Without it an accepted arrow would
        // read as loose (core/feature.ts arrowEnds) and would not follow its box when dragged.
        const attached = new Map<string, Array<{ id: string; type: "arrow" }>>();
        for (const a of arrows) for (const end of [a.fromId, a.toId]) attached.set(end, [...(attached.get(end) ?? []), { id: a.id, type: "arrow" }]);
        const endsOf = new Map(arrows.map((a) => [a.id, a]));
        const exists = new Set([...current.map((e) => e.id), ...made.map((e) => e.id)]);
        const withBindings = (e: (typeof made)[number], isNew: boolean) => {
          const a = endsOf.get(e.id);
          const extra = attached.get(e.id);
          if (!a && !extra) return e;
          return {
            ...e,
            ...(a ? {
              startBinding: exists.has(a.fromId) ? { elementId: a.fromId, focus: 0, gap: 4 } : null,
              endBinding: exists.has(a.toId) ? { elementId: a.toId, focus: 0, gap: 4 } : null,
            } : {}),
            ...(extra ? { boundElements: [...(e.boundElements ?? []), ...extra] } : {}),
            ...(isNew ? {} : { version: e.version + 1, versionNonce: Math.floor(Math.random() * 2 ** 31) }),
          } as typeof e;
        };
        api.updateScene({
          elements: [...current.map((e) => withBindings(e as (typeof made)[number], false)), ...made.map((e) => withBindings(e, true))],
          captureUpdate: CaptureUpdateAction.IMMEDIATELY,
        });
        return made.map((e) => e.id);
      },
      exportPng: () => exportToBlob({
        elements: api.getSceneElements(), files: api.getFiles(), mimeType: "image/png", exportPadding: 24,
        // the paper an ADR is pasted onto: a light page, whatever the viewer's theme
        appState: { exportBackground: true, viewBackgroundColor: "white", exportWithDarkMode: false },
      }),
    });
  }, [api]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    if (!api) return;
    place(api.getAppState());
    let selection = "";
    const offScroll = api.onScrollChange((scrollX, scrollY, zoom) => place({ scrollX, scrollY, zoom }));
    const offChange = api.onChange((elements, state, files) => {
      place(state);
      // what the next Esc will unwind, for tools/visual and the note (FCD-12)
      if (frame.current) frame.current.dataset.escLevel = innermost(state) ?? "none";
      const ids = Object.keys(state.selectedElementIds).filter((k) => state.selectedElementIds[k]).sort();
      const key = ids.join(",");
      if (key !== selection) { selection = key; cb.current.onSelection?.(ids); }
      cb.current.onSceneChange?.({ elements: elements.filter((e) => !e.isDeleted) as unknown as Record<string, unknown>[], files: files as unknown as Record<string, unknown> });
    });
    return () => { offScroll(); offChange(); };
  }, [api, place]);

  // re-place when the overlay itself changes (a run started on a box)
  useEffect(() => { if (api) place(api.getAppState()); }, [api, place, ordered, outlines, marks]);

  // the measurement: the first glyph's centre vs where the LIVE state says it belongs
  useEffect(() => {
    if (!api) return;
    let raf = 0;
    let max = 0;
    const tick = () => {
      const f = frame.current;
      const g = layer.current?.querySelector<HTMLElement>("[data-overlay-for]");
      const state = api.getAppState();
      const t = g ? glyphPoint(elementById(g.dataset.overlayFor ?? ""), state) : null;
      // the scene arrives after the API does, and Excalidraw raises no change for it: the first
      // frame that finds the box places the glyph; every later move goes through `place`
      if (g?.hidden && t) place(state);
      if (g && f && t && !g.hidden) {
        const fr = f.getBoundingClientRect(), gr = g.getBoundingClientRect();
        const drift = Math.hypot(gr.left + gr.width / 2 - fr.left - t.x, gr.top + gr.height / 2 - fr.top - t.y);
        max = Math.max(max, drift);
        f.dataset.drift = drift.toFixed(1);
        f.dataset.driftMax = max.toFixed(1);
      }
      raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  }, [api, place, elementById]);

  // HOW-116: Review is read, not drawn on — open it with the whole picture in view. The scene
  // arrives a frame or more after the API, so wait for it (a bounded number of frames).
  useEffect(() => {
    if (!api || !fit) return;
    let raf = 0, frames = 0;
    const tryFit = () => {
      const els = api.getSceneElements();
      if (els.length > 0) { api.scrollToContent(els, { fitToViewport: true, viewportZoomFactor: 0.9, maxZoom: 1, animate: false }); return; }
      if (++frames < 120) raf = requestAnimationFrame(tryFit);
    };
    raf = requestAnimationFrame(tryFit);
    return () => cancelAnimationFrame(raf);
  }, [api, fit]);

  // Excalidraw keeps its own copy after mount; a new drawing (a reload, a restore) is a remount
  const initialData = useMemo(() => ({
    elements: initialScene.elements as never,
    files: initialScene.files as unknown as BinaryFiles,
    appState: { viewBackgroundColor: "transparent" },
    scrollToContent: initialScene.elements.length > 0,
  }), [initialScene]);

  return (
    <div
      ref={frame}
      role="region"
      aria-label="Feature drawing"
      tabIndex={0}
      data-keys="canvas"
      data-slot="feature-canvas"
      data-readonly={readOnly ? "true" : "false"}
      className="relative min-h-0 min-w-0 flex-1 focus-visible:outline-2 focus-visible:outline-[var(--ring)] focus-visible:-outline-offset-2"
    >
      <Excalidraw
        theme={theme}
        initialData={initialData}
        excalidrawAPI={setApi}
        viewModeEnabled={readOnly}
        aiEnabled={false}
        handleKeyboardGlobally={false}
        detectScroll
        UIOptions={UI_OPTIONS}
      />
      {/* FCD-7: the overlay. Above the canvas, transparent to the pointer except on a glyph */}
      <div ref={layer} className="pointer-events-none absolute inset-0 overflow-hidden" data-slot="feature-overlay">
        {/* HOW-115 (FCD-4): rings first, so a glyph on the same box draws above its ring */}
        {outlines.map((o) => (
          <div key={`ring-${o.elementId}`} hidden data-outline-for={o.elementId} data-strong={o.strong || undefined} role="img" aria-label={o.label}
            className={`absolute left-0 top-0 rounded-md will-change-transform ${o.strong ? "border-2 border-solid border-primary bg-primary/10" : "border-2 border-dashed border-primary"}`}
            data-slot={o.kind === "gap" ? "gap-outline" : "proposal-outline"} />
        ))}
        {/* HOW-116 (FCD-9): the Where lens — box shapes, then lines, then captions above them */}
        {marks.filter((m) => m.kind === "dim" || m.kind === "dashed-outline" || m.kind === "ghost").map((m) => (
          <div key={m.id} hidden data-mark={m.id} data-mark-kind={m.kind} data-element-id={m.elementId} data-rect={m.rect ? JSON.stringify(m.rect) : undefined} role="img" aria-label={m.label}
            className={`absolute left-0 top-0 will-change-transform ${m.kind === "dim" ? "rounded-sm bg-background/40" : m.kind === "dashed-outline" ? "rounded-sm border border-dashed border-muted-foreground" : "rounded-sm border border-dashed border-muted-foreground bg-background/40"}`}
            data-slot="where-mark" />
        ))}
        {/* HOW-131 (CP-8): the co-pilot's sketch — dashed lavender, pointer-transparent, never a scene element */}
        {marks.filter((m) => m.kind === "sketch-box").map((m) => (
          <div key={m.id} hidden data-mark={m.id} data-mark-kind={m.kind} data-rect={m.rect ? JSON.stringify(m.rect) : undefined} role="img" aria-label={m.label}
            className="absolute left-0 top-0 flex items-center justify-center overflow-hidden rounded-md border-2 border-dashed border-primary bg-primary/10 p-1 text-center text-sm text-foreground will-change-transform"
            data-slot="copilot-ghost">
            {m.text}
          </div>
        ))}
        <svg className="absolute inset-0 size-full overflow-visible" data-slot="copilot-ghost-lines">
          <defs>
            <marker id="copilot-ghost-head" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
              <path d="M 0 0 L 10 5 L 0 10 z" fill="var(--primary)" />
            </marker>
          </defs>
          {marks.filter((m) => m.kind === "sketch-line").map((m) => (
            <polyline key={m.id} data-mark={m.id} data-mark-kind={m.kind} data-line={m.line ? JSON.stringify(m.line) : undefined} role="img" aria-label={m.label} data-slot="copilot-ghost"
              fill="none" visibility="hidden" stroke="var(--primary)" strokeWidth={2} strokeDasharray="6 5" strokeLinecap="round" markerEnd="url(#copilot-ghost-head)" />
          ))}
        </svg>
        {marks.filter((m) => m.kind === "sketch-line" && m.text).map((m) => (
          <div key={`words-${m.id}`} hidden aria-hidden data-sketch-label-for={m.id} className="absolute left-0 top-0 rounded-sm bg-background px-1 text-sm text-foreground will-change-transform" data-slot="copilot-ghost-label">
            {m.text}
          </div>
        ))}
        <svg className="absolute inset-0 size-full overflow-visible" aria-hidden data-slot="where-lines">
          {marks.filter((m) => m.kind === "path-dash" || m.kind === "path-strong" || m.kind === "edge-line").map((m) => (
            <polyline key={m.id} data-mark={m.id} data-mark-kind={m.kind} data-element-id={m.elementId} data-between={m.between ? m.between.join(" ") : undefined} fill="none" visibility="hidden"
              stroke={m.kind === "path-strong" ? "var(--primary)" : "var(--muted-foreground)"}
              strokeWidth={m.kind === "path-strong" ? 4 : m.kind === "path-dash" ? 2 : 1}
              strokeDasharray={m.kind === "path-dash" ? "6 5" : undefined} strokeLinecap="round" />
          ))}
        </svg>
        {marks.filter((m) => m.caption).map((m) => (
          <div key={`cap-${m.id}`} hidden data-caption-for={m.id} data-anchor-kind={m.kind} data-element-id={m.elementId} className="pointer-events-auto absolute left-0 top-0 will-change-transform" data-slot="where-caption">
            {m.caption}
          </div>
        ))}
        {ordered.map((o) => (
          <div key={o.elementId} hidden data-overlay-for={o.elementId} className="pointer-events-auto absolute left-0 top-0 will-change-transform" data-slot="overlay-glyph">
            {o.node}
          </div>
        ))}
      </div>
      {/* what the last Esc did, for a screen reader and tools/visual (FCD-12) */}
      <span className="sr-only" aria-live="polite" data-slot="esc-step">{lastStep}</span>
    </div>
  );
}
