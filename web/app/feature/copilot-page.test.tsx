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
import { bindBox, createFeature, handleFeatureRoute, readFeatureEvents, saveScene, type FeatureCtx } from "../../feature";
import { featureInput, foldFeature } from "../../../core/feature";
import { copilotTurnProblem } from "../../../core/copilot";
import type { SketchInsert } from "./excalidraw-host";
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
  const inserted: SketchInsert[] = [];
  let ready = false;
  let live: FeatureCanvasProps["initialScene"] | null = null;
  let latest: Omit<FeatureCanvasProps, "host"> | null = null;
  /** the operator draws: the scene becomes `elements`, and the canvas says so */
  const draw = (elements: Array<Record<string, unknown>>) => { live = { elements, files: {} }; latest?.onSceneChange?.(live); };
  function Canvas(props: Omit<FeatureCanvasProps, "host">) {
    latest = props;
    const api: CanvasApi = {
      select: () => {}, scrollTo: () => {},
      getScene: () => live ?? props.initialScene,
      // Accept: ordinary elements, as the real host would make them (its bindings are pinned in tools/visual)
      insert: (sketch) => {
        inserted.push(sketch);
        const made = [
          ...sketch.boxes.map((b) => ({ id: `new-${b.key}`, type: "rectangle", ...b.rect, version: 1, versionNonce: 1 })),
          ...sketch.arrows.map((a, i) => ({ id: `new-arrow-${i}`, type: "arrow", x: a.line[0].x, y: a.line[0].y, width: 1, height: 1, version: 1, versionNonce: 1 })),
        ];
        live = { elements: [...(live ?? props.initialScene).elements, ...made], files: {} };
        return made.map((e) => e.id);
      },
      exportPng: async () => { calls.push("exportPng"); return new Blob([PNG], { type: "image/png" }); },
    };
    if (!ready) { ready = true; queueMicrotask(() => props.onReady?.(api)); }
    return (
      <div data-slot="fake-canvas">
        {(props.outlines ?? []).map((o) => <div key={o.elementId} data-outline-for={o.elementId} data-strong={o.strong || undefined} />)}
        {(props.marks ?? []).map((m) => <div key={m.id} data-mark-kind={m.kind} data-element-id={m.elementId} aria-label={m.label}>{m.caption}</div>)}
      </div>
    );
  }
  return { Canvas, calls, inserted, draw };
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
    // HOW-131: the two answers that are not words
    expect(c.querySelector('[data-slot="copilot-drew"]')!.textContent).toBe("I drew it");
    expect(c.querySelector('[data-slot="copilot-show-me"]')!.textContent).toBe("Show me");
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

// ---------------------------------------------------------------------------------------
// HOW-131 (B2)

/** generation 1 through the real engine, each turn scripted and passed through the REAL outputs check */
function scripted(featureId: string, turns: Array<Record<string, unknown>>) {
  let n = 0;
  const agent: Executor = async (a) => {
    const t = turns[Math.min(n++, turns.length - 1)]!;
    const writes = { "copilot.turn": { about: [], kind: "follow-up", levels: [], ...t }, "copilot.question": t.question };
    const problem = copilotTurnProblem(writes, a.reads);
    if (problem) throw new Error(problem);
    return { status: "succeeded", writes };
  };
  const runDir = join(ctx.runsDir, copilotRunId(featureId, 1));
  const engine = () => new Engine(questionFeature, { dir: runDir, promptsDir: PROMPTS, executors: { agent, command: commandExecutor({ featureScene: { featuresDir: ctx.featuresDir } }) } });
  const post = (body: object) => handleFeatureRoute(new Request(`http://127.0.0.1:4711/api/features/${featureId}/copilot`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }), new URL(`http://127.0.0.1:4711/api/features/${featureId}/copilot`), ctx);
  return {
    runDir,
    start: () => engine().start({ feature: featureInput(featureId, []) }),
    /** answer the standing question through the route the card uses, and let the next turn ask */
    answer: async (answer: object) => { expect((await post({ answer }))!.status).toBe(200); await engine().resume(); },
  };
}
const lastAnswer = (runDir: string) => readLog(join(runDir, "run.jsonl")).findLast((e) => e.type === "attention-resolved");
const featureState = (id: string) => foldFeature(readFeatureEvents(ctx.featuresDir, id));
const GHOST = { boxes: [{ id: "g1", label: "Retry queue" }], arrows: [{ from: "e-billing", to: "g1", label: "after three failures" }] };

/** a feature whose co-pilot was asked to Show me, and sketched */
async function sketchedFeature() {
  const f = await drawnFeature();
  const run = scripted(f.id, [{ question: "Who finds out?", about: ["e-billing"] }, { question: "Is this what you meant?", about: ["e-billing"], ghost: GHOST }]);
  await run.start();
  await run.answer({ kind: "show-me" });
  return { f, run };
}

describe("HOW-131: I drew it and Show me (CP-7, CP-8)", () => {
  test("Show me is a reply of that kind", async () => {
    const f = await drawnFeature();
    const run = await asking(f.id, { question: "Who finds out?", about: ["e-billing"] });
    const el = await mount(<FeaturePage id={f.id} Canvas={fakeCanvas().Canvas} />);
    await act(async () => { button(el, "copilot-show-me")!.click(); });
    await settle();
    expect(lastAnswer(run.runDir)).toMatchObject({ answer: { kind: "show-me", typed: "", drawn: "" } });
    expect(card(el)!.getAttribute("data-state")).toBe("thinking");
  });

  test("I drew it with nothing drawn: the server's refusal is shown on the card, verbatim, and nothing is answered", async () => {
    const f = await drawnFeature();
    const run = await asking(f.id, { question: "Who finds out?", about: ["e-billing"] });
    const el = await mount(<FeaturePage id={f.id} Canvas={fakeCanvas().Canvas} />);
    const drew = button(el, "copilot-drew")!;
    expect(drew.disabled).toBe(false); // an empty box is fine: the drawing is the answer
    await act(async () => { drew.click(); });
    await settle();
    expect(el.querySelector('[data-slot="copilot-error"]')!.textContent).toBe("Nothing changed in the drawing since this question was asked. Draw your answer and press I drew it, or type it and press Send.");
    expect(card(el)!.getAttribute("data-state")).toBe("asking");
    expect(lastAnswer(run.runDir)).toBeUndefined();
  });

  test("I drew it saves the drawing first, and the answer's drawn part is the server's description of the change", async () => {
    const f = await drawnFeature();
    const run = await asking(f.id, { question: "Who finds out?", about: ["e-billing"] });
    const canvas = fakeCanvas();
    const el = await mount(<FeaturePage id={f.id} Canvas={canvas.Canvas} />);
    await act(async () => { canvas.draw([rect("e-billing"), rect("e-queue", 300), rect("e-retry", 600), { id: "t-retry", type: "text", text: "Retry queue", containerId: "e-retry", version: 1, versionNonce: 1 }]); });
    await type(el.querySelector<HTMLInputElement>('[data-slot="copilot-card"] input')!, "Failed charges wait here");
    await act(async () => { button(el, "copilot-drew")!.click(); });
    await settle();
    expect(featureState(f.id).latestScene).not.toBe(f.hash); // flushed before the answer
    expect(lastAnswer(run.runDir)).toMatchObject({ answer: { kind: "answer", typed: "Failed charges wait here", drawn: "added box Retry queue" } });
    expect(el.querySelector('[data-slot="copilot-error"]')).toBeNull();
  });

  test("a sketch is overlay marks on the Plan canvas and a line on the card — nothing is saved", async () => {
    const { f } = await sketchedFeature();
    const el = await mount(<FeaturePage id={f.id} Canvas={fakeCanvas().Canvas} />);
    const boxes = [...el.querySelectorAll('[data-mark-kind="sketch-box"]')];
    const lines = [...el.querySelectorAll('[data-mark-kind="sketch-line"]')];
    expect(boxes.map((b) => b.getAttribute("aria-label"))).toEqual(["Sketched by the co-pilot, not in your drawing: a box, Retry queue"]);
    expect(lines.map((l) => l.getAttribute("aria-label"))).toEqual(["Sketched by the co-pilot, not in your drawing: an arrow from Billing to Retry queue, labelled after three failures"]);
    const block = el.querySelector<HTMLElement>('[data-slot="copilot-ghost-block"]')!;
    expect(block.textContent).toContain("Sketched on your drawing: 1 box, 1 arrow");
    expect(button(el, "copilot-ghost-accept")).not.toBeNull();
    expect(button(el, "copilot-ghost-dismiss")).not.toBeNull();
    await settle(10);
    expect(featureState(f.id)).toMatchObject({ latestScene: f.hash, ghosts: [] });
  });

  test("Dismiss logs the decision in the feature log; the overlay goes and the scene never moved", async () => {
    const { f } = await sketchedFeature();
    const canvas = fakeCanvas();
    const el = await mount(<FeaturePage id={f.id} Canvas={canvas.Canvas} />);
    await act(async () => { button(el, "copilot-ghost-dismiss")!.click(); });
    await settle();
    expect(featureState(f.id)).toMatchObject({ latestScene: f.hash, ghosts: [{ generation: 1, visit: 2, decision: "dismissed" }] });
    expect(el.querySelector('[data-mark-kind="sketch-box"]')).toBeNull();
    expect(el.querySelector('[data-slot="copilot-ghost-block"]')).toBeNull();
    expect(canvas.inserted).toEqual([]);
    expect(card(el)!.textContent).toContain("Is this what you meant?"); // the question still stands
  });

  test("Accept inserts through the canvas once, the ordinary save stores the shapes, then the decision is logged", async () => {
    const { f } = await sketchedFeature();
    const canvas = fakeCanvas();
    const el = await mount(<FeaturePage id={f.id} Canvas={canvas.Canvas} />);
    await act(async () => { button(el, "copilot-ghost-accept")!.click(); });
    await settle(10);
    expect(canvas.inserted).toHaveLength(1);
    const sketch = canvas.inserted[0]!;
    expect(sketch.boxes.map((b) => [b.key, b.label, b.rect.width, b.rect.height])).toEqual([["g1", "Retry queue", 180, 80]]);
    expect(sketch.arrows.map((a) => [a.from, a.to, a.label])).toEqual([["e-billing", "g1", "after three failures"]]);
    const state = featureState(f.id);
    expect(state.ghosts).toEqual([{ generation: 1, visit: 2, decision: "accepted" }]);
    expect(state.latestScene).not.toBe(f.hash);
    const res = await handleFeatureRoute(new Request(`http://127.0.0.1:4711/api/features/${f.id}/scene`), new URL(`http://127.0.0.1:4711/api/features/${f.id}/scene`), ctx);
    const saved = (await res!.json()) as { elements: Array<{ id: string }> };
    expect(saved.elements.map((e) => e.id)).toEqual(expect.arrayContaining(["e-billing", "new-g1", "new-arrow-0"]));
    // nothing was bound for the operator, and the overlay is gone
    expect(state.boxes.map((b) => b.slug)).toEqual(["billing"]);
    expect(el.querySelector('[data-mark-kind="sketch-box"]')).toBeNull();
    expect(el.querySelector('[data-slot="copilot-ghost-block"]')!.getAttribute("data-state")).toBe("accepted");
    expect(button(el, "copilot-ghost-accept")).toBeNull();
  });

  test("a sketch pointing at something no longer in the drawing is not drawn, and the card says so", async () => {
    const { f } = await sketchedFeature();
    await saveScene(ctx.featuresDir, f.id, { base_hash: f.hash, elements: [rect("e-queue", 300)], files: {} });
    const el = await mount(<FeaturePage id={f.id} Canvas={fakeCanvas().Canvas} />);
    expect(el.querySelector('[data-mark-kind="sketch-box"]')).toBeNull();
    expect(el.querySelector('[data-mark-kind="sketch-line"]')).toBeNull();
    const block = el.querySelector<HTMLElement>('[data-slot="copilot-ghost-block"]')!;
    expect(block.textContent).toContain("The sketch points at something that is no longer in the drawing, so it is not shown.");
    expect(button(el, "copilot-ghost-accept")).toBeNull();
    expect(button(el, "copilot-ghost-dismiss")).not.toBeNull();
  });

  test("no amber in the sketch, its card or the new buttons", async () => {
    const { f } = await sketchedFeature();
    const el = await mount(<FeaturePage id={f.id} Canvas={fakeCanvas().Canvas} />);
    for (const n of [card(el)!, el.querySelector('[data-slot="copilot-panel"]')!, el.querySelector('[data-slot="fake-canvas"]')!]) {
      expect(n.outerHTML).not.toContain("attention");
      expect(n.outerHTML).not.toContain("needs-input");
    }
  });
});

describe("HOW-131: Pin as decision (CP-9)", () => {
  async function settled() {
    const f = await drawnFeature();
    const run = scripted(f.id, [
      { question: "Who finds out when billing fails?", about: ["e-billing"] },
      { question: "And after that?", decision: "Finance is emailed when a charge fails." },
    ]);
    await run.start();
    await run.answer({ kind: "answer", typed: "Finance gets an email the same day" });
    return f;
  }

  test("offered only where the co-pilot said an answer settled something; the form holds the operator's words, not the co-pilot's", async () => {
    const f = await settled();
    const el = await mount(<FeaturePage id={f.id} Canvas={fakeCanvas().Canvas} />);
    const rows = [...el.querySelectorAll('[data-slot="copilot-exchange"]')];
    expect(rows).toHaveLength(1);
    expect(el.querySelector('[data-slot="copilot-pin-form"]')).toBeNull(); // nothing without the gesture
    await act(async () => { button(el, "copilot-pin")!.click(); });
    const form = el.querySelector<HTMLFormElement>('[data-slot="copilot-pin-form"]')!;
    const box = form.querySelector("textarea")!;
    expect(box.value).toBe("Finance gets an email the same day");
    expect(box.value).not.toContain("Finance is emailed");
    expect(form.querySelector('[data-slot="copilot-pin-context"]')!.textContent).toBe("The co-pilot heard: Finance is emailed when a charge fails.");
    // the box the question was about is pre-checked
    const billing = form.querySelector<HTMLInputElement>('input[type="checkbox"]')!;
    expect(billing.checked).toBe(true);
    expect(featureState(f.id).decisions).toEqual([]);
  });

  test("Pin decision goes through the decisions route with its lineage; the panel then reads Pinned from the log", async () => {
    const f = await settled();
    const el = await mount(<FeaturePage id={f.id} Canvas={fakeCanvas().Canvas} />);
    await act(async () => { button(el, "copilot-pin")!.click(); });
    await act(async () => { button(el, "copilot-pin-confirm")!.click(); });
    await settle();
    expect(featureState(f.id).decisions).toMatchObject([{ text: "Finance gets an email the same day", tradeoff: "", boxes: ["billing"], copilot: { generation: 1, visit: 1 } }]);
    expect(el.querySelector('[data-slot="copilot-pinned"]')!.textContent).toBe("Pinned as a decision");
    expect(button(el, "copilot-pin")).toBeNull();
    // Plan's own Decisions list shows it: one path
    expect(el.textContent).toContain("Finance gets an email the same day");
  });

  test("an exchange nothing was settled on, or that was skipped, offers no pin", async () => {
    const f = await drawnFeature();
    const run = scripted(f.id, [{ question: "Q1" }, { question: "Q2", decision: "nothing was said" }, { question: "Q3" }]);
    await run.start();
    await run.answer({ kind: "skip" });
    await run.answer({ kind: "answer", typed: "It emails finance" });
    const el = await mount(<FeaturePage id={f.id} Canvas={fakeCanvas().Canvas} />);
    expect(el.querySelectorAll('[data-slot="copilot-exchange"]')).toHaveLength(2);
    expect(button(el, "copilot-pin")).toBeNull();
  });
});
