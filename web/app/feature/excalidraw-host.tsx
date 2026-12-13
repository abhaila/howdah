/**
 * The feature canvas host — the real Excalidraw component inside the viewer (HOW-110, spike S1
 * of HOW-109; docs/designs/feature-canvas.md FC-2, FCD-6/7/8/12; findings in
 * docs/designs/feature-canvas-s1.md).
 *
 * This file is the ONLY importer of `@excalidraw/excalidraw` (FC-2), and it is NOT part of the
 * app bundle. `buildApp` (web/server.ts) builds it as a SECOND, separate bundle under
 * public/canvas/, and `screens/canvas-spike.tsx` loads it by URL. A code-split chunk was tried
 * first and measured: with splitting on, the modules the entry shares with the chunk
 * (@floating-ui, React interop, cross-chunk glue) were hoisted into a shared chunk the entry
 * imports statically, and the entry grew by 33 KB raw / 9.6 KB gzip for a screen nobody else
 * opens. Built separately, nothing can be shared INTO the entry; `web/bundle-split.test.ts`
 * holds that the entry gains only the route stub.
 *
 * Two consequences shape this file:
 *
 *   - React is the APP's. The host build resolves `react`, `react-dom` and the JSX runtimes to
 *     a shim that reads `globalThis.__howdahHost`, which the route stub fills before loading
 *     this file. Two Reacts would break every hook.
 *   - Nothing from web/app is imported at RUN time. The primitives used here arrive in one
 *     `host` prop (typed with `import type`, which is erased). A bundled copy of Base UI,
 *     lib/layer.ts or the shortcut registry would be a second layer stack and an EMPTY registry
 *     — `isBoundChord` would see no chords and Esc would close the wrong layer.
 *
 * Its stylesheet and fonts are not imported here either: the screen links
 * `/excalidraw/index.css` and `/feature-canvas.css` itself (server.ts `buildApp`).
 *
 * What the spike proves here, each against one rule:
 *
 *   FCD-6  Excalidraw's own interface is trimmed: no main menu, library, collaboration, share,
 *          help or welcome screen. The props do most of it (no `WelcomeScreen`/`MainMenu`
 *          children, no `renderTopRightUI`, every `canvasActions` off, `aiEnabled={false}`);
 *          feature-canvas.css hides the triggers that have no prop.
 *   FCD-7  Status is an HTML overlay, never a scene element. One `StatusGlyph` sits at the
 *          rectangle's top-right, positioned from Excalidraw's scroll/zoom on every
 *          `onScrollChange`/`onChange` by a DIRECT style write (no React render in the path).
 *          A rAF loop measures how far the glyph is from where the LIVE app state says it
 *          should be and publishes it as `data-drift` / `data-drift-max` (px).
 *   FCD-8  The theme follows the viewer's toggle (the `data-theme` attribute, else the OS).
 *          The current-item defaults are already neutral (near-black stroke, transparent
 *          fill) and 0.18.1 has no palette prop, so amber swatches are hidden by CSS.
 *   FCD-12 Esc, innermost first, ONE step per press: text editing → open popup → selection →
 *          tool back to select → focus out to the region frame → Howdah's layers. See
 *          `useEscapeOrder`.
 *   FC-2   The frame carries `data-keys="canvas"`, so the shortcut registry suspends its
 *          single keys inside it (lib/shortcuts.ts `SUSPENDS_SINGLE_KEYS`). Howdah's ⌘-chords
 *          still work: Excalidraw stops ⌘K for its link editor even with nothing selected, so
 *          a chord a live row would run is kept from Excalidraw and handed to the registry
 *          (`isBoundChord`). Tab walks Excalidraw's own toolbar and zoom/undo, then leaves.
 */
import { useCallback, useEffect, useRef, useState } from "react";
import { Excalidraw, convertToExcalidrawElements, sceneCoordsToViewportCoords } from "@excalidraw/excalidraw";
import type { AppState, ExcalidrawImperativeAPI } from "@excalidraw/excalidraw/types";
import type { Button } from "@/components/ui/button";
import type { Tooltip } from "@/components/ui/tooltip";
import type { isBoundChord, isTextEntry } from "@/lib/shortcuts";
import type { StatusGlyph } from "../status";

/** the app's own primitives, handed in so this bundle never carries a second copy (see header) */
export interface CanvasHost {
  Button: typeof Button;
  Tooltip: typeof Tooltip;
  StatusGlyph: typeof StatusGlyph;
  isBoundChord: typeof isBoundChord;
  isTextEntry: typeof isTextEntry;
}

/** the scene element the overlay follows */
const TRACKED = "spike-box";
/**
 * Where the glyph's CENTRE sits relative to the box's top-right corner, in screen px: just
 * outside it, so the 24px target never covers Excalidraw's corner resize handle.
 */
const OFFSET = { x: 16, y: -16 };

const INITIAL_ELEMENTS = convertToExcalidrawElements([
  // the label is BOUND to the box, so Excalidraw wraps and re-measures it once its font loads
  { type: "rectangle", id: TRACKED, x: 120, y: 120, width: 240, height: 140, label: { text: "Checkout service" } },
], { regenerateIds: false }); // keep TRACKED: the overlay finds its box by id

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
function useEscapeOrder(host: CanvasHost, frame: React.RefObject<HTMLDivElement | null>, api: ExcalidrawImperativeAPI | null, onStep: (what: string) => void) {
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
  }, [host, frame, api, onStep]);
}

export default function FeatureCanvas({ host }: { host: CanvasHost }) {
  const { Button, Tooltip, StatusGlyph } = host;
  const theme = useViewerTheme();
  const [api, setApi] = useState<ExcalidrawImperativeAPI | null>(null);
  const frame = useRef<HTMLDivElement>(null);
  const glyph = useRef<HTMLDivElement>(null);
  const readout = useRef<HTMLSpanElement>(null);
  const [lastStep, setLastStep] = useState("—");
  const onStep = useCallback((what: string) => setLastStep(what), []);
  useEscapeOrder(host, frame, api, onStep);

  /** where the glyph belongs, in px from the canvas's top-left, by the state given */
  const target = useCallback((state: Pick<AppState, "scrollX" | "scrollY" | "zoom">): { x: number; y: number } | null => {
    const box = api?.getSceneElements().find((e) => e.id === TRACKED);
    if (!box) return null;
    const p = sceneCoordsToViewportCoords({ sceneX: box.x + box.width, sceneY: box.y }, { ...state, offsetLeft: 0, offsetTop: 0 });
    return { x: p.x + OFFSET.x, y: p.y + OFFSET.y };
  }, [api]);

  // FCD-7: a direct style write on every scroll/zoom/scene change — no React render in the path
  const place = useCallback((state: Pick<AppState, "scrollX" | "scrollY" | "zoom">) => {
    const g = glyph.current;
    const t = target(state);
    if (!g) return;
    if (!t) { g.hidden = true; return; }
    g.hidden = false;
    g.style.transform = `translate(${Math.round(t.x - 12)}px, ${Math.round(t.y - 12)}px)`;
  }, [target]);

  useEffect(() => {
    if (!api) return;
    place(api.getAppState());
    const offScroll = api.onScrollChange((scrollX, scrollY, zoom) => place({ scrollX, scrollY, zoom }));
    const offChange = api.onChange((_els, state) => {
      place(state);
      // what the next Esc will unwind, for tools/visual and the note (FCD-12)
      if (frame.current) frame.current.dataset.escLevel = innermost(state) ?? "none";
    });
    return () => { offScroll(); offChange(); };
  }, [api, place]);

  // the measurement: glyph centre vs where the LIVE state says it belongs, every frame
  useEffect(() => {
    if (!api) return;
    let raf = 0;
    let max = 0;
    const tick = () => {
      const g = glyph.current, f = frame.current;
      const state = api.getAppState();
      const t = target(state);
      // the scene arrives after the API does, and Excalidraw raises no change for it: the first
      // frame that finds the box places the glyph; every later move goes through `place`
      if (g?.hidden && t) place(state);
      if (g && f && t && !g.hidden) {
        const fr = f.getBoundingClientRect(), gr = g.getBoundingClientRect();
        const drift = Math.hypot(gr.left + gr.width / 2 - fr.left - t.x, gr.top + gr.height / 2 - fr.top - t.y);
        max = Math.max(max, drift);
        f.dataset.drift = drift.toFixed(1);
        f.dataset.driftMax = max.toFixed(1);
        if (readout.current) readout.current.textContent = `${drift.toFixed(1)} px now, ${max.toFixed(1)} px at most`;
      }
      raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  }, [api, target, place]);

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div
        ref={frame}
        role="region"
        aria-label="Feature drawing"
        tabIndex={0}
        data-keys="canvas"
        data-slot="feature-canvas"
        className="relative min-h-0 flex-1 focus-visible:outline-2 focus-visible:outline-[var(--ring)] focus-visible:-outline-offset-2"
      >
        <Excalidraw
          theme={theme}
          initialData={{ elements: INITIAL_ELEMENTS, appState: { viewBackgroundColor: "transparent" }, scrollToContent: false }}
          excalidrawAPI={setApi}
          aiEnabled={false}
          handleKeyboardGlobally={false}
          detectScroll
          UIOptions={{
            canvasActions: { changeViewBackgroundColor: false, clearCanvas: false, export: false, loadScene: false, saveToActiveFile: false, toggleTheme: null, saveAsImage: false },
            tools: { image: false },
          }}
        />
        {/* FCD-7: the overlay. Above the canvas, transparent to the pointer except on the glyph */}
        <div className="pointer-events-none absolute inset-0 overflow-hidden" data-slot="feature-overlay">
          <div ref={glyph} hidden className="pointer-events-auto absolute left-0 top-0 will-change-transform" data-slot="overlay-glyph">
            <Tooltip content="Checkout service: a run is in progress. This glyph is an overlay, not part of the drawing.">
              <Button variant="outline" size="icon-sm" aria-label="Checkout service: in progress">
                <StatusGlyph status="running" />
              </Button>
            </Tooltip>
          </div>
        </div>
      </div>
      <p className="m-0 flex shrink-0 flex-wrap gap-x-6 gap-y-1 border-t border-border px-6 py-2 text-xs text-muted-foreground" data-slot="canvas-readout">
        <span>Overlay drift: <span ref={readout} data-slot="drift">not measured yet</span></span>
        <span>Last Esc: <span data-slot="esc-step">{lastStep}</span></span>
      </p>
    </div>
  );
}
