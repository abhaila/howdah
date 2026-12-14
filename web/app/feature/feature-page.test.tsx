/**
 * The Features list and the Feature page (HOW-114, T7; FCD-1–FCD-4, FCD-11, FCD-12, R9, R17).
 *
 * The browser talks to the REAL route handler: `fetch` is pointed at `handleFeatureRoute` over a
 * temp features dir built with web/feature.ts's own writes, so what the page shows is what the
 * server derived from a real feature log. The drawing is a stand-in (`Canvas` prop) that reports
 * the scene it was handed and an api that records select/scrollTo — the real Excalidraw host is
 * pinned in overlay.test.tsx and tools/visual.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { allShortcuts, installShortcuts, resetShortcutsForTest } from "@/lib/shortcuts";
import { approve, bindBox, bindLink, claimAndLaunchPlan, createFeature, handleFeatureRoute, saveScene, STARTING_MS, type FeatureCtx, type RunInfo } from "../../feature";
import { planRunId } from "../../../core/feature";
import { EventLog } from "../../../log/write";
import type { CanvasApi, CanvasScene, FeatureCanvasProps } from "./excalidraw-host";
import { keptKey, type KeptCopy } from "./autosave";
import { ConflictNotice, FeaturePage, mergeOutlines, openingTab, tabKey } from "../screens/feature";
import { featureInput } from "../../../core/feature";
import { FeaturesList } from "../screens/features";
import type { FeatureRunStatus } from "../../../core/feature";

let dir = "";
let ctx: FeatureCtx;
const runInfo = new Map<string, RunInfo>();
let root: Root | null = null;
let host: HTMLElement | null = null;
const realFetch = globalThis.fetch;
const realWidth = window.innerWidth;
let failList = false;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "howdah-feature-page-"));
  ctx = { featuresDir: join(dir, "features"), runsDir: join(dir, "runs"), workspaceNames: () => ["app", "api"], runInfo: (id) => runInfo.get(id) ?? null };
  runInfo.clear();
  failList = false;
  // happy-dom's window is 1024 wide, under FCD-11's 1100: the side panel needs a desktop window
  Object.defineProperty(window, "innerWidth", { configurable: true, value: 1440 });
  resetShortcutsForTest();
  try { sessionStorage.clear(); localStorage.clear(); } catch { /* none */ }
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const req = input instanceof Request ? input : new Request(new URL(String(input), "http://127.0.0.1:4711"), init);
    const url = new URL(req.url);
    if (failList && url.pathname === "/api/features") return new Response(JSON.stringify({ error: "disk on fire" }), { status: 500 });
    return (await handleFeatureRoute(req, url, ctx)) ?? new Response("[]", { headers: { "content-type": "application/json" } });
  }) as unknown as typeof fetch;
});
afterEach(() => {
  if (root) act(() => root!.unmount());
  host?.remove();
  root = host = null;
  globalThis.fetch = realFetch;
  Object.defineProperty(window, "innerWidth", { configurable: true, value: realWidth });
  rmSync(dir, { recursive: true, force: true });
});

async function mount(node: React.ReactNode): Promise<HTMLElement> {
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
  await act(async () => { root!.render(node); });
  for (let i = 0; i < 6; i++) await act(async () => { await Bun.sleep(10); });
  return host;
}

const rect = (id: string, x = 0) => ({ id, type: "rectangle", x, y: 0, width: 100, height: 60, version: 1, versionNonce: 1 });
const arrow = (id: string, from: string | null, to: string | null) => ({ id, type: "arrow", x: 0, y: 0, width: 50, height: 0, version: 1, versionNonce: 1, startBinding: from ? { elementId: from } : null, endBinding: to ? { elementId: to } : null });

function feature(name: string): string {
  const r = createFeature(ctx.featuresDir, { name, goal: `Build ${name}`, workspaces: ["app"] }, ctx.workspaceNames());
  if (!r.ok) throw new Error(r.error);
  return r.id;
}
async function drawn(id: string, elements: Record<string, unknown>[], base: string | null = null): Promise<string> {
  const r = await saveScene(ctx.featuresDir, id, { base_hash: base, elements, files: {} });
  if (r.status !== 200) throw new Error(JSON.stringify(r.body));
  return (r.body as { scene_hash: string }).scene_hash;
}
function addRun(runId: string, featureId: string, boxes: string[], status: FeatureRunStatus) {
  mkdirSync(join(ctx.runsDir, runId), { recursive: true });
  writeFileSync(join(ctx.runsDir, runId, "run.jsonl"), JSON.stringify({ seq: 1, ts: "2026-12-01T00:00:00Z", type: "run-started", graph: "implement-ticket", inputs: { feature: { id: featureId, boxes } } }) + "\n");
  runInfo.set(runId, { status, graph: "implement-ticket", name: runId, goal: runId });
}

/** a feature approved at revision 1 with API → DB, so Build has a picture */
async function approvedFeature(name: string): Promise<string> {
  const id = feature(name);
  const hash = await drawn(id, [rect("e-api"), rect("e-db", 300), arrow("e-ar", "e-api", "e-db")]);
  bindBox(ctx.featuresDir, id, { element_id: "e-api", name: "API" });
  bindBox(ctx.featuresDir, id, { element_id: "e-db", name: "DB" });
  bindLink(ctx.featuresDir, id, { element_id: "e-ar" });
  const a = approve(ctx.featuresDir, id, { scene_hash: hash });
  if (a.status !== 200) throw new Error(JSON.stringify(a.body));
  return id;
}

/** the stand-in drawing: records what it was handed, and an api that records what was asked */
function fakeCanvas() {
  const calls: string[] = [];
  const seen: Array<Omit<FeatureCanvasProps, "host">> = [];
  function Canvas(props: Omit<FeatureCanvasProps, "host">) {
    seen.push(props);
    const api: CanvasApi = {
      select: (id) => calls.push(`select ${id}`),
      scrollTo: (id) => calls.push(`scrollTo ${id}`),
      getScene: () => props.initialScene,
      exportPng: async () => { calls.push("exportPng"); return new Blob(["png"], { type: "image/png" }); },
      insert: () => [],
    };
    // once, the way the real host hands its api over
    if (seen.length === 1) queueMicrotask(() => props.onReady?.(api));
    return <div data-slot="fake-canvas" data-readonly={props.readOnly ? "true" : "false"} data-elements={props.initialScene.elements.map((e) => e.id).join(",")} />;
  }
  return { Canvas, calls, seen };
}

describe("the Features list (FCD-2)", () => {
  test("waiting on you first, then the latest update; closed features fold away", async () => {
    const quiet = feature("Quiet");
    const waiting = await approvedFeature("Waiting");
    addRun("run-w", waiting, ["api"], "needs-input");
    const shut = feature("Shut");
    await act(async () => { await handleFeatureRoute(new Request(`http://x/api/features/${shut}/close`, { method: "POST", body: "{}" }), new URL(`http://x/api/features/${shut}/close`), ctx); });
    const el = await mount(<FeaturesList />);
    const rows = [...el.querySelectorAll('[role="list"][aria-label="Features"] a')].map((a) => a.getAttribute("href"));
    expect(rows).toEqual([`/features/${waiting}`, `/features/${quiet}`]);
    expect(el.textContent).toContain("Closed");
    expect(el.querySelector(`a[href="/features/${shut}"]`)).toBeNull(); // folded until opened
  });

  test("no features: the first-visit sentence and a way to make one", async () => {
    const el = await mount(<FeaturesList />);
    expect(el.textContent).toContain("Draw a feature before you build it.");
    expect([...el.querySelectorAll("button")].some((b) => b.textContent!.includes("New feature"))).toBe(true);
  });

  test("a failed load says so in the server's words and offers Retry", async () => {
    failList = true;
    const el = await mount(<FeaturesList />);
    expect(el.querySelector('[data-slot="features-error"]')!.textContent).toBe("disk on fire");
    failList = false;
    const retry = [...el.querySelectorAll("button")].find((b) => b.textContent === "Retry")!;
    await act(async () => { retry.click(); await Bun.sleep(20); });
    expect(el.querySelector('[data-slot="features-error"]')).toBeNull();
  });
});

describe("the Feature page (FCD-1)", () => {
  test("the opening tab follows the phase, and the last tab visited in the session wins", () => {
    const none = { getItem: () => null };
    expect(openingTab("f", "drawing", none)).toBe("plan");
    expect(openingTab("f", "approved", none)).toBe("plan");
    expect(openingTab("f", "building", none)).toBe("build");
    // HOW-116 (FCD-1): every child terminal → Review; the URL and the session still win
    expect(openingTab("f", "ready", none)).toBe("review");
    expect(openingTab("f", "building", none, "review")).toBe("review");
    expect(openingTab("f", "ready", { getItem: () => "build" })).toBe("build");
    expect(openingTab("f", "building", { getItem: (k: string) => (k === tabKey("f") ? "plan" : null) })).toBe("plan");
  });

  test("Approve is disabled while the picture is broken, and each problem is named (R17)", async () => {
    const id = feature("Broken");
    const h = await drawn(id, [rect("e-api"), rect("e-db", 300), arrow("e-ar", "e-api", "e-db")]);
    bindBox(ctx.featuresDir, id, { element_id: "e-api", name: "API" });
    bindBox(ctx.featuresDir, id, { element_id: "e-db", name: "DB" });
    // then DB is deleted from the drawing, which leaves the arrow's far end loose
    expect(bindLink(ctx.featuresDir, id, { element_id: "e-ar" }).status).toBe(200);
    await drawn(id, [rect("e-api"), arrow("e-ar", "e-api", null)], h);
    const { Canvas } = fakeCanvas();
    const el = await mount(<FeaturePage id={id} Canvas={Canvas} />);
    expect(el.querySelector('[data-screen="feature"]')!.getAttribute("data-tab")).toBe("plan");
    const approveButton = el.querySelector<HTMLButtonElement>('[data-slot="approve"]')!;
    expect(approveButton.textContent).toContain("Approve revision 1");
    expect(approveButton.disabled || approveButton.getAttribute("aria-disabled") === "true").toBe(true);
    const problems = el.querySelector('[data-slot="approval-problems"]')!.textContent!;
    expect(problems).toContain("DB");
    expect(el.querySelectorAll('[data-slot="approval-problems"] li').length).toBe(2); // the missing box, the loose arrow
  });

  test("a bound box in the panel selects and scrolls to its shape on the canvas (FC-2)", async () => {
    const id = feature("Selectable");
    await drawn(id, [rect("e-api")]);
    bindBox(ctx.featuresDir, id, { element_id: "e-api", name: "API" });
    const { Canvas, calls } = fakeCanvas();
    const el = await mount(<FeaturePage id={id} Canvas={Canvas} />);
    expect(el.querySelector('[data-slot="fake-canvas"]')!.getAttribute("data-elements")).toBe("e-api");
    const row = el.querySelector<HTMLElement>('[data-testid="box-api"]')!;
    await act(async () => { row.click(); });
    // HOW-126: the saved scene's PNG is exported once for the co-pilot (uploadPreview) — not a selection
    expect(calls.filter((c) => c !== "exportPng")).toEqual(["select e-api", "scrollTo e-api"]);
  });

  test("Build: the approved picture read-only, and a run waiting on you opens at its ask (FCD-4)", async () => {
    const id = await approvedFeature("Building");
    addRun("run-a", id, ["api"], "running");
    addRun("run-b", id, ["api"], "needs-input");
    addRun("run-c", id, ["db"], "done");
    const { Canvas, seen } = fakeCanvas();
    const el = await mount(<FeaturePage id={id} Canvas={Canvas} />);
    expect(el.querySelector('[data-screen="feature"]')!.getAttribute("data-tab")).toBe("build");
    expect(el.querySelector('[data-slot="fake-canvas"]')!.getAttribute("data-readonly")).toBe("true");
    expect(seen.at(-1)!.overlay!.map((o) => o.elementId).sort()).toEqual(["e-api", "e-db"]);
    const waiting = el.querySelector('[data-slot="build-waiting"]')!;
    expect(waiting.querySelector("a")!.getAttribute("href")).toBe("/run/run-b#needs-input");
    // the header keeps the ask in view, so a closed drawer never hides it (FCD-11)
    expect(el.querySelector('[data-slot="feature-waiting"]')!.getAttribute("href")).toBe("/run/run-b#needs-input");
  });

  test("under 1100px of pane the panel is the drawer; at 1440 it stands beside the canvas (FCD-11)", async () => {
    const id = feature("Narrow");
    Object.defineProperty(window, "innerWidth", { configurable: true, value: 1000 });
    const { Canvas } = fakeCanvas();
    let el = await mount(<FeaturePage id={id} Canvas={Canvas} />);
    expect(el.querySelector('[data-screen="feature"]')!.getAttribute("data-panel")).toBe("drawer");
    expect(el.querySelector('[data-slot="feature-panel"]')).toBeNull();
    act(() => root!.unmount()); host!.remove(); root = null;
    resetShortcutsForTest();
    Object.defineProperty(window, "innerWidth", { configurable: true, value: 1440 });
    el = await mount(<FeaturePage id={id} Canvas={fakeCanvas().Canvas} />);
    expect(el.querySelector('[data-screen="feature"]')!.getAttribute("data-panel")).toBe("side");
    expect(el.querySelector('[data-slot="feature-panel"]')).not.toBeNull();
  });

  test("the ? sheet says what Esc, Tab and B do inside the drawing (FCD-12)", async () => {
    const id = feature("Keys");
    await mount(<FeaturePage id={id} Canvas={fakeCanvas().Canvas} />);
    const rows = allShortcuts().filter((s) => s.scope === "Feature drawing");
    expect(rows.map((r) => r.keys)).toEqual(["mod+k", "escape", "tab", "b"]);
    expect(rows.find((r) => r.keys === "escape")!.label).toBe("Step out: text editing, then selection, then tool, then the drawing");
  });

  test("an unknown feature is said in words, with the way back", async () => {
    const el = await mount(<FeaturePage id="no-such-feature" Canvas={fakeCanvas().Canvas} />);
    expect(el.textContent).toContain("There is no feature with this id.");
    expect(el.querySelector('a[href="/features"]')).not.toBeNull();
  });
});

describe("a save refused because another tab saved first (R9)", () => {
  test("the line says so, offers Reload, and this tab's copy as a .excalidraw download", async () => {
    const reloads: number[] = [];
    const created: Blob[] = [];
    const realCreate = URL.createObjectURL;
    URL.createObjectURL = ((b: Blob) => { created.push(b); return "blob:howdah/copy"; }) as typeof URL.createObjectURL;
    try {
      const drawing = { elements: [rect("e-1")], files: {} } as unknown as CanvasScene;
      const el = await mount(<ConflictNotice drawing={drawing} featureName="Checkout" onReload={() => reloads.push(1)} />);
      expect(el.textContent).toContain("This drawing changed in another tab");
      const dl = el.querySelector<HTMLAnchorElement>('[data-slot="download-copy"]')!;
      expect(dl.getAttribute("href")).toBe("blob:howdah/copy");
      expect(dl.getAttribute("download")).toBe("Checkout.excalidraw");
      const file = JSON.parse(await created[0]!.text()) as { type: string; elements: Array<{ id: string }> };
      expect(file.type).toBe("excalidraw");
      expect(file.elements.map((e) => e.id)).toEqual(["e-1"]);
      const reload = [...el.querySelectorAll("button")].find((b) => b.textContent!.includes("Reload"))!;
      await act(async () => { reload.click(); });
      expect(reloads).toEqual([1]);
    } finally {
      URL.createObjectURL = realCreate;
    }
  });
});

describe("Plan → Build → Plan keeps the drawing (HOW-119)", () => {
  /** every scene the page PUT, in order */
  function recordPuts(): Array<{ elements: Array<{ id: string }> }> {
    const puts: Array<{ elements: Array<{ id: string }> }> = [];
    const inner = globalThis.fetch;
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const req = input instanceof Request ? input : new Request(new URL(String(input), "http://127.0.0.1:4711"), init);
      if (req.method === "PUT" && new URL(req.url).pathname.endsWith("/scene")) puts.push(await req.clone().json());
      return inner(req);
    }) as unknown as typeof fetch;
    return puts;
  }
  /** like Excalidraw: a mounted drawing reports the scene it was handed through onChange */
  function echoingCanvas() {
    const seen: Array<Omit<FeatureCanvasProps, "host">> = [];
    function Canvas(props: Omit<FeatureCanvasProps, "host">) {
      seen.push(props);
      const { useEffect } = require("react") as typeof import("react");
      useEffect(() => {
        props.onReady?.({ select: () => {}, scrollTo: () => {}, getScene: () => props.initialScene, exportPng: async () => new Blob([]), insert: () => [] });
        props.onSceneChange?.(props.initialScene);
      }, []);
      return <div data-slot="fake-canvas" data-elements={props.initialScene.elements.map((e) => e.id).join(",")} />;
    }
    return { Canvas, seen };
  }
  async function switchTab(el: HTMLElement, name: "Plan" | "Build") {
    const tab = [...el.querySelectorAll<HTMLElement>('[role="tab"]')].find((t) => t.textContent!.includes(name))!;
    await act(async () => { tab.click(); });
    for (let i = 0; i < 6; i++) await act(async () => { await Bun.sleep(10); });
    expect(el.querySelector('[data-screen="feature"]')!.getAttribute("data-tab")).toBe(name.toLowerCase());
  }
  const edited = { elements: [{ ...rect("e-1"), version: 2, versionNonce: 2 }, rect("e-2", 300)], files: {} } as unknown as CanvasScene;
  const idle = async () => { await act(async () => { await Bun.sleep(2400); }); };

  test("a saved edit: the remounted canvas shows it, and no save carries fewer elements", async () => {
    const id = feature("Round trip");
    const puts = recordPuts();
    const { Canvas, seen } = echoingCanvas();
    const el = await mount(<FeaturePage id={id} Canvas={Canvas} />);
    expect(el.querySelector('[data-screen="feature"]')!.getAttribute("data-tab")).toBe("plan");
    await act(async () => { seen.at(-1)!.onSceneChange!(edited); });
    await idle();
    expect(puts.at(-1)!.elements.map((e) => e.id)).toEqual(["e-1", "e-2"]);
    await switchTab(el, "Build");
    await switchTab(el, "Plan");
    await idle();
    // the stale drawing the page opened on must never be saved over the edit
    expect(puts.map((p) => p.elements.length).filter((n) => n < 2)).toEqual([]);
    expect(el.querySelector('[data-slot="fake-canvas"]')!.getAttribute("data-elements")).toBe("e-1,e-2");
    const after = await (await globalThis.fetch(`/api/features/${id}/scene`)).json() as { elements: unknown[] };
    expect(after.elements.length).toBe(2);
  }, 15000);

  test("a pending edit at the switch is neither lost nor overwritten", async () => {
    const id = feature("Pending trip");
    const puts = recordPuts();
    const { Canvas, seen } = echoingCanvas();
    const el = await mount(<FeaturePage id={id} Canvas={Canvas} />);
    await act(async () => { seen.at(-1)!.onSceneChange!(edited); });
    await switchTab(el, "Build");
    await switchTab(el, "Plan");
    await idle();
    // the stale drawing the page opened on must never be saved over the edit
    expect(puts.map((p) => p.elements.length).filter((n) => n < 2)).toEqual([]);
    expect(el.querySelector('[data-slot="fake-canvas"]')!.getAttribute("data-elements")).toBe("e-1,e-2");
    const after = await (await globalThis.fetch(`/api/features/${id}/scene`)).json() as { elements: unknown[] };
    expect(after.elements.length).toBe(2);
  }, 15000);

  test("Restore a kept copy: a round trip before it does not cover it, and one after it keeps its edits", async () => {
    const id = feature("Restored trip");
    await drawn(id, [rect("e-1")]);
    const keptCopy: KeptCopy = { base: null, elements: [rect("k-1"), rect("k-2", 300)], files: {}, at: "2026-12-13T00:00:00Z" };
    localStorage.setItem(keptKey(id), JSON.stringify(keptCopy));
    const puts = recordPuts();
    const { Canvas, seen } = echoingCanvas();
    const el = await mount(<FeaturePage id={id} Canvas={Canvas} />);
    const shown = () => el.querySelector('[data-slot="fake-canvas"]')!.getAttribute("data-elements");
    expect(el.querySelector('[data-slot="kept-copy"]')).not.toBeNull();
    // an edit, and a round trip, before Restore: Plan comes back on the edit
    await act(async () => { seen.at(-1)!.onSceneChange!({ elements: [{ ...rect("e-1"), version: 2, versionNonce: 2 }, rect("e-9", 600)], files: {} } as unknown as CanvasScene); });
    await switchTab(el, "Build");
    await switchTab(el, "Plan");
    expect(shown()).toBe("e-1,e-9");
    // Restore loads a new drawing: the snapshot from before it must not cover the kept copy
    const restore = [...el.querySelectorAll<HTMLElement>("button")].find((b) => b.textContent === "Restore it")!;
    await act(async () => { restore.click(); });
    for (let i = 0; i < 6; i++) await act(async () => { await Bun.sleep(10); });
    expect(shown()).toBe("k-1,k-2");
    // an edit to the restored copy survives the next round trip, pending at the switch
    await act(async () => { seen.at(-1)!.onSceneChange!({ elements: [rect("k-1"), rect("k-2", 300), rect("k-3", 600)], files: {} } as unknown as CanvasScene); });
    await switchTab(el, "Build");
    await switchTab(el, "Plan");
    expect(shown()).toBe("k-1,k-2,k-3");
    await idle();
    expect(puts.at(-1)!.elements.map((e) => e.id)).toEqual(["k-1", "k-2", "k-3"]);
    // nothing older than the restored copy was ever saved over it after Restore
    const sinceRestore = puts.slice(puts.findIndex((p) => p.elements.some((e) => e.id.startsWith("k-"))));
    expect(sinceRestore.map((p) => p.elements.length).filter((n) => n < 3)).toEqual([]);
    const after = await (await globalThis.fetch(`/api/features/${id}/scene`)).json() as { elements: Array<{ id: string }> };
    expect(after.elements.map((e) => e.id)).toEqual(["k-1", "k-2", "k-3"]);
  }, 15000);
});

/**
 * HOW-115 (FCD-4, DT6): after Approve the plan run is claimed and started; once it parks on its
 * proposal the page points at that ask — the header and the panel's top row — and rings the
 * boxes each proposed slice names. It never draws the approval card itself.
 */
describe("after Approve: the plan's ask is one key away, never copied (FCD-4, DT6)", () => {
  /** an approved feature whose plan was claimed and started, parked on a proposal */
  async function planning(opts: { started?: boolean } = {}): Promise<{ id: string; runId: string; spawned: string[][] }> {
    const id = await approvedFeature("Billing");
    const spawned: string[][] = [];
    const r = claimAndLaunchPlan({ featuresDir: ctx.featuresDir, runsDir: ctx.runsDir, repoNames: () => ["app"], spawnRun: (argv) => void spawned.push(argv) }, id);
    if (r.status !== 200) throw new Error(JSON.stringify(r.body));
    const runId = planRunId(id, 1);
    if (opts.started === false) return { id, runId, spawned };
    mkdirSync(join(ctx.runsDir, runId), { recursive: true });
    const log = new EventLog(join(ctx.runsDir, runId, "run.jsonl"));
    log.append({ type: "run-started", graph: "plan-feature", inputs: { feature: JSON.stringify({ id, boxes: [{ slug: "api", name: "API" }, { slug: "db", name: "DB" }] }) }, pinned_prompts: {} } as never);
    log.append({
      type: "ghost-proposed", node: "plan.propose", approval: "plan.approve", proposal_id: 1, proposal_hash: "h", manifest_hash: null, fingerprint: null,
      proposal: { feature: "Billing", slices: [{ id: "s-api", title: "Billing endpoint", boxes: ["api"], neighbours: ["db"] }, { id: "s-wire", title: "Wiring", boxes: [] }], out_of_scope: [], risks: [] },
    } as never);
    log.append({ type: "attention-raised", node: "plan.approve", visit: 1, reason: "approve the plan", code: "awaiting-approval" } as never);
    runInfo.set(runId, { status: "needs-input", graph: "plan-feature", name: "Plan Billing", goal: "Build Billing" });
    return { id, runId, spawned };
  }

  test("the header reads Planning · waiting on you and links to the plan run's ask; no card is drawn here", async () => {
    const { id, runId } = await planning();
    const { Canvas, seen } = fakeCanvas();
    const el = await mount(<FeaturePage id={id} Canvas={Canvas} />);
    const phase = el.querySelector<HTMLAnchorElement>('[data-slot="feature-phase"]')!;
    expect(phase.tagName).toBe("A");
    expect(phase.getAttribute("href")).toBe(`/run/${runId}#needs-input`);
    // the gap is the link's flex gap, so the words are "Planning" then "· waiting on you"
    expect(phase.textContent).toBe("Planning· waiting on you");
    expect(phase.getAttribute("aria-label")).toBe("Planning, waiting on you: open the plan's ask");
    // the plan run is the only one waiting, so there is no second "waiting" link
    expect(el.querySelector('[data-slot="feature-waiting"]')).toBeNull();
    // the amber is said once: the plan run lists every box but lends none its glyph, and the
    // panel names it once, at the top
    expect(seen.at(-1)!.overlay).toEqual([]);
    expect(el.querySelectorAll(`[data-slot="feature-panel"] a[href^="/run/${runId}"]`)).toHaveLength(1);
    // never a copy of the card: no approval controls, and the deep-link target is the run's alone
    expect(el.querySelector("#needs-input")).toBeNull();
    expect([...el.querySelectorAll("button")].some((b) => /^(Approve|Send feedback)$/.test(b.textContent ?? ""))).toBe(false);
  });

  test("the panel's first row is the plan's ask in parkSummary's words, and A goes there", async () => {
    const { id, runId } = await planning();
    const el = await mount(<FeaturePage id={id} Canvas={fakeCanvas().Canvas} />);
    const block = el.querySelector('[data-slot="plan-status"]')!;
    expect(block.getAttribute("data-launch")).toBe("launched");
    const row = block.querySelector<HTMLAnchorElement>('[data-slot="plan-ask"]')!;
    expect(row.getAttribute("href")).toBe(`/run/${runId}#needs-input`);
    expect(row.getAttribute("data-needs-input")).toBe("true");
    expect(row.textContent).toContain("in the plan run");
    // it is the FIRST thing in the panel (planning opens Build)
    expect(el.querySelector('[data-slot="build-panel"]')!.firstElementChild!.contains(block)).toBe(true);
    const ask = allShortcuts().find((s) => s.id === "feature.ask")!;
    expect(ask.keys).toBe("a");
    expect(ask.disabled).toBeFalsy();
  });

  test("the proposed slices' boxes are ringed; selecting a slice makes its boxes' rings solid", async () => {
    const { id } = await planning();
    const { Canvas, seen } = fakeCanvas();
    const el = await mount(<FeaturePage id={id} Canvas={Canvas} />);
    expect(seen.at(-1)!.outlines!.map((o) => [o.elementId, !!o.strong])).toEqual([["e-api", false]]);
    const rows = [...el.querySelectorAll<HTMLElement>("[data-slice]")];
    expect(rows.map((r) => r.textContent)).toEqual(["Billing endpointChanges API", "WiringChanges no box"]);
    await act(async () => { rows[0]!.click(); });
    expect(seen.at(-1)!.outlines!.map((o) => [o.elementId, !!o.strong])).toEqual([["e-api", true]]);
    expect(el.querySelector('[data-slice="s-api"]')!.getAttribute("aria-pressed")).toBe("true");
    await act(async () => { el.querySelector<HTMLElement>('[data-slice="s-api"]')!.click(); });
    expect(seen.at(-1)!.outlines!.map((o) => !!o.strong)).toEqual([false]);
  });

  test("a claim whose run never started says Launch did not start, and Retry starts it once", async () => {
    const realNow = Date.now;
    const { id } = await planning({ started: false });
    // past the minute a fresh claim is given to start
    Date.now = () => realNow() + STARTING_MS + 1000;
    const spawned: string[][] = [];
    ctx = { ...ctx, repoNames: () => ["app"], spawnRun: (argv) => void spawned.push(argv) };
    try {
      const el = await mount(<FeaturePage id={id} Canvas={fakeCanvas().Canvas} />);
      const block = el.querySelector('[data-slot="plan-status"]')!;
      expect(block.getAttribute("data-launch")).toBe("unknown");
      expect(block.textContent).toContain("Launch did not start");
      const retry = [...block.querySelectorAll("button")].find((b) => b.textContent === "Retry")!;
      await act(async () => { retry.click(); });
      for (let i = 0; i < 4; i++) await act(async () => { await Bun.sleep(10); });
      expect(spawned).toHaveLength(1);
      expect(spawned[0]!.slice(0, 2)).toEqual(["run", "plan-feature"]);
    } finally {
      Date.now = realNow;
    }
  });
});

/**
 * HOW-124 (feature-copilot.md CP-3): the co-pilot's Picture section beside the Plan panel — the
 * structural gaps in the live drawing, counted per kind, ringed through the overlay when a kind
 * is selected, and listed (never blocking) in Approve's confirm.
 */
describe("the co-pilot's Picture checks (HOW-124)", () => {
  const label = (id: string, text: string, containerId: string) => ({ id, type: "text", text, containerId, x: 0, y: 0, width: 20, height: 10, version: 1, versionNonce: 1 });
  /** API → DB, bound and linked: with a label on the arrow it has no gaps; without, one */
  async function linked(name: string, labelled: boolean): Promise<string> {
    const id = feature(name);
    await drawn(id, [rect("e-api"), label("t-api", "API", "e-api"), rect("e-db", 300), label("t-db", "DB", "e-db"), arrow("e-ar", "e-api", "e-db"), ...(labelled ? [label("t-ar", "rows", "e-ar")] : [])]);
    bindBox(ctx.featuresDir, id, { element_id: "e-api", name: "API" });
    bindBox(ctx.featuresDir, id, { element_id: "e-db", name: "DB" });
    bindLink(ctx.featuresDir, id, { element_id: "e-ar" });
    return id;
  }
  const count = (el: HTMLElement, kind: string) => {
    const b = el.querySelector(`[data-slot="copilot-list"] [data-kind="${kind}"]`);
    return b ? Number(b.lastElementChild!.textContent) : 0;
  };
  function recordPosts(): string[] {
    const posts: string[] = [];
    const inner = globalThis.fetch;
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const req = input instanceof Request ? input : new Request(new URL(String(input), "http://127.0.0.1:4711"), init);
      if (req.method === "POST") posts.push(new URL(req.url).pathname);
      return inner(req);
    }) as unknown as typeof fetch;
    return posts;
  }

  test("a 300px Co-pilot column stands right of the Plan panel, and only on Plan", async () => {
    const id = await linked("Column", false);
    const el = await mount(<FeaturePage id={id} Canvas={fakeCanvas().Canvas} />);
    const panel = el.querySelector('[data-slot="feature-panel"]')!;
    const column = el.querySelector('[data-slot="copilot-column"]')!;
    expect(column.className).toContain("w-[300px]");
    expect(panel.nextElementSibling).toBe(column);
    expect(column.querySelector('[data-slot="copilot-panel"]')!.textContent).toContain("Picture");
    expect(count(el, "arrow-no-label")).toBe(1);
    const build = [...el.querySelectorAll<HTMLElement>('[role="tab"]')].find((t) => t.textContent!.includes("Build"))!;
    await act(async () => { build.click(); });
    expect(el.querySelector('[data-slot="copilot-column"]')).toBeNull();
  });

  test("between 1100 and 1350px of pane it sits at the foot of the Plan panel, so the canvas keeps its room", async () => {
    Object.defineProperty(window, "innerWidth", { configurable: true, value: 1200 });
    const id = await linked("Middle", false);
    const el = await mount(<FeaturePage id={id} Canvas={fakeCanvas().Canvas} />);
    expect(el.querySelector('[data-slot="copilot-column"]')).toBeNull();
    const inPanel = el.querySelector('[data-slot="feature-panel"] [data-slot="copilot-panel"]')!;
    expect(inPanel).not.toBeNull();
    expect(inPanel.parentElement!.lastElementChild).toBe(inPanel);
  });

  test("under 1100px the Picture section is in the drawer, after the Plan panel", async () => {
    Object.defineProperty(window, "innerWidth", { configurable: true, value: 1000 });
    const id = await linked("Drawer", false);
    const el = await mount(<FeaturePage id={id} Canvas={fakeCanvas().Canvas} />);
    expect(el.querySelector('[data-slot="copilot-column"]')).toBeNull();
    const p = allShortcuts().find((s) => s.id === "feature.copilot")!;
    await act(async () => { p.run!(); await Bun.sleep(30); });
    const panel = document.querySelector('[data-slot="copilot-panel"]');
    expect(panel).not.toBeNull();
    expect(document.activeElement?.getAttribute("data-kind")).toBe("arrow-no-label");
  });

  test("the counts follow the drawing: a scene change re-runs the checks", async () => {
    const id = await linked("Live", true);
    const { Canvas, seen } = fakeCanvas();
    const el = await mount(<FeaturePage id={id} Canvas={Canvas} />);
    expect(el.querySelector('[data-slot="copilot-clean"]')!.textContent).toBe("No gaps in the picture.");
    const next = { elements: [...seen.at(-1)!.initialScene.elements, { id: "free", type: "text", text: "Query", x: 900, y: 900, width: 40, height: 10, containerId: null }], files: {} } as unknown as CanvasScene;
    await act(async () => { seen.at(-1)!.onSceneChange!(next); await Bun.sleep(300); });
    expect(count(el, "text-floating")).toBe(1);
    expect(el.querySelector('[data-slot="copilot-clean"]')).toBeNull();
  });

  test("selecting a kind rings exactly its shapes through the overlay and scrolls to the first", async () => {
    const id = await linked("Rings", false);
    const { Canvas, seen, calls } = fakeCanvas();
    const el = await mount(<FeaturePage id={id} Canvas={Canvas} />);
    expect((seen.at(-1)!.outlines ?? []).filter((o) => o.kind === "gap")).toEqual([]);
    const row = el.querySelector<HTMLElement>('[data-kind="arrow-no-label"]')!;
    await act(async () => { row.click(); });
    expect(row.getAttribute("aria-pressed")).toBe("true");
    const gaps = seen.at(-1)!.outlines!.filter((o) => o.kind === "gap");
    expect(gaps.map((o) => [o.elementId, !!o.strong])).toEqual([["e-ar", true]]);
    expect(gaps[0]!.label).toContain('"API" → "DB"');
    expect(calls).toContain("scrollTo e-ar");
    await act(async () => { row.click(); });
    expect((seen.at(-1)!.outlines ?? []).filter((o) => o.kind === "gap")).toEqual([]);
  });

  test("mergeOutlines keeps one ring per element, the gap's winning", () => {
    const plan = [{ elementId: "a", label: "plan a" }, { elementId: "b", label: "plan b" }];
    const gaps = [{ elementId: "b", label: "gap b", strong: true, kind: "gap" as const }];
    expect(mergeOutlines(plan, gaps).map((o) => o.label)).toEqual(["gap b", "plan a"]);
    expect(mergeOutlines(plan, [])).toBe(plan);
  });

  test("Approve with gaps asks first, listing them, and approves anyway when told to", async () => {
    const id = await linked("Gappy", false);
    const posts = recordPosts();
    const el = await mount(<FeaturePage id={id} Canvas={fakeCanvas().Canvas} />);
    const approveButton = el.querySelector<HTMLButtonElement>('[data-slot="approve"]')!;
    expect(approveButton.disabled).toBe(false); // gaps never block (R17 is approvalProblems' alone)
    await act(async () => { approveButton.click(); });
    const dialog = el.querySelector("dialog")!;
    expect(dialog.textContent).toContain("Approve revision 1?");
    expect(dialog.textContent).toContain("The picture still has gaps.");
    expect([...dialog.querySelectorAll('[data-slot="approve-gaps"] li')].map((li) => li.textContent)).toEqual(["Arrows that don't say what travels1"]);
    expect(posts.filter((p) => p.endsWith("/approve"))).toEqual([]);
    const back = [...dialog.querySelectorAll("button")].find((b) => b.textContent === "Back to the drawing")!;
    await act(async () => { back.click(); });
    expect(posts.filter((p) => p.endsWith("/approve"))).toEqual([]);
    await act(async () => { approveButton.click(); });
    await act(async () => { el.querySelector<HTMLElement>('[data-slot="approve-anyway"]')!.click(); });
    for (let i = 0; i < 6; i++) await act(async () => { await Bun.sleep(10); });
    expect(posts.filter((p) => p.endsWith("/approve"))).toHaveLength(1);
  });

  test("Approve with no gaps approves at once, with no dialog", async () => {
    const id = await linked("Clean", true);
    const posts = recordPosts();
    const el = await mount(<FeaturePage id={id} Canvas={fakeCanvas().Canvas} />);
    await act(async () => { el.querySelector<HTMLButtonElement>('[data-slot="approve"]')!.click(); });
    for (let i = 0; i < 6; i++) await act(async () => { await Bun.sleep(10); });
    expect(posts.filter((p) => p.endsWith("/approve"))).toHaveLength(1);
    expect(el.querySelector("dialog[open]")).toBeNull();
  });

  /** HOW-130: a co-pilot generation whose one turn rated `api` 2/5 with the operator's words */
  function ratedCopilot(featureId: string) {
    const runId = `copilot--${featureId}--g1`;
    mkdirSync(join(ctx.runsDir, runId), { recursive: true });
    const question = "What does DB keep?";
    const lines = [
      { type: "run-started", graph: "question-feature", inputs: { feature: featureInput(featureId, []), opening_answer: "" } },
      { type: "node-finished", node: "feature.scene", visit: 1, status: "succeeded", writes: { "feature.scene": { scene_hash: null } } },
      { type: "node-finished", node: "copilot.turn", visit: 1, status: "succeeded", writes: { "copilot.turn": { question, about: [], kind: "how-we-know", levels: [{ slug: "api", level: 2, quote: "the API checks the token first" }] }, "copilot.question": question } },
      { type: "attention-raised", node: "copilot.turn", visit: 1, reason: question, code: "awaiting-answer", ask: { kind: "answer", question }, page_scoped: true },
    ];
    writeFileSync(join(ctx.runsDir, runId, "run.jsonl"), lines.map((l, i) => JSON.stringify({ seq: i + 1, ts: "2026-12-14T00:00:00Z", ...l })).join("\n") + "\n");
  }

  test("HOW-130: Your understanding lists every bound box with its level and the words that earned it", async () => {
    const id = await linked("Understood", true);
    ratedCopilot(id);
    const el = await mount(<FeaturePage id={id} Canvas={fakeCanvas().Canvas} />);
    const rows = [...el.querySelectorAll<HTMLElement>('[data-slot="copilot-understanding-row"]')];
    expect(rows.map((r) => [r.dataset.level, r.querySelector('[data-slot="copilot-understanding-quote"]')!.textContent])).toEqual([["2", "“the API checks the token first”"], ["0", "Not explained yet"]]);
  });

  test("HOW-130: with no gaps but a level recorded, Approve's confirm shows the levels summary — and still approves", async () => {
    const id = await linked("Rated", true);
    ratedCopilot(id);
    const posts = recordPosts();
    const el = await mount(<FeaturePage id={id} Canvas={fakeCanvas().Canvas} />);
    const approveButton = el.querySelector<HTMLButtonElement>('[data-slot="approve"]')!;
    expect(approveButton.disabled).toBe(false);
    await act(async () => { approveButton.click(); });
    const dialog = el.querySelector("dialog")!;
    expect(dialog.querySelector('[data-slot="approve-gaps"]')).toBeNull();
    expect(dialog.querySelector('[data-slot="approve-levels"]')!.textContent).toBe("Explained in your own words: 1 of 2 boxesLowest: DB 0/5, API 2/5");
    expect(dialog.innerHTML).not.toMatch(/attention|amber/);
    await act(async () => { el.querySelector<HTMLElement>('[data-slot="approve-anyway"]')!.click(); });
    for (let i = 0; i < 6; i++) await act(async () => { await Bun.sleep(10); });
    expect(posts.filter((p) => p.endsWith("/approve"))).toHaveLength(1);
  });

  test("P goes to the Picture list, and is listed with the page's shortcuts", async () => {
    const id = await linked("Keys", false);
    await mount(<FeaturePage id={id} Canvas={fakeCanvas().Canvas} />);
    const p = allShortcuts().find((s) => s.id === "feature.copilot")!;
    expect(p.keys).toBe("p");
    expect(p.scope).toBe("A feature");
    expect(p.disabled).toBeFalsy();
    await act(async () => { p.run!(); await Bun.sleep(30); });
    expect(document.activeElement?.getAttribute("data-kind")).toBe("arrow-no-label");
  });
});

// ---------------------------------------------------------------------------------------
// HOW-116: Review — the Where lens, the untagged band, Present, Export ADR, and Approve at 1024

/** a finished child whose report published `change_map` */
function addChild(runId: string, featureId: string, boxes: string[], status: FeatureRunStatus, components: Array<Record<string, unknown>>, links: Array<[string, string]> = []) {
  mkdirSync(join(ctx.runsDir, runId), { recursive: true });
  const lines = [
    { seq: 1, ts: "2026-12-01T00:00:00Z", type: "run-started", graph: "implement-ticket", inputs: { feature: featureInput(featureId, boxes) }, pinned_prompts: {} },
    { seq: 2, ts: "2026-12-01T00:01:00Z", type: "node-started", node: "implementation.report", visit: 1 },
    { seq: 3, ts: "2026-12-01T00:02:00Z", type: "node-finished", node: "implementation.report", visit: 1, outcome: "succeeded", writes: { change_map: {
      title: "t", summary: "s", flow: [], risks: [], links: links.map(([from, to]) => ({ from, to })),
      components: components.map((c) => ({ label: String(c.id), status: "new", ...c })),
    } } },
  ];
  writeFileSync(join(ctx.runsDir, runId, "run.jsonl"), lines.map((l) => JSON.stringify(l)).join("\n") + "\n");
  runInfo.set(runId, { status, graph: "implement-ticket", name: runId, goal: runId });
}

describe("Review (HOW-116)", () => {
  test("ready opens Review: the summary, every marker in words, both lanes even when empty, unassigned as a gap", async () => {
    const id = await approvedFeature("Reviewed");
    addChild("c1", id, ["api", "db"], "done", [{ id: "handler", feature_box: "api" }, { id: "mystery" }]);
    const { Canvas, seen } = fakeCanvas();
    const el = await mount(<FeaturePage id={id} Canvas={Canvas} />);
    expect(el.querySelector('[data-screen="feature"]')!.getAttribute("data-tab")).toBe("review");
    expect(el.querySelector('[data-slot="where-summary"]')!.textContent).toBe("1 of 2 boxes built · 1 drawn link missing · 1 unassigned");
    // the band: the figure, and BOTH lanes drawn though empty ("Nothing here")
    const band = el.querySelector('[data-slot="untagged-band"]')!;
    expect(band.querySelector('[data-slot="untagged-figure"]')!.textContent).toContain("1 of 2 parts of this change has no box (50%)");
    expect(band.querySelector('[data-slot="lane-check"]')!.textContent).toContain("Nothing here");
    expect(band.querySelector('[data-slot="lane-internal"]')!.textContent).toContain("Nothing here");
    expect(band.querySelector('[data-slot="lane-unassigned"]')!.className).toContain("border-dashed");
    // outside the picture and unassigned listed apart in the panel
    expect(el.querySelector('[data-slot="where-unassigned"]')!.textContent).toContain("mystery");
    expect(el.querySelector('[data-slot="where-outside"]')!.textContent).not.toContain("mystery");
    // the canvas gets the lens: DB not built (dashed outline), the API → DB link not built (dashed path)
    const last = seen.at(-1)!;
    expect(last.marks!.map((m) => `${m.kind}:${m.elementId ?? ""}`).sort()).toEqual(["dashed-outline:e-db", "path-dash:e-ar"]);
    // DESIGN.md: no amber anywhere on Review
    expect(el.innerHTML).not.toContain("--attention");
  });

  test("the figure stays visible at 1024 with the panel a closed drawer (S3 point 1)", async () => {
    const id = await approvedFeature("Narrow review");
    addChild("c1", id, ["api"], "done", [{ id: "h", feature_box: "api" }, { id: "t", feature_box: "none", none_kind: "check" }]);
    Object.defineProperty(window, "innerWidth", { configurable: true, value: 1000 });
    const el = await mount(<FeaturePage id={id} Canvas={fakeCanvas().Canvas} />);
    expect(el.querySelector('[data-screen="feature"]')!.getAttribute("data-panel")).toBe("drawer");
    expect(el.querySelector('[data-slot="feature-panel"]')).toBeNull();
    expect(el.querySelector('[data-slot="canvas-region"] [data-slot="untagged-figure"]')!.textContent).toContain("1 of 2 parts");
    expect(el.querySelector('[data-slot="lane-check"]')!.getAttribute("data-count")).toBe("1");
  });

  test("nothing finished yet: FCD-3's empty state", async () => {
    const id = await approvedFeature("Waiting review");
    addRun("c1", id, ["api"], "running");
    const fake = fakeCanvas();
    const el = await mount(<FeaturePage id={id} Canvas={fake.Canvas} />);
    await act(async () => { el.querySelector<HTMLElement>('[role="tab"][id$="review"], [role="tab"]:nth-child(3)')!.click(); });
    for (let i = 0; i < 4; i++) await act(async () => { await Bun.sleep(10); });
    expect(el.querySelector('[data-slot="review-panel"]')!.textContent).toContain("Nothing to compare yet: no run has finished.");
    // said on the canvas region too (a shut drawer at 1024px), and no box is marked "not touched"
    expect(el.querySelector('[data-slot="canvas-region"] [data-slot="review-nothing-yet"]')!.textContent).toContain("1 run is still building.");
    const last = fake.seen[fake.seen.length - 1]!;
    expect(last.readOnly).toBe(true);
    expect(last.marks ?? []).toHaveLength(0);
    expect(last.overlay ?? []).toHaveLength(0);
  });

  test("Present: P enters Focus with only built / not built / not drawn; arrows step and caption the reached box; Esc leaves", async () => {
    const id = await approvedFeature("Presented");
    // a decision pinned on DB, the box the one link reaches
    await act(async () => { await handleFeatureRoute(new Request(`http://x/api/features/${id}/decisions`, { method: "POST", body: JSON.stringify({ text: "Keep it in Postgres", tradeoff: "No new store to run", boxes: ["db"] }) }), new URL(`http://x/api/features/${id}/decisions`), ctx); });
    addChild("c1", id, ["api"], "done", [{ id: "h", feature_box: "api" }, { id: "x" }]);
    const { Canvas, seen } = fakeCanvas();
    const el = await mount(<FeaturePage id={id} Canvas={Canvas} />);
    const present = allShortcuts().find((s) => s.id === "feature.present")!;
    await act(async () => { present.run!(); });
    expect(el.querySelector('[data-slot="present-line"]')!.textContent).toContain("Step 1 of 1");
    expect(el.querySelector('[data-slot="present-line"]')!.textContent).toContain("Every link, in the order it was bound");
    expect(document.documentElement.dataset.runFocus).toBe("1");
    const marks = seen.at(-1)!.marks!;
    // no unassigned lanes, no not-planned dims, no dashed outlines — the step's arrow and its note
    expect(marks.map((m) => m.kind).sort()).toEqual(["note", "path-dash", "path-strong"]);
    expect(el.querySelector('[data-slot="lane-unassigned"]')).toBeNull();
    expect(el.querySelector('[data-slot="untagged-figure"]')).not.toBeNull();
    const note = marks.find((m) => m.kind === "note")!;
    expect(note.elementId).toBe("e-db");
    const noteHost = document.createElement("div");
    document.body.appendChild(noteHost);
    const r2 = createRoot(noteHost);
    await act(async () => { r2.render(<>{note.caption}</>); });
    expect(noteHost.textContent).toContain("Keep it in Postgres");
    expect(noteHost.textContent).toContain("No new store to run");
    act(() => r2.unmount()); noteHost.remove();
    // Esc leaves Present and Focus together
    const uninstall = installShortcuts();
    try { await act(async () => { document.body.dispatchEvent(new window.KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true })); }); } finally { uninstall(); }
    expect(el.querySelector('[data-slot="present-line"]')).toBeNull();
    expect(document.documentElement.dataset.runFocus).toBeUndefined();
  });

  test("Export ADR asks the canvas for its PNG and saves the markdown and the picture", async () => {
    const id = await approvedFeature("Exported");
    addChild("c1", id, ["api"], "done", [{ id: "h", feature_box: "api" }]);
    const saved: string[] = [];
    const realCreate = URL.createObjectURL, realClick = HTMLAnchorElement.prototype.click;
    URL.createObjectURL = () => "blob:x";
    HTMLAnchorElement.prototype.click = function (this: HTMLAnchorElement) { saved.push(this.download); };
    try {
      const { Canvas, calls } = fakeCanvas();
      await mount(<FeaturePage id={id} Canvas={Canvas} />);
      const exp = allShortcuts().find((s) => s.id === "feature.export-adr")!;
      await act(async () => { exp.run!(); await Bun.sleep(10); });
      expect(calls).toContain("exportPng");
      expect(saved).toEqual([`${id}-adr.md`, `${id}-revision-1.png`]);
    } finally {
      URL.createObjectURL = realCreate;
      HTMLAnchorElement.prototype.click = realClick;
    }
  });

  test("ticket comment: at 1024 a disabled Approve names the problem count and opens the drawer at Approval", async () => {
    const id = feature("Broken narrow");
    const h = await drawn(id, [rect("e-api"), rect("e-db", 300), arrow("e-ar", "e-api", "e-db")]);
    bindBox(ctx.featuresDir, id, { element_id: "e-api", name: "API" });
    bindBox(ctx.featuresDir, id, { element_id: "e-db", name: "DB" });
    expect(bindLink(ctx.featuresDir, id, { element_id: "e-ar" }).status).toBe(200);
    // the far end comes loose: one problem
    await drawn(id, [rect("e-api"), rect("e-db", 300), arrow("e-ar", "e-api", null)], h);
    Object.defineProperty(window, "innerWidth", { configurable: true, value: 1000 });
    const el = await mount(<FeaturePage id={id} Canvas={fakeCanvas().Canvas} />);
    const btn = el.querySelector<HTMLButtonElement>('[data-slot="approve"]')!;
    expect(btn.getAttribute("aria-disabled")).toBe("true");
    expect(btn.getAttribute("aria-label")).toContain("1 problem to fix, open the panel");
    await act(async () => { btn.click(); await Bun.sleep(30); });
    expect(document.querySelector('[data-slot="approval-section"]')).not.toBeNull();
  });
});
