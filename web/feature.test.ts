/**
 * HOW-114 T6: Feature storage, decided writes and the read model (web/feature.ts).
 * R5/R9 stale base, 2-2 blob-first, R12 image dedup, R4 no customData, R17 approve refusals,
 * R16 the workspace set, 2-3 path-safe ids, 4-1 first-line lineage.
 */
import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { canonicalScene, featureInput, sceneHash, type FeatureRunStatus, type SceneElement } from "../core/feature";
import type { RunStatus } from "./derive";
import {
  approve, bindBox, bindLink, boxAction, closeFeature, createFeature, editDecision, featureName, featurePaths, featureRuns, featureView, handleFeatureRoute,
  listFeatures, loadScene, pinDecision, readFeatureEvents, reopenFeature, saveScene, sortFeatures, unbindLink, workspaceOf, type FeatureCtx,
} from "./feature";

// FeatureRunStatus (core/) mirrors RunStatus (web/derive.ts): both ways assignable
const _a: FeatureRunStatus = "done" as RunStatus;
const _b: RunStatus = "done" as FeatureRunStatus;
void _a; void _b;

const tmp = () => mkdtempSync(join(tmpdir(), "howdah-feature-"));
const WS = ["api", "web"];
const rect = (id: string, extra: Partial<SceneElement> = {}): SceneElement => ({ id, type: "rectangle", x: 0, y: 0, width: 100, height: 50, version: 1, ...extra });
const arrow = (id: string, from: string | null, to: string | null): SceneElement => ({ id, type: "arrow", x: 0, y: 0, startBinding: from ? { elementId: from } : null, endBinding: to ? { elementId: to } : null });
const PNG = `data:image/png;base64,${Buffer.from("not really a png but bytes").toString("base64")}`;

function fresh() {
  const dir = tmp();
  const r = createFeature(dir, { name: "Billing", goal: "Bill monthly", workspaces: ["api", "web"] }, WS);
  if (!r.ok) throw new Error(r.error);
  return { dir, id: r.id };
}

async function save(dir: string, id: string, base: string | null, elements: SceneElement[], files: Record<string, unknown> = {}) {
  const r = await saveScene(dir, id, { base_hash: base, elements, files });
  return { ...r, hash: (r.body as { scene_hash?: string }).scene_hash ?? null };
}

/** a feature with a saved scene holding two boxes and an arrow, both boxes bound */
async function drawn() {
  const { dir, id } = fresh();
  const s = await save(dir, id, null, [rect("e-api"), rect("e-queue"), arrow("a-1", "e-api", "e-queue")]);
  expect(bindBox(dir, id, { element_id: "e-api", name: "API" }).status).toBe(200);
  expect(bindBox(dir, id, { element_id: "e-queue", name: "Queue" }).status).toBe(200);
  return { dir, id, hash: s.hash! };
}

describe("createFeature (R16, 2-3)", () => {
  test("writes feature-created with the workspace set in order", () => {
    const { dir, id } = fresh();
    expect(readFeatureEvents(dir, id)).toEqual([expect.objectContaining({ seq: 1, type: "feature-created", name: "Billing", workspaces: ["api", "web"], goal: "Bill monthly" })]);
    expect(existsSync(join(dir, id, "feature.jsonl"))).toBe(true);
  });

  test("refuses an unknown or duplicate workspace, an empty set, a missing name or goal", () => {
    const dir = tmp();
    const err = (input: Parameters<typeof createFeature>[1]) => { const r = createFeature(dir, input, WS); return r.ok ? null : r.error; };
    expect(err({ name: "x", goal: "g", workspaces: ["nope"] })).toContain('unknown workspace "nope"');
    expect(err({ name: "x", goal: "g", workspaces: ["api", "api"] })).toContain("listed twice");
    expect(err({ name: "x", goal: "g", workspaces: [] })).toContain("at least one workspace");
    expect(err({ name: "", goal: "g", workspaces: ["api"] })).toContain("name");
    expect(err({ name: "x", goal: " ", workspaces: ["api"] })).toContain("goal");
    expect(readdirSync(dir)).toEqual([]);
  });

  test("a path-unsafe name still gives a path-safe id; a crafted id is refused everywhere", async () => {
    const dir = tmp();
    const r = createFeature(dir, { name: "../../etc/passwd", goal: "g", workspaces: ["api"] }, WS);
    expect(r.ok && r.id).toMatch(/^etc-passwd-[a-z0-9]{6}$/);
    expect(() => featurePaths(dir, "../evil")).toThrow();
    const ctx: FeatureCtx = { featuresDir: dir, runsDir: tmp(), workspaceNames: () => WS, runInfo: () => null };
    const res = await handleFeatureRoute(new Request("http://localhost/api/features/..%2Fevil"), new URL("http://localhost/api/features/..%2Fevil"), ctx);
    expect(res!.status).toBe(400);
  });
});

describe("saving the drawing (R5, R9, R12, 2-2)", () => {
  test("a first save with a null base is accepted; a matching base is accepted; a stale base is refused 409", async () => {
    const { dir, id } = fresh();
    const one = await save(dir, id, null, [rect("a")]);
    expect(one.status).toBe(200);
    const two = await save(dir, id, one.hash, [rect("a"), rect("b")]);
    expect(two.status).toBe(200);
    const stale = await save(dir, id, one.hash, [rect("a"), rect("c")]);
    expect(stale.status).toBe(409);
    expect(stale.body).toEqual({ error: "This drawing changed in another tab", latest: two.hash });
    const nullAgain = await save(dir, id, null, [rect("z")]);
    expect(nullAgain.status).toBe(409);
    expect(readFeatureEvents(dir, id).filter((e) => e.type === "scene-saved").map((e) => e.type === "scene-saved" && e.base_hash)).toEqual([null, one.hash]);
  });

  test("an unchanged scene appends nothing (selection, pan and zoom change no element)", async () => {
    const { dir, id } = fresh();
    const one = await save(dir, id, null, [rect("a")]);
    const again = await save(dir, id, one.hash, [rect("a")]);
    expect(again.body).toEqual({ scene_hash: one.hash, appended: false });
    expect(readFeatureEvents(dir, id).filter((e) => e.type === "scene-saved")).toHaveLength(1);
  });

  test("the server's hash is the canonical scene's: the browser computes the same", async () => {
    const { dir, id } = fresh();
    const els = [rect("a"), rect("gone", { isDeleted: true })];
    const one = await save(dir, id, null, els);
    expect(one.hash).toBe(await sceneHash(canonicalScene(els, {})));
  });

  test("blob-first: the event names blobs already on disk; a crash before the scene blob leaves no event", async () => {
    const { dir, id } = fresh();
    const one = await save(dir, id, null, [rect("a"), { id: "img", type: "image", fileId: "f1" }], { f1: { mimeType: "image/png", dataURL: PNG } });
    const ev = readFeatureEvents(dir, id).find((e) => e.type === "scene-saved")!;
    const p = featurePaths(dir, id);
    expect(existsSync(join(p.scenes, `${one.hash}.json.gz`))).toBe(true);
    for (const sha of ev.type === "scene-saved" ? ev.files : []) expect(existsSync(join(p.files, `${sha}.bin`))).toBe(true);

    // a scenes path that cannot take a file: the write throws before any append
    const { dir: d2, id: id2 } = fresh();
    writeFileSync(featurePaths(d2, id2).scenes, "not a directory");
    await expect(saveScene(d2, id2, { base_hash: null, elements: [rect("a")] })).rejects.toThrow();
    expect(readFeatureEvents(d2, id2).map((e) => e.type)).toEqual(["feature-created"]);
  });

  test("an image pasted once and saved N times is stored once (R12); a known image need not be resent", async () => {
    const { dir, id } = fresh();
    let base: string | null = null;
    for (let i = 0; i < 5; i++) {
      const r = await save(dir, id, base, [{ id: "img", type: "image", fileId: "f1" }, rect(`r${i}`)], { f1: { mimeType: "image/png", dataURL: PNG } });
      expect(r.status).toBe(200);
      base = r.hash;
    }
    expect(readdirSync(featurePaths(dir, id).files)).toHaveLength(1);
    const sha = readdirSync(featurePaths(dir, id).files)[0]!.replace(/\.bin$/, "");
    const lean = await save(dir, id, base, [{ id: "img", type: "image", fileId: "f1" }, rect("r9")], { f1: { mimeType: "image/png", sha } });
    expect(lean.status).toBe(200);
    const unknown = await save(dir, id, lean.hash, [{ id: "img2", type: "image", fileId: "f2" }], { f2: { mimeType: "image/png", sha: "0".repeat(64) } });
    expect(unknown.status).toBe(422);
    expect(unknown.body).toMatchObject({ missing_files: ["f2"] });
  });

  test("a scene round-trips byte-equal, images included", async () => {
    const { dir, id } = fresh();
    const els = [rect("b", { label: "ü ✨", groupIds: ["g"] }), { id: "img", type: "image", fileId: "f1", x: 1, y: 2 }];
    const one = await save(dir, id, null, els, { f1: { mimeType: "image/png", dataURL: PNG } });
    const got = loadScene(dir, id).body as { scene_hash: string; elements: SceneElement[]; files: Record<string, { mimeType: string; dataURL: string }> };
    expect(got.scene_hash).toBe(one.hash!);
    expect(got.files.f1!.dataURL).toBe(PNG);
    const sha = readdirSync(featurePaths(dir, id).files)[0]!.replace(/\.bin$/, "");
    const stored = Bun.gunzipSync(readFileSync(join(featurePaths(dir, id).scenes, `${one.hash}.json.gz`)));
    expect(canonicalScene(got.elements, { f1: { sha, mimeType: "image/png" } })).toBe(new TextDecoder().decode(stored));
  });

  test("a corrupt blob is 422 {unreadable, previous}, and the previous one opens", async () => {
    const { dir, id } = fresh();
    const one = await save(dir, id, null, [rect("a")]);
    const two = await save(dir, id, one.hash, [rect("a"), rect("b")]);
    writeFileSync(join(featurePaths(dir, id).scenes, `${two.hash}.json.gz`), "garbage");
    const r = loadScene(dir, id);
    expect(r.status).toBe(422);
    expect(r.body).toMatchObject({ unreadable: two.hash, previous: one.hash });
    expect(loadScene(dir, id, one.hash).status).toBe(200);
  });
});

describe("binding (R4, R17)", () => {
  test("bind writes box-bound {slug, name, element_id}; no stored scene carries customData.howdah", async () => {
    const { dir, id } = fresh();
    const one = await save(dir, id, null, [rect("e1", { customData: { howdah: { box: "smuggled" }, keep: 1 } })]);
    expect(bindBox(dir, id, { element_id: "e1", name: "Billing API" }).status).toBe(200);
    const ev = readFeatureEvents(dir, id).at(-1)!;
    expect(ev).toMatchObject({ type: "box-bound", slug: "billing-api", name: "Billing API", element_id: "e1" });
    for (const f of readdirSync(featurePaths(dir, id).scenes)) {
      const els = JSON.parse(new TextDecoder().decode(Bun.gunzipSync(readFileSync(join(featurePaths(dir, id).scenes, f))))).elements as SceneElement[];
      for (const e of els) expect((e.customData as Record<string, unknown> | undefined)?.howdah).toBeUndefined();
    }
    expect(one.status).toBe(200);
  });

  test("bind refuses a shape not in the saved scene, one already bound, and one that is not closed", async () => {
    const { dir, id } = fresh();
    await save(dir, id, null, [rect("e1"), { id: "t1", type: "text" }]);
    expect(bindBox(dir, id, { element_id: "nope", name: "X" }).status).toBe(409);
    expect(bindBox(dir, id, { element_id: "t1", name: "X" }).status).toBe(422);
    expect(bindBox(dir, id, { element_id: "e1", name: "X" }).status).toBe(200);
    expect(bindBox(dir, id, { element_id: "e1", name: "Y" }).status).toBe(409);
  });

  test("rename keeps the slug, re-attach keeps slug and name, unbind removes", async () => {
    const { dir, id, hash } = await drawn();
    await save(dir, id, hash, [rect("e-api"), rect("e-queue"), rect("e-new"), arrow("a-1", "e-api", "e-queue")]);
    expect(boxAction(dir, id, "api", { rename: "Public API" }).status).toBe(200);
    expect(boxAction(dir, id, "api", { reattach: "e-new" }).status).toBe(200);
    expect(readFeatureEvents(dir, id).at(-1)).toMatchObject({ type: "box-bound", slug: "api", name: "Public API", element_id: "e-new" });
    expect(boxAction(dir, id, "queue", { unbind: true }).status).toBe(200);
    expect((featureView(ctxFor(dir), id).state.boxes).map((b) => b.slug)).toEqual(["api"]);
  });

  test("link-bound carries only element_id; an arrow with a loose end is refused", async () => {
    const { dir, id, hash } = await drawn();
    expect(bindLink(dir, id, { element_id: "a-1" }).status).toBe(200);
    const ev = readFeatureEvents(dir, id).at(-1)!;
    const { seq: _s, ts: _t, ...payload } = ev;
    expect(payload).toEqual({ type: "link-bound", element_id: "a-1" });
    await save(dir, id, hash, [rect("e-api"), rect("e-queue"), arrow("a-1", "e-api", "e-queue"), arrow("a-2", "e-api", null)]);
    expect(bindLink(dir, id, { element_id: "a-2" }).status).toBe(422);
    expect(unbindLink(dir, id, "a-1").status).toBe(200);
  });

  test("decisions pin to bound boxes only; edit and remove", async () => {
    const { dir, id } = await drawn();
    expect(pinDecision(dir, id, { text: "Use SQS", tradeoff: "lock-in", boxes: ["queue"] }, () => "d1").status).toBe(200);
    expect(pinDecision(dir, id, { text: "x", boxes: ["ghost"] }).status).toBe(422);
    expect(editDecision(dir, id, "d1", { tradeoff: "managed" }).status).toBe(200);
    expect(featureView(ctxFor(dir), id).state.decisions).toEqual([{ id: "d1", text: "Use SQS", tradeoff: "managed", boxes: ["queue"] }]);
    expect(editDecision(dir, id, "d1", { remove: true }).status).toBe(200);
    expect(featureView(ctxFor(dir), id).state.decisions).toEqual([]);
  });
});

describe("approve (FC-4, R17)", () => {
  test("refused 422 with one problem per missing box and loose arrow; nothing appended", async () => {
    const { dir, id, hash } = await drawn();
    bindLink(dir, id, { element_id: "a-1" });
    // the queue box deleted, the arrow now loose
    const next = await save(dir, id, hash, [rect("e-api"), arrow("a-1", "e-api", null)]);
    const before = readFeatureEvents(dir, id).length;
    const r = approve(dir, id, { scene_hash: next.hash });
    expect(r.status).toBe(422);
    const problems = (r.body as { problems: Array<{ kind: string; message: string }> }).problems;
    expect(problems.map((p) => p.kind)).toEqual(["box-missing", "loose-end"]);
    expect(problems[0]!.message).toContain('"Queue"');
    expect(readFeatureEvents(dir, id).length).toBe(before);
  });

  test("a stale scene hash is refused 409", async () => {
    const { dir, id, hash } = await drawn();
    await save(dir, id, hash, [rect("e-api"), rect("e-queue"), rect("deco")]);
    expect(approve(dir, id, { scene_hash: hash }).status).toBe(409);
  });

  test("a valid approve appends revision 1, then 2, with the snapshot", async () => {
    const { dir, id, hash } = await drawn();
    bindLink(dir, id, { element_id: "a-1" });
    expect(approve(dir, id, { scene_hash: hash }).status).toBe(200);
    expect(readFeatureEvents(dir, id).at(-1)).toMatchObject({
      type: "feature-approved", revision: 1, scene_hash: hash,
      boxes: [{ slug: "api", name: "API", element_id: "e-api" }, { slug: "queue", name: "Queue", element_id: "e-queue" }],
      links: [{ element_id: "a-1", from: "api", to: "queue" }],
    });
    boxAction(dir, id, "api", { rename: "Public API" });
    expect(featureView(ctxFor(dir), id).unapproved.map((c) => c.kind)).toEqual(["box-renamed"]);
    expect(approve(dir, id, { scene_hash: hash }).status).toBe(200);
    expect(readFeatureEvents(dir, id).at(-1)).toMatchObject({ type: "feature-approved", revision: 2 });
    // approve() itself launches nothing: the route calls claimAndLaunchPlan after it (HOW-115)
    expect(readFeatureEvents(dir, id).map((e) => e.type).filter((t) => t.startsWith("plan-"))).toEqual([]);
  });

  test("a closed feature refuses every write but reopen", async () => {
    const { dir, id, hash } = await drawn();
    expect(closeFeature(dir, id).status).toBe(200);
    expect(bindLink(dir, id, { element_id: "a-1" }).status).toBe(409);
    expect(approve(dir, id, { scene_hash: hash }).status).toBe(409);
    expect((await save(dir, id, hash, [rect("x")])).status).toBe(409);
    expect(pinDecision(dir, id, { text: "t" }).status).toBe(409);
    expect(reopenFeature(dir, id).status).toBe(200);
    expect(bindLink(dir, id, { element_id: "a-1" }).status).toBe(200);
  });
});

// ---------------------------------------------------------------------------------------
// read model

function ctxFor(featuresDir: string, runsDir = tmp(), statuses: Record<string, RunStatus> = {}): FeatureCtx {
  return {
    featuresDir, runsDir, workspaceNames: () => WS,
    runInfo: (rid) => (statuses[rid] ? { status: statuses[rid]!, graph: rid.startsWith("plan") ? "plan-feature" : "implement-ticket", name: rid, goal: "g" } : null),
  };
}

function writeRun(runsDir: string, id: string, inputs: Record<string, string>, extra = "") {
  mkdirSync(join(runsDir, id), { recursive: true });
  writeFileSync(join(runsDir, id, "run.jsonl"), JSON.stringify({ type: "run-started", graph: "implement-ticket", inputs, pinned_prompts: {}, seq: 1, ts: "2026-01-01T00:00:00Z" }) + "\n" + extra);
}

describe("read model (4-1, FCD-2, FCD-10)", () => {
  test("runs are found by their first line's feature tag and grouped by box", async () => {
    const { dir, id, hash } = await drawn();
    approve(dir, id, { scene_hash: hash });
    const runs = tmp();
    writeRun(runs, "r-api", { goal: "g", feature: JSON.stringify({ id, boxes: [{ slug: "api", mine: true }, { slug: "queue" }] }) }, "{not even json\n");
    writeRun(runs, "r-api-2", { goal: "g", feature: JSON.stringify({ id, boxes: [{ slug: "api", mine: true }] }) });
    writeRun(runs, "plan-1", { goal: "g", feature: id });
    writeRun(runs, "other", { goal: "g", feature: JSON.stringify({ id: "someone-else", boxes: ["api"] }) });
    writeRun(runs, "plain", { goal: "g" });
    const v = featureView(ctxFor(dir, runs, { "r-api": "done", "r-api-2": "needs-input", "plan-1": "done", other: "running", plain: "running" }), id);
    expect(v.runs.map((r) => r.id).sort()).toEqual(["plan-1", "r-api", "r-api-2"]);
    expect(v.byBox).toEqual([{ slug: "api", name: "API", runs: ["r-api-2", "r-api"] }]);
    expect(v.notOnBox).toEqual(["plan-1"]);
    expect(v.waiting).toEqual(["r-api-2"]);
    expect(v.phase.word).toBe("Building 1/2");
  });

  test("HOW-122: a run launched from New run (featureInput) is one of the feature's runs, on its ticked boxes", async () => {
    const { dir, id, hash } = await drawn();
    approve(dir, id, { scene_hash: hash });
    const runs = tmp();
    // exactly what POST /api/runs → core/launch-args.ts → run-started carries: the input as a string
    writeRun(runs, "quick-task-1", { goal: "g", feature: featureInput(id, ["api"]) });
    expect(featureRuns(ctxFor(dir, runs, { "quick-task-1": "running" }), id)).toEqual([
      { id: "quick-task-1", name: "quick-task-1", graph: "implement-ticket", status: "running", boxes: ["api"] },
    ]);
  });

  test("HOW-122: featureName reads the name from the feature's first line, and null for no such feature", async () => {
    const { dir, id } = fresh();
    expect(featureName(dir, id)).toBe("Billing");
    expect(featureName(dir, "not-there-1")).toBeNull();
    expect(featureName(dir, "../etc")).toBeNull();
  });

  test("the list: waiting first, then latest update; Closed last", () => {
    const rows = [
      { id: "a", closed: false, waiting: 0, updated: "2026-01-03" },
      { id: "b", closed: true, waiting: 2, updated: "2026-01-09" },
      { id: "c", closed: false, waiting: 1, updated: "2026-01-01" },
      { id: "d", closed: false, waiting: 0, updated: "2026-01-05" },
    ];
    expect(sortFeatures(rows).map((r) => r.id)).toEqual(["c", "d", "a", "b"]);
  });

  test("listFeatures folds every feature", async () => {
    const { dir, id } = await drawn();
    const list = listFeatures(ctxFor(dir));
    expect(list).toEqual([expect.objectContaining({ id, name: "Billing", workspaces: ["api", "web"], phase: expect.objectContaining({ word: "Drawing" }), rollup: null, drift: null })]);
  });

  test("routes: create, view, and a write", async () => {
    const dir = tmp();
    const ctx = ctxFor(dir);
    const post = (path: string, body: unknown) => handleFeatureRoute(new Request(`http://localhost${path}`, { method: "POST", body: JSON.stringify(body) }), new URL(`http://localhost${path}`), ctx);
    const created = await post("/api/features", { name: "Checkout", goal: "g", workspaces: ["web"] });
    expect(created!.status).toBe(201);
    const { id } = (await created!.json()) as { id: string };
    expect((await post("/api/features", { name: "x", goal: "g", workspaces: ["zzz"] }))!.status).toBe(422);
    const view = await handleFeatureRoute(new Request(`http://localhost/api/features/${id}`), new URL(`http://localhost/api/features/${id}`), ctx);
    expect(((await view!.json()) as { state: { name: string } }).state.name).toBe("Checkout");
    expect((await post(`/api/features/${id}/close`, {}))!.status).toBe(200);
    expect((await handleFeatureRoute(new Request("http://localhost/api/features/nope-123"), new URL("http://localhost/api/features/nope-123"), ctx))!.status).toBe(404);
  });
});

// ---------------------------------------------------------------------------------------
// HOW-116: the Where lens on a real log (FC-6, R7, R8, S3)

/** a child run whose implementation.report published `change_map`, worked in `cwd` at `head` */
function writeChild(runsDir: string, id: string, featureId: string, boxes: string[], changeMap: unknown | null, opts: { cwd?: string; head?: string } = {}) {
  const lines = [
    { type: "run-started", graph: "implement-ticket", inputs: { goal: "g", feature: featureInput(featureId, boxes) }, pinned_prompts: {}, cwd: opts.cwd, folder_kind: "repo", seq: 1, ts: "2026-01-01T00:00:00Z" },
    { type: "reconciled", node: "implementation.report", git: { repo: true, branch: `howdah/${id}`, head: opts.head ?? "abc", uncommitted: 0, unpushed: 0 }, disagreements: [], seq: 2, ts: "2026-01-01T00:01:00Z" },
    ...(changeMap ? [
      { type: "node-started", node: "implementation.report", visit: 1, seq: 3, ts: "2026-01-01T00:02:00Z" },
      { type: "node-finished", node: "implementation.report", visit: 1, outcome: "succeeded", writes: { change_map: changeMap }, seq: 4, ts: "2026-01-01T00:03:00Z" },
    ] : []),
  ];
  mkdirSync(join(runsDir, id), { recursive: true });
  writeFileSync(join(runsDir, id, "run.jsonl"), lines.map((l) => JSON.stringify(l)).join("\n") + "\n");
}
const cm = (components: Array<Record<string, unknown>>, links: Array<[string, string]> = []) => ({
  title: "t", summary: "s", components: components.map((c) => ({ label: String(c.id), status: "new", ...c })), links: links.map(([from, to]) => ({ from, to })), flow: [], risks: [],
});

describe("HOW-116: the Where lens read model", () => {
  test("no revision, no lens; the list's drift is null before approval", async () => {
    const { dir, id } = await drawn();
    expect(featureView(ctxFor(dir), id).where).toBeNull();
  });

  test("the lane comes from the report's none_kind on a real log — a file named *.test.ts tagged internal stays internal", async () => {
    const { dir, id, hash } = await drawn();
    approve(dir, id, { scene_hash: hash });
    const runs = tmp();
    writeChild(runs, "c1", id, ["api"], cm([
      { id: "handler", feature_box: "api", how: ["`src/api/handler.ts`: the route"] },
      { id: "api.test.ts", feature_box: "none", none_kind: "internal" },
      { id: "fake-db", feature_box: "none", none_kind: "check" },
      { id: "glue", feature_box: "none" },
      { id: "mystery" },
    ]), { cwd: "/code/api/" });
    const ctx = { ...ctxFor(dir, runs, { c1: "done" }), workspacePaths: () => ({ api: "/code/api", web: "/code/web" }) };
    const w = featureView(ctx, id).where!;
    expect(w.outsidePicture).toEqual([
      { run: "c1", component: "api.test.ts", lane: "internal" },
      { run: "c1", component: "fake-db", lane: "check" },
      { run: "c1", component: "glue", lane: null },
    ]);
    expect(w.unassigned).toEqual([{ run: "c1", component: "mystery" }]);
    expect(w.untagged).toEqual([{ run: "c1", building: 5, none: 3, unassigned: 1 }]);
    expect(w.boxes.api!.markers).toEqual(["claimed"]);
    expect(w.boxes.queue!.markers).toEqual(["not-planned"]);
    expect(w.boxes.queue!.touch).toBe("untouched");
    expect(w.runs.c1).toEqual({ name: "c1", status: "done", workspace: "api" });
    expect(w.components.c1!.handler).toEqual({ label: "handler", status: "new", files: ["src/api/handler.ts"] });
    expect(w.summary).toBe("1 of 2 boxes built · 1 unassigned");
    expect(listFeatures(ctx)[0]!.drift).toBe(w.drift);
  });

  test("R8 / S3 point 4: a neighbour link over an UNBOUND arrow is unproven and names that arrow; never built-not-drawn", async () => {
    const { dir, id, hash } = await drawn(); // a-1 joins the two boxes and is NOT bound
    approve(dir, id, { scene_hash: hash });
    const runs = tmp();
    writeChild(runs, "c1", id, ["api"], cm([{ id: "h", feature_box: "api" }, { id: "q", feature_box: "queue", status: "reused" }], [["h", "q"]]));
    const w = featureView(ctxFor(dir, runs, { c1: "done" }), id).where!;
    expect(w.builtNotDrawn).toEqual([]);
    expect(w.unprovenLinks).toEqual([{ from: "api", to: "queue", run: "c1" }]);
    expect(w.unprovenArrows).toEqual([{ from: "api", to: "queue", element_id: "a-1" }]);
    expect(w.boxes.queue!.touch).toBe("neighbour");
  });

  test("R7: a removed box that was built gets a ghost at its place in the newest revision that had it", async () => {
    const { dir, id, hash } = await drawn();
    approve(dir, id, { scene_hash: hash });
    // move queue, approve again, then unbind it and approve a third time
    const s2 = await save(dir, id, hash, [rect("e-api"), rect("e-queue", { x: 300, y: 40, width: 120, height: 60 }), arrow("a-1", "e-api", "e-queue")]);
    approve(dir, id, { scene_hash: s2.hash });
    expect(boxAction(dir, id, "queue", { unbind: true }).status).toBe(200);
    const s3 = await save(dir, id, s2.hash, [rect("e-api"), arrow("a-1", "e-api", null)]);
    approve(dir, id, { scene_hash: s3.hash });
    const runs = tmp();
    writeChild(runs, "c1", id, ["api"], cm([{ id: "q", feature_box: "queue" }]));
    const w = featureView(ctxFor(dir, runs, { c1: "done" }), id).where!;
    expect(w.removedAfterBuild).toEqual([{ slug: "queue", claims: [{ run: "c1", component: "q" }] }]);
    expect(w.ghosts).toEqual([{ slug: "queue", name: "Queue", rect: { x: 300, y: 40, width: 120, height: 60 } }]);
  });

  test("a finished child with no change_map is unmapped; the plan run is never a child", async () => {
    const { dir, id, hash } = await drawn();
    approve(dir, id, { scene_hash: hash });
    const runs = tmp();
    writeChild(runs, "c1", id, ["api"], null);
    writeRun(runs, "plan-1", { goal: "g", feature: id });
    const w = featureView(ctxFor(dir, runs, { c1: "failed-terminal", "plan-1": "done" }), id).where!;
    expect(w.unmapped).toEqual([{ run: "c1", state: "failed" }]);
    expect(Object.keys(w.runs)).toEqual(["c1"]);
    expect(w.boxes.api!.markers).toEqual(["not-built-run-failed"]);
  });

  test("workspaceOf matches a configured path, trailing slash or not; nothing else", () => {
    expect(workspaceOf({ api: "/code/api/" }, "/code/api")).toBe("api");
    expect(workspaceOf({ api: "/code/api" }, "/code/api-2")).toBeNull();
    expect(workspaceOf({ api: "/code/api" }, null)).toBeNull();
  });
});
