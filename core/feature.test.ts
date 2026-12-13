/**
 * HOW-114 T4: the Feature fold, table-driven over event sequences. One test per FC-6 drift row
 * and each R4 / R7 / R8 / R17 case named in docs/designs/feature-canvas.md's ledger.
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { FeatureEvent } from "../log/feature-events";
import {
  approvalProblems, boxSlugFor, canonicalScene, featureInput, featureRunTag, FEATURE_ID, foldFeature, newFeatureId, phaseOf, planFeatureInput, planRunId, planWork,
  resolvePicture, rollupStatus, sceneHash, snapshotOf, unapprovedChanges, whereFold, emptyWhere, untaggedLine, whereSummary, driftCount, filesOf, weakestTier, TIER_WORDS,
  type FeatureRun, type Revision, type SceneElement, type WhereChild, type WhereComponent,
} from "./feature";

const created: FeatureEvent = { type: "feature-created", name: "Billing", workspaces: ["api", "web"], goal: "Bill monthly" };
const box = (id: string, extra: Partial<SceneElement> = {}): SceneElement => ({ id, type: "rectangle", x: 0, y: 0, width: 100, height: 60, ...extra });
const arrow = (id: string, from: string | null, to: string | null, extra: Partial<SceneElement> = {}): SceneElement => ({
  id, type: "arrow", startBinding: from ? { elementId: from } : null, endBinding: to ? { elementId: to } : null, ...extra,
});

/** a feature with two bound boxes (api, queue) and one bound link between them */
const bound: FeatureEvent[] = [
  created,
  { type: "box-bound", slug: "api", name: "API", element_id: "e-api" },
  { type: "box-bound", slug: "queue", name: "Queue", element_id: "e-queue" },
  { type: "link-bound", element_id: "a-1" },
];
const goodScene = { elements: [box("e-api"), box("e-queue"), arrow("a-1", "e-api", "e-queue")] };

describe("foldFeature", () => {
  test("created, workspaces kept in order, scenes and previous scenes", () => {
    const s = foldFeature([
      created,
      { type: "scene-saved", scene_hash: "h1", base_hash: null, files: [] },
      { type: "scene-saved", scene_hash: "h2", base_hash: "h1", files: [] },
      { type: "scene-saved", scene_hash: "h3", base_hash: "h2", files: [] },
    ]);
    expect(s.workspaces).toEqual(["api", "web"]);
    expect(s.latestScene).toBe("h3");
    expect(s.previousScenes).toEqual(["h2", "h1"]);
  });

  test("re-attach: a second box-bound for a slug keeps the slug and name, changes the element (R4)", () => {
    const s = foldFeature([...bound, { type: "box-bound", slug: "api", name: "ignored", element_id: "e-api-2" }]);
    expect(s.boxes).toEqual([{ slug: "api", name: "API", element_id: "e-api-2" }, { slug: "queue", name: "Queue", element_id: "e-queue" }]);
  });

  test("rename keeps the slug; unbind removes it", () => {
    const s = foldFeature([...bound, { type: "box-renamed", slug: "api", name: "Public API" }, { type: "box-unbound", slug: "queue" }]);
    expect(s.boxes).toEqual([{ slug: "api", name: "Public API", element_id: "e-api" }]);
  });

  test("decisions pin, edit and remove; flows save and remove; close and reopen", () => {
    const s = foldFeature([
      ...bound,
      { type: "decision-pinned", id: "d1", text: "Use SQS", tradeoff: "vendor lock", boxes: ["queue"] },
      { type: "decision-pinned", id: "d2", text: "x", tradeoff: "y", boxes: [] },
      { type: "decision-edited", id: "d1", tradeoff: "lock-in, but managed" },
      { type: "decision-removed", id: "d2" },
      { type: "flow-saved", id: "f1", name: "Bill", links: ["a-1"], steps: ["send"] },
      { type: "flow-saved", id: "f2", name: "Gone", links: [], steps: [] },
      { type: "flow-removed", id: "f2" },
      { type: "feature-closed" },
    ]);
    expect(s.decisions).toEqual([{ id: "d1", text: "Use SQS", tradeoff: "lock-in, but managed", boxes: ["queue"] }]);
    expect(s.flows.map((f) => f.id)).toEqual(["f1"]);
    expect(s.closed).toBe(true);
    expect(foldFeature([created, { type: "feature-closed" }, { type: "feature-reopened" }]).closed).toBe(false);
  });
});

describe("resolvePicture (R4, R17)", () => {
  test("a valid picture: both boxes in the drawing, the link ok with endpoints from the arrow", () => {
    const p = resolvePicture(foldFeature(bound), goodScene);
    expect(p.boxes.map((b) => b.state)).toEqual(["in-drawing", "in-drawing"]);
    expect(p.links).toEqual([{ element_id: "a-1", state: "ok", from: "api", to: "queue" }]);
  });

  test("R4: a bound element deleted from the drawing is missing (removed or isDeleted)", () => {
    const s = foldFeature(bound);
    expect(resolvePicture(s, { elements: [box("e-queue")] }).boxes[0]!.state).toBe("missing");
    expect(resolvePicture(s, { elements: [box("e-api", { isDeleted: true }), box("e-queue")] }).boxes[0]!.state).toBe("missing");
  });

  test("R4: a duplicate (a fresh id, the same customData) is decoration, never bound", () => {
    const s = foldFeature(bound);
    const dup = box("e-api-copy", { customData: { howdah: { box: "api" } } });
    const p = resolvePicture(s, { elements: [...goodScene.elements, dup] });
    expect(p.slugOf["e-api-copy"]).toBeUndefined();
    expect(p.boxes.find((b) => b.slug === "api")!.element_id).toBe("e-api");
  });

  test("R4: customData is never read — a bound element WITHOUT it is still bound", () => {
    const p = resolvePicture(foldFeature(bound), { elements: [box("e-api", { customData: { howdah: { box: "other" } } }), box("e-queue")] });
    expect(p.slugOf["e-api"]).toBe("api");
  });

  test("R17: missing arrow, loose end, unbound end", () => {
    const s = foldFeature(bound);
    expect(resolvePicture(s, { elements: [box("e-api"), box("e-queue")] }).links[0]!.state).toBe("missing-arrow");
    expect(resolvePicture(s, { elements: [box("e-api"), box("e-queue"), arrow("a-1", "e-api", null)] }).links[0]!.state).toBe("loose-end");
    expect(resolvePicture(s, { elements: [box("e-api"), box("e-queue"), box("e-deco"), arrow("a-1", "e-api", "e-deco")] }).links[0]).toEqual({ element_id: "a-1", state: "unbound-end", from: "api", to: null });
  });

  test("the endpoints follow the drawing: re-pointing the arrow changes them, no event needed", () => {
    const s = foldFeature([...bound, { type: "box-bound", slug: "db", name: "DB", element_id: "e-db" }]);
    const p = resolvePicture(s, { elements: [box("e-api"), box("e-queue"), box("e-db"), arrow("a-1", "e-api", "e-db")] });
    expect(p.links[0]).toMatchObject({ from: "api", to: "db", state: "ok" });
  });
});

describe("approvalProblems (R17)", () => {
  test("a valid picture has no problems", () => {
    expect(approvalProblems(foldFeature(bound), goodScene)).toEqual([]);
  });

  test("one problem per missing box and per bad link, each naming it", () => {
    const s = foldFeature([...bound, { type: "link-bound", element_id: "a-2" }, { type: "link-bound", element_id: "a-3" }]);
    const scene = { elements: [box("e-queue"), arrow("a-1", "e-api", "e-queue"), arrow("a-2", "e-queue", null), box("e-x"), arrow("a-3", "e-queue", "e-x")] };
    const problems = approvalProblems(s, scene);
    expect(problems.map((p) => p.kind)).toEqual(["box-missing", "unbound-end", "loose-end", "unbound-end"]);
    expect(problems[0]!.message).toContain('"API"');
    expect(problems[0]!.slug).toBe("api");
    expect(problems[2]!.message).toContain("Queue → ?");
    expect(problems[2]!.element_id).toBe("a-2");
  });

  test("a missing arrow is named", () => {
    const p = approvalProblems(foldFeature(bound), { elements: [box("e-api"), box("e-queue")] });
    expect(p).toEqual([expect.objectContaining({ kind: "missing-arrow", element_id: "a-1" })]);
    expect(p[0]!.message).toBe("A bound link's arrow is not in the drawing. Unbind it.");
    // once approved, the revision remembers what the arrow joined
    const s = foldFeature([...bound, { type: "feature-approved", revision: 1, scene_hash: "h", boxes: [], links: [{ element_id: "a-1", from: "api", to: "queue" }] }]);
    expect(approvalProblems(s, { elements: [box("e-api"), box("e-queue")] })[0]!.message).toContain("API → Queue");
  });

  test("nothing bound is refused, with a reason", () => {
    expect(approvalProblems(foldFeature([created]), { elements: [box("e")] }).map((p) => p.kind)).toEqual(["nothing-bound"]);
  });
});

describe("unapprovedChanges (FC-4)", () => {
  const approved = (s = foldFeature(bound)): FeatureEvent => ({ type: "feature-approved", revision: 1, scene_hash: "h", ...snapshotOf(resolvePicture(s, goodScene)) });

  test("nothing before the first approval; nothing right after it", () => {
    expect(unapprovedChanges(foldFeature(bound), resolvePicture(foldFeature(bound), goodScene))).toEqual([]);
    const s = foldFeature([...bound, approved()]);
    expect(unapprovedChanges(s, resolvePicture(s, goodScene))).toEqual([]);
  });

  test("decoration, decisions and flows never count", () => {
    const s = foldFeature([...bound, approved(), { type: "decision-pinned", id: "d", text: "t", tradeoff: "x", boxes: ["api"] }, { type: "flow-saved", id: "f", name: "n", links: ["a-1"], steps: [] }]);
    const scene = { elements: [...goodScene.elements, box("decoration"), { id: "t", type: "text" }] };
    expect(unapprovedChanges(s, resolvePicture(s, scene))).toEqual([]);
  });

  test("a bound box added, renamed, re-attached or unbound counts; so does a link", () => {
    const s = foldFeature([
      ...bound, approved(),
      { type: "box-bound", slug: "db", name: "DB", element_id: "e-db" },
      { type: "box-renamed", slug: "api", name: "Public API" },
      { type: "box-bound", slug: "queue", name: "Queue", element_id: "e-queue-2" },
      { type: "link-unbound", element_id: "a-1" },
    ]);
    const scene = { elements: [box("e-api"), box("e-queue-2"), box("e-db")] };
    expect(unapprovedChanges(s, resolvePicture(s, scene)).map((c) => c.kind).sort()).toEqual(["box-added", "box-reattached", "box-renamed", "link-removed"]);
  });
});

describe("featureRunTag: which runs belong to a feature", () => {
  test("run-started.feature, else inputs.feature; JSON string, object or bare id", () => {
    expect(featureRunTag({ feature: "billing-abc123" })).toEqual({ feature: "billing-abc123", boxes: [] });
    expect(featureRunTag({ inputs: { feature: JSON.stringify({ id: "billing-abc123", boxes: [{ slug: "api", mine: true }, { slug: "queue" }] }) } })).toEqual({ feature: "billing-abc123", boxes: ["api"] });
    expect(featureRunTag({ feature: { id: "billing-abc123", boxes: ["api", "queue"] }, inputs: { feature: "other-1" } })).toEqual({ feature: "billing-abc123", boxes: ["api", "queue"] });
  });

  test("malformed input is null, never a throw", () => {
    for (const bad of [null, undefined, {}, { feature: "" }, { feature: "{not json" }, { feature: "../etc" }, { feature: 7 }, { feature: [1] }, { inputs: { feature: '{"id":"UPPER"}' } }, { feature: { id: 3 } }]) {
      expect(featureRunTag(bad as never)).toBeNull();
    }
    expect(featureRunTag({ feature: { id: "ok-1", boxes: [null, 3, { slug: 4 }, "q"] } })).toEqual({ feature: "ok-1", boxes: ["q"] });
  });

  test("HOW-122: featureInput writes exactly what featureRunTag reads, as a CLI-safe string", () => {
    const v = featureInput("billing-abc123", ["api", "queue"]);
    expect(typeof v).toBe("string");
    expect(featureRunTag({ inputs: { feature: v } })).toEqual({ feature: "billing-abc123", boxes: ["api", "queue"] });
    expect(featureRunTag({ inputs: { feature: featureInput("billing-abc123", []) } })).toEqual({ feature: "billing-abc123", boxes: [] });
  });

  test("HOW-115: plain slugs write byte-for-byte what HOW-122 wrote; marked boxes say which are the run's", () => {
    expect(featureInput("billing-abc123", ["api", "queue"])).toBe(JSON.stringify({ id: "billing-abc123", boxes: ["api", "queue"] }));
    const child = featureInput("billing-abc123", [{ slug: "api", name: "API", mine: true }, { slug: "queue", name: "Queue", mine: false, neighbour: true }]);
    expect(featureRunTag({ inputs: { feature: child } })).toEqual({ feature: "billing-abc123", boxes: ["api"] });
    // a slice with no box of its own marks every box false — on none, not on all
    const none = featureInput("billing-abc123", [{ slug: "api", mine: false }, { slug: "queue", mine: false }]);
    expect(featureRunTag({ inputs: { feature: none } })).toEqual({ feature: "billing-abc123", boxes: [] });
  });
});

describe("HOW-115: the plan's launch", () => {
  const state = () => foldFeature([
    { type: "feature-created", name: "Billing", workspaces: ["api", "web"], goal: "Bill monthly" },
    { type: "feature-approved", revision: 1, scene_hash: "h", boxes: [{ slug: "api", name: "API", element_id: "e1" }, { slug: "queue", name: "Queue", element_id: "e2" }], links: [{ element_id: "a1", from: "api", to: "queue" }] },
    { type: "flow-saved", id: "f1", name: "Bill", links: ["a1"], steps: ["open billing"] },
  ]);

  test("one claim stands; plan-launched marks it launched; a second claim is ignored", () => {
    const s = foldFeature([
      { type: "feature-created", name: "B", workspaces: ["api"], goal: "g" },
      { type: "plan-launch-claimed", revision: 1, run_id: "feature--b-1--r1" },
      { type: "plan-launch-claimed", revision: 2, run_id: "feature--b-1--r2" },
      { type: "plan-launched", revision: 2, run_id: "feature--b-1--r2" },
    ]);
    expect(s.launch).toEqual({ revision: 1, run_id: "feature--b-1--r1", launched: false });
    expect(foldFeature([{ type: "plan-launch-claimed", revision: 1, run_id: "x" }, { type: "plan-launched", revision: 1, run_id: "x" }]).launch?.launched).toBe(true);
  });

  test("planFeatureInput carries the approved boxes, links, decisions and flows, and featureRunTag reads its id", () => {
    const s = state();
    const input = planFeatureInput(s, "billing-abc123", s.revisions[0]!);
    expect(input).toEqual({
      id: "billing-abc123", revision: 1, name: "Billing", goal: "Bill monthly", workspaces: ["api", "web"],
      boxes: [{ slug: "api", name: "API" }, { slug: "queue", name: "Queue" }], links: [{ from: "api", to: "queue" }],
      decisions: [], flows: [{ id: "f1", name: "Bill", links: [{ from: "api", to: "queue" }], steps: ["open billing"] }],
    });
    expect(featureRunTag({ inputs: { feature: JSON.stringify(input) } })?.feature).toBe("billing-abc123");
    expect(planRunId("billing-abc123", 1)).toBe("feature--billing-abc123--r1");
    expect(planWork(s, "billing-abc123", s.revisions[0]!)).toContain("- API (`api`)");
  });
});

describe("rollupStatus (FCD-10)", () => {
  test("waiting on you > failed > running > queued > done, with the count", () => {
    expect(rollupStatus(["done", "running", "needs-input", "failed-terminal"])).toEqual({ status: "needs-input", count: 4 });
    expect(rollupStatus(["done", "running", "failed-terminal"])).toEqual({ status: "failed-terminal", count: 3 });
    expect(rollupStatus(["done", "queued", "running"])!.status).toBe("running");
    expect(rollupStatus(["done", "queued"])!.status).toBe("queued");
    expect(rollupStatus(["done"])).toEqual({ status: "done", count: 1 });
    expect(rollupStatus([])).toBeNull();
  });
});

describe("phaseOf", () => {
  const approvedState = foldFeature([...bound, { type: "feature-approved", revision: 1, scene_hash: "h", boxes: [], links: [] }]);
  const run = (id: string, status: FeatureRun["status"], graph = "implement-ticket"): FeatureRun => ({ id, graph, status });
  test("each phase", () => {
    expect(phaseOf(foldFeature(bound), []).word).toBe("Drawing");
    expect(phaseOf(approvedState, []).word).toBe("Approved");
    expect(phaseOf(approvedState, [run("p", "running", "plan-feature")]).word).toBe("Planning");
    expect(phaseOf(approvedState, [run("p", "done", "plan-feature"), run("a", "done"), run("b", "running")]).word).toBe("Building 1/2");
    expect(phaseOf(approvedState, [run("p", "done", "plan-feature"), run("a", "done"), run("b", "failed-terminal")]).word).toBe("Ready to review");
    expect(phaseOf({ ...approvedState, closed: true }, [run("a", "running")]).word).toBe("Closed");
  });
});

describe("ids, slugs and the scene hash", () => {
  test("generated ids are path-safe; box slugs are unique", () => {
    for (const n of ["Billing", "../../etc/passwd", "Ünïcødé ✨", "", "x".repeat(200)]) expect(newFeatureId(n)).toMatch(FEATURE_ID);
    expect(boxSlugFor("Billing API", [])).toBe("billing-api");
    expect(boxSlugFor("Billing API", ["billing-api", "billing-api-2"])).toBe("billing-api-3");
    expect(boxSlugFor("!!!", [])).toBe("box");
  });

  test("canonicalScene: key order, deleted elements and unused files do not matter; customData.howdah is stripped", async () => {
    const a = canonicalScene([{ id: "1", type: "rectangle", x: 1, y: 2 }, { id: "2", type: "image", fileId: "f1" }], { f1: { sha: "s", mimeType: "image/png" }, f2: { sha: "t", mimeType: "image/png" } });
    const b = canonicalScene([{ y: 2, x: 1, type: "rectangle", id: "1" }, { id: "gone", type: "rectangle", isDeleted: true }, { fileId: "f1", type: "image", id: "2", customData: { howdah: { box: "x" } } }], { f1: { mimeType: "image/png", sha: "s" } });
    expect(a).toBe(b);
    expect(a).not.toContain("howdah");
    expect(JSON.parse(a).files).toEqual({ f1: { sha: "s", mimeType: "image/png" } });
    expect(await sceneHash(a)).toBe(await sceneHash(b));
    expect(await sceneHash(a)).toMatch(/^[0-9a-f]{64}$/);
  });
});

// ---------------------------------------------------------------------------------------
// FC-6, one test per row; R7 and R8

const rev = (boxes: string[], links: Array<[string, string, string]> = []): Pick<Revision, "boxes" | "links"> => ({
  boxes: boxes.map((slug) => ({ slug, name: slug, element_id: `e-${slug}` })),
  links: links.map(([element_id, from, to]) => ({ element_id, from, to })),
});
const child = (run: string, boxes: string[], state: WhereChild["state"], components: Array<[string, string | undefined, string?]> = [], links: Array<[string, string]> = []): WhereChild => ({
  run, boxes, state,
  map: { components: components.map(([id, feature_box, status]) => ({ id, ...(feature_box !== undefined ? { feature_box } : {}), ...(status ? { status } : {}) })), links: links.map(([from, to]) => ({ from, to })) },
});

describe("whereFold: FC-6 box rows", () => {
  test("Claimed: a component's feature_box is the box", () => {
    const w = whereFold([rev(["api"])], [child("r1", ["api"], "succeeded", [["c1", "api"]])]);
    expect(w.boxes.api).toEqual({ markers: ["claimed"], claims: [{ run: "r1", component: "c1" }], touch: "claimed", provisional: false });
  });
  test("In progress: named by a slice whose child is not terminal", () => {
    expect(whereFold([rev(["api"])], [child("r1", ["api"], "running")]).boxes.api!.markers).toEqual(["in-progress"]);
  });
  test("Not built: named, every child succeeded, nothing claims it", () => {
    expect(whereFold([rev(["api"])], [child("r1", ["api"], "succeeded", [["c1", "none"]])]).boxes.api!.markers).toEqual(["not-built"]);
  });
  test("Not built — run failed: named only by children that failed", () => {
    expect(whereFold([rev(["api"])], [child("r1", ["api"], "failed"), child("r2", ["api"], "failed")]).boxes.api!.markers).toEqual(["not-built-run-failed"]);
  });
  test("Not planned: in the revision, named by no slice", () => {
    expect(whereFold([rev(["api", "legacy"])], [child("r1", ["api"], "succeeded", [["c1", "api"]])]).boxes.legacy!.markers).toEqual(["not-planned"]);
  });
  test("Off-slice: claimed by a component whose own slice does not name the box", () => {
    expect(whereFold([rev(["api", "queue"])], [child("r1", ["api"], "succeeded", [["c1", "api"], ["c2", "queue"]])]).boxes.queue!.markers).toEqual(["claimed", "off-slice"]);
  });
  test("Outside the picture: feature_box is 'none'", () => {
    expect(whereFold([rev(["api"])], [child("r1", ["api"], "succeeded", [["c1", "none"]])]).outsidePicture).toEqual([{ run: "r1", component: "c1", lane: null }]);
  });
  test("Unassigned: a missing tag, or a slug no revision ever had", () => {
    const w = whereFold([rev(["api"])], [child("r1", ["api"], "succeeded", [["c1", undefined], ["c2", "made-up"]])]);
    expect(w.unassigned).toEqual([{ run: "r1", component: "c1" }, { run: "r1", component: "c2" }]);
    expect(w.removedAfterBuild).toEqual([]);
  });
  test("R7: a slug an earlier revision had and the latest lacks is 'box removed after build', not unassigned", () => {
    const w = whereFold([rev(["api", "queue"]), rev(["api"])], [child("r1", ["api", "queue"], "succeeded", [["c1", "queue"]])]);
    expect(w.removedAfterBuild).toEqual([{ slug: "queue", claims: [{ run: "r1", component: "c1" }] }]);
    expect(w.unassigned).toEqual([]);
  });
  test("a reused component proves links but claims no box", () => {
    expect(whereFold([rev(["api"])], [child("r1", ["api"], "succeeded", [["c1", "api", "reused"]])]).boxes.api!.markers).toEqual(["not-built"]);
  });
});

describe("whereFold: FC-6 link rows and R8", () => {
  const r = rev(["api", "queue"], [["a-1", "api", "queue"]]);
  test("built: one map shows a link between components claiming each end", () => {
    const w = whereFold([r], [child("r1", ["api", "queue"], "succeeded", [["c1", "api"], ["c2", "queue"]], [["c1", "c2"]])]);
    expect(w.links[0]!.marker).toBe("built");
    expect(w.builtNotDrawn).toEqual([]);
  });
  test("Drawn, not built — same run built both ends and its map lacks the link", () => {
    const w = whereFold([r], [child("r1", ["api", "queue"], "succeeded", [["c1", "api"], ["c2", "queue"]])]);
    expect(w.links[0]!.marker).toBe("drawn-not-built");
  });
  test("pending while a child naming either end is still building", () => {
    expect(whereFold([r], [child("r1", ["api"], "running")]).links[0]!.marker).toBe("pending");
  });
  test("R8 cross-run unproven: ends built by different runs, no map shows the link", () => {
    const w = whereFold([r], [child("r1", ["api"], "succeeded", [["c1", "api"]]), child("r2", ["queue"], "succeeded", [["c2", "queue"]])]);
    expect(w.links[0]!.marker).toBe("link-unproven");
  });
  test("R8 cross-run proven: one run names the neighbour as a reused component on its box", () => {
    const w = whereFold([r], [
      child("r1", ["api"], "succeeded", [["c1", "api"], ["q-ref", "queue", "reused"]], [["c1", "q-ref"]]),
      child("r2", ["queue"], "succeeded", [["c2", "queue"]]),
    ]);
    expect(w.links[0]!.marker).toBe("built");
  });
  test("Built, not drawn: a map joins two boxes no bound link joins", () => {
    const w = whereFold([rev(["api", "queue", "email"], [["a-1", "api", "queue"]])], [child("r1", ["api", "email"], "succeeded", [["c1", "api"], ["c3", "email"]], [["c1", "c3"]])]);
    expect(w.builtNotDrawn).toEqual([{ from: "api", to: "email", run: "r1" }]);
  });
  test("HOW-116 / S3 point 4: a link to a NEIGHBOUR (reused) component with no bound link is unproven, never 'built, not drawn'", () => {
    // r1 builds api and only names email as a reused neighbour; no bound link joins api and email
    const w = whereFold([rev(["api", "queue", "email"], [["a-1", "api", "queue"]])], [
      child("r1", ["api"], "succeeded", [["c1", "api"], ["e-ref", "email", "reused"]], [["c1", "e-ref"]]),
    ]);
    expect(w.builtNotDrawn).toEqual([]);
    expect(w.unprovenLinks).toEqual([{ from: "api", to: "email", run: "r1" }]);
  });
  test("a neighbour link across a BOUND link still proves it built (R8 A), and is not also unproven", () => {
    const w = whereFold([r], [child("r1", ["api"], "succeeded", [["c1", "api"], ["q-ref", "queue", "reused"]], [["c1", "q-ref"]])]);
    expect(w.links[0]!.marker).toBe("built");
    expect(w.unprovenLinks).toEqual([]);
  });
  test("a link between two BUILDING claims with no bound link stays 'built, not drawn', never unproven", () => {
    const w = whereFold([rev(["api", "email"])], [child("r1", ["api", "email"], "succeeded", [["c1", "api"], ["c3", "email"]], [["c1", "c3"]])]);
    expect(w.builtNotDrawn).toHaveLength(1);
    expect(w.unprovenLinks).toEqual([]);
  });
  test("a link no run names either end of is not judged: its boxes say 'not planned', never 'drawn, not built'", () => {
    const w = whereFold([rev(["api", "queue", "email"], [["a-1", "api", "queue"], ["a-2", "queue", "email"]])], [child("r1", ["api"], "succeeded", [["c1", "api"]])]);
    expect(w.links.map((l) => l.element_id)).toEqual(["a-1"]);
    expect(w.boxes["email"]!.markers).toContain("not-planned");
    expect(whereFold([r], []).links).toEqual([]);
  });
  test("no revision judges nothing", () => {
    expect(whereFold([], [child("r1", [], "succeeded", [["c", "x"]])])).toEqual(emptyWhere());
  });
});

// S3 ("What this means for the build" → PR 2): the lanes, the untagged share, touch

const comp = (id: string, feature_box: string | undefined, extra: Partial<WhereComponent> = {}): WhereComponent => ({ id, ...(feature_box !== undefined ? { feature_box } : {}), ...extra });
const mapped = (run: string, boxes: string[], state: WhereChild["state"], components: WhereComponent[], links: Array<[string, string]> = []): WhereChild => ({
  run, boxes, state, map: { components, links: links.map(([from, to]) => ({ from, to })) },
});

describe("whereFold: S3's lanes, untagged share and touch", () => {
  test("the lane comes from none_kind, never from the name: a *.test.ts tagged internal stays internal", () => {
    const w = whereFold([rev(["api"])], [mapped("r1", ["api"], "succeeded", [
      comp("api.test.ts", "none", { none_kind: "internal", label: "api.test.ts" }),
      comp("helpers", "none", { none_kind: "check" }),
    ])]);
    expect(w.outsidePicture).toEqual([{ run: "r1", component: "api.test.ts", lane: "internal" }, { run: "r1", component: "helpers", lane: "check" }]);
  });
  test("a none component with no (or an unknown) none_kind has lane null — listed, not guessed", () => {
    const w = whereFold([rev(["api"])], [mapped("r1", ["api"], "succeeded", [comp("a", "none"), comp("b", "none", { none_kind: "tests" })])]);
    expect(w.outsidePicture.map((c) => c.lane)).toEqual([null, null]);
  });
  test("unassigned stays apart from outside the picture, and never takes a lane", () => {
    const w = whereFold([rev(["api"])], [mapped("r1", ["api"], "succeeded", [comp("a", undefined, { none_kind: "check" }), comp("b", "nope"), comp("c", "none", { none_kind: "check" })])]);
    expect(w.unassigned).toEqual([{ run: "r1", component: "a" }, { run: "r1", component: "b" }]);
    expect(w.outsidePicture).toEqual([{ run: "r1", component: "c", lane: "check" }]);
  });
  test("the untagged share counts building components only, none and unassigned together, per change", () => {
    const w = whereFold([rev(["api"])], [
      mapped("r1", ["api"], "succeeded", [comp("a", "api"), comp("b", "none"), comp("c", undefined), comp("d", "api", { status: "reused" }), comp("e", "none", { status: "external" })]),
      mapped("r2", ["api"], "succeeded", [comp("x", "api")]),
    ]);
    expect(w.untagged).toEqual([{ run: "r1", building: 3, none: 1, unassigned: 1 }, { run: "r2", building: 1, none: 0, unassigned: 0 }]);
    expect(untaggedLine(w.untagged[0]!)).toBe("2 of 3 parts of this change have no box (67%)");
    expect(untaggedLine(w.untagged[1]!)).toBe("Every part of this change has a box (1 of 1)");
    expect(untaggedLine({ run: "r", building: 9, none: 4, unassigned: 0 })).toBe("4 of 9 parts of this change have no box (44%)");
  });
  test("a claim on a removed box is tagged, so it is not in the untagged share", () => {
    const w = whereFold([rev(["api", "queue"]), rev(["api"])], [mapped("r1", ["api"], "succeeded", [comp("a", "queue")])]);
    expect(w.untagged).toEqual([{ run: "r1", building: 1, none: 0, unassigned: 0 }]);
  });
  test("S3 point 3: an unclaimed box is 'reached as a neighbour' when a reused component names it, else 'not touched'", () => {
    const w = whereFold([rev(["api", "email", "legacy"])], [mapped("r1", ["api"], "succeeded", [comp("a", "api"), comp("e", "email", { status: "reused" })])]);
    expect(w.boxes.api!.touch).toBe("claimed");
    expect(w.boxes.email!.touch).toBe("neighbour");
    expect(w.boxes.legacy!.touch).toBe("untouched");
  });
  test("a mark from a still-running child is provisional; runs still building are counted", () => {
    const w = whereFold([rev(["api", "web"])], [mapped("r1", ["api"], "running", [comp("a", "api")]), mapped("r2", ["web"], "succeeded", [comp("w", "web")])]);
    expect(w.boxes.api!.provisional).toBe(true);
    expect(w.boxes.web!.provisional).toBe(false);
    expect(w.stillBuilding).toBe(1);
  });
  test("a finished child with no change_map is unmapped (FCD-3's 'Map this change'); a running one is not", () => {
    const w = whereFold([rev(["api"])], [{ run: "r1", boxes: ["api"], state: "succeeded", map: null }, { run: "r2", boxes: ["api"], state: "running", map: null }]);
    expect(w.unmapped).toEqual([{ run: "r1", state: "succeeded" }]);
    expect(w.untagged).toEqual([]);
  });
});

describe("whereSummary and driftCount", () => {
  test("the FCD-1 sentence says only what is true", () => {
    const w = whereFold([rev(["api", "queue", "web"], [["a-1", "api", "queue"]])], [mapped("r1", ["api", "queue", "web"], "succeeded", [comp("a", "api"), comp("q", "queue"), comp("x", undefined), comp("y", "zzz")])]);
    expect(whereSummary(w)).toBe("2 of 3 boxes built · 1 drawn link missing · 2 unassigned");
    // drawn-not-built 1 + web not built 1 + unassigned 2
    expect(driftCount(w)).toBe(4);
  });
  test("nothing to report is the boxes alone; no revision is empty", () => {
    expect(whereSummary(whereFold([rev(["api"])], [mapped("r1", ["api"], "succeeded", [comp("a", "api")])]))).toBe("1 of 1 box built");
    expect(whereSummary(emptyWhere())).toBe("");
    expect(driftCount(emptyWhere())).toBe(0);
  });
});

describe("filesOf (2c: structural, never fuzzy)", () => {
  test("backticked repo-relative paths with an extension; line suffixes dropped; absolute, .. and calls refused", () => {
    expect(filesOf({ how: [
      "`web/feature.ts`: adds `whereChildren` and `featureView()`",
      "Edits `core/feature.ts:640-700` and `./map/types.ts`.",
      "Not `/etc/passwd`, not `../secret.ts`, not `https://x.io/a.js`, not `foo.bar()`",
      "Styles in `howdah.css`; config `bunfig.toml`; `e.g` and `README` are not files",
    ] })).toEqual(["web/feature.ts", "core/feature.ts", "map/types.ts", "howdah.css", "bunfig.toml"]);
    expect(filesOf({})).toEqual([]);
  });
});

describe("weakestTier (2c: never upgraded)", () => {
  test("the weakest in SM-D4 order; an unknown tier counts as the weakest; none is null", () => {
    expect(weakestTier(["syntactic", "resolved"])).toBe("syntactic");
    expect(weakestTier(["syntactic", "unresolved"])).toBe("unresolved");
    expect(weakestTier(["observed", "made-up"])).toBe("unresolved");
    expect(weakestTier([])).toBeNull();
    expect(TIER_WORDS.syntactic).toBe("syntactic: parsed, not run");
  });
});

test("core/feature.ts is node-free (the browser imports it)", () => {
  const src = readFileSync(join(import.meta.dir, "feature.ts"), "utf8");
  const imports = [...src.matchAll(/^import[^;]*from\s+["']([^"']+)["']/gm)].map((m) => m[1]!);
  expect(imports.filter((i) => i.startsWith("node:") || i === "bun" || i.startsWith("bun:"))).toEqual([]);
  expect(src).not.toMatch(/\bBun\.\w/);
  // its only import is the event TYPES
  expect(imports).toEqual(["../log/feature-events"]);
});
