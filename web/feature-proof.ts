/**
 * FC-6 phase 2c: the map proof under each claim (HOW-116, T13; docs/designs/feature-canvas.md
 * FC-6, R16; system-map SM-D4).
 *
 * `GET /api/features/:id/proof`. For each FINISHED child with a change_map, the components that
 * claim a box have their files (core/feature.ts `filesOf`) resolved to `map/` entities at the
 * commit the run left its worktree on — the last `reconciled.git.head` — in the repo the run
 * worked in (`run-started.cwd`, a repo workspace). Each entity is shown with the MAP'S OWN tier,
 * printed verbatim, and a claim's summary tier is the WEAKEST of its entities' (weakestTier):
 * a claim is never stronger than its weakest evidence, and nothing here upgrades a tier.
 *
 * R16: a feature spans several repos, and each is covered on its own — the response is grouped
 * per workspace. A workspace's runs may have finished at DIFFERENT commits, so the commit and the
 * status belong to each claim; the group lists every commit it was read at and is `mapped` only
 * when every claim in it was — otherwise `partial` (naming the runs not checked) or `not-checked`. Resolution ACROSS repos (an API
 * client in acme-web proving a route in acme-api) is not attempted; that is system-map slice 2
 * (SCIP), and the page says so.
 *
 * Nothing passes silently. A child with no repo, no recorded commit, or an extraction that
 * failed is `not-checked` with its reason. A file the map does not hold says why: skipped (the
 * extractor's own reason), not checked (a parse that failed), no entities (parsed, nothing a map
 * entity models), or not in this commit.
 *
 * It is a separate route, not part of FeatureView, because an extraction is seconds of work the
 * page's poll must never wait on. The store is content-addressed (map/store.ts), so a repeat is
 * cheap, and the assembled map is memoised here by repo + commit.
 */
import { existsSync } from "node:fs";
import { assemble } from "../map/assemble";
import { extract } from "../map/extract";
import { MapStore } from "../map/store";
import type { AssembledMap } from "../map/types";
import { foldFeature, isTerminal, latestRevision, PLAN_GRAPH, weakestTier, type MapTier } from "../core/feature";
import { featureRuns, readChild, readFeatureEvents, workspaceOf, type FeatureCtx } from "./feature";

export interface ProofEntity { name: string; kind: string; tier: string; evidence: string }
export type ProofFileState = "mapped" | "no-entities" | "skipped" | "not-checked" | "not-in-commit";
export interface ProofFile { path: string; state: ProofFileState; reason?: string; entities: ProofEntity[] }
export interface ProofClaim {
  run: string;
  component: string;
  box: string;
  /** the weakest tier among its entities (SM-D4), null when no file resolved to one */
  weakest: MapTier | null;
  files: ProofFile[];
  /** the commit this claim's run was mapped at (its last `reconciled.git.head`), null when none */
  commit: string | null;
  status: "mapped" | "not-checked";
  /** why this claim was not checked against a map at all */
  reason?: string;
}

export interface ProofGroup {
  /** the workspace's name, or the run's folder when config.json no longer knows it */
  workspace: string;
  /** every commit a claim here was mapped at, distinct, in run order (R16: never one for all) */
  commits: string[];
  /** `mapped` only when every claim was; `partial` when some were */
  status: "mapped" | "partial" | "not-checked";
  reason?: string;
  claims: ProofClaim[];
}

export interface FeatureProof {
  groups: ProofGroup[];
  /** R16: said on the page, once */
  crossRepo: string;
}

export const CROSS_REPO_NOTE = "Each repo's map is read on its own. A link between repos is not proven here: that needs system-map slice 2.";

/** repo + commit → the assembled map (or why there is none); the store under it is content-addressed */
const maps = new Map<string, Promise<{ ok: true; map: AssembledMap } | { ok: false; reason: string }>>();

export interface ProofOpts {
  /** map store directory (default `$HOWDAH_HOME/maps`) */
  storeDir?: string;
  /** parse workers; 0 = in-process (tests) */
  workers?: number;
}

function mapAt(repoDir: string, commit: string, opts: ProofOpts) {
  const key = `${opts.storeDir ?? ""}\0${repoDir}\0${commit}`;
  let hit = maps.get(key);
  if (!hit) {
    hit = (async () => {
      try {
        const store = new MapStore(opts.storeDir);
        const res = await extract({ repoDir, commit, store, ...(opts.workers !== undefined ? { workers: opts.workers } : {}) });
        return { ok: true as const, map: assemble(res.manifest, store) };
      } catch (err) {
        return { ok: false as const, reason: `the map could not be extracted: ${(err as Error).message.split("\n")[0]}` };
      }
    })();
    maps.set(key, hit);
    // a failure is not remembered: the next look tries again
    void hit.then((r) => { if (!r.ok) maps.delete(key); });
  }
  return hit;
}

/** one file against the map: its entities, or why it has none */
export function proveFile(map: AssembledMap, path: string): ProofFile {
  const entities = map.entities.filter((e) => e.file === path).map((e) => ({ name: e.name, kind: e.kind, tier: e.tier, evidence: e.evidence }));
  if (entities.length > 0) return { path, state: "mapped", entities };
  const skipped = map.skipped.find((s) => s.path === path);
  if (skipped) return { path, state: "skipped", reason: skipped.reason, entities: [] };
  const nc = map.notChecked.find((s) => s.path === path);
  if (nc) return { path, state: "not-checked", reason: nc.reason, entities: [] };
  if (map.files.some((f) => f.path === path)) return { path, state: "no-entities", reason: "parsed, but it holds nothing the map models as an entity", entities: [] };
  return { path, state: "not-in-commit", reason: "not a source file in this commit", entities: [] };
}

export async function featureProof(ctx: FeatureCtx, id: string, opts: ProofOpts = {}): Promise<FeatureProof> {
  const state = foldFeature(readFeatureEvents(ctx.featuresDir, id));
  const rev = latestRevision(state);
  const groups = new Map<string, ProofGroup>();
  if (!rev) return { groups: [], crossRepo: CROSS_REPO_NOTE };
  const slugs = new Set(rev.boxes.map((b) => b.slug));
  const paths = ctx.workspacePaths?.() ?? {};
  // the feature's own workspaces first, in its order (R16), each covered even with nothing to show
  for (const w of state.workspaces) groups.set(w, { workspace: w, commits: [], status: "not-checked", reason: "no finished run in this workspace has a change map yet", claims: [] });

  for (const r of featureRuns(ctx, id)) {
    if (r.graph === PLAN_GRAPH || !isTerminal(r.status)) continue;
    const read = readChild(ctx.runsDir, r.id);
    if (!read.map) continue;
    const claims = read.map.components.filter((c) => c.status !== "reused" && c.status !== "external" && c.feature_box && slugs.has(c.feature_box));
    if (claims.length === 0) continue;
    const ws = workspaceOf(paths, read.cwd) ?? read.cwd ?? "unknown workspace";
    let g = groups.get(ws);
    if (!g) { g = { workspace: ws, commits: [], status: "not-checked", claims: [] }; groups.set(ws, g); }
    let map: AssembledMap | null = null;
    let why: string | null = null;
    if (!read.repo || !read.cwd) why = `${r.name} did not work in a git repo`;
    else if (!read.head) why = `${r.name} recorded no commit`;
    else if (!existsSync(read.cwd)) why = `${read.cwd} is not on this machine any more`;
    else {
      const m = await mapAt(read.cwd, read.head, opts);
      if (m.ok) map = m.map; else why = m.reason;
    }
    const commit = map ? read.head : null;
    if (commit && !g.commits.includes(commit)) g.commits.push(commit);
    for (const c of claims) {
      const files = map ? (read.labels[c.id]?.files ?? []).map((f) => proveFile(map!, f)) : [];
      // the claim is only as strong as its weakest entity; no entity at all is no tier, never a pass
      g.claims.push({ run: r.id, component: c.id, box: c.feature_box!, weakest: weakestTier(files.flatMap((f) => f.entities.map((e) => e.tier))), files, commit, status: map ? "mapped" : "not-checked", ...(map ? {} : { reason: why ?? "not checked" }) });
    }
  }
  for (const g of groups.values()) settle(g);
  return { groups: [...groups.values()], crossRepo: CROSS_REPO_NOTE };
}

/** a group's status and reason from its claims: never `mapped` while any claim was not checked */
function settle(g: ProofGroup): void {
  if (g.claims.length === 0) return; // the placeholder keeps its "nothing yet" reason
  const unchecked = g.claims.filter((c) => c.status !== "mapped");
  if (unchecked.length === 0) { g.status = "mapped"; delete g.reason; return; }
  // each reason already names its run; one per run, in run order
  const reasons = [...new Map(unchecked.map((c) => [c.run, c.reason ?? `${c.run} was not checked`])).values()].join("; ");
  g.status = unchecked.length === g.claims.length ? "not-checked" : "partial";
  g.reason = reasons;
}

/** test seam: forget the memoised maps */
export function resetProofCacheForTest(): void {
  maps.clear();
}
