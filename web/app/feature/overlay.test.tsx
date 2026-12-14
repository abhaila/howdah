/**
 * The status glyphs are an HTML overlay that NEVER touches the scene (HOW-114, DT4; FCD-7, FCD-10).
 *
 * What is pinned is the done-when line: positioning the glyphs on scroll and zoom, and pressing
 * one, leaves the scene hash exactly as it was, raises no scene change (so autosave has nothing
 * to save) and puts no overlay id into the elements. Excalidraw itself is replaced with a fake
 * that exposes the same imperative API the host uses — `onScrollChange`, `onChange`,
 * `getAppState`, `getSceneElements` — so the test drives scroll and zoom exactly as the real
 * canvas reports them, and reads the scene back through the same calls autosave would.
 */
import { afterEach, beforeAll, describe, expect, mock, test } from "bun:test";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { canonicalScene, sceneHash, type SceneElement } from "../../../core/feature";
import { Button } from "@/components/ui/button";
import { Tooltip } from "@/components/ui/tooltip";
import { isBoundChord, isTextEntry } from "@/lib/shortcuts";
import { StatusGlyph } from "../status";
import { elementBounds, glyphPoint, outlineRect } from "./overlay-place";
import { gapOutlines, mergeOutlines, proposalOutlines } from "../screens/feature";
import { buildOverlay } from "./overlay";
import { ghostInsert, ghostLayout, ghostMarks } from "./ghost";
import type { CanvasApi } from "./excalidraw-host";
import type { FeatureRunView } from "../../feature";

type Scroll = (x: number, y: number, zoom: { value: number }) => void;
type Change = (els: readonly Record<string, unknown>[], state: Record<string, unknown>, files: Record<string, unknown>) => void;

const elements: SceneElement[] = [
  { id: "box-api", type: "rectangle", x: 100, y: 80, width: 200, height: 100, version: 3, versionNonce: 11 } as SceneElement,
  { id: "box-db", type: "rectangle", x: 500, y: 300, width: 160, height: 90, version: 2, versionNonce: 12 } as SceneElement,
];
let state = { scrollX: 0, scrollY: 0, zoom: { value: 1 }, selectedElementIds: {} as Record<string, boolean> };
const scrolls: Scroll[] = [];
const changes: Change[] = [];
let updates = 0;
let lastUpdate: { elements?: Array<Record<string, unknown>>; captureUpdate?: unknown } | null = null;

const fakeApi = {
  getSceneElements: () => elements,
  getAppState: () => state,
  getFiles: () => ({}),
  onScrollChange: (f: Scroll) => { scrolls.push(f); return () => { scrolls.splice(scrolls.indexOf(f), 1); }; },
  onChange: (f: Change) => { changes.push(f); return () => { changes.splice(changes.indexOf(f), 1); }; },
  updateScene: (u: { elements?: Array<Record<string, unknown>>; captureUpdate?: unknown }) => { updates++; lastUpdate = u; },
  scrollToContent: () => {},
};

let FeatureCanvas: typeof import("./excalidraw-host").default;
beforeAll(async () => {
  mock.module("@excalidraw/excalidraw", () => ({
    exportToBlob: async () => new Blob(["png"], { type: "image/png" }),
    CaptureUpdateAction: { IMMEDIATELY: "IMMEDIATELY" },
    // the real one fills in every field; what the host relies on is that ids are kept and nothing is bound
    convertToExcalidrawElements: (skeletons: Array<Record<string, unknown>>, opts: { regenerateIds?: boolean }) =>
      skeletons.map((sk) => ({ ...sk, id: opts?.regenerateIds === false ? sk.id : "regenerated", version: 1, versionNonce: 1, boundElements: null, startBinding: null, endBinding: null })),
    Excalidraw: ({ excalidrawAPI }: { excalidrawAPI: (a: unknown) => void }) => {
      // the real one hands its API over once, after mount
      queueMicrotask(() => excalidrawAPI(fakeApi));
      return <div data-fake="excalidraw" />;
    },
  }));
  FeatureCanvas = (await import("./excalidraw-host")).default;
});

let root: Root | null = null;
let el: HTMLElement | null = null;
afterEach(() => {
  if (root) act(() => root!.unmount());
  el?.remove();
  root = el = null;
});

const run = (id: string, status: FeatureRunView["status"], boxes: string[]): FeatureRunView => ({ id, name: id, graph: "implement-ticket", status, boxes });

const hashNow = async () => sceneHash(canonicalScene(fakeApi.getSceneElements(), {}));

describe("the Build overlay never changes the scene", () => {
  test("scroll, zoom and pressing a glyph: same hash, no scene change, no overlay id in the elements", async () => {
    const opened: string[] = [];
    const sceneChanges: unknown[] = [];
    const overlay = buildOverlay(
      [{ slug: "api", name: "API", element_id: "box-api" }, { slug: "db", name: "Database", element_id: "box-db" }],
      [run("r1", "running", ["api"]), run("r2", "needs-input", ["api"]), run("r3", "done", ["db"])],
      (href) => opened.push(href),
    );
    const before = await hashNow();
    const elementsBefore = JSON.stringify(elements);

    el = document.createElement("div");
    document.body.appendChild(el);
    root = createRoot(el);
    await act(async () => {
      root!.render(
        <FeatureCanvas
          host={{ Button, Tooltip, StatusGlyph, isBoundChord, isTextEntry }}
          initialScene={{ elements: elements as unknown as Record<string, unknown>[], files: {} }}
          readOnly
          overlay={overlay}
          onSceneChange={(s) => sceneChanges.push(s)}
        />,
      );
    });
    await act(async () => { await Bun.sleep(5); });

    const glyph = (id: string) => el!.querySelector<HTMLElement>(`[data-overlay-for="${id}"]`)!;
    expect(glyph("box-api").hidden).toBe(false);
    // placed where overlay-place says, from the live state (the 12px is half a 24px glyph)
    const expectAt = (id: string) => {
      const p = glyphPoint(elements.find((e) => e.id === id) as never, state)!;
      return `translate(${Math.round(p.x - 12)}px, ${Math.round(p.y - 12)}px)`;
    };
    expect(glyph("box-api").style.transform).toBe(expectAt("box-api"));

    // scroll, then zoom, exactly as Excalidraw reports them
    for (const [x, y, z] of [[-120, 40, 1], [-120, 40, 1.75], [300, -60, 0.5]] as const) {
      state = { ...state, scrollX: x, scrollY: y, zoom: { value: z } };
      await act(async () => { for (const s of scrolls) s(x, y, { value: z }); });
      expect(glyph("box-api").style.transform).toBe(expectAt("box-api"));
      expect(glyph("box-db").style.transform).toBe(expectAt("box-db"));
    }

    // the most urgent run on API is the one waiting on you, and pressing opens its ask
    const button = glyph("box-api").querySelector("button")!;
    expect(button.dataset.status).toBe("needs-input");
    await act(async () => { button.click(); });
    expect(opened).toEqual(["/run/r2#needs-input"]);

    expect(sceneChanges).toEqual([]);
    expect(updates).toBe(0);
    expect(await hashNow()).toBe(before);
    expect(JSON.stringify(elements)).toBe(elementsBefore);
    // what the host hands autosave never carries an overlay id or a howdah marker
    const ids = fakeApi.getSceneElements().map((e) => e.id);
    expect(ids).toEqual(["box-api", "box-db"]);
    expect(JSON.stringify(fakeApi.getSceneElements())).not.toContain("overlay");
    // the glyphs are outside Excalidraw's tree: the overlay layer is a sibling, not a child
    expect(el.querySelector('[data-fake="excalidraw"] [data-overlay-for]')).toBeNull();
  });

  test("a box with no runs gets no glyph, and a box missing from the drawing is hidden, not guessed", async () => {
    const overlay = buildOverlay(
      [{ slug: "api", name: "API", element_id: "box-api" }, { slug: "gone", name: "Gone", element_id: "not-in-scene" }, { slug: "db", name: "Database", element_id: "box-db" }],
      [run("r1", "running", ["api"]), run("r9", "failed-terminal", ["gone"])],
    );
    expect(overlay.map((o) => o.elementId)).toEqual(["box-api", "not-in-scene"]);
    el = document.createElement("div");
    document.body.appendChild(el);
    root = createRoot(el);
    await act(async () => {
      root!.render(<FeatureCanvas host={{ Button, Tooltip, StatusGlyph, isBoundChord, isTextEntry }} initialScene={{ elements: elements as unknown as Record<string, unknown>[], files: {} }} readOnly overlay={overlay} />);
    });
    await act(async () => { await Bun.sleep(5); });
    expect(el.querySelector<HTMLElement>('[data-overlay-for="not-in-scene"]')!.hidden).toBe(true);
    expect(el.querySelector('[data-overlay-for="box-db"]')).toBeNull();
  });
});

describe("HOW-115 (FCD-4): the proposal's rings are overlay too", () => {
  test("ringed from the element's bounds through scroll and zoom; the scene hash never moves", async () => {
    state = { scrollX: 0, scrollY: 0, zoom: { value: 1 }, selectedElementIds: {} };
    const proposal = { run_id: "plan", slices: [{ id: "s1", title: "Billing endpoint", boxes: ["api"], neighbours: ["db"] }, { id: "s2", title: "Wiring", boxes: [], neighbours: [] }] };
    const boxes = [{ slug: "api", name: "API", element_id: "box-api" }, { slug: "db", name: "Database", element_id: "box-db" }];
    const outlines = proposalOutlines(proposal, boxes, "s1");
    // a neighbour is read, not changed: only the API box is ringed, solid because s1 is selected
    expect(outlines.map((o) => [o.elementId, o.strong])).toEqual([["box-api", true]]);
    expect(outlines[0]!.label).toBe("API, proposed to change by Billing endpoint");
    const before = await hashNow();
    const sceneChanges: unknown[] = [];
    el = document.createElement("div");
    document.body.appendChild(el);
    root = createRoot(el);
    await act(async () => {
      root!.render(<FeatureCanvas host={{ Button, Tooltip, StatusGlyph, isBoundChord, isTextEntry }} initialScene={{ elements: elements as unknown as Record<string, unknown>[], files: {} }} readOnly outlines={outlines} onSceneChange={(x) => sceneChanges.push(x)} />);
    });
    await act(async () => { await Bun.sleep(5); });
    const ring = el.querySelector<HTMLElement>('[data-outline-for="box-api"]')!;
    expect(ring.hidden).toBe(false);
    expect(ring.dataset.strong).toBe("true");
    expect(ring.getAttribute("aria-label")).toBe("API, proposed to change by Billing endpoint");
    const expectRect = () => {
      const r = outlineRect(elements[0] as never, state)!;
      return [`translate(${Math.round(r.x)}px, ${Math.round(r.y)}px)`, `${Math.round(r.width)}px`, `${Math.round(r.height)}px`];
    };
    expect([ring.style.transform, ring.style.width, ring.style.height]).toEqual(expectRect());
    for (const [x, y, z] of [[-50, 20, 1.5], [200, -10, 0.5]] as const) {
      state = { ...state, scrollX: x, scrollY: y, zoom: { value: z } };
      await act(async () => { for (const f of scrolls) f(x, y, { value: z }); });
      expect([ring.style.transform, ring.style.width, ring.style.height]).toEqual(expectRect());
    }
    // the ring is pointer-transparent (inside the pointer-events-none layer, with no auto of its own)
    expect(ring.className).not.toContain("pointer-events-auto");
    expect(sceneChanges).toEqual([]);
    expect(await hashNow()).toBe(before);
    expect(el.querySelector('[data-fake="excalidraw"] [data-outline-for]')).toBeNull();
  });

  test("no open proposal, or a slice on no box: no rings", () => {
    const boxes = [{ slug: "api", name: "API", element_id: "box-api" }];
    expect(proposalOutlines(null, boxes, null)).toEqual([]);
    expect(proposalOutlines({ run_id: "p", slices: [{ id: "s", title: "Wiring", boxes: [], neighbours: [] }] }, boxes, "s")).toEqual([]);
  });
});

describe("HOW-124: the co-pilot's gap rings are overlay too (FCD-7)", () => {
  test("an arrow's ring follows its points, drawn leftward and upward too", () => {
    // Excalidraw keeps an arrow's (x, y) at its FIRST point; this one runs up and to the left
    const a = { id: "arr", x: 400, y: 300, width: 150, height: 120, points: [[0, 0], [-150, -120]] };
    expect(elementBounds(a)).toEqual({ x: 250, y: 180, width: 150, height: 120 });
    const r = outlineRect(a, { scrollX: 10, scrollY: 0, zoom: { value: 2 } })!;
    expect(r).toEqual({ x: (250 + 10) * 2 - 6, y: 180 * 2 - 6, width: 300 + 12, height: 240 + 12 });
    // a shape has no points: its own rectangle, as before
    expect(elementBounds({ id: "b", x: 1, y: 2, width: 3, height: 4 })).toEqual({ x: 1, y: 2, width: 3, height: 4 });
  });

  test("gap rings are drawn, placed through scroll and zoom, and the scene hash never moves", async () => {
    state = { scrollX: 0, scrollY: 0, zoom: { value: 1 }, selectedElementIds: {} };
    const arrowEl = { id: "arr", type: "arrow", x: 400, y: 300, width: 150, height: 120, points: [[0, 0], [-150, -120]], version: 1, versionNonce: 13 } as unknown as SceneElement;
    elements.push(arrowEl);
    try {
      const gaps = [
        { kind: "arrow-not-linked" as const, element_ids: ["arr", "box-api", "box-db"], message: 'The arrow "API" → "DB" is drawn but not linked.' },
        { kind: "box-unconnected" as const, element_ids: ["box-db"], message: '"DB" has nothing connected to it.' },
      ];
      const outlines = mergeOutlines(proposalOutlines({ run_id: "p", slices: [{ id: "s", title: "S", boxes: ["db"], neighbours: [] }] }, [{ slug: "db", name: "DB", element_id: "box-db" }], null), gapOutlines(gaps, "arrow-not-linked"));
      expect(outlines.map((o) => [o.elementId, o.kind ?? "proposal"])).toEqual([["arr", "gap"], ["box-db", "proposal"]]);
      const before = await hashNow();
      const sceneChanges: unknown[] = [];
      el = document.createElement("div");
      document.body.appendChild(el);
      root = createRoot(el);
      await act(async () => {
        root!.render(<FeatureCanvas host={{ Button, Tooltip, StatusGlyph, isBoundChord, isTextEntry }} initialScene={{ elements: elements as unknown as Record<string, unknown>[], files: {} }} outlines={outlines} onSceneChange={(x) => sceneChanges.push(x)} />);
      });
      await act(async () => { await Bun.sleep(5); });
      const ring = el.querySelector<HTMLElement>('[data-slot="gap-outline"]')!;
      expect(ring.dataset.outlineFor).toBe("arr");
      expect(ring.hidden).toBe(false);
      expect(ring.getAttribute("aria-label")).toBe('The arrow "API" → "DB" is drawn but not linked.');
      expect(ring.className).not.toMatch(/attention|amber/);
      expect(el.querySelectorAll('[data-slot="proposal-outline"]')).toHaveLength(1);
      const expectRect = () => {
        const r = outlineRect(arrowEl as never, state)!;
        return [`translate(${Math.round(r.x)}px, ${Math.round(r.y)}px)`, `${Math.round(r.width)}px`, `${Math.round(r.height)}px`];
      };
      expect([ring.style.transform, ring.style.width, ring.style.height]).toEqual(expectRect());
      for (const [x, y, z] of [[-50, 20, 1.5], [200, -10, 0.5]] as const) {
        state = { ...state, scrollX: x, scrollY: y, zoom: { value: z } };
        await act(async () => { for (const f of scrolls) f(x, y, { value: z }); });
        expect([ring.style.transform, ring.style.width, ring.style.height]).toEqual(expectRect());
      }
      expect(sceneChanges).toEqual([]);
      expect(await hashNow()).toBe(before);
      expect(elements.some((e) => String(e.id).includes("outline") || String(e.id).includes("gap"))).toBe(false);
    } finally {
      elements.splice(elements.indexOf(arrowEl), 1);
    }
  });
});

describe("HOW-116 (FCD-9): the Where marks are overlay too", () => {
  test("shapes and captions follow scroll and zoom, captions never sit on a box, and the scene hash never moves", async () => {
    state = { scrollX: 0, scrollY: 0, zoom: { value: 1 }, selectedElementIds: {} };
    // an arrow between the two boxes, for the path marks (pushed for this test only)
    elements.push({ id: "arrow-1", type: "arrow", x: 300, y: 130, width: 200, height: 210, points: [[0, 0], [200, 210]], version: 1, versionNonce: 13 } as unknown as SceneElement);
    try {
      const before = await hashNow();
      const sceneChanges: unknown[] = [];
      const marks = [
        { id: "dim-api", kind: "dim" as const, elementId: "box-api", label: "API: not planned" },
        { id: "dnb", kind: "path-dash" as const, elementId: "arrow-1", label: "API → DB: drawn, not built", caption: <span data-testid="cap-dnb" style={{ display: "inline-block", width: 60, height: 24 }}>not built</span> },
        { id: "bnd", kind: "edge-line" as const, between: ["box-api", "box-db"] as const, label: "built, not drawn", caption: <span data-testid="cap-bnd">not drawn</span> },
        { id: "ghost", kind: "ghost" as const, rect: { x: 700, y: 50, width: 80, height: 40 }, label: "Old: removed", caption: <span>removed</span> },
      ];
      el = document.createElement("div");
      document.body.appendChild(el);
      root = createRoot(el);
      await act(async () => {
        root!.render(<FeatureCanvas host={{ Button, Tooltip, StatusGlyph, isBoundChord, isTextEntry }} initialScene={{ elements: elements as unknown as Record<string, unknown>[], files: {} }} readOnly marks={marks} onSceneChange={(x) => sceneChanges.push(x)} />);
      });
      await act(async () => { await Bun.sleep(5); });
      const dim = el.querySelector<HTMLElement>('[data-mark="dim-api"]')!;
      expect(dim.hidden).toBe(false);
      expect(dim.getAttribute("aria-label")).toBe("API: not planned");
      const line = el.querySelector<SVGPolylineElement>('polyline[data-mark="dnb"]')!;
      expect(line.getAttribute("visibility")).toBe("visible");
      expect(line.getAttribute("stroke-dasharray")).toBe("6 5");
      expect(line.getAttribute("points")).toBe("300,130 500,340");
      expect(el.querySelector('polyline[data-mark="bnd"]')!.getAttribute("visibility")).toBe("visible");
      expect(el.querySelector<HTMLElement>('[data-mark="ghost"]')!.style.transform).toBe("translate(700px, 50px)");
      for (const [x, y, z] of [[-40, 30, 1.5], [100, -20, 0.5]] as const) {
        state = { ...state, scrollX: x, scrollY: y, zoom: { value: z } };
        await act(async () => { for (const f of scrolls) f(x, y, { value: z }); });
        expect(line.getAttribute("points")).toBe(`${Math.round((300 + x) * z)},${Math.round((130 + y) * z)} ${Math.round((500 + x) * z)},${Math.round((340 + y) * z)}`);
        // every caption is placed, and none on a box (happy-dom measures 0, so the host's 64x24 default is used)
        for (const c of el.querySelectorAll<HTMLElement>("[data-caption-for]")) {
          expect(c.hidden).toBe(false);
          const m = c.style.transform.match(/translate\((-?\d+)px, (-?\d+)px\)/)!;
          const cx = Number(m[1]), cy = Number(m[2]);
          for (const b of elements.filter((e) => e.type === "rectangle")) {
            const bx = (b.x! + x) * z, by = (b.y! + y) * z, bw = b.width! * z, bh = b.height! * z;
            expect(cx < bx + bw && bx < cx + 64 && cy < by + bh && by < cy + 24).toBe(false);
          }
        }
      }
      // the shapes are pointer-transparent; captions are the only targets
      expect(dim.className).not.toContain("pointer-events-auto");
      expect(el.querySelector('[data-caption-for="dnb"]')!.className).toContain("pointer-events-auto");
      expect(sceneChanges).toEqual([]);
      expect(updates).toBe(0);
      expect(el.querySelector('[data-fake="excalidraw"] [data-mark]')).toBeNull();
      expect(await hashNow()).toBe(before);
    } finally {
      if (elements.length > 2) elements.splice(2);
    }
  });
});

describe("HOW-131 (CP-8): the co-pilot's sketch is an overlay until accepted (FCD-7)", () => {
  const ghost = { boxes: [{ id: "g1", label: "Retry queue" }], arrows: [{ from: "box-api", to: "g1", label: "after three failures" }] };
  const mountSketch = async (onSceneChange: (s: unknown) => void, onReady?: (api: CanvasApi) => void) => {
    const layout = ghostLayout(ghost, elements);
    const marks = ghostMarks(layout, (id) => id);
    el = document.createElement("div");
    document.body.appendChild(el);
    root = createRoot(el);
    await act(async () => {
      root!.render(
        <FeatureCanvas
          host={{ Button, Tooltip, StatusGlyph, isBoundChord, isTextEntry }}
          initialScene={{ elements: elements as unknown as Record<string, unknown>[], files: {} }}
          marks={marks}
          onSceneChange={onSceneChange}
          onReady={onReady}
        />,
      );
    });
    await act(async () => { await Bun.sleep(5); });
    return layout;
  };

  test("drawn dashed in lavender from scene coordinates through scroll and zoom; no scene change, no updateScene, the hash never moves", async () => {
    const sceneChanges: unknown[] = [];
    const before = await hashNow();
    const updatesBefore = updates;
    state = { scrollX: 0, scrollY: 0, zoom: { value: 1 }, selectedElementIds: {} };
    const layout = await mountSketch((s) => sceneChanges.push(s));
    const box = el!.querySelector<HTMLElement>('div[data-slot="copilot-ghost"]')!;
    const line = el!.querySelector<SVGPolylineElement>('polyline[data-slot="copilot-ghost"]')!;
    expect(box.textContent).toBe("Retry queue");
    expect(box.getAttribute("role")).toBe("img");
    expect(box.getAttribute("aria-label")).toContain("not in your drawing");
    expect(box.className).toContain("border-dashed");
    expect(box.className).toContain("border-primary");
    expect(line.getAttribute("stroke")).toBe("var(--primary)");
    expect(line.getAttribute("stroke-dasharray")).toBeTruthy();
    expect(el!.querySelector('[data-slot="copilot-ghost-label"]')!.textContent).toBe("after three failures");
    // never amber, never interactive: the pointer goes through to the drawing
    const layer = el!.querySelector<HTMLElement>('[data-slot="feature-overlay"]')!;
    expect(layer.innerHTML).not.toContain("attention");
    expect(layer.className).toContain("pointer-events-none");
    expect(box.className).not.toContain("pointer-events-auto");

    const r = layout.boxes[0]!.rect;
    for (const [x, y, z] of [[0, 0, 1], [-120, 40, 1.75], [300, -60, 0.5]] as const) {
      state = { ...state, scrollX: x, scrollY: y, zoom: { value: z } };
      await act(async () => { for (const sc of scrolls) sc(x, y, { value: z }); });
      expect(box.hidden).toBe(false);
      expect(box.style.transform).toBe(`translate(${Math.round((r.x + x) * z)}px, ${Math.round((r.y + y) * z)}px)`);
      expect(box.style.width).toBe(`${Math.round(r.width * z)}px`);
      const [a, b] = layout.arrows[0]!.line;
      expect(line.getAttribute("points")).toBe(`${Math.round((a.x + x) * z)},${Math.round((a.y + y) * z)} ${Math.round((b.x + x) * z)},${Math.round((b.y + y) * z)}`);
      expect(line.getAttribute("visibility")).toBe("visible");
    }

    expect(sceneChanges).toEqual([]);
    expect(updates).toBe(updatesBefore);
    expect(await hashNow()).toBe(before);
    expect(fakeApi.getSceneElements().map((e) => e.id)).toEqual(["box-api", "box-db"]);
    expect(JSON.stringify(fakeApi.getSceneElements())).not.toContain("g1");
    expect(el!.querySelector('[data-fake="excalidraw"] [data-slot="copilot-ghost"]')).toBeNull();
    state = { scrollX: 0, scrollY: 0, zoom: { value: 1 }, selectedElementIds: {} };
  });

  test("Dismiss is the overlay going away: the marks unmount and the scene is as it was", async () => {
    const before = await hashNow();
    const updatesBefore = updates;
    await mountSketch(() => {});
    expect(el!.querySelectorAll('[data-slot="copilot-ghost"]').length).toBe(2);
    await act(async () => {
      root!.render(<FeatureCanvas host={{ Button, Tooltip, StatusGlyph, isBoundChord, isTextEntry }} initialScene={{ elements: elements as unknown as Record<string, unknown>[], files: {} }} />);
    });
    expect(el!.querySelectorAll('[data-slot="copilot-ghost"]').length).toBe(0);
    expect(updates).toBe(updatesBefore);
    expect(await hashNow()).toBe(before);
  });

  test("Accept is ONE undoable scene update of ordinary elements, each arrow bound to its ends both ways", async () => {
    let api: CanvasApi | null = null;
    const updatesBefore = updates;
    const layout = await mountSketch(() => {}, (a) => { api = a; });
    const ids = api!.insert(ghostInsert(layout));
    expect(updates).toBe(updatesBefore + 1);
    expect(lastUpdate!.captureUpdate).toBe("IMMEDIATELY");
    const out = lastUpdate!.elements!;
    expect(out.map((e) => e.id).slice(0, 2)).toEqual(["box-api", "box-db"]);
    expect(out).toHaveLength(4);
    const box = out.find((e) => e.type === "rectangle" && ids.includes(e.id as string))!;
    const arrow = out.find((e) => e.type === "arrow")!;
    expect(box.label).toEqual({ text: "Retry queue" });
    expect([box.x, box.y, box.width, box.height]).toEqual([layout.boxes[0]!.rect.x, layout.boxes[0]!.rect.y, 180, 80]);
    expect(arrow.label).toEqual({ text: "after three failures" });
    // its path is the sketch's own two ends — given as points, so a straight-down arrow stays straight
    const [from, to] = layout.arrows[0]!.line;
    expect([arrow.x, arrow.y, arrow.points]).toEqual([from.x, from.y, [[0, 0], [to.x - from.x, to.y - from.y]]]);
    expect(arrow.width).toBeUndefined();
    // core/feature.ts arrowEnds reads these: the accepted arrow is not a loose end
    expect((arrow.startBinding as { elementId: string }).elementId).toBe("box-api");
    expect((arrow.endBinding as { elementId: string }).elementId).toBe(box.id as string);
    // and each end lists the arrow, so it follows its box; the existing box is a new version of itself
    const existing = out.find((e) => e.id === "box-api")!;
    expect(existing.boundElements).toEqual([{ id: arrow.id, type: "arrow" }]);
    expect(existing.version).toBe(4);
    expect(box.boundElements).toEqual([{ id: arrow.id, type: "arrow" }]);
    // the untouched box is the same object: nothing else in the drawing was rewritten
    expect(out.find((e) => e.id === "box-db")).toBe(elements[1] as never);
    // the caller's drawing was not mutated in place
    expect((elements[0] as { boundElements?: unknown }).boundElements).toBeUndefined();
  });
});
