/**
 * HOW-122: start a run from a feature, and the feature rides the launch.
 *
 * The browser talks to the REAL feature routes (`handleFeatureRoute` over a temp features dir
 * built with web/feature.ts's own writes), so the chip, the box checklist and the picker show
 * what the server derived from a real feature log. POST /api/runs is captured: its body is what
 * the launch route hands core/launch-args.ts, and `launchCommand` proves the argv carries it.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { allShortcuts, resetShortcutsForTest } from "@/lib/shortcuts";
import { approve, bindBox, createFeature, handleFeatureRoute, saveScene, type FeatureCtx } from "../../feature";
import { featureRunTag } from "../../../core/feature";
import { launchArgs } from "../../../core/launch-args";
import { ToastProvider } from "../components/ui/toast";
import { FeaturePage, openingTab } from "../screens/feature";
import { attachable, launchCommand, StartRun } from "../screens/start-run";
import type { FeatureCanvasProps } from "./excalidraw-host";

let dir = "";
let ctx: FeatureCtx;
let root: Root | null = null;
let host: HTMLElement | null = null;
const realFetch = globalThis.fetch;
const realAssign = window.location.assign;
const realWidth = window.innerWidth;
let posts: unknown[] = [];

const GRAPHS = {
  graphs: [
    { name: "quick-task", description: "One small task", inputs: ["goal"], kind: "folder", source: "builtin", builder: true },
    { name: "draft-graph", description: "Draft a graph", inputs: ["intent"], kind: "folder", source: "builtin", builder: false },
  ],
  problems: [],
};

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "howdah-start-run-feature-"));
  ctx = { featuresDir: join(dir, "features"), runsDir: join(dir, "runs"), workspaceNames: () => ["app"], runInfo: () => null };
  posts = [];
  resetShortcutsForTest();
  Object.defineProperty(window, "innerWidth", { configurable: true, value: 1440 });
  try { sessionStorage.clear(); } catch { /* none */ }
  window.location.assign = (() => {}) as typeof window.location.assign;
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const req = input instanceof Request ? input : new Request(new URL(String(input), "http://127.0.0.1:4711"), init);
    const url = new URL(req.url);
    const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
    if (url.pathname === "/api/graphs") return json(GRAPHS);
    if (url.pathname === "/api/workspaces") return json({ repos: [], folders: [{ name: "app", path: "/code/app" }] });
    if (url.pathname === "/api/runs" && req.method === "POST") { posts.push(await req.json()); return json({ id: "quick-task-new" }, 202); }
    return (await handleFeatureRoute(req, url, ctx)) ?? json([]);
  }) as unknown as typeof fetch;
});
afterEach(() => {
  if (root) act(() => root!.unmount());
  host?.remove();
  root = host = null;
  globalThis.fetch = realFetch;
  window.location.assign = realAssign;
  Object.defineProperty(window, "innerWidth", { configurable: true, value: realWidth });
  history.replaceState(null, "", "/");
  rmSync(dir, { recursive: true, force: true });
});

async function mount(node: React.ReactNode, path = "/"): Promise<HTMLElement> {
  history.replaceState(null, "", path);
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
  await act(async () => { root!.render(<ToastProvider>{node}</ToastProvider>); });
  for (let i = 0; i < 6; i++) await act(async () => { await Bun.sleep(10); });
  return host;
}
const settle = async () => { for (let i = 0; i < 6; i++) await act(async () => { await Bun.sleep(10); }); };

const rect = (id: string, x = 0) => ({ id, type: "rectangle", x, y: 0, width: 100, height: 60, version: 1, versionNonce: 1 });

function feature(name: string, goal = `Build ${name}`): string {
  const r = createFeature(ctx.featuresDir, { name, goal, workspaces: ["app"] }, ctx.workspaceNames());
  if (!r.ok) throw new Error(r.error);
  return r.id;
}
/** a feature approved at revision 1 with boxes API and DB */
async function approvedFeature(name: string, goal?: string): Promise<string> {
  const id = feature(name, goal);
  const r = await saveScene(ctx.featuresDir, id, { base_hash: null, elements: [rect("e-api"), rect("e-db", 300)], files: {} });
  const hash = (r.body as { scene_hash: string }).scene_hash;
  bindBox(ctx.featuresDir, id, { element_id: "e-api", name: "API" });
  bindBox(ctx.featuresDir, id, { element_id: "e-db", name: "DB" });
  const a = approve(ctx.featuresDir, id, { scene_hash: hash });
  if (a.status !== 200) throw new Error(JSON.stringify(a.body));
  return id;
}

const Canvas = (_: Omit<FeatureCanvasProps, "host">) => <div data-slot="fake-canvas" />;
const setValue = (el: HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement, value: string) => act(() => {
  const proto = el instanceof HTMLSelectElement ? HTMLSelectElement.prototype : el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
  Object.getOwnPropertyDescriptor(proto, "value")!.set!.call(el, value);
  el.dispatchEvent(new Event(el instanceof HTMLSelectElement ? "change" : "input", { bubbles: true }));
});
const field = (el: HTMLElement, label: string) => [...el.querySelectorAll("label")].find((l) => l.textContent!.startsWith(label))!.querySelector("input, select, textarea") as HTMLInputElement | HTMLSelectElement;
const launchButton = (el: HTMLElement) => [...el.querySelectorAll("button")].find((b) => b.textContent!.startsWith("Launch run"))!;
const boxChecks = (el: HTMLElement) => [...el.querySelectorAll<HTMLInputElement>('[data-slot="launch-feature-boxes"] input[type="checkbox"]')];

describe("the Feature page's Start a run (HOW-122)", () => {
  test("before approval it is disabled, and its tooltip says why", async () => {
    const id = feature("Unapproved");
    const el = await mount(<FeaturePage id={id} Canvas={Canvas} />);
    const start = el.querySelector<HTMLButtonElement>('[data-slot="start-run"]')!;
    expect(start.tagName).toBe("BUTTON");
    expect(start.disabled || start.getAttribute("aria-disabled") === "true").toBe(true);
    const row = allShortcuts().find((s) => s.id === "feature.start-run")!;
    expect(row.disabled).toBe(true);
    expect(row.label).toBe("Start a run for this feature");
  });

  test("once approved it is a link to New run with the feature attached, and it is listed", async () => {
    const id = await approvedFeature("Approved");
    const el = await mount(<FeaturePage id={id} Canvas={Canvas} />);
    const start = el.querySelector<HTMLAnchorElement>('[data-slot="start-run"]')!;
    expect(start.tagName).toBe("A");
    expect(start.getAttribute("href")).toBe(`/new?feature=${id}`);
    expect(start.textContent).toBe("Start a run");
    expect(allShortcuts().find((s) => s.id === "feature.start-run")!.disabled).toBeFalsy();
  });

  test("the disabled button carries the 'Approve the drawing first' tooltip", async () => {
    const id = feature("Tooltip");
    const el = await mount(<FeaturePage id={id} Canvas={Canvas} />);
    const start = el.querySelector<HTMLElement>('[data-slot="start-run"]')!;
    // the Tooltip primitive ties its text to ITS trigger (the span around the button) by
    // aria-describedby, so read exactly that element. Open it by HOVERING the trigger: a
    // disabled button cannot take focus, and off macOS Base UI opens on focus only when the
    // target matches :focus-visible — focus passed locally and never opened on Linux CI.
    const trigger = start.closest<HTMLElement>('[data-slot="tooltip-trigger"]')!;
    expect(trigger).not.toBeNull();
    await act(async () => {
      trigger.dispatchEvent(new PointerEvent("pointerenter", { bubbles: false, pointerType: "mouse" }));
      trigger.dispatchEvent(new MouseEvent("mouseenter", { bubbles: false }));
      trigger.dispatchEvent(new MouseEvent("mousemove", { bubbles: true }));
    });
    let described: string | null = null;
    for (let i = 0; i < 40 && !described; i++) {
      await act(async () => { await Bun.sleep(50); });
      described = trigger.getAttribute("aria-describedby");
    }
    expect(described).not.toBeNull();
    expect(document.getElementById(described!)?.textContent ?? "").toContain("Approve the drawing first");
  });

  test("?tab=build opens Build, beating the session and the phase (the run chip's link)", () => {
    const kept = { getItem: () => "plan" };
    expect(openingTab("f", "drawing", kept, "build")).toBe("build");
    expect(openingTab("f", "building", kept, "plan")).toBe("plan");
    expect(openingTab("f", "building", kept, "nonsense")).toBe("plan");
  });
});

describe("New run with a feature attached (HOW-122)", () => {
  test("the chip, every approved box ticked, the goal prefilled — and the launch carries {id, boxes}", async () => {
    const id = await approvedFeature("Checkout redesign", "One-page checkout");
    const el = await mount(<StartRun />, `/new?feature=${id}`);
    expect(el.querySelector('[data-slot="launch-feature"]')!.textContent).toContain("For feature: Checkout redesign");
    expect(boxChecks(el).map((c) => [c.labels?.[0]?.textContent ?? c.parentElement!.textContent, c.checked])).toEqual([["API", true], ["DB", true]]);

    setValue(field(el, "Graph"), "quick-task");
    await settle();
    const goal = field(el, "goal") as HTMLInputElement;
    expect(goal.value).toBe("One-page checkout");
    setValue(goal, "One-page checkout, mobile first"); // stays editable
    await settle();
    expect((field(el, "goal") as HTMLInputElement).value).toBe("One-page checkout, mobile first");

    await act(async () => { boxChecks(el)[1]!.click(); });
    expect(el.querySelector('[data-slot="launch-command"]')!.textContent).toContain(`'feature={"id":"${id}","boxes":["api"]}'`);
    await act(async () => { launchButton(el).click(); await Bun.sleep(20); });
    expect(posts).toHaveLength(1);
    const body = posts[0] as { graph: string; inputs: Record<string, string> };
    expect(body.graph).toBe("quick-task");
    expect(body.inputs.goal).toBe("One-page checkout, mobile first");
    // the mark featureRunTag reads on run-started, through the ONE argv builder
    expect(featureRunTag({ inputs: body.inputs })).toEqual({ feature: id, boxes: ["api"] });
    expect(launchArgs(body, "x")).toContain(`feature=${body.inputs.feature}`);
  });

  test("it works for any graph — draft-graph's request carries it too", async () => {
    const id = await approvedFeature("Drafty");
    const el = await mount(<StartRun />, `/new?feature=${id}`);
    setValue(field(el, "Graph"), "draft-graph");
    await settle();
    setValue(field(el, "What should the graph do?"), "like quick-task with a review");
    await settle();
    await act(async () => { launchButton(el).click(); await Bun.sleep(20); });
    const body = posts[0] as { graph: string; inputs: Record<string, string> };
    expect(body.graph).toBe("draft-graph");
    expect(featureRunTag({ inputs: body.inputs })).toEqual({ feature: id, boxes: ["api", "db"] });
  });

  test("Remove takes the feature off, and the launch carries none", async () => {
    const id = await approvedFeature("Removable");
    const el = await mount(<StartRun />, `/new?feature=${id}`);
    const remove = el.querySelector<HTMLButtonElement>('[aria-label="Remove the feature"]')!;
    await act(async () => { remove.click(); });
    expect(el.querySelector('[data-slot="launch-feature"]')).toBeNull();
    setValue(field(el, "Graph"), "quick-task");
    await settle();
    setValue(field(el, "goal"), "g");
    await act(async () => { launchButton(el).click(); await Bun.sleep(20); });
    expect((posts[0] as { inputs: Record<string, string> }).inputs).toEqual({ goal: "g" });
  });

  test("the picker offers only open features with an approved drawing, and attaches one", async () => {
    const ready = await approvedFeature("Ready one");
    feature("Still drawing");
    const el = await mount(<StartRun />, "/new");
    expect(el.querySelector('[data-slot="launch-feature"]')).toBeNull();
    const picker = el.querySelector<HTMLSelectElement>('[data-slot="launch-feature-picker"]')!;
    expect([...picker.options].map((o) => o.textContent)).toEqual(["No feature", "Ready one"]);
    setValue(picker, ready);
    await settle();
    expect(el.querySelector('[data-slot="launch-feature"]')!.textContent).toContain("For feature: Ready one");
    expect(boxChecks(el).every((c) => c.checked)).toBe(true);
    expect(attachable({ closed: true, phase: { kind: "approved", word: "", status: "queued" } })).toBe(false);
  });

  test("a ?feature= that cannot be attached says why and blocks the launch rather than dropping it", async () => {
    const id = feature("Not approved");
    const el = await mount(<StartRun />, `/new?feature=${id}`);
    expect(el.querySelector('[data-slot="field-error"]')!.textContent).toContain("has no approved drawing yet");
    setValue(field(el, "Graph"), "quick-task");
    await settle();
    setValue(field(el, "goal"), "g");
    expect(el.querySelector('[data-slot="launch-missing"]')!.textContent).toContain("a feature that can be attached, or remove it");
    expect(launchButton(el).disabled).toBe(true);
  });

  test("launchCommand previews the feature input as the server will spawn it", () => {
    expect(launchCommand({ graph: "quick-task", inputs: { goal: "g", feature: '{"id":"x-1","boxes":["api"]}' } }))
      .toBe(`bun cli/main.ts run quick-task -i goal=g -i 'feature={"id":"x-1","boxes":["api"]}'`);
  });
});
