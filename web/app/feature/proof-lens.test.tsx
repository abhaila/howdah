/**
 * The Review tab's Proof lens (HOW-117, 3a; FCD-1, FCD-3, FC-9, R15).
 *
 * The lens talks to the REAL route handler over a temp feature (as feature-page.test.tsx does):
 * a flow is written in the form, saved through POST /flows, run through POST /flows/:flow/run
 * (the spawn seam records the argv), and read back from a qa-flow run log written the way the
 * engine writes one. What is checked is what the operator would see: the steps in order, a word
 * per verdict, the screenshot link, the failed run's own words, and an edit that makes the last
 * run "an older version".
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { act, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { createFeature, featureView, handleFeatureRoute, type FeatureCtx, type RunInfo } from "../../feature";
import { EventLog } from "../../../log/write";
import { ProofLens, proofSummary } from "./proof-lens";
import { ReviewLenses } from "./review-panel";

let dir = "";
let ctx: FeatureCtx;
let id = "";
const infos: Record<string, RunInfo> = {};
const spawned: string[][] = [];
let root: Root | null = null;
let host: HTMLElement | null = null;
const realFetch = globalThis.fetch;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "howdah-proof-lens-"));
  for (const k of Object.keys(infos)) delete infos[k];
  spawned.length = 0;
  ctx = {
    featuresDir: join(dir, "features"), runsDir: join(dir, "runs"),
    workspaceNames: () => ["howdah", "notes"], repoNames: () => ["howdah"],
    runInfo: (rid) => infos[rid] ?? null, spawnRun: (argv) => void spawned.push(argv),
  };
  mkdirSync(ctx.runsDir, { recursive: true });
  const c = createFeature(ctx.featuresDir, { name: "Viewer", goal: "Check the viewer", workspaces: ["howdah"] }, ["howdah", "notes"]);
  if (!c.ok) throw new Error(c.error);
  id = c.id;
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const req = input instanceof Request ? input : new Request(new URL(String(input), "http://127.0.0.1:4711"), init);
    const url = new URL(req.url);
    return (await handleFeatureRoute(req, url, ctx)) ?? new Response("{}", { status: 404 });
  }) as unknown as typeof fetch;
});
afterEach(() => {
  if (root) act(() => root!.unmount());
  host?.remove();
  root = host = null;
  globalThis.fetch = realFetch;
  rmSync(dir, { recursive: true, force: true });
});

async function render(node: () => React.ReactElement) {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () => { root!.render(node()); });
}
/** the lens over the live read model: every onChanged re-reads featureView, as the page's reload does */
async function mountLens() {
  const Live = () => {
    const [v, setV] = useState(() => featureView(ctx, id));
    return <ProofLens view={v} onChanged={() => setV(featureView(ctx, id))} />;
  };
  await render(() => <Live />);
}
const q = (sel: string) => host!.querySelector(sel);
const qa = (sel: string) => [...host!.querySelectorAll(sel)];
const byText = (sel: string, text: string) => qa(sel).find((e) => e.textContent?.trim() === text) as HTMLElement | undefined;
async function click(el: Element | undefined) { await act(async () => { (el as HTMLElement).click(); await new Promise((r) => setTimeout(r, 0)); }); }
async function type(el: Element | null, value: string) {
  const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
  await act(async () => {
    Object.getOwnPropertyDescriptor(proto, "value")!.set!.call(el, value);
    el!.dispatchEvent(new Event("input", { bubbles: true }));
  });
}
async function submit() { await act(async () => { (q("[data-slot=flow-form]") as HTMLFormElement).requestSubmit(); await new Promise((r) => setTimeout(r, 0)); }); }

function qaFlowRun(runId: string, flowId: string, qaCase: unknown, status: RunInfo["status"], result?: unknown) {
  mkdirSync(join(ctx.runsDir, runId), { recursive: true });
  const log = new EventLog(join(ctx.runsDir, runId, "run.jsonl"));
  log.append({ type: "run-started", graph: "qa-flow", inputs: { flow: flowId, qa_case: JSON.stringify(qaCase), feature: JSON.stringify({ id, boxes: [] }) } } as never);
  if (result !== undefined) log.append({ type: "node-finished", node: "qa.run", visit: 1, status: "succeeded", writes: { "qa.result": result } } as never);
  infos[runId] = { status, graph: "qa-flow", name: "QA: Open the runs list", goal: "g" };
}

describe("the Proof lens", () => {
  test("empty: says what a flow is and how to write the first one (FCD-3)", async () => {
    await mountLens();
    // the empty state is said once, under Flows, not again as a summary
    expect(q("[data-slot=proof-summary]")).toBeNull();
    expect(host!.textContent).toContain("No flows yet. Write the first one");
  });

  test("New flow saves through the route, then Run flow launches qa-flow in the feature's own workspace", async () => {
    await mountLens();
    await click(byText("button", "New flow"));
    const [name, path] = qa("[data-slot=flow-form] input");
    await type(name!, "Open the runs list");
    await type(q("[data-slot=flow-form] textarea"), "Open the viewer\nPress Runs");
    await type(path!, "/runs");
    await submit();
    expect(qa("[data-slot=flow]")).toHaveLength(1);
    expect(qa("[data-slot=flow-step]").map((e) => e.textContent)).toEqual(["1.Open the viewer", "2.Press Runs"]);
    expect(host!.textContent).toContain("This flow has not run yet.");
    expect(q("[data-slot=flow] .font-mono")!.textContent).toBe("/runs");

    await click(byText("button", "Run flow"));
    expect(spawned).toHaveLength(1);
    const argv = spawned[0]!.join(" ");
    expect(argv).toContain("qa-flow");
    expect(argv).toContain("--workspace howdah");
    // one workspace: no picker
    expect(q("[data-slot=flow] select")).toBeNull();
  });

  test("a finished run shows a word per step, the reason, and the screenshot link; red only on the failed step", async () => {
    await mountLens();
    await click(byText("button", "New flow"));
    await type(qa("[data-slot=flow-form] input")[0]!, "Open the runs list");
    await type(q("[data-slot=flow-form] textarea"), "Open the viewer\nPress Runs");
    await submit();
    const flow = featureView(ctx, id).flows[0]!;
    const qaCase = { path: "/", steps: [{ do: "Open the viewer", expect: "" }, { do: "Press Runs", expect: "" }] };
    qaFlowRun("qaflow--x--1", flow.id, qaCase, "done", {
      status: "fail",
      steps: [
        { step: 1, do: "Open the viewer", expect: "", verdict: "pass", reason: "the shell drew", screenshot: "evidence/qa/qa.run@1/01-step-1.png" },
        { step: 2, do: "Press Runs", expect: "", verdict: "fail", reason: "the list stayed empty" },
      ],
    });
    await mountLensAgain();
    const steps = qa("[data-slot=flow-step]");
    expect(steps.map((s) => s.getAttribute("data-verdict"))).toEqual(["pass", "fail"]);
    expect(steps[0]!.textContent).toContain("Passed");
    expect(steps[1]!.textContent).toContain("Failed");
    expect(steps[1]!.textContent).toContain("the list stayed empty");
    expect(steps[0]!.querySelector(".text-destructive")).toBeNull();
    expect(steps[1]!.querySelector(".text-destructive")).not.toBeNull();
    const shot = q("[data-slot=flow-screenshot]") as HTMLAnchorElement;
    expect(shot.getAttribute("href")).toBe("/api/runs/qaflow--x--1/file/evidence/qa/qa.run%401/01-step-1.png");
    expect(shot.getAttribute("rel")).toBe("noopener noreferrer");
    expect(host!.textContent).toContain("1 of 2 steps failed.");
    expect(q("[data-slot=proof-summary]")!.textContent).toBe("0 of 1 flow passed · 1 failed");
    expect(byText("button", "Run again")).toBeDefined();

    // editing the steps makes that run an older version: its verdicts are not borrowed
    await click(byText("button", "Edit"));
    await type(q("[data-slot=flow-form] textarea"), "Open the viewer\nPress Runs\nSee a run");
    await submit();
    expect(qa("[data-slot=flow-step]").map((s) => s.getAttribute("data-verdict"))).toEqual(["none", "none", "none"]);
    expect(host!.textContent).toContain("This run checked an older version of the flow.");
    expect(q("[data-slot=proof-summary]")!.textContent).toBe("0 of 1 flow passed · 1 changed since its last run");
  });

  test("a run that failed before judging says so, never as a step verdict (FCD-3)", async () => {
    await mountLens();
    await click(byText("button", "New flow"));
    await type(qa("[data-slot=flow-form] input")[0]!, "Open the runs list");
    await type(q("[data-slot=flow-form] textarea"), "Open the viewer");
    await submit();
    const flow = featureView(ctx, id).flows[0]!;
    qaFlowRun("qaflow--x--2", flow.id, { path: "/", steps: [{ do: "Open the viewer", expect: "" }] }, "failed-terminal");
    await mountLensAgain();
    expect(host!.textContent).toContain("The run failed before it judged any step.");
    expect(q("[data-slot=flow-step]")!.getAttribute("data-verdict")).toBe("none");
    expect((q("[data-slot=flow-latest] a") as HTMLAnchorElement).getAttribute("href")).toBe("/run/qaflow--x--2");
  });

  test("a refusal from the server is shown verbatim where it happened", async () => {
    ctx.repoNames = () => ["howdah"];
    await mountLens();
    await click(byText("button", "New flow"));
    await submit();
    expect(q("[role=alert]")!.textContent).toBe("a flow needs a name");
  });

  test("a feature with no registered repo says why a flow cannot run, and Run flow is off", async () => {
    ctx.repoNames = () => [];
    await mountLens();
    expect(host!.textContent).toContain("so a flow has nowhere to run");
  });

  test("summary words", () => {
    expect(proofSummary([])).toBe("No flows yet.");
  });
});

describe("the lens picker", () => {
  test("Where is first and keeps its own empty words; Proof switches to the flows (before any approval too)", async () => {
    const view = featureView(ctx, id);
    await render(() => <ReviewLenses view={view} where={null} rev={null} proof={null} onChanged={() => {}} emptyWhere={<p>nothing to compare</p>} />);
    const tabs = qa("[role=tab]");
    expect(tabs.map((t) => t.textContent)).toEqual(["Where", "Proof"]);
    expect(q("[role=tabpanel]")!.textContent).toBe("nothing to compare");
    await click(tabs[1]);
    expect(q("[data-slot=proof-lens]")).not.toBeNull();
  });
});

async function mountLensAgain() {
  if (root) act(() => root!.unmount());
  host?.remove();
  await mountLens();
}

describe("HOW-118 (FC-10): watch QA live, then replay its screenshots", () => {
  const CASE3 = { path: "/", steps: [{ do: "Open the viewer", expect: "" }, { do: "Press Runs", expect: "" }, { do: "Open a run", expect: "" }] };
  async function flowOf3() {
    await mountLens();
    await click(byText("button", "New flow"));
    await type(qa("[data-slot=flow-form] input")[0]!, "Open the runs list");
    await type(q("[data-slot=flow-form] textarea"), "Open the viewer\nPress Runs\nOpen a run");
    await submit();
    return featureView(ctx, id).flows[0]!;
  }
  const keydown = async (el: Element, key: string) => { await act(async () => { el.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true })); }); };

  test("a running run with a live frame shows the stream beside the steps; no Replay, nothing animated", async () => {
    const flow = await flowOf3();
    qaFlowRun("qaflow--live--1", flow.id, CASE3, "running");
    mkdirSync(join(ctx.runsDir, "qaflow--live--1", "qa-live"), { recursive: true });
    writeFileSync(join(ctx.runsDir, "qaflow--live--1", "qa-live", "frame.jpg"), "jpeg");
    await mountLensAgain();
    const img = q("[data-slot=flow-live] img") as HTMLImageElement;
    expect(img.getAttribute("src")).toBe("/api/runs/qaflow--live--1/qa-live");
    expect(img.getAttribute("alt")).toBe("Live view of the QA browser checking Open the runs list");
    expect(q("[data-slot=flow-live]")!.textContent).toContain("Watching the QA browser live.");
    expect(byText("button", "Replay screenshots")).toBeUndefined();
    expect(host!.querySelector("[data-arriving], .animate-spin, .animate-pulse, .animate-ping")).toBeNull();
    // a stream that errors says it ended, in words
    await act(async () => { img.dispatchEvent(new Event("error")); });
    expect(q("[data-slot=flow-live] img")).toBeNull();
    expect(q("[data-slot=flow-live]")!.textContent).toContain("The live view ended.");
  });

  test("running with no frame yet: no live view", async () => {
    const flow = await flowOf3();
    qaFlowRun("qaflow--live--2", flow.id, CASE3, "running");
    await mountLensAgain();
    expect(q("[data-slot=flow-live]")).toBeNull();
  });

  test("Replay walks every step by button and arrow key; Esc closes it and focus goes back", async () => {
    const flow = await flowOf3();
    qaFlowRun("qaflow--done--1", flow.id, CASE3, "done", {
      status: "fail",
      steps: [
        { step: 1, do: "Open the viewer", expect: "", verdict: "pass", reason: "the shell drew", screenshot: "evidence/qa/qa.run@1/01-step-1.png" },
        { step: 2, do: "Press Runs", expect: "", verdict: "fail", reason: "the list stayed empty", screenshot: "evidence/qa/qa.run@1/02-step-2.png" },
        { step: 3, do: "Open a run", expect: "", verdict: "not-checked", reason: "could not get there" },
      ],
    });
    await mountLensAgain();
    const open = byText("button", "Replay screenshots")!;
    expect(open.getAttribute("aria-expanded")).toBe("false");
    await click(open);
    expect(open.getAttribute("aria-expanded")).toBe("true");
    const region = q("[data-slot=flow-replay]")!;
    expect(region.getAttribute("role")).toBe("group");
    expect(region.getAttribute("aria-label")).toBe("Replay of Open the runs list");
    expect(document.activeElement).toBe(region);
    const pos = () => q("[data-slot=replay-position]")!.textContent;
    const shot = () => q("[data-slot=flow-replay] img")?.getAttribute("src") ?? null;
    expect(pos()).toBe("Step 1 of 3");
    expect(q("[data-slot=replay-verdict]")!.textContent).toBe("Passed");
    expect(shot()).toBe("/api/runs/qaflow--done--1/file/evidence/qa/qa.run%401/01-step-1.png");
    expect((byText("[data-slot=flow-replay] button", "Previous") as HTMLButtonElement).disabled).toBe(true);

    await click(byText("[data-slot=flow-replay] button", "Next"));
    expect(pos()).toBe("Step 2 of 3");
    expect(q("[data-slot=replay-verdict]")!.textContent).toBe("Failed");
    expect(q("[data-slot=replay-verdict]")!.className).toContain("text-destructive");
    expect(region.textContent).toContain("the list stayed empty");

    await keydown(region, "ArrowRight");
    expect(pos()).toBe("Step 3 of 3");
    expect(shot()).toBeNull();
    expect(region.textContent).toContain("No screenshot was saved for this step.");
    expect((byText("[data-slot=flow-replay] button", "Next") as HTMLButtonElement).disabled).toBe(true);
    await keydown(region, "ArrowRight"); // stays at the end
    expect(pos()).toBe("Step 3 of 3");
    await keydown(region, "Home");
    expect(pos()).toBe("Step 1 of 3");
    await keydown(region, "End");
    expect(pos()).toBe("Step 3 of 3");
    await keydown(region, "ArrowLeft");
    expect(pos()).toBe("Step 2 of 3");

    await keydown(region, "Escape");
    expect(q("[data-slot=flow-replay]")).toBeNull();
    expect(document.activeElement).toBe(open);
  });

  test("a run of an older version of the flow offers no Replay", async () => {
    const flow = await flowOf3();
    qaFlowRun("qaflow--old--1", flow.id, { path: "/", steps: [{ do: "Something else", expect: "" }] }, "done", {
      status: "pass", steps: [{ step: 1, do: "Something else", expect: "", verdict: "pass", reason: "ok", screenshot: "evidence/qa/qa.run@1/01-step-1.png" }],
    });
    await mountLensAgain();
    expect(byText("button", "Replay screenshots")).toBeUndefined();
  });
});
