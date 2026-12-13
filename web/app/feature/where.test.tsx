/**
 * HOW-116: the Where lens's canvas vocabulary (FCD-9), Present's steps (FCD-5) and the pure
 * geometry the host places marks with (overlay-place.ts).
 */
import { afterEach, describe, expect, test } from "bun:test";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { emptyWhere, type BoxMarker, type Revision } from "../../../core/feature";
import type { WhereView } from "../../feature";
import { edgeSegment, pathMidpoint, placeCaptions, polylineMidpoint, sceneRect, segmentHitsRect } from "./overlay-place";
import { ALL_LINKS_FLOW, presentSteps, stepMarks } from "./present";
import { ProofSection } from "./review-panel";
import type { ProofClaim, ProofGroup } from "../../feature-proof";
import { whereOverlay } from "./where";

const rev: Pick<Revision, "boxes" | "links"> = {
  boxes: ["claimed", "running", "notbuilt", "failed", "unplanned", "offslice", "neighbour"].map((slug) => ({ slug, name: slug.toUpperCase(), element_id: `e-${slug}` })),
  links: [{ element_id: "a-1", from: "claimed", to: "notbuilt" }, { element_id: "a-2", from: "claimed", to: "failed" }],
};
const box = (markers: BoxMarker[], touch: WhereView["boxes"][string]["touch"] = "untouched", provisional = false) => ({ markers, claims: [], touch, provisional });
const where: WhereView = {
  ...emptyWhere(),
  boxes: {
    claimed: box(["claimed"], "claimed"),
    running: box(["claimed", "in-progress"], "claimed", true),
    notbuilt: box(["not-built"]),
    failed: box(["not-built-run-failed"]),
    unplanned: box(["not-planned"]),
    offslice: box(["claimed", "off-slice"], "claimed"),
    neighbour: box(["not-planned"], "neighbour"),
  },
  links: [{ element_id: "a-1", from: "claimed", to: "notbuilt", marker: "drawn-not-built" }, { element_id: "a-2", from: "claimed", to: "failed", marker: "link-unproven" }],
  builtNotDrawn: [{ from: "claimed", to: "offslice", run: "r1" }],
  unprovenArrows: [{ from: "claimed", to: "neighbour", element_id: "free-arrow" }],
  ghosts: [{ slug: "old", name: "Old", rect: { x: 1, y: 2, width: 30, height: 40 } }, { slug: "lost", name: "Lost", rect: null }],
  stillBuilding: 1,
  summary: "", drift: 0, runs: {}, components: {},
};

let root: Root | null = null;
let el: HTMLElement | null = null;
afterEach(() => { if (root) act(() => root!.unmount()); el?.remove(); root = el = null; });
async function render(node: React.ReactNode): Promise<HTMLElement> {
  el = document.createElement("div");
  document.body.appendChild(el);
  root = createRoot(el);
  await act(async () => { root!.render(node); });
  return el;
}

describe("whereOverlay (FCD-9)", () => {
  test("one glyph per box, each the vocabulary's: done, running, ring, cross — and the cross only for a failed run", async () => {
    const d = whereOverlay(where, rev);
    const html = await render(<>{d.overlay.map((o) => <div key={o.elementId} data-for={o.elementId}>{o.node}</div>)}</>);
    const glyph = (slug: string) => html.querySelector(`[data-for="e-${slug}"] [data-slot="where-glyph"]`);
    expect(glyph("claimed")!.getAttribute("data-marker")).toBe("claimed");
    expect(glyph("claimed")!.querySelector("svg")!.getAttribute("data-shape")).toBe("check");
    expect(glyph("running")!.getAttribute("data-marker")).toBe("in-progress");
    expect(glyph("notbuilt")!.querySelector("svg")!.getAttribute("data-shape")).toBe("ring");
    expect(glyph("failed")!.querySelector("svg")!.getAttribute("data-shape")).toBe("cross");
    expect([...html.querySelectorAll('svg[data-shape="cross"]')]).toHaveLength(1);
    // a box a still-running child marked is provisional: the outlined form
    expect(glyph("running")!.getAttribute("data-provisional")).toBe("true");
    expect(glyph("running")!.className).toContain("border-dashed");
    // every glyph states its rule in words
    expect(glyph("failed")!.getAttribute("aria-label")).toBe("FAILED: Not built: the run failed. Every run whose slice names this box failed.");
    // off-slice is a neutral badge; S3 point 3's words on unclaimed boxes
    expect(html.querySelector('[data-for="e-offslice"] [data-slot="where-off-slice"]')!.textContent).toBe("off-slice");
    expect(html.querySelector('[data-for="e-neighbour"] [data-slot="where-touch"]')!.textContent).toBe("neighbour");
    expect(html.querySelector('[data-for="e-unplanned"] [data-slot="where-touch"]')!.textContent).toBe("not touched");
    expect(html.querySelector('[data-for="e-claimed"] [data-slot="where-touch"]')).toBeNull();
    // never amber
    expect(html.innerHTML).not.toMatch(/attention|needs-input/);
  });

  test("marks: dim, dashed outline, path dash, unproven captions, the edge line and the ghost", () => {
    const { marks } = whereOverlay(where, rev);
    expect(marks.map((m) => `${m.kind}:${m.elementId ?? m.between?.join(">") ?? m.id}`)).toEqual([
      "dashed-outline:e-notbuilt", "dim:e-unplanned", "dim:e-neighbour",
      "path-dash:a-1", "caption:a-2", "edge-line:e-claimed>e-offslice", "caption:free-arrow", "ghost:ghost-old",
    ]);
    expect(marks.find((m) => m.kind === "ghost")!.rect).toEqual({ x: 1, y: 2, width: 30, height: 40 });
  });

  test("present keeps only built / drawn-not-built / built-not-drawn, nothing provisional", () => {
    const { overlay, marks } = whereOverlay(where, rev, "present");
    expect(overlay.map((o) => o.elementId)).toEqual(["e-claimed", "e-offslice"]);
    expect(marks.map((m) => m.kind)).toEqual(["path-dash", "edge-line"]);
  });
});

describe("Present's steps (FCD-5)", () => {
  test("no flows: every approved link in binding order; flows win when there are any", () => {
    expect(presentSteps({ flows: [] }, rev)).toEqual([
      { linkElement: "a-1", reaches: "notbuilt", flow: ALL_LINKS_FLOW, text: "CLAIMED → NOTBUILT" },
      { linkElement: "a-2", reaches: "failed", flow: ALL_LINKS_FLOW, text: "CLAIMED → FAILED" },
    ]);
    const steps = presentSteps({ flows: [{ id: "f", name: "Checkout", links: ["a-2"], steps: ["The API fails"] }] }, rev);
    expect(steps).toEqual([{ linkElement: "a-2", reaches: "failed", flow: "Checkout", text: "The API fails" }]);
  });
  test("a step highlights its arrow and notes the box it reaches", () => {
    const [step] = presentSteps({ flows: [] }, rev);
    expect(stepMarks(step, rev, []).map((m) => `${m.kind}:${m.elementId}`)).toEqual(["path-strong:a-1", "note:e-notbuilt"]);
    expect(stepMarks(undefined, rev, [])).toEqual([]);
  });
});

describe("overlay-place: the marks' geometry", () => {
  const view = { scrollX: 10, scrollY: -5, zoom: { value: 2 } };
  test("sceneRect and an arrow's path midpoint follow scroll and zoom", () => {
    expect(sceneRect({ x: 0, y: 5, width: 10, height: 20 }, view)).toEqual({ x: 20, y: 0, width: 20, height: 40 });
    // an L-shaped arrow: 100 across then 100 down → halfway is the corner
    expect(polylineMidpoint([{ x: 0, y: 0 }, { x: 100, y: 0 }, { x: 100, y: 100 }])).toEqual({ x: 100, y: 0 });
    expect(pathMidpoint({ id: "a", x: 0, y: 5, points: [[0, 0], [50, 0]] }, view)).toEqual({ x: 70, y: 0 });
    expect(pathMidpoint({ id: "a", x: 0, y: 0, points: [[0, 0]] }, view)).toBeNull();
  });
  test("edgeSegment runs edge to edge, not centre to centre", () => {
    const seg = edgeSegment({ id: "a", x: 0, y: 0, width: 100, height: 50 }, { id: "b", x: 300, y: 0, width: 100, height: 50 }, { scrollX: 0, scrollY: 0, zoom: { value: 1 } })!;
    expect(seg).toEqual([{ x: 100, y: 25 }, { x: 300, y: 25 }]);
    expect(edgeSegment(undefined, { id: "b" }, view)).toBeNull();
  });
  test("placeCaptions: none on a box, none on another caption", () => {
    const boxes = [{ x: 0, y: 0, width: 100, height: 100 }];
    const at = placeCaptions([{ id: "a", anchor: { x: 50, y: 50 }, width: 40, height: 20 }, { id: "b", anchor: { x: 50, y: 50 }, width: 40, height: 20 }], boxes);
    const r = (id: string) => ({ ...at[id]!, width: 40, height: 20 });
    const hit = (p: { x: number; y: number; width: number; height: number }, q: { x: number; y: number; width: number; height: number }) => p.x < q.x + q.width && q.x < p.x + p.width && p.y < q.y + q.height && q.y < p.y + p.height;
    expect(hit(r("a"), boxes[0]!)).toBe(false);
    expect(hit(r("b"), boxes[0]!)).toBe(false);
    expect(hit(r("a"), r("b"))).toBe(false);
    // a free anchor keeps its place, centred
    expect(placeCaptions([{ id: "c", anchor: { x: 500, y: 500 }, width: 40, height: 20 }], boxes)).toEqual({ c: { x: 480, y: 490 } });
  });

  test("placeCaptions: a caption on a wire moves beside it, and stays inside the canvas", () => {
    // a horizontal wire through the anchor: centred, the caption would hide its own arrow
    const wire = [{ x: 0, y: 300 }, { x: 600, y: 300 }];
    const p = placeCaptions([{ id: "w", anchor: { x: 300, y: 300 }, width: 60, height: 20 }], [], [wire])["w"]!;
    expect(segmentHitsRect(wire[0]!, wire[1]!, { ...p, width: 60, height: 20 })).toBe(false);
    // an anchor at the right edge: the caption comes back inside the bounds
    const bounds = { x: 0, y: 0, width: 400, height: 400 };
    const e = placeCaptions([{ id: "e", anchor: { x: 395, y: 100 }, width: 60, height: 20 }], [], [], bounds)["e"]!;
    expect(e.x + 60).toBeLessThanOrEqual(400);
    expect(segmentHitsRect({ x: 0, y: 0 }, { x: 10, y: 10 }, { x: 20, y: 20, width: 5, height: 5 })).toBe(false);
    expect(segmentHitsRect({ x: 0, y: 0 }, { x: 100, y: 100 }, { x: 40, y: 40, width: 5, height: 5 })).toBe(true);
  });
});

describe("ProofSection (R16): a claim's own commit", () => {
  const claim = (run: string, commit: string | null): ProofClaim => ({ run, component: "c", box: "claimed", weakest: commit ? "syntactic" : null, files: [], commit, status: commit ? "mapped" : "not-checked", ...(commit ? {} : { reason: `${run} recorded no commit` }) });
  const show = (g: ProofGroup) => render(<ProofSection proof={{ kind: "ready", proof: { groups: [g], crossRepo: "x" } }} where={where} />);
  test("one commit: on the group only, never repeated per claim", async () => {
    const html = await show({ workspace: "api", commits: ["aaaaaaaaaaaa1"], status: "mapped", claims: [claim("r1", "aaaaaaaaaaaa1"), claim("r2", "aaaaaaaaaaaa1")] });
    expect(html.querySelector('[data-slot="proof-commits"]')!.textContent).toBe("aaaaaaaaaa");
    expect(html.querySelectorAll('[data-slot="claim-commit"]')).toHaveLength(0);
  });
  test("two commits: the group lists both and each claim says its own; partial says what was not checked", async () => {
    const html = await show({ workspace: "api", commits: ["aaaaaaaaaaaa1", "bbbbbbbbbbbb2"], status: "partial", reason: "r3 recorded no commit", claims: [claim("r1", "aaaaaaaaaaaa1"), claim("r2", "bbbbbbbbbbbb2"), claim("r3", null)] });
    expect(html.querySelector('[data-slot="proof-commits"]')!.textContent).toBe("aaaaaaaaaa, bbbbbbbbbb");
    expect([...html.querySelectorAll('[data-slot="claim-commit"]')].map((e) => e.textContent!.trim())).toEqual(["aaaaaaaaaa", "bbbbbbbbbb"]);
    expect(html.querySelector('[data-slot="proof-group"]')!.getAttribute("data-status")).toBe("partial");
    expect(html.textContent).toContain("Partly checked. Not checked: r3 recorded no commit");
  });
});
