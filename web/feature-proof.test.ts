/**
 * HOW-116 (FC-6 phase 2c, R16): the map proof under each claim, against a REAL git repo per
 * workspace, extracted in-process. The tier is the map's own, verbatim; a claim's summary is the
 * weakest of its entities; a missing file says why; two repos are two groups; and a run with no
 * repo is not-checked with a reason, never a pass.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { featureInput, type SceneElement } from "../core/feature";
import { approve, bindBox, createFeature, saveScene, type FeatureCtx } from "./feature";
import { CROSS_REPO_NOTE, featureProof, resetProofCacheForTest } from "./feature-proof";
import type { RunStatus } from "./derive";

const tmp = () => mkdtempSync(join(tmpdir(), "howdah-proof-"));
afterEach(() => resetProofCacheForTest());

function git(cwd: string, ...args: string[]): string {
  const r = Bun.spawnSync(["git", "-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", ...args], { cwd, stdout: "pipe", stderr: "pipe" });
  if (r.exitCode !== 0) throw new Error(r.stderr.toString());
  return r.stdout.toString().trim();
}
function repoWith(files: Record<string, string>): { dir: string; head: string } {
  const dir = join(tmp(), "repo");
  for (const [p, body] of Object.entries(files)) { mkdirSync(join(dir, p, ".."), { recursive: true }); writeFileSync(join(dir, p), body); }
  git(dir, "init", "-q"); git(dir, "add", "-A"); git(dir, "commit", "-q", "-m", "c");
  return { dir, head: git(dir, "rev-parse", "HEAD") };
}

async function feature(dir: string) {
  const r = createFeature(dir, { name: "Billing", goal: "g", workspaces: ["api", "web"] }, ["api", "web"]);
  if (!r.ok) throw new Error(r.error);
  const rect = (id: string): SceneElement => ({ id, type: "rectangle", x: 0, y: 0, width: 10, height: 10 });
  const s = await saveScene(dir, r.id, { base_hash: null, elements: [rect("e-api"), rect("e-web")] });
  bindBox(dir, r.id, { element_id: "e-api", name: "API" });
  bindBox(dir, r.id, { element_id: "e-web", name: "Web" });
  approve(dir, r.id, { scene_hash: (s.body as { scene_hash: string }).scene_hash });
  return r.id;
}

function child(runsDir: string, id: string, featureId: string, box: string, cwd: string | null, head: string | null, how: string[]) {
  const lines = [
    { type: "run-started", graph: "implement-ticket", inputs: { goal: "g", feature: featureInput(featureId, [box]) }, pinned_prompts: {}, ...(cwd ? { cwd, folder_kind: "repo" } : { folder_kind: "plain" }), seq: 1, ts: "t" },
    ...(head ? [{ type: "reconciled", node: "x", git: { repo: true, branch: "b", head, uncommitted: 0, unpushed: 0 }, disagreements: [], seq: 2, ts: "t" }] : []),
    { type: "node-started", node: "implementation.report", visit: 1, seq: 3, ts: "t" },
    { type: "node-finished", node: "implementation.report", visit: 1, outcome: "succeeded", seq: 4, ts: "t", writes: { change_map: {
      title: "t", summary: "s", flow: [], risks: [], links: [],
      components: [{ id: "c", label: "Handler", status: "changed", feature_box: box, how }, { id: "t", label: "Tests", status: "new", feature_box: "none", none_kind: "check" }],
    } } },
  ];
  mkdirSync(join(runsDir, id), { recursive: true });
  writeFileSync(join(runsDir, id, "run.jsonl"), lines.map((l) => JSON.stringify(l)).join("\n") + "\n");
}

const ctxOf = (featuresDir: string, runsDir: string, statuses: Record<string, RunStatus>, paths: Record<string, string>): FeatureCtx => ({
  featuresDir, runsDir, workspaceNames: () => ["api", "web"], workspacePaths: () => paths,
  runInfo: (rid) => (statuses[rid] ? { status: statuses[rid]!, graph: "implement-ticket", name: rid, goal: "g" } : null),
});

describe("featureProof (FC-6 2c, R16)", () => {
  test("tiers verbatim, weakest per claim, a missing file says why, one group per repo", async () => {
    const api = repoWith({ "src/handler.ts": "export function handle(req: Request) { return new Response('ok'); }\nexport function other() { return 1; }\n", "package.json": "{}" });
    const web = repoWith({ "src/page.tsx": "export function Page() { return null; }\n", "package.json": "{}" });
    const fdir = tmp(), runs = tmp();
    const id = await feature(fdir);
    child(runs, "c-api", id, "api", api.dir, api.head, ["`src/handler.ts`: the handler", "and `src/gone.ts`, deleted"]);
    child(runs, "c-web", id, "web", web.dir, web.head, ["`src/page.tsx`"]);
    const p = await featureProof(ctxOf(fdir, runs, { "c-api": "done", "c-web": "done" }, { api: api.dir, web: web.dir }), id, { workers: 0, storeDir: join(tmp(), "maps") });
    expect(p.crossRepo).toBe(CROSS_REPO_NOTE);
    expect(p.groups.map((g) => [g.workspace, g.status, g.commits])).toEqual([["api", "mapped", [api.head]], ["web", "mapped", [web.head]]]);
    const claim = p.groups[0]!.claims[0]!;
    expect(claim).toMatchObject({ run: "c-api", component: "c", box: "api", weakest: "syntactic", commit: api.head, status: "mapped" });
    expect(claim.files.map((f) => [f.path, f.state])).toEqual([["src/handler.ts", "mapped"], ["src/gone.ts", "not-in-commit"]]);
    // the map's own tier, never upgraded
    expect(claim.files[0]!.entities.map((e) => e.tier)).toEqual(claim.files[0]!.entities.map(() => "syntactic"));
    expect(claim.files[0]!.entities.map((e) => e.name).sort()).toEqual(["handle", "other"]);
    // outside-the-picture components are not claims, so they carry no proof
    expect(p.groups.flatMap((g) => g.claims.map((c) => c.component))).toEqual(["c", "c"]);
  });

  test("a run with no repo, or no commit, is not-checked with its reason; a running child is not judged", async () => {
    const fdir = tmp(), runs = tmp();
    const id = await feature(fdir);
    child(runs, "c-plain", id, "api", null, null, ["`src/a.ts`"]);
    child(runs, "c-live", id, "web", "/nowhere", "abc", ["`src/b.ts`"]);
    const p = await featureProof(ctxOf(fdir, runs, { "c-plain": "done", "c-live": "running" }, {}), id, { workers: 0, storeDir: join(tmp(), "maps") });
    const api = p.groups.find((g) => g.claims.length > 0)!;
    expect(api.status).toBe("not-checked");
    expect(api.reason).toBe("c-plain did not work in a git repo");
    expect(api.claims[0]).toMatchObject({ weakest: null, files: [], commit: null, status: "not-checked", reason: "c-plain did not work in a git repo" });
    expect(api.commits).toEqual([]);
    // the feature's workspaces are each listed, covered or not (R16)
    expect(p.groups.find((g) => g.workspace === "web")).toMatchObject({ status: "not-checked", claims: [] });
  });

  test("R16: two runs in one workspace at DIFFERENT commits — each claim keeps its own, the group lists both", async () => {
    const api = repoWith({ "src/handler.ts": "export function handle() { return 1; }\n", "package.json": "{}" });
    writeFileSync(join(api.dir, "src/extra.ts"), "export function extra() { return 2; }\n");
    git(api.dir, "add", "-A"); git(api.dir, "commit", "-q", "-m", "c2");
    const second = git(api.dir, "rev-parse", "HEAD");
    const fdir = tmp(), runs = tmp();
    const id = await feature(fdir);
    child(runs, "c-one", id, "api", api.dir, api.head, ["`src/handler.ts`"]);
    child(runs, "c-two", id, "api", api.dir, second, ["`src/extra.ts`"]);
    const p = await featureProof(ctxOf(fdir, runs, { "c-one": "done", "c-two": "done" }, { api: api.dir }), id, { workers: 0, storeDir: join(tmp(), "maps") });
    const g = p.groups.find((x) => x.workspace === "api")!;
    expect(g.status).toBe("mapped");
    expect(g.commits).toEqual([api.head, second]);
    expect(g.claims.map((c) => [c.run, c.commit, c.status])).toEqual([["c-one", api.head, "mapped"], ["c-two", second, "mapped"]]);
    // each claim read at its OWN commit: extra.ts is not in the first commit, and is in the second
    expect(g.claims[1]!.files[0]!.state).toBe("mapped");
  });

  test("R16: a workspace where one run was mapped and another was not is 'partial', naming the one not checked", async () => {
    const api = repoWith({ "src/handler.ts": "export function handle() { return 1; }\n", "package.json": "{}" });
    const fdir = tmp(), runs = tmp();
    const id = await feature(fdir);
    child(runs, "c-mapped", id, "api", api.dir, api.head, ["`src/handler.ts`"]);
    child(runs, "c-nohead", id, "api", api.dir, null, ["`src/handler.ts`"]);
    const p = await featureProof(ctxOf(fdir, runs, { "c-mapped": "done", "c-nohead": "done" }, { api: api.dir }), id, { workers: 0, storeDir: join(tmp(), "maps") });
    const g = p.groups.find((x) => x.workspace === "api")!;
    expect(g.status).toBe("partial");
    expect(g.reason).toBe("c-nohead recorded no commit");
    expect(g.commits).toEqual([api.head]);
    expect(g.claims.map((c) => [c.run, c.commit, c.status])).toEqual([["c-mapped", api.head, "mapped"], ["c-nohead", null, "not-checked"]]);
  });
});
