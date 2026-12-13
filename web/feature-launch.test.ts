/**
 * HOW-115 (FC-4, R6, T8): a feature's plan launches exactly once, through ONE function —
 * `claimAndLaunchPlan` — which serves the viewer's Approve route, its Retry, and
 * `bun cli/main.ts feature launch <id>`.
 */
import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { featureRunTag, planRunId, type SceneElement } from "../core/feature";
import {
  approve, bindBox, bindLink, claimAndLaunchPlan, closeFeature, createFeature, featureView, handleFeatureRoute, launchView, readFeatureEvents, saveScene,
  STARTING_MS, type FeatureCtx,
} from "./feature";
import { featureLaunchCommand } from "../cli/main";
import { EventLog } from "../log/write";

const tmp = () => mkdtempSync(join(tmpdir(), "howdah-feature-launch-"));
const rect = (id: string): SceneElement => ({ id, type: "rectangle", x: 0, y: 0, width: 100, height: 50, version: 1 });
const arrow = (id: string, from: string, to: string): SceneElement => ({ id, type: "arrow", x: 0, y: 0, startBinding: { elementId: from }, endBinding: { elementId: to } });

/** a feature with two bound boxes and a bound link, saved and ready to approve */
async function drawn(workspaces = ["api", "web"]) {
  const featuresDir = tmp();
  const runsDir = tmp();
  const c = createFeature(featuresDir, { name: "Billing", goal: "Bill monthly", workspaces }, ["api", "web", "notes"]);
  if (!c.ok) throw new Error(c.error);
  const id = c.id;
  const saved = await saveScene(featuresDir, id, { base_hash: null, elements: [rect("e-api"), rect("e-queue"), arrow("a-1", "e-api", "e-queue")] });
  const hash = (saved.body as { scene_hash: string }).scene_hash;
  bindBox(featuresDir, id, { element_id: "e-api", name: "API" });
  bindBox(featuresDir, id, { element_id: "e-queue", name: "Queue" });
  bindLink(featuresDir, id, { element_id: "a-1" });
  const spawned: string[][] = [];
  const ctx: FeatureCtx = {
    featuresDir, runsDir, workspaceNames: () => ["api", "web", "notes"], repoNames: () => ["api", "web"],
    runInfo: () => null, spawnRun: (argv) => void spawned.push(argv),
  };
  return { featuresDir, runsDir, id, hash, ctx, spawned };
}

const post = (ctx: FeatureCtx, path: string, body: unknown) =>
  handleFeatureRoute(new Request(`http://localhost${path}`, { method: "POST", body: JSON.stringify(body) }), new URL(`http://localhost${path}`), ctx).then(async (r) => ({ status: r!.status, body: await r!.json() as Record<string, unknown> }));

const planEvents = (featuresDir: string, id: string) => readFeatureEvents(featuresDir, id).filter((e) => e.type.startsWith("plan-"));

/** the plan run has written its first line, as a started run does */
function runStarted(runsDir: string, runId: string) {
  mkdirSync(join(runsDir, runId), { recursive: true });
  writeFileSync(join(runsDir, runId, "run.jsonl"), JSON.stringify({ type: "run-started", graph: "plan-feature", inputs: {}, pinned_prompts: {}, seq: 1, ts: "2026-12-13T00:00:00Z" }) + "\n");
}

describe("claimAndLaunchPlan through the Approve route (R6)", () => {
  test("Approve claims revision 1, spawns plan-feature on the deterministic id, then records the launch", async () => {
    const { ctx, id, hash, featuresDir, spawned } = await drawn();
    const r = await post(ctx, `/api/features/${id}/approve`, { scene_hash: hash });
    expect(r.status).toBe(200);
    const runId = planRunId(id, 1);
    expect(runId).toBe(`feature--${id}--r1`);
    expect(planEvents(featuresDir, id)).toEqual([
      expect.objectContaining({ type: "plan-launch-claimed", revision: 1, run_id: runId }),
      expect.objectContaining({ type: "plan-launched", revision: 1, run_id: runId }),
    ]);
    expect(spawned).toHaveLength(1);
    const argv = spawned[0]!;
    expect(argv.slice(0, 4)).toEqual(["run", "plan-feature", "--id", runId]);
    expect(argv[argv.indexOf("--workspace") + 1]).toBe("api");
    const input = (k: string) => argv.find((a, i) => argv[i - 1] === "-i" && a.startsWith(`${k}=`))?.slice(k.length + 1);
    expect(input("goal")).toBe("Bill monthly");
    expect(input("work")).toContain("Boxes on the approved drawing:\n- API (`api`)\n- Queue (`queue`)");
    const feature = JSON.parse(input("feature")!);
    expect(feature).toMatchObject({
      id, revision: 1, name: "Billing", goal: "Bill monthly", workspaces: ["api", "web"],
      boxes: [{ slug: "api", name: "API" }, { slug: "queue", name: "Queue" }], links: [{ from: "api", to: "queue" }], decisions: [], flows: [],
    });
    // tagged exactly the way HOW-122 tags a run: featureRunTag reads the same id
    expect(featureRunTag({ inputs: { feature: input("feature") } })?.feature).toBe(id);
    expect((r.body.launch as { run_id: string }).run_id).toBe(runId);
  });

  test("a double Approve makes one claim and one spawn — sequential and concurrent", async () => {
    const { ctx, id, hash, featuresDir, spawned } = await drawn();
    await Promise.all([post(ctx, `/api/features/${id}/approve`, { scene_hash: hash }), post(ctx, `/api/features/${id}/approve`, { scene_hash: hash })]);
    const again = await post(ctx, `/api/features/${id}/approve`, { scene_hash: hash });
    expect(again.status).toBe(200);
    expect(again.body.unchanged).toBe(true);
    expect(readFeatureEvents(featuresDir, id).filter((e) => e.type === "feature-approved")).toHaveLength(1);
    expect(planEvents(featuresDir, id).map((e) => e.type)).toEqual(["plan-launch-claimed", "plan-launched"]);
    expect(spawned).toHaveLength(1);
  });

  test("a later revision does not claim a second plan", async () => {
    const { ctx, id, hash, featuresDir, spawned } = await drawn();
    await post(ctx, `/api/features/${id}/approve`, { scene_hash: hash });
    // rename a box, re-approve: revision 2, and still the one plan
    await post(ctx, `/api/features/${id}/boxes/api`, { rename: "Public API" });
    const r2 = await post(ctx, `/api/features/${id}/approve`, { scene_hash: hash });
    expect(r2.status).toBe(200);
    expect(readFeatureEvents(featuresDir, id).filter((e) => e.type === "feature-approved").map((e) => e.type === "feature-approved" && e.revision)).toEqual([1, 2]);
    expect(planEvents(featuresDir, id).filter((e) => e.type === "plan-launch-claimed")).toHaveLength(1);
    expect(spawned).toHaveLength(1);
  });

  test("Approve followed by `feature launch` still makes one claim and starts nothing more", async () => {
    const { ctx, id, hash, featuresDir, runsDir, spawned } = await drawn();
    await post(ctx, `/api/features/${id}/approve`, { scene_hash: hash });
    const out = await featureLaunchCommandAt(featuresDir, runsDir, id, [], spawned);
    expect(out).toContain("already launched");
    expect(planEvents(featuresDir, id).filter((e) => e.type === "plan-launch-claimed")).toHaveLength(1);
    expect(spawned).toHaveLength(1);
  });
});

describe("a claim with no proof (R2-6: probed as runs:launch probes a child)", () => {
  /** a claim on the log and nothing else — the process died between claim and spawn */
  async function claimedOnly() {
    const d = await drawn();
    approve(d.featuresDir, d.id, { scene_hash: d.hash });
    new EventLog(join(d.featuresDir, d.id, "feature.jsonl")).append({ type: "plan-launch-claimed", revision: 1, run_id: planRunId(d.id, 1) } as never);
    return d;
  }

  test("no run.jsonl → unknown; a plain call does not respawn; an explicit retry spawns once on the same id", async () => {
    const { ctx, id, featuresDir, runsDir, spawned } = await claimedOnly();
    expect(launchView(ctx, id)?.state).toBe("unknown");
    expect(featureView(ctx, id).launch).toEqual({ revision: 1, run_id: planRunId(id, 1), state: "unknown" });
    const plain = claimAndLaunchPlan({ ...ctx, repoNames: ctx.repoNames! }, id);
    expect(plain.status).toBe(200);
    expect(spawned).toHaveLength(0);
    const retried = await post(ctx, `/api/features/${id}/launch`, { retry: true });
    expect(retried.status).toBe(200);
    expect(retried.body.spawned).toBe(true);
    expect(spawned).toHaveLength(1);
    expect(spawned[0]!.slice(0, 4)).toEqual(["run", "plan-feature", "--id", planRunId(id, 1)]);
    expect(planEvents(featuresDir, id).map((e) => e.type)).toEqual(["plan-launch-claimed", "plan-launched"]);
    // once the run exists a retry is refused by reality: nothing spawned
    runStarted(runsDir, planRunId(id, 1));
    await post(ctx, `/api/features/${id}/launch`, { retry: true });
    expect(spawned).toHaveLength(1);
  });

  test("run.jsonl exists → launched, and plan-launched is appended on read-repair", async () => {
    const { ctx, id, featuresDir, runsDir } = await claimedOnly();
    runStarted(runsDir, planRunId(id, 1));
    expect(launchView(ctx, id)?.state).toBe("launched");
    expect(planEvents(featuresDir, id).map((e) => e.type)).toEqual(["plan-launch-claimed", "plan-launched"]);
    launchView(ctx, id); // idempotent
    expect(planEvents(featuresDir, id)).toHaveLength(2);
  });

  test("a recorded spawn reads as starting, then unknown once it is older than STARTING_MS with no run", async () => {
    const { ctx, id, hash } = await drawn();
    await post(ctx, `/api/features/${id}/approve`, { scene_hash: hash });
    expect(launchView(ctx, id)?.state).toBe("starting");
    expect(launchView(ctx, id, Date.now() + STARTING_MS + 1)?.state).toBe("unknown");
  });
});

describe("refusals", () => {
  test("nothing approved: 409 and no claim", async () => {
    const { ctx, id, featuresDir, spawned } = await drawn();
    const r = await post(ctx, `/api/features/${id}/launch`, {});
    expect(r.status).toBe(409);
    expect(String(r.body.error)).toContain("Approve the drawing first");
    expect(planEvents(featuresDir, id)).toEqual([]);
    expect(spawned).toEqual([]);
  });

  test("closed: 409 and no claim", async () => {
    const { ctx, id, hash, featuresDir } = await drawn();
    approve(featuresDir, id, { scene_hash: hash });
    closeFeature(featuresDir, id);
    expect((await post(ctx, `/api/features/${id}/launch`, {})).status).toBe(409);
    expect(planEvents(featuresDir, id)).toEqual([]);
  });

  test("no repo workspace: the approval stands, the launch is refused with words, no claim", async () => {
    const { ctx, id, hash, featuresDir, spawned } = await drawn(["notes"]);
    const r = await post(ctx, `/api/features/${id}/approve`, { scene_hash: hash });
    expect(r.status).toBe(200);
    expect(r.body.launch).toBeNull();
    expect(String(r.body.launch_error)).toContain("registered repo");
    expect(planEvents(featuresDir, id)).toEqual([]);
    expect(spawned).toEqual([]);
  });
});

describe("the read model after Approve", () => {
  test("the plan run is never on a box, even though its input lists every box", async () => {
    const { ctx, id, hash, runsDir } = await drawn();
    await post(ctx, `/api/features/${id}/approve`, { scene_hash: hash });
    const runId = planRunId(id, 1);
    mkdirSync(join(runsDir, runId), { recursive: true });
    const feature = JSON.stringify({ id, boxes: [{ slug: "api", name: "API" }, { slug: "queue", name: "Queue" }] });
    writeFileSync(join(runsDir, runId, "run.jsonl"), JSON.stringify({ type: "run-started", graph: "plan-feature", inputs: { feature }, pinned_prompts: {}, seq: 1, ts: "2026-12-13T00:00:00Z" }) + "\n");
    const v = featureView({ ...ctx, runInfo: () => ({ status: "needs-input", graph: "plan-feature", name: "Plan Billing", goal: "g" }) }, id);
    expect(v.runs.map((r) => r.id)).toEqual([runId]);
    expect(v.byBox).toEqual([]);
    expect(v.notOnBox).toEqual([runId]);
    expect(v.phase.kind).toBe("planning");
  });

  test("the open proposal names each slice's boxes; a decided round is not open", async () => {
    const { ctx, id, hash, runsDir } = await drawn();
    await post(ctx, `/api/features/${id}/approve`, { scene_hash: hash });
    const runId = planRunId(id, 1);
    runStarted(runsDir, runId);
    const log = new EventLog(join(runsDir, runId, "run.jsonl"));
    log.append({
      type: "ghost-proposed", node: "plan.propose", approval: "plan.approve", proposal_id: 1, proposal_hash: "h", manifest_hash: null, fingerprint: null,
      proposal: { feature: "f", slices: [{ id: "s-api", title: "API slice", boxes: ["api"], neighbours: ["queue"] }, { id: "s-none", title: "Wiring", boxes: [] }], out_of_scope: [], risks: [] },
    });
    expect(featureView(ctx, id).proposal).toEqual({
      run_id: runId,
      slices: [{ id: "s-api", title: "API slice", boxes: ["api"], neighbours: ["queue"] }, { id: "s-none", title: "Wiring", boxes: [], neighbours: [] }],
    });
    log.append({ type: "slice-approved", node: "plan.approve", proposal_id: 1, proposal_hash: "h", manifest_hash: null } as never);
    expect(featureView(ctx, id).proposal).toBeNull();
  });
});

/** featureLaunchCommand against a home laid out as features/ + runs/ */
async function featureLaunchCommandAt(featuresDir: string, runsDir: string, id: string, extra: string[], spawned: string[][]) {
  // featureLaunchCommand reads $home/features and $home/runs; point a temp home at both dirs
  const home = tmp();
  const { symlinkSync } = await import("node:fs");
  symlinkSync(featuresDir, join(home, "features"));
  symlinkSync(runsDir, join(home, "runs"));
  writeFileSync(join(home, "config.json"), JSON.stringify({ repos: { api: { path: "/tmp/api" }, web: { path: "/tmp/web" } }, folders: {} }));
  return featureLaunchCommand([id, ...extra], { home, spawnRun: (argv) => void spawned.push(argv) });
}

describe("`feature launch` goes through the same function", () => {
  test("claims and starts an approved feature; refuses an unapproved one", async () => {
    const { featuresDir, runsDir, id, hash, spawned } = await drawn();
    await expect(featureLaunchCommandAt(featuresDir, runsDir, id, [], spawned)).rejects.toThrow("Approve the drawing first");
    approve(featuresDir, id, { scene_hash: hash });
    expect(await featureLaunchCommandAt(featuresDir, runsDir, id, [], spawned)).toBe(`started plan ${planRunId(id, 1)}`);
    expect(planEvents(featuresDir, id).map((e) => e.type)).toEqual(["plan-launch-claimed", "plan-launched"]);
    expect(await featureLaunchCommandAt(featuresDir, runsDir, id, [], spawned)).toContain("already launched");
    expect(spawned).toHaveLength(1);
  });
});
