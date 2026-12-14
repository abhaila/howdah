/**
 * HOW-117 (FC-8, R15): a feature's flows — saved and edited under the feature log's lock, checked
 * by a qa-flow run launched through the one argv builder in one of the feature's OWN registered
 * repos, and read back per flow with the latest run's verdicts. qa-flow runs are proof, so the
 * build-side read model (phase, Build, Where) does not count them.
 */
import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { featureRunTag } from "../core/feature";
import { flowCase, qaCaseHash } from "../core/qa";
import { createFeature, featureView, handleFeatureRoute, listFeatures, readFeatureEvents, type FeatureCtx, type RunInfo } from "./feature";
import { flowRunId, isQaLive } from "./feature-flows";
import { EventLog } from "../log/write";

const tmp = () => mkdtempSync(join(tmpdir(), "howdah-feature-flows-"));

function setup(workspaces = ["api", "web"]) {
  const featuresDir = tmp();
  const runsDir = tmp();
  const c = createFeature(featuresDir, { name: "Billing", goal: "Bill monthly", workspaces }, ["api", "web", "notes"]);
  if (!c.ok) throw new Error(c.error);
  const spawned: string[][] = [];
  const infos: Record<string, RunInfo> = {};
  const ctx: FeatureCtx = {
    featuresDir, runsDir, workspaceNames: () => ["api", "web", "notes"], repoNames: () => ["api", "web"],
    runInfo: (rid) => infos[rid] ?? null, spawnRun: (argv) => void spawned.push(argv),
  };
  const post = (path: string, body: unknown) =>
    handleFeatureRoute(new Request(`http://localhost${path}`, { method: "POST", body: JSON.stringify(body) }), new URL(`http://localhost${path}`), ctx)
      .then(async (r) => ({ status: r!.status, body: (await r!.json()) as Record<string, unknown> }));
  return { featuresDir, runsDir, id: c.id, ctx, spawned, infos, post };
}

/** write a qa-flow run's log the way the CLI would start it, optionally with a qa.result */
function qaFlowRun(runsDir: string, runId: string, inputs: Record<string, string>, ts: string, result?: unknown) {
  mkdirSync(join(runsDir, runId), { recursive: true });
  const log = new EventLog(join(runsDir, runId, "run.jsonl"));
  log.append({ type: "run-started", graph: "qa-flow", inputs, ts } as never);
  if (result !== undefined) log.append({ type: "node-finished", node: "qa.run", visit: 1, status: "succeeded", writes: { "qa.result": result } } as never);
}

describe("saving a flow", () => {
  test("a new flow is one flow-saved; an edit replaces it and keeps its links", async () => {
    const { featuresDir, id, ctx, post } = setup();
    const made = await post(`/api/features/${id}/flows`, { name: "Open a run", steps: "Open the runs list\n\nClick the first run", path: "runs" });
    expect(made.status).toBe(200);
    const flowId = (readFeatureEvents(featuresDir, id).findLast((e) => e.type === "flow-saved") as { id: string }).id;
    expect(readFeatureEvents(featuresDir, id).at(-1)).toMatchObject({ type: "flow-saved", name: "Open a run", steps: ["Open the runs list", "Click the first run"], path: "/runs", links: [] });
    // a link bound earlier (by hand here) survives an edit from the Proof lens
    new EventLog(join(featuresDir, id, "feature.jsonl")).append({ type: "flow-saved", id: flowId, name: "Open a run", links: ["a-1"], steps: ["x"] } as never);
    expect((await post(`/api/features/${id}/flows`, { id: flowId, name: "Open a run", steps: ["Open runs", "See it"] })).status).toBe(200);
    expect(featureView(ctx, id).state.flows).toEqual([{ id: flowId, name: "Open a run", links: ["a-1"], steps: ["Open runs", "See it"] }]);
  });

  test("refusals: no name, no steps, an unknown id", async () => {
    const { id, post } = setup();
    expect((await post(`/api/features/${id}/flows`, { name: "", steps: "a" })).status).toBe(400);
    expect((await post(`/api/features/${id}/flows`, { name: "n", steps: "  \n " })).status).toBe(400);
    expect((await post(`/api/features/${id}/flows`, { id: "fl-nope", name: "n", steps: "a" })).status).toBe(404);
  });
});

describe("running a flow (R15)", () => {
  async function withFlow(workspaces?: string[]) {
    const s = setup(workspaces);
    await s.post(`/api/features/${s.id}/flows`, { name: "Open a run", steps: "Open the runs list\nClick the first run" });
    const flowId = (readFeatureEvents(s.featuresDir, s.id).findLast((e) => e.type === "flow-saved") as { id: string }).id;
    return { ...s, flowId };
  }

  test("launches qa-flow with the flow's case, its id and the feature's tag, in the asked workspace", async () => {
    const { id, flowId, post, spawned } = await withFlow();
    const r = await post(`/api/features/${id}/flows/${flowId}/run`, { workspace: "web" });
    expect(r).toMatchObject({ status: 200, body: { ok: true, workspace: "web" } });
    const argv = spawned[0]!;
    expect(argv.slice(0, 2)).toEqual(["run", "qa-flow"]);
    expect(argv[argv.indexOf("--id") + 1]).toBe(r.body.run_id as string);
    expect(argv[argv.indexOf("--workspace") + 1]).toBe("web");
    const inputs = Object.fromEntries(argv.flatMap((a, i) => (a === "-i" ? [argv[i + 1]!.split(/=(.*)/s).slice(0, 2)] : [])));
    expect(inputs.flow).toBe(flowId);
    expect(JSON.parse(inputs.qa_case)).toEqual(flowCase({ steps: ["Open the runs list", "Click the first run"] }));
    expect(featureRunTag({ inputs: { feature: inputs.feature } })).toEqual({ feature: id, boxes: [] });
  });

  test("a workspace that is not the feature's own registered repo is refused, and nothing is spawned", async () => {
    const { id, flowId, post, spawned } = await withFlow();
    expect((await post(`/api/features/${id}/flows/${flowId}/run`, { workspace: "notes" })).status).toBe(422);
    expect((await post(`/api/features/${id}/flows/${flowId}/run`, { workspace: "elsewhere" })).status).toBe(422);
    // two eligible workspaces and none chosen: the operator must say which
    expect((await post(`/api/features/${id}/flows/${flowId}/run`, {})).status).toBe(422);
    expect(spawned).toEqual([]);
  });

  test("with one eligible workspace it is used; an unknown flow is 404", async () => {
    const { id, flowId, post, spawned } = await withFlow(["api", "notes"]);
    expect((await post(`/api/features/${id}/flows/${flowId}/run`, {})).body).toMatchObject({ workspace: "api" });
    expect((await post(`/api/features/${id}/flows/fl-nope/run`, {})).status).toBe(404);
    expect(spawned.length).toBe(1);
  });
});

describe("the Proof lens read model", () => {
  test("each flow carries its latest qa-flow run and that run's verdicts; qa-flow runs are not builds", async () => {
    const { runsDir, id, ctx, infos, post } = setup();
    await post(`/api/features/${id}/flows`, { name: "Open a run", steps: "Open runs\nClick one" });
    await post(`/api/features/${id}/flows`, { name: "Never run", steps: "Look" });
    const [flow, idle] = featureView(ctx, id).state.flows;
    const inputs = (f: { id: string; steps: string[] }) => ({ goal: "g", work: "w", flow: f.id, qa_case: JSON.stringify(flowCase(f)), feature: JSON.stringify({ id, boxes: [] }) });
    const older = flowRunId(id, flow!.id, 1000), newer = flowRunId(id, flow!.id, 2000);
    qaFlowRun(runsDir, older, inputs(flow!), "2026-12-13T01:00:00Z", { status: "pass", steps: [{ step: 1, verdict: "pass", reason: "ok", screenshot: "evidence/qa/qa.run@1/01-step-1.png" }] });
    const red = { status: "fail", steps: [{ step: 1, verdict: "pass", reason: "ok", screenshot: "evidence/qa/qa.run@1/01-step-1.png" }, { step: 2, verdict: "fail", reason: "nothing happened" }] };
    qaFlowRun(runsDir, newer, inputs(flow!), "2026-12-13T02:00:00Z", red);
    infos[older] = { status: "done", graph: "qa-flow", name: "QA: Open a run", goal: "g" };
    infos[newer] = { status: "done", graph: "qa-flow", name: "QA: Open a run", goal: "g" };
    const view = featureView(ctx, id);
    const [a, b] = view.flows;
    expect(a).toMatchObject({ id: flow!.id, runs: 2, case_hash: qaCaseHash(flowCase(flow!)), latest: { run_id: newer, status: "done", current: true, result: { status: "fail" } } });
    expect(a!.latest!.result!.steps.map((s) => s.verdict)).toEqual(["pass", "fail"]);
    expect(b).toMatchObject({ id: idle!.id, runs: 0, latest: null });
    // proof, not builds: the build side sees no runs, the phase is untouched
    expect(view.runs).toEqual([]);
    expect(view.phase.kind).toBe("drawing");
    expect(listFeatures(ctx)[0]!.phase.kind).toBe("drawing");
    expect(view.flowWorkspaces).toEqual(["api", "web"]);
    // an edit makes the latest run's case no longer the flow's
    await post(`/api/features/${id}/flows`, { id: flow!.id, name: "Open a run", steps: "Open runs\nClick one\nGo back" });
    expect(featureView(ctx, id).flows[0]!.latest!.current).toBe(false);
  });
});

describe("HOW-118 (FC-10): live — a running run with its live frame on disk", () => {
  test("true only while running with a frame; a frame a finished or dead run left is not live", async () => {
    const { runsDir, id, ctx, infos, post } = setup();
    await post(`/api/features/${id}/flows`, { name: "Open a run", steps: "Open runs" });
    const [flow] = featureView(ctx, id).state.flows;
    const rid = flowRunId(id, flow!.id, 1000);
    qaFlowRun(runsDir, rid, { goal: "g", work: "w", flow: flow!.id, qa_case: JSON.stringify(flowCase(flow!)), feature: JSON.stringify({ id, boxes: [] }) }, "2026-12-13T01:00:00Z");
    infos[rid] = { status: "running", graph: "qa-flow", name: "QA: Open a run", goal: "g" };
    expect(featureView(ctx, id).flows[0]!.latest!.live).toBe(false); // running, no frame yet
    mkdirSync(join(runsDir, rid, "qa-live"), { recursive: true });
    writeFileSync(join(runsDir, rid, "qa-live", "frame.jpg"), "jpeg");
    expect(featureView(ctx, id).flows[0]!.latest!.live).toBe(true);
    for (const status of ["done", "harness-dead", "needs-input"] as const) expect(isQaLive(runsDir, rid, status)).toBe(false);
  });
});
