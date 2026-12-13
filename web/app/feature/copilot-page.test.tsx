/**
 * HOW-126: Question my drawing on the Feature page — the button, the pinned card, Send and Skip,
 * the stopped line, Earlier questions, another park's remedy, the PNG upload, and no amber.
 *
 * Like feature-page.test.tsx, the browser talks to the REAL route handler over a temp home; the
 * co-pilot's runs are REAL engine runs of question-feature with a scripted turn, and the spawn is
 * the seam. The drawing is a stand-in that renders the marks it is handed, so the pinned card is
 * in the DOM where the real host would place it (the host's placement is pinned in overlay.test.tsx).
 */
import { afterEach, beforeEach, describe, expect, setSystemTime, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { resetShortcutsForTest } from "@/lib/shortcuts";
import { bindBox, createFeature, handleFeatureRoute, saveScene, type FeatureCtx } from "../../feature";
import { featureInput } from "../../../core/feature";
import { copilotRunId } from "../../../core/copilot";
import { Engine, type Executor } from "../../../engine/run";
import { commandExecutor } from "../../../engine/executors/worktree";
import { questionFeature } from "../../../graphs/question-feature";
import { EventLog, readLog } from "../../../log/write";
import type { CanvasApi, FeatureCanvasProps } from "./excalidraw-host";
import { COPILOT_STOPPED_MS, FeaturePage } from "../screens/feature";
import { CARD_MAX_PX } from "./copilot-card";

const PROMPTS = join(dirname(dirname(dirname(import.meta.dir))), "prompts");
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);

let dir = "";
let ctx: FeatureCtx;
let spawned: string[][] = [];
let answered: Array<{ run: string; visit: number }> = [];
let root: Root | null = null;
let host: HTMLElement | null = null;
const realFetch = globalThis.fetch;
const realWidth = window.innerWidth;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "howdah-copilot-page-"));
  spawned = [];
  answered = [];
  ctx = {
    featuresDir: join(dir, "features"), runsDir: join(dir, "runs"), workspaceNames: () => ["app"], runInfo: () => null,
    spawnRun: (argv) => void spawned.push(argv),
    answered: (run, ask) => void answered.push({ run, visit: ask.visit }),
  };
  Object.defineProperty(window, "innerWidth", { configurable: true, value: 1440 });
  resetShortcutsForTest();
  try { sessionStorage.clear(); localStorage.clear(); } catch { /* none */ }
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const req = input instanceof Request ? input : new Request(new URL(String(input), "http://127.0.0.1:4711"), init);
    const url = new URL(req.url);
    return (await handleFeatureRoute(req, url, ctx)) ?? new Response("{}", { headers: { "content-type": "application/json" } });
  }) as unknown as typeof fetch;
});
afterEach(() => {
  if (root) act(() => root!.unmount());
  host?.remove();
  root = host = null;
  globalThis.fetch = realFetch;
  setSystemTime();
  Object.defineProperty(window, "innerWidth", { configurable: true, value: realWidth });
  rmSync(dir, { recursive: true, force: true });
});

async function settle(n = 6) { for (let i = 0; i < n; i++) await act(async () => { await Bun.sleep(10); }); }
async function mount(node: React.ReactNode): Promise<HTMLElement> {
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
  await act(async () => { root!.render(node); });
  await settle();
  return host;
}

const rect = (id: string, x = 0) => ({ id, type: "rectangle", x, y: 0, width: 100, height: 60, version: 1, versionNonce: 1 });

/** a drawn feature with one bound box, Billing */
async function drawnFeature(): Promise<{ id: string; hash: string }> {
  const r = createFeature(ctx.featuresDir, { name: "Invoices", goal: "Bill monthly", workspaces: ["app"] }, ["app"]);
  if (!r.ok) throw new Error(r.error);
  const saved = await saveScene(ctx.featuresDir, r.id, { base_hash: null, elements: [rect("e-billing"), rect("e-queue", 300)], files: {} });
  bindBox(ctx.featuresDir, r.id, { element_id: "e-billing", name: "Billing" });
  return { id: r.id, hash: (saved.body as { scene_hash: string }).scene_hash };
}

/** the co-pilot's generation 1, through the real engine, to its first question */
async function asking(featureId: string, turn: { question: string; about: string[]; kind?: string }) {
  const agent: Executor = async () => ({ status: "succeeded", writes: { "copilot.turn": { question: turn.question, about: turn.about, kind: turn.kind ?? "failure-owner", levels: [] }, "copilot.question": turn.question } });
  const runDir = join(ctx.runsDir, copilotRunId(featureId, 1));
  const engine = () => new Engine(questionFeature, { dir: runDir, promptsDir: PROMPTS, executors: { agent, command: commandExecutor({ featureScene: { featuresDir: ctx.featuresDir } }) } });
  await engine().start({ feature: featureInput(featureId, []) });
  return { runDir, log: new EventLog(join(runDir, "run.jsonl")), resume: () => engine().resume() };
}

/** the stand-in drawing, rendering the marks' captions (the pinned card) and outlines it is handed */
function fakeCanvas() {
  const calls: string[] = [];
  let ready = false;
  function Canvas(props: Omit<FeatureCanvasProps, "host">) {
    const api: CanvasApi = {
      select: () => {}, scrollTo: () => {},
      getScene: () => props.initialScene,
      exportPng: async () => { calls.push("exportPng"); return new Blob([PNG], { type: "image/png" }); },
    };
    if (!ready) { ready = true; queueMicrotask(() => props.onReady?.(api)); }
    return (
      <div data-slot="fake-canvas">
        {(props.outlines ?? []).map((o) => <div key={o.elementId} data-outline-for={o.elementId} data-strong={o.strong || undefined} />)}
        {(props.marks ?? []).map((m) => <div key={m.id} data-mark-kind={m.kind} data-element-id={m.elementId}>{m.caption}</div>)}
      </div>
    );
  }
  return { Canvas, calls };
}

const button = (el: HTMLElement, slot: string) => el.querySelector<HTMLButtonElement>(`[data-slot="${slot}"]`);
const card = (el: HTMLElement) => el.querySelector<HTMLElement>('[data-slot="copilot-card"]');
async function type(input: HTMLInputElement, value: string) {
  await act(async () => {
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
    setter.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

describe("Question my drawing (HOW-126)", () => {
  test("an outline button beside Approve; a press saves, starts the co-pilot, and the card thinks in the panel", async () => {
    const f = await drawnFeature();
    const { Canvas } = fakeCanvas();
    const el = await mount(<FeaturePage id={f.id} Canvas={Canvas} />);
    const q = button(el, "question-drawing")!;
    expect(q).not.toBeNull();
    expect(q.getAttribute("aria-label")).toBe("Question my drawing");
    // secondary: Approve keeps the one primary
    expect(q.className).toContain("border");
    expect(q.nextElementSibling?.querySelector?.('[data-slot="approve"]') ?? q.parentElement?.parentElement?.querySelector('[data-slot="approve"]')).not.toBeNull();
    await act(async () => { q.click(); });
    await settle();
    expect(spawned.map((a) => a[3])).toEqual([copilotRunId(f.id, 1)]);
    const c = card(el)!;
    expect(c.getAttribute("data-where")).toBe("panel");
    expect(c.getAttribute("data-state")).toBe("thinking");
    expect(c.textContent).toContain("You can keep drawing");
    expect(button(el, "question-drawing")!.disabled).toBe(true);
  });

  test("a question about an element is pinned beside it — a note mark, the element ringed — at most 280px", async () => {
    const f = await drawnFeature();
    await asking(f.id, { question: "Who finds out when billing fails?", about: ["e-billing"] });
    const { Canvas } = fakeCanvas();
    const el = await mount(<FeaturePage id={f.id} Canvas={Canvas} />);
    const mark = el.querySelector<HTMLElement>('[data-mark-kind="note"]')!;
    expect(mark.getAttribute("data-element-id")).toBe("e-billing");
    const c = mark.querySelector<HTMLElement>('[data-slot="copilot-card"]')!;
    expect(c.getAttribute("data-where")).toBe("canvas");
    expect(c.style.maxWidth).toBe(`${CARD_MAX_PX}px`);
    expect(CARD_MAX_PX).toBe(280);
    expect(c.textContent).toContain("Who finds out when billing fails?");
    expect(el.querySelector('[data-outline-for="e-billing"]')!.getAttribute("data-strong")).toBe("true");
    // not repeated in the panel
    expect(el.querySelector('[data-slot="copilot-panel"] [data-slot="copilot-card"]')).toBeNull();
    // I drew it and Show me are B2's
    expect(c.textContent).not.toContain("I drew it");
    expect(c.textContent).not.toContain("Show me");
  });

  test("a question about the whole picture, or about an element that is gone, sits at the top of the panel", async () => {
    const f = await drawnFeature();
    await asking(f.id, { question: "How will you know it works?", about: ["e-deleted"], kind: "how-we-know" });
    const { Canvas } = fakeCanvas();
    const el = await mount(<FeaturePage id={f.id} Canvas={Canvas} />);
    expect(el.querySelector('[data-mark-kind="note"]')).toBeNull();
    expect(el.querySelector('[data-slot="copilot-panel"] [data-slot="copilot-card"]')!.textContent).toContain("How will you know it works?");
  });

  test("Send answers in the operator's words; Skip carries none; each wakes the run", async () => {
    const f = await drawnFeature();
    const run = await asking(f.id, { question: "Who finds out?", about: ["e-billing"] });
    const { Canvas } = fakeCanvas();
    const el = await mount(<FeaturePage id={f.id} Canvas={Canvas} />);
    const send = button(el, "copilot-send")!;
    expect(send.disabled).toBe(true); // nothing typed yet
    await type(el.querySelector<HTMLInputElement>('[data-slot="copilot-card"] input')!, "The finance team");
    await act(async () => { button(el, "copilot-send")!.click(); });
    await settle();
    expect(readLog(join(run.runDir, "run.jsonl")).findLast((e) => e.type === "attention-resolved")).toMatchObject({ answer: { kind: "answer", typed: "The finance team", drawn: "" } });
    expect(answered).toEqual([{ run: copilotRunId(f.id, 1), visit: 1 }]);
    expect(card(el)!.getAttribute("data-state")).toBe("thinking");

    // the next question arrives; Skip it
    await run.resume();
    await settle(30);
    await act(async () => { await Bun.sleep(2100); }); // one COPILOT_POLL_MS
    await settle();
    expect(card(el)!.textContent).toContain("Who finds out?");
    await act(async () => { button(el, "copilot-skip")!.click(); });
    await settle();
    expect(readLog(join(run.runDir, "run.jsonl")).findLast((e) => e.type === "attention-resolved")).toMatchObject({ visit: 2, answer: { kind: "skip", typed: "", drawn: "" } });
  });

  test("pressing the button while a question stands asks it to look again", async () => {
    const f = await drawnFeature();
    const run = await asking(f.id, { question: "Who finds out?", about: ["e-billing"] });
    const { Canvas } = fakeCanvas();
    const el = await mount(<FeaturePage id={f.id} Canvas={Canvas} />);
    await act(async () => { button(el, "question-drawing")!.click(); });
    await settle();
    expect(readLog(join(run.runDir, "run.jsonl")).findLast((e) => e.type === "attention-resolved")).toMatchObject({ answer: { kind: "look-again" } });
    expect(spawned).toEqual([]);
  });

  test("no new question and no turn running for two minutes: \"The co-pilot stopped\", with the way to its run", async () => {
    const f = await drawnFeature();
    const { Canvas } = fakeCanvas();
    const el = await mount(<FeaturePage id={f.id} Canvas={Canvas} />);
    await act(async () => { button(el, "question-drawing")!.click(); });
    await settle();
    expect(card(el)!.getAttribute("data-state")).toBe("thinking");
    setSystemTime(new Date(Date.now() + COPILOT_STOPPED_MS + 1000));
    await act(async () => { await Bun.sleep(1100); });
    await settle();
    const c = card(el)!;
    expect(c.getAttribute("data-state")).toBe("stopped");
    expect(c.textContent).toContain("The co-pilot stopped");
    expect(c.querySelector("a")!.getAttribute("href")).toBe(`/run/${encodeURIComponent(copilotRunId(f.id, 1))}`);
  });

  test("Earlier questions: answered and skipped, newest first, each collapsed to its answer; the kinds read as asked", async () => {
    const f = await drawnFeature();
    const run = await asking(f.id, { question: "Q1: who finds out?", about: [], kind: "failure-owner" });
    // answer Q1 through the route the card uses, let the next turn ask, and skip that one too
    const post = (answer: object) => handleFeatureRoute(new Request(`http://127.0.0.1:4711/api/features/${f.id}/copilot`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ answer }) }), new URL(`http://127.0.0.1:4711/api/features/${f.id}/copilot`), ctx);
    expect((await post({ kind: "answer", typed: "Finance, by email" }))!.status).toBe(200);
    await run.resume();
    expect((await post({ kind: "skip" }))!.status).toBe(200);
    await run.resume();
    const el = await mount(<FeaturePage id={f.id} Canvas={fakeCanvas().Canvas} />);
    const rows = [...el.querySelectorAll('[data-slot="copilot-exchange"]')];
    expect(rows).toHaveLength(2); // the third, still standing, is the card
    expect(rows[0]!.querySelector('[data-slot="copilot-exchange-answer"]')!.textContent).toBe("You skipped it");
    const oldest = rows[1]!;
    expect(oldest.querySelector("summary")!.textContent).toBe("Q1: who finds out?");
    expect(oldest.querySelector("details")!.hasAttribute("open")).toBe(false);
    expect(oldest.querySelector('[data-slot="copilot-exchange-answer"]')!.textContent).toBe("Finance, by email");
    const questions = el.querySelector('[data-slot="copilot-questions"]')!;
    expect(questions.querySelector('[data-asked="true"]')!.textContent).toContain("Does each failure have someone who finds out?");
  });

  test("any other park of the co-pilot shows its parkSummary remedy in the panel, with the way to the run", async () => {
    const f = await drawnFeature();
    const run = await asking(f.id, { question: "Q", about: [] });
    run.log.append({ type: "attention-resolved", node: "copilot.turn", visit: 1, source: "operator", reply: "", answer: { kind: "skip", typed: "", drawn: "" } });
    run.log.append({ type: "attention-raised", node: "copilot.turn", visit: 2, reason: "the outputs were refused twice", code: "attempt-failed" });
    const { Canvas } = fakeCanvas();
    const el = await mount(<FeaturePage id={f.id} Canvas={Canvas} />);
    const park = el.querySelector<HTMLElement>('[data-slot="copilot-park"]')!;
    expect(park.getAttribute("data-code")).toBe("attempt-failed");
    expect(button(el, "copilot-retry")).not.toBeNull();
    expect(park.querySelector('[data-slot="copilot-open-run"]')!.getAttribute("href")).toBe(`/run/${encodeURIComponent(copilotRunId(f.id, 1))}`);
    expect(button(el, "question-drawing")!.disabled).toBe(true);
    expect(card(el)).toBeNull();
  });

  test("no amber anywhere in the co-pilot", async () => {
    const f = await drawnFeature();
    await asking(f.id, { question: "Who finds out?", about: ["e-billing"] });
    const { Canvas } = fakeCanvas();
    const el = await mount(<FeaturePage id={f.id} Canvas={Canvas} />);
    for (const n of [card(el)!, el.querySelector('[data-slot="copilot-panel"]')!, button(el, "question-drawing")!]) {
      expect(n.outerHTML).not.toContain("attention");
      expect(n.outerHTML).not.toContain("needs-input");
    }
  });

  test("the saved scene's PNG is uploaded once, under its hash (CP-2)", async () => {
    const f = await drawnFeature();
    const { Canvas, calls } = fakeCanvas();
    await mount(<FeaturePage id={f.id} Canvas={Canvas} />);
    await settle(10);
    expect(calls.filter((c) => c === "exportPng")).toHaveLength(1);
    const file = join(ctx.featuresDir, f.id, "previews", `${f.hash}.png`);
    expect(existsSync(file)).toBe(true);
    expect(new Uint8Array(readFileSync(file))).toEqual(PNG);
  });
});
