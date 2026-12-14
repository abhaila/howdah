/**
 * The Feature read model, storage and writes (HOW-114, T6; docs/designs/feature-canvas.md
 * FC-1, FC-3, FC-4, R4, R5, R9, R12, R16, R17, findings 2-2, 2-3, 4-1).
 *
 * A Feature lives in `$HOWDAH_HOME/features/<id>/`:
 *
 *     feature.jsonl            the append-only log (EventLog<FeatureEvent>, log/write.ts)
 *     scenes/<hash>.json.gz    each saved drawing: core/feature.ts canonicalScene, gzipped
 *     files/<sha256>.bin       each image the drawings use, stored ONCE by content hash (R12)
 *
 * Every write is decided INSIDE `appendIf`, under the feature log's lock, against the folded
 * state and the LATEST scene, by the same core/feature.ts functions the browser runs — so the
 * panel's verdict and the route's cannot disagree, and two tabs cannot both win:
 *
 *   - a scene save names the scene it was drawn on (`base_hash`) and is refused 409 when that is
 *     not the latest (R9). Blobs are written FIRST (tmp + fsync + rename), the event last, so a
 *     crash between them leaves an unreferenced blob, never an event naming a missing one (2-2).
 *     A blob that cannot be read is 422 `{unreadable, previous}`, never a guess.
 *   - a binding is an event and only an event (R4). Nothing here writes Excalidraw customData,
 *     and canonicalScene strips a `customData.howdah` that arrives in a paste.
 *   - Approve refuses a stale scene hash (409) and a broken picture (422, every problem named,
 *     R17), and otherwise appends `feature-approved`. An Approve of a drawing whose bound boxes
 *     and links are exactly the latest revision's appends nothing.
 *   - HOW-126 (CP-2): `savePreview` stores the viewer's PNG of a saved scene ONCE, by that scene's
 *     hash, at `previews/<hash>.png` — only for a hash this feature saved, only PNG bytes, capped
 *     at PREVIEW_MAX_BYTES. `feature:scene` copies the one for the hash it publishes.
 *   - HOW-115 (FC-4, R6): `claimAndLaunchPlan` is the ONE way a feature's plan starts — the
 *     Approve route calls it after `feature-approved`, and so does `bun cli/main.ts feature
 *     launch <id>`. Under the log lock it appends `plan-launch-claimed` (refused once any claim
 *     exists), spawns plan-feature on the deterministic id `feature--<id>--r<rev>`, then appends
 *     `plan-launched`. A claim with no proof is probed the way runs:launch probes a child
 *     (engine/executors/launch.ts): the run's own run.jsonl exists → it launched, and
 *     `plan-launched` is appended on read-repair; it does not → "Launch did not start", and only
 *     an explicit retry spawns again. The deterministic id and the engine's start guard (a start
 *     on a log that already began is refused under the runner lock) make a duplicate harmless.
 *
 * HOW-126: the co-pilot (`question-feature`, web/copilot.ts) carries the feature's tag but builds
 * nothing, so `featureRuns` leaves its runs out — no phase, rollup, box, waiting count or Where
 * child counts it — and the view carries it separately as `copilot`.
 *
 * The id is a directory name, so every entry point refuses one that does not match FEATURE_ID
 * (finding 2-3). A feature's runs are found by reading ONLY the first line of each run log —
 * `run-started`, which never changes — cached by run id (finding 4-1), through `featureRunTag`.
 */
import { selfCommand } from "../install/assets";
import { closeSync, existsSync, fsyncSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, renameSync, statSync, writeSync } from "node:fs";
import { join } from "node:path";
import {
  approvalProblems, BOXABLE, boxSlugFor, byUrgency, canonicalScene, dataUrlBytes, driftCount, FEATURE_ID, featureRunTag, filesOf, foldFeature,
  latestRevision, newFeatureId, phaseOf, PLAN_GRAPH, planFeatureInput, planRunId, planWork, resolvePicture, rollupStatus, sceneHash, sha256Hex, snapshotOf, unapprovedChanges,
  whereFold, whereSummary,
  type ApprovalProblem, type ChildState, type FeatureRunStatus, type FeatureRunTag, type FeatureState, type FileRef, type Phase, type Picture,
  type SceneElement, type UnapprovedChange, type WhereChild, type WhereResult,
} from "../core/feature";
import { asChangeMap, CHANGE_MAP_KEY } from "../core/run-report";
import type { FeatureEvent, LoggedFeatureEvent } from "../log/feature-events";
import { EventLog, readLog } from "../log/write";
import { launchArgs, type LaunchRequest } from "../core/launch-args";
import { normalizeRunName } from "../core/run-name";
import { currentProposal, findDecision } from "../engine/slice-decision";
import { parkSummary } from "../core/park-summary";
import { deriveContextTable, deriveStatus } from "./derive";
import { COPILOT_GRAPH, parseCopilotRunId } from "../core/copilot";
import { copilotView, decideGhost, pressCopilot, type CopilotView } from "./copilot";
import { flowViews, flowWorkspaces, runFlow, saveFlow, type FlowDeps, type FlowView } from "./feature-flows";
import { QA_FLOW_GRAPH } from "../graphs/qa-flow";

// ---------------------------------------------------------------------------------------
// paths

export const featuresDirOf = (home: string) => join(home, "features");

export function featurePaths(featuresDir: string, id: string) {
  if (!FEATURE_ID.test(id)) throw new Error(`not a feature id: ${JSON.stringify(id)}`);
  const dir = join(featuresDir, id);
  return { dir, log: join(dir, "feature.jsonl"), scenes: join(dir, "scenes"), files: join(dir, "files"), previews: join(dir, "previews") };
}

const SHA = /^[0-9a-f]{64}$/;
const featureLog = (featuresDir: string, id: string) => new EventLog<FeatureEvent>(featurePaths(featuresDir, id).log);

export function featureExists(featuresDir: string, id: string): boolean {
  return FEATURE_ID.test(id) && existsSync(featurePaths(featuresDir, id).log);
}

export function readFeatureEvents(featuresDir: string, id: string): LoggedFeatureEvent[] {
  return featureLog(featuresDir, id).read();
}

/** write a file durably: tmp + fsync + rename, so a reader never sees half of it */
function writeDurable(path: string, bytes: Uint8Array): void {
  const tmp = `${path}.${process.pid}.${Date.now()}.tmp`;
  const fd = openSync(tmp, "w");
  try {
    writeSync(fd, bytes);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  renameSync(tmp, path);
}

// ---------------------------------------------------------------------------------------
// create (R16)

export interface CreateFeatureInput {
  name: unknown;
  goal: unknown;
  workspaces: unknown;
}

export type Created = { ok: true; id: string } | { ok: false; error: string };

/**
 * The ONE way a feature is born: the CLI's `feature new` and `POST /api/features` both call this.
 * A feature holds a NON-EMPTY set of workspaces, each one config.json knows, with no duplicates,
 * in the order given (R16).
 */
export function createFeature(featuresDir: string, input: CreateFeatureInput, knownWorkspaces: readonly string[], random: () => number = Math.random): Created {
  const name = typeof input.name === "string" ? input.name.trim() : "";
  const goal = typeof input.goal === "string" ? input.goal.trim() : "";
  if (!name) return { ok: false, error: "a feature needs a name" };
  if (!goal) return { ok: false, error: "a feature needs a goal (--goal <text>)" };
  if (!Array.isArray(input.workspaces) || input.workspaces.length === 0) return { ok: false, error: "a feature needs at least one workspace (--workspace <name>)" };
  const workspaces: string[] = [];
  for (const w of input.workspaces) {
    if (typeof w !== "string" || !w.trim()) return { ok: false, error: "a workspace name must be text" };
    if (!knownWorkspaces.includes(w)) return { ok: false, error: `unknown workspace "${w}" — add it first (bun cli/main.ts workspace add), or pick one of: ${knownWorkspaces.join(", ") || "(none configured)"}` };
    if (workspaces.includes(w)) return { ok: false, error: `workspace "${w}" is listed twice` };
    workspaces.push(w);
  }
  let id = newFeatureId(name, random);
  for (let i = 0; featureExists(featuresDir, id); i++) {
    if (i > 20) return { ok: false, error: "could not pick a free feature id" };
    id = newFeatureId(name, random);
  }
  if (!FEATURE_ID.test(id)) return { ok: false, error: `could not make a path-safe id from ${JSON.stringify(name)}` };
  const log = featureLog(featuresDir, id);
  const appended = log.appendIf((events) => (events.length > 0 ? null : { type: "feature-created", name, workspaces, goal }));
  if (!appended) return { ok: false, error: `feature ${id} already exists` };
  return { ok: true, id };
}

// ---------------------------------------------------------------------------------------
// scenes and files (R5, R9, R12)

/** a scene element as a stored drawing holds it */
export type StoredScene = { elements: SceneElement[]; files: Record<string, FileRef> };

/** Excalidraw's own `files` entry, as the browser sends it and a load returns it */
export interface BinaryFile {
  id: string;
  mimeType: string;
  dataURL?: string;
  created?: number;
}

const sceneCache = new Map<string, StoredScene>();

export type SceneRead = { ok: true; canonical: string; scene: StoredScene } | { ok: false; reason: string };

/** a stored scene, by hash. Content-addressed, so a successful read is cached for good. */
export function readStoredScene(featuresDir: string, id: string, hash: string): SceneRead {
  if (!SHA.test(hash)) return { ok: false, reason: "not a scene hash" };
  const key = `${featuresDir}\0${id}\0${hash}`;
  const hit = sceneCache.get(key);
  if (hit) return { ok: true, canonical: canonicalScene(hit.elements, hit.files), scene: hit };
  const path = join(featurePaths(featuresDir, id).scenes, `${hash}.json.gz`);
  if (!existsSync(path)) return { ok: false, reason: `scene ${hash.slice(0, 12)} is missing from disk` };
  try {
    const canonical = new TextDecoder().decode(Bun.gunzipSync(readFileSync(path)));
    const parsed = JSON.parse(canonical) as StoredScene;
    if (!Array.isArray(parsed.elements) || typeof parsed.files !== "object" || parsed.files === null) return { ok: false, reason: "the stored scene is not a drawing" };
    sceneCache.set(key, parsed);
    return { ok: true, canonical, scene: parsed };
  } catch (err) {
    return { ok: false, reason: `scene ${hash.slice(0, 12)} cannot be read: ${(err as Error).message}` };
  }
}

export interface SaveSceneBody {
  base_hash: unknown;
  elements: unknown;
  files?: unknown;
}

export interface RouteResult {
  status: number;
  body: unknown;
}

const refusal = (status: number, body: unknown): RouteResult => ({ status, body });

/**
 * Save a drawing (R5, R9, R12). Each image is written to files/<sha>.bin if absent, then the
 * gzipped scene, and only then is `scene-saved` appended — inside appendIf, refused when
 * `base_hash` is not the latest scene (null is the base only of a feature with no scene yet).
 * An unchanged scene is a 200 with nothing appended.
 *
 * `files` maps each fileId to `{mimeType, dataURL?}`; a `dataURL` may be left out for an image the
 * server already holds (`sha` given), so a tab does not re-upload a screenshot on every save. One
 * it does not hold is 422 `{missing_files}`, and the tab resends with the data.
 */
export async function saveScene(featuresDir: string, id: string, body: SaveSceneBody): Promise<RouteResult> {
  const paths = featurePaths(featuresDir, id);
  if (!Array.isArray(body.elements)) return refusal(400, { error: "elements must be an array" });
  const base = body.base_hash === null ? null : typeof body.base_hash === "string" ? body.base_hash : undefined;
  if (base === undefined) return refusal(400, { error: "base_hash must be the scene this drawing was made on, or null" });
  const elements = (body.elements as unknown[]).filter((e): e is SceneElement => !!e && typeof e === "object" && typeof (e as SceneElement).id === "string" && typeof (e as SceneElement).type === "string");
  if (elements.length !== body.elements.length) return refusal(400, { error: "every element needs an id and a type" });

  // images: hash each, keep the bytes to write, and name what is missing
  const used = new Set(elements.filter((e) => e.isDeleted !== true && typeof e.fileId === "string").map((e) => e.fileId as string));
  const rawFiles = (body.files && typeof body.files === "object" ? body.files : {}) as Record<string, { mimeType?: unknown; dataURL?: unknown; sha?: unknown }>;
  const refs: Record<string, FileRef> = {};
  const toWrite: Array<{ sha: string; bytes: Uint8Array }> = [];
  const missing: string[] = [];
  for (const fileId of used) {
    const f = rawFiles[fileId];
    if (!f || typeof f !== "object") { missing.push(fileId); continue; }
    const mimeType = typeof f.mimeType === "string" ? f.mimeType : "application/octet-stream";
    if (typeof f.dataURL === "string") {
      const bytes = dataUrlBytes(f.dataURL);
      if (!bytes) return refusal(400, { error: `image ${fileId} is not a base64 data URL` });
      const sha = await sha256Hex(bytes);
      refs[fileId] = { sha, mimeType };
      toWrite.push({ sha, bytes });
    } else if (typeof f.sha === "string" && SHA.test(f.sha) && existsSync(join(paths.files, `${f.sha}.bin`))) {
      refs[fileId] = { sha: f.sha, mimeType };
    } else missing.push(fileId);
  }
  if (missing.length > 0) return refusal(422, { error: "the server does not hold these images yet — send their data", missing_files: missing });

  const canonical = canonicalScene(elements, refs);
  const hash = await sceneHash(canonical);
  const state = foldFeature(readFeatureEvents(featuresDir, id));
  if (state.closed) return refusal(409, { error: "this feature is closed — reopen it to draw" });
  if (state.latestScene === hash) return refusal(200, { scene_hash: hash, appended: false });
  if (state.latestScene !== base) return refusal(409, { error: "This drawing changed in another tab", latest: state.latestScene });

  // blob-first (2-2): files, then the scene, then — only then — the event
  mkdirSync(paths.files, { recursive: true });
  mkdirSync(paths.scenes, { recursive: true });
  for (const f of toWrite) {
    const p = join(paths.files, `${f.sha}.bin`);
    if (!existsSync(p)) writeDurable(p, f.bytes);
  }
  const scenePath = join(paths.scenes, `${hash}.json.gz`);
  if (!existsSync(scenePath)) writeDurable(scenePath, Bun.gzipSync(new TextEncoder().encode(canonical)));

  let refused: RouteResult | null = null;
  featureLog(featuresDir, id).appendIf((events) => {
    const now = foldFeature(events);
    if (now.closed) { refused = refusal(409, { error: "this feature is closed — reopen it to draw" }); return null; }
    if (now.latestScene === hash) { refused = refusal(200, { scene_hash: hash, appended: false }); return null; }
    if (now.latestScene !== base) { refused = refusal(409, { error: "This drawing changed in another tab", latest: now.latestScene }); return null; }
    return { type: "scene-saved", scene_hash: hash, base_hash: base, files: [...new Set(Object.values(refs).map((r) => r.sha))].sort() };
  });
  return refused ?? { status: 200, body: { scene_hash: hash, appended: true } };
}

/**
 * Load a drawing: the latest, or one named by `hash` (the previous one, after an unreadable
 * latest). Rebuilds Excalidraw's `files` from the blobs, so `canonicalScene(elements, refs)` of
 * what is returned is byte-equal to what was saved.
 */
export function loadScene(featuresDir: string, id: string, hash?: string | null): RouteResult {
  const state = foldFeature(readFeatureEvents(featuresDir, id));
  const want = hash ?? state.latestScene;
  if (want === null) return { status: 200, body: { scene_hash: null, elements: [], files: {} } };
  const known = want === state.latestScene || state.previousScenes.includes(want);
  if (!known) return refusal(404, { error: "this feature has no such scene" });
  const read = readStoredScene(featuresDir, id, want);
  // the next older scene: what "Open the previous drawing" offers when this one cannot be read
  const previous = (want === state.latestScene ? state.previousScenes[0] : state.previousScenes[state.previousScenes.indexOf(want) + 1]) ?? null;
  if (!read.ok) return refusal(422, { error: read.reason, unreadable: want, previous });
  const files: Record<string, BinaryFile> = {};
  for (const [fileId, ref] of Object.entries(read.scene.files)) {
    const p = join(featurePaths(featuresDir, id).files, `${ref.sha}.bin`);
    if (!existsSync(p)) return refusal(422, { error: `image ${ref.sha.slice(0, 12)} is missing from disk`, unreadable: want, previous });
    files[fileId] = { id: fileId, mimeType: ref.mimeType, dataURL: `data:${ref.mimeType};base64,${readFileSync(p).toString("base64")}`, created: 0 };
  }
  return { status: 200, body: { scene_hash: want, elements: read.scene.elements, files } };
}

// ---------------------------------------------------------------------------------------
// decided writes: bind, rename, unbind, re-attach, links, decisions, approve, close

interface Decided {
  state: FeatureState;
  /** the latest scene, or null when there is none — or it is unreadable (`sceneError`) */
  scene: StoredScene | null;
  sceneError: string | null;
  events: LoggedFeatureEvent[];
}

type Decision = FeatureEvent | RouteResult;
const isEvent = (d: Decision): d is FeatureEvent => "type" in d;

/** Decide a write under the log lock: the closure sees the folded state and the latest scene. */
export function decide(featuresDir: string, id: string, build: (d: Decided) => Decision, opts: { allowClosed?: boolean } = {}): RouteResult {
  let out: RouteResult | null = null;
  const appended = featureLog(featuresDir, id).appendIf((events) => {
    const state = foldFeature(events);
    if (state.closed && !opts.allowClosed) { out = refusal(409, { error: "this feature is closed — reopen it first" }); return null; }
    let scene: StoredScene | null = null;
    let sceneError: string | null = null;
    if (state.latestScene !== null) {
      const r = readStoredScene(featuresDir, id, state.latestScene);
      if (r.ok) scene = r.scene; else sceneError = r.reason;
    }
    const d = build({ state, scene, sceneError, events });
    if (isEvent(d)) return d;
    out = d;
    return null;
  });
  return out ?? { status: 200, body: { ok: true, event: appended } };
}

const text = (v: unknown, max = 2000): string | null => (typeof v === "string" && v.trim() ? v.trim().slice(0, max) : null);
const elementIn = (scene: StoredScene | null, elementId: string) => scene?.elements.find((e) => e.id === elementId && e.isDeleted !== true);

/** POST /boxes {element_id, name}: bind a closed shape in the LATEST scene as a box (FC-3, R4) */
export function bindBox(featuresDir: string, id: string, body: { element_id?: unknown; name?: unknown }): RouteResult {
  const elementId = text(body.element_id, 200);
  const name = text(body.name, 120);
  if (!elementId || !name) return refusal(400, { error: "binding a box needs element_id and a name" });
  return decide(featuresDir, id, ({ state, scene }) => {
    const el = elementIn(scene, elementId);
    if (!el) return refusal(409, { error: "That shape is not in the saved drawing yet. Wait for Saved, then bind it." });
    if (!BOXABLE.has(el.type)) return refusal(422, { error: `A ${el.type} cannot be a box: bind a rectangle, ellipse or diamond.` });
    const holder = state.boxes.find((b) => b.element_id === elementId);
    if (holder) return refusal(409, { error: `That shape is already bound as "${holder.name}".` });
    return { type: "box-bound", slug: boxSlugFor(name, state.boxes.map((b) => b.slug)), name, element_id: elementId };
  });
}

/** POST /boxes/:slug {rename} | {unbind: true} | {reattach: element_id} */
export function boxAction(featuresDir: string, id: string, slug: string, body: { rename?: unknown; unbind?: unknown; reattach?: unknown }): RouteResult {
  return decide(featuresDir, id, ({ state, scene }) => {
    const b = state.boxes.find((x) => x.slug === slug);
    if (!b) return refusal(404, { error: `no box "${slug}" is bound` });
    if (body.unbind === true) return { type: "box-unbound", slug };
    const rename = text(body.rename, 120);
    if (rename) return rename === b.name ? refusal(200, { ok: true, unchanged: true }) : { type: "box-renamed", slug, name: rename };
    const to = text(body.reattach, 200);
    if (to) {
      const el = elementIn(scene, to);
      if (!el) return refusal(409, { error: "That shape is not in the saved drawing yet. Wait for Saved, then re-attach." });
      if (!BOXABLE.has(el.type)) return refusal(422, { error: `A ${el.type} cannot be a box: pick a rectangle, ellipse or diamond.` });
      const holder = state.boxes.find((x) => x.element_id === to && x.slug !== slug);
      if (holder) return refusal(409, { error: `That shape is already bound as "${holder.name}".` });
      return { type: "box-bound", slug, name: b.name, element_id: to };
    }
    return refusal(400, { error: "say rename, unbind or reattach" });
  });
}

/** POST /links {element_id}: an arrow whose two ends are attached to bound boxes (R17) */
export function bindLink(featuresDir: string, id: string, body: { element_id?: unknown }): RouteResult {
  const elementId = text(body.element_id, 200);
  if (!elementId) return refusal(400, { error: "binding a link needs element_id" });
  return decide(featuresDir, id, ({ state, scene }) => {
    if (state.links.includes(elementId)) return refusal(409, { error: "That arrow is already a bound link." });
    const el = elementIn(scene, elementId);
    if (!el) return refusal(409, { error: "That arrow is not in the saved drawing yet. Wait for Saved, then bind it." });
    if (el.type !== "arrow") return refusal(422, { error: "Only an arrow can be a link." });
    const link = resolvePicture({ boxes: state.boxes, links: [elementId] }, scene).links[0]!;
    if (link.state !== "ok") return refusal(422, { error: "Attach both ends of the arrow to bound boxes first." });
    return { type: "link-bound", element_id: elementId };
  });
}

export function unbindLink(featuresDir: string, id: string, elementId: string): RouteResult {
  return decide(featuresDir, id, ({ state }) => (state.links.includes(elementId) ? { type: "link-unbound", element_id: elementId } : refusal(404, { error: "that arrow is not a bound link" })));
}

const boxList = (v: unknown, state: FeatureState): string[] | RouteResult => {
  if (v === undefined) return [];
  if (!Array.isArray(v) || v.some((x) => typeof x !== "string")) return refusal(400, { error: "boxes must be a list of bound slugs" });
  const unknown = (v as string[]).filter((s) => !state.boxes.some((b) => b.slug === s));
  return unknown.length > 0 ? refusal(422, { error: `not bound: ${unknown.join(", ")}` }) : [...new Set(v as string[])];
};

/**
 * POST /decisions {text, tradeoff, boxes, copilot?}: pin a decision to bound boxes (FC-7).
 * HOW-131 (CP-9): `copilot: {generation, visit}` names the co-pilot exchange it was pinned from —
 * lineage only, so the panel reads "Pinned" from the log instead of offering a second pin.
 */
export function pinDecision(featuresDir: string, id: string, body: { text?: unknown; tradeoff?: unknown; boxes?: unknown; copilot?: unknown }, newId: () => string = () => `d-${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`): RouteResult {
  const t = text(body.text);
  if (!t) return refusal(400, { error: "a decision needs its text" });
  let copilot: { generation: number; visit: number } | null = null;
  if (body.copilot !== undefined && body.copilot !== null) {
    const c = body.copilot as { generation?: unknown; visit?: unknown };
    const positive = (v: unknown): v is number => typeof v === "number" && Number.isInteger(v) && v > 0;
    if (typeof c !== "object" || !positive(c.generation) || !positive(c.visit)) return refusal(400, { error: "copilot must name an exchange: {generation, visit}" });
    copilot = { generation: c.generation, visit: c.visit };
  }
  return decide(featuresDir, id, ({ state }) => {
    const boxes = boxList(body.boxes, state);
    if (!Array.isArray(boxes)) return boxes;
    return { type: "decision-pinned", id: newId(), text: t, tradeoff: text(body.tradeoff) ?? "", boxes, ...(copilot ? { copilot } : {}) };
  });
}

/** POST /decisions/:id {text?, tradeoff?, boxes?} | {remove: true} */
export function editDecision(featuresDir: string, id: string, decisionId: string, body: { text?: unknown; tradeoff?: unknown; boxes?: unknown; remove?: unknown }): RouteResult {
  return decide(featuresDir, id, ({ state }) => {
    if (!state.decisions.some((d) => d.id === decisionId)) return refusal(404, { error: "no such decision" });
    if (body.remove === true) return { type: "decision-removed", id: decisionId };
    const patch: Extract<FeatureEvent, { type: "decision-edited" }> = { type: "decision-edited", id: decisionId };
    if (body.text !== undefined) { const t = text(body.text); if (!t) return refusal(400, { error: "a decision needs its text" }); patch.text = t; }
    if (body.tradeoff !== undefined) patch.tradeoff = typeof body.tradeoff === "string" ? body.tradeoff.trim().slice(0, 2000) : "";
    if (body.boxes !== undefined) { const b = boxList(body.boxes, state); if (!Array.isArray(b)) return b; patch.boxes = b; }
    return patch;
  });
}

/**
 * POST /approve {scene_hash} (FC-4, R5, R17). The tab saves first and sends the hash it saved;
 * a stale one is 409, a broken picture 422 naming every problem. Otherwise the next revision is
 * appended with the snapshot of its bound boxes and links — and nothing else happens here.
 */
export function approve(featuresDir: string, id: string, body: { scene_hash?: unknown }): RouteResult {
  const hash = typeof body.scene_hash === "string" ? body.scene_hash : null;
  return decide(featuresDir, id, ({ state, scene, sceneError }) => {
    if (hash === null || hash !== state.latestScene) return refusal(409, { error: "This drawing changed since it was saved. Reload, then approve.", latest: state.latestScene });
    if (sceneError) return refusal(422, { error: sceneError, problems: [] });
    const picture = resolvePicture(state, scene);
    const problems = approvalProblems(state, scene, picture);
    if (problems.length > 0) return refusal(422, { error: "The picture cannot be approved yet.", problems });
    const latest = latestRevision(state);
    const snapshot = snapshotOf(picture);
    // HOW-115: a second Approve of the same picture is not a new revision (a double click, two
    // tabs) — nothing appended, and the launch it triggers finds the claim already made
    if (latest && latest.scene_hash === hash && JSON.stringify({ boxes: latest.boxes, links: latest.links }) === JSON.stringify(snapshot))
      return refusal(200, { ok: true, unchanged: true, revision: latest.revision });
    return { type: "feature-approved", revision: (latest?.revision ?? 0) + 1, scene_hash: hash, ...snapshot };
  });
}

// ---------------------------------------------------------------------------------------
// HOW-126 (CP-2): the PNG preview of a saved scene

/** the largest preview stored (TODOS.md "Cap the size of drawing uploads") */
export const PREVIEW_MAX_BYTES = 10 * 1024 * 1024;
const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

/**
 * Store the viewer's PNG export of a saved scene at `previews/<hash>.png`, once (CP-2). The hash
 * must be a scene this feature saved, so a preview can never describe a drawing the log does not
 * hold; an existing file is left alone, since a hash names exactly one drawing.
 *
 *   200 { ok, stored }   stored now, or already there
 *   400 { error }        not a PNG data URL
 *   404 { error }        this feature never saved that scene
 *   413 { error }        over PREVIEW_MAX_BYTES
 */
export function savePreview(featuresDir: string, id: string, hash: string, body: { dataURL?: unknown }): RouteResult {
  if (!SHA.test(hash)) return refusal(400, { error: "not a scene hash" });
  const state = foldFeature(readFeatureEvents(featuresDir, id));
  if (hash !== state.latestScene && !state.previousScenes.includes(hash)) return refusal(404, { error: "this feature has no such scene" });
  const bytes = typeof body.dataURL === "string" ? dataUrlBytes(body.dataURL) : null;
  if (!bytes || !PNG_SIGNATURE.every((b, i) => bytes[i] === b)) return refusal(400, { error: "a preview must be a PNG, sent as a base64 data URL in `dataURL`" });
  if (bytes.length > PREVIEW_MAX_BYTES) return refusal(413, { error: `a preview may be at most ${PREVIEW_MAX_BYTES / 1024 / 1024} MB; this one is ${(bytes.length / 1024 / 1024).toFixed(1)} MB` });
  const { previews } = featurePaths(featuresDir, id);
  const path = join(previews, `${hash}.png`);
  if (existsSync(path)) return refusal(200, { ok: true, stored: false });
  mkdirSync(previews, { recursive: true });
  writeDurable(path, bytes);
  return refusal(200, { ok: true, stored: true });
}

// ---------------------------------------------------------------------------------------
// HOW-115 (FC-4, R6): the one launch of a feature's plan

export interface LaunchCtx {
  featuresDir: string;
  runsDir: string;
  /** the registered REPO workspace names — plan-feature makes a worktree, so it needs one */
  repoNames: () => string[];
  /** the spawn seam (ServerOpts.spawnRun); default: a detached `bun cli/main.ts <argv>` */
  spawnRun?: (argv: string[]) => void;
}

export type LaunchState = "launched" | "starting" | "unknown";

/**
 * What the feature page shows about its plan's launch. `launched`: the plan run's own log
 * exists. `starting`: the spawn is on record (`plan-launched`) but the run has not written its
 * first line yet. `unknown`: a claim with no run — the launch never started, or the spawn is
 * older than STARTING_MS and still nothing — shown as "Launch did not start" with Retry.
 */
export interface LaunchView {
  revision: number;
  run_id: string;
  state: LaunchState;
}

/** how long a recorded spawn may go without its run's first line before it reads as not started */
export const STARTING_MS = 60_000;

/** the workspace a feature's plan runs in: its first workspace that is a registered repo */
export function planWorkspace(workspaces: readonly string[], repoNames: readonly string[]): string | null {
  return workspaces.find((w) => repoNames.includes(w)) ?? null;
}

const runLogOf = (runsDir: string, runId: string) => join(runsDir, runId, "run.jsonl");

/**
 * The launch as it stands, read-repairing a claim whose run exists into `plan-launched` (the
 * run's own log is the proof, as runs:launch reads it). Null before any claim.
 */
export function launchView(ctx: Pick<LaunchCtx, "featuresDir" | "runsDir">, id: string, now = Date.now()): LaunchView | null {
  const events = readFeatureEvents(ctx.featuresDir, id);
  const state = foldFeature(events);
  const launch = state.launch;
  if (!launch) return null;
  const { revision, run_id } = launch;
  if (existsSync(runLogOf(ctx.runsDir, run_id))) {
    if (!launch.launched) recordLaunched(ctx.featuresDir, id, revision, run_id);
    return { revision, run_id, state: "launched" };
  }
  const proof = events.findLast((e) => e.type === "plan-launched" && e.run_id === run_id);
  const fresh = proof !== undefined && now - Date.parse(proof.ts) < STARTING_MS;
  return { revision, run_id, state: fresh ? "starting" : "unknown" };
}

/** append `plan-launched` for this run unless it is already on record (idempotent, under the lock) */
function recordLaunched(featuresDir: string, id: string, revision: number, runId: string): void {
  featureLog(featuresDir, id).appendIf((events) =>
    events.some((e) => e.type === "plan-launched" && e.run_id === runId) ? null : { type: "plan-launched", revision, run_id: runId });
}

/** the plan run's whole launch: plan-feature, in the feature's repo, with the feature as input */
export function planLaunchRequest(state: FeatureState, id: string, revision: number, workspace: string): LaunchRequest {
  const rev = state.revisions.find((r) => r.revision === revision);
  if (!rev) throw new Error(`feature ${id} has no revision ${revision}`);
  const named = normalizeRunName(`Plan ${state.name}`);
  return {
    graph: PLAN_GRAPH,
    inputs: { goal: state.goal, work: planWork(state, id, rev), feature: JSON.stringify(planFeatureInput(state, id, rev)) },
    workspace,
    ...(named.ok && named.name ? { name: named.name } : {}),
  };
}

const defaultSpawn = (argv: string[]) =>
  void Bun.spawn(selfCommand(argv), { stdout: "ignore", stderr: "ignore", env: { ...process.env } }).unref();

/**
 * THE way a feature's plan is launched (R6): the Approve route and `feature launch` both call
 * it. The latest approved revision is claimed — at most once per feature, ever — and then
 * launched; a later call never spawns again unless `retry` is set AND the run still has no log.
 *
 *   200 { launch, spawned }   claimed now (spawned), already claimed (not spawned), or retried
 *   409 { error }             closed, or nothing approved yet
 *   422 { error }             none of the feature's workspaces is a registered repo
 */
export function claimAndLaunchPlan(ctx: LaunchCtx, id: string, opts: { retry?: boolean } = {}): RouteResult {
  let claim: { revision: number; run_id: string } | null = null;
  let fresh = false;
  let workspace: string | null = null;
  let state: FeatureState | null = null;
  const decided = decide(ctx.featuresDir, id, ({ state: now }) => {
    state = now;
    workspace = planWorkspace(now.workspaces, ctx.repoNames());
    if (now.launch) {
      claim = { revision: now.launch.revision, run_id: now.launch.run_id };
      return refusal(200, { ok: true });
    }
    const rev = latestRevision(now);
    if (!rev) return refusal(409, { error: "Approve the drawing first: a feature's plan launches from an approved revision." });
    if (!workspace)
      return refusal(422, {
        error: `None of this feature's workspaces (${now.workspaces.join(", ")}) is a registered repo, so the plan has nowhere to make its worktree. ` +
          "Register one with `bun cli/main.ts workspace add`, then retry.",
      });
    claim = { revision: rev.revision, run_id: planRunId(id, rev.revision) };
    fresh = true;
    return { type: "plan-launch-claimed", ...claim };
  });
  if (!claim || !state) return decided;
  const { revision, run_id } = claim as { revision: number; run_id: string };
  let spawned = false;
  const view = () => ({ status: 200, body: { ok: true, launch: launchView(ctx, id), spawned } });
  // observed reality first: a run that exists is a launch that happened, whatever the record says
  if (existsSync(runLogOf(ctx.runsDir, run_id))) return view();
  if (!fresh && !opts.retry) return view();
  if (!workspace)
    return refusal(422, { error: `None of this feature's workspaces (${(state as FeatureState).workspaces.join(", ")}) is a registered repo, so the plan has nowhere to make its worktree.` });
  (ctx.spawnRun ?? defaultSpawn)(launchArgs(planLaunchRequest(state, id, revision, workspace), run_id));
  spawned = true;
  recordLaunched(ctx.featuresDir, id, revision, run_id);
  return view();
}

export function closeFeature(featuresDir: string, id: string): RouteResult {
  return decide(featuresDir, id, ({ state }) => (state.closed ? refusal(200, { ok: true, unchanged: true }) : { type: "feature-closed" }), { allowClosed: true });
}

export function reopenFeature(featuresDir: string, id: string): RouteResult {
  return decide(featuresDir, id, ({ state }) => (state.closed ? { type: "feature-reopened" } : refusal(200, { ok: true, unchanged: true })), { allowClosed: true });
}

// ---------------------------------------------------------------------------------------
// the read model

/** what the server knows of a run, from its existing caches (web/server.ts) */
export interface RunInfo {
  status: FeatureRunStatus;
  graph: string;
  name: string | null;
  goal: string;
}

export interface FeatureCtx {
  featuresDir: string;
  runsDir: string;
  /** the workspace names config.json knows */
  workspaceNames: () => string[];
  /** a run's status and labels — the server's own run caches; null when the log is gone */
  runInfo: (runId: string) => RunInfo | null;
  /** HOW-115: the registered repo workspaces (the plan needs one); default: every workspace name */
  repoNames?: () => string[];
  /** HOW-115: the spawn seam for the plan's launch (ServerOpts.spawnRun) */
  spawnRun?: (argv: string[]) => void;
  /** HOW-116 (R16): workspace name → its path, so each child's map proof is grouped per repo */
  workspacePaths?: () => Record<string, string>;
  /**
   * HOW-126: a co-pilot question was just answered from the Feature page — clear its attention
   * record and wake the run, exactly as the reply route does (web/server.ts `wake`)
   */
  answered?: (runId: string, ask: { node: string; visit: number }) => void;
  /**
   * HOW-131 (D7): the current version of a prompt in this installation's prompt store, or null
   * when it cannot be read. A co-pilot generation that pinned another version is stale. Absent
   * (tests, older callers) = prompt versions are never judged.
   */
  promptVersion?: (id: string) => number | null;
}

/** HOW-115: a proposed slice as the Feature page draws it — which boxes it names */
export interface ProposedSlice {
  id: string;
  title: string;
  boxes: string[];
  neighbours: string[];
}

export interface FeatureRunView {
  id: string;
  name: string;
  graph: string;
  status: FeatureRunStatus;
  boxes: string[];
}

export interface FeatureSummary {
  id: string;
  name: string;
  phase: Phase;
  workspaces: string[];
  /** FCD-10's most urgent run, and how many there are */
  rollup: { status: FeatureRunStatus; count: number } | null;
  /** runs waiting on the operator */
  waiting: number;
  updated: string | null;
  closed: boolean;
  /** HOW-116 (FCD-2): the Where lens's neutral drift count (core/feature.ts `driftCount`); null before any revision */
  drift: number | null;
}

export interface FeatureView {
  id: string;
  state: FeatureState;
  phase: Phase;
  latestScene: string | null;
  /** the scene the latest revision froze — what Build draws */
  approvedScene: string | null;
  sceneError: { unreadable: string; previous: string | null; reason: string } | null;
  picture: Picture;
  problems: ApprovalProblem[];
  unapproved: UnapprovedChange[];
  runs: FeatureRunView[];
  /** per bound box, its runs most urgent first */
  byBox: Array<{ slug: string; name: string; runs: string[] }>;
  /** runs on no box: the plan run, or a child whose tag names none */
  notOnBox: string[];
  waiting: string[];
  /** HOW-115 (FC-4): the plan's launch, or null before Approve claimed it */
  launch: LaunchView | null;
  /**
   * HOW-115 (FCD-4): the plan run's open proposal — its current round while undecided — so the
   * canvas can outline each slice's boxes. Read from the plan run's own log; never copied here.
   */
  proposal: { run_id: string; slices: ProposedSlice[] } | null;
  /**
   * HOW-115 (FCD-4): what the plan run is asking, in parkSummary()'s words — the Plan panel's top
   * row and the header link to it. The words only; the card itself stays in the run.
   */
  planAsk: PlanAsk | null;
  /** HOW-116: the Where lens (Review), or null before the first approved revision */
  where: WhereView | null;
  /** HOW-126: the co-pilot (web/copilot.ts), or null before the first Question my drawing */
  copilot: CopilotView | null;
  /** HOW-117: the Proof lens — each flow with its latest qa-flow run and that run's verdicts */
  flows: FlowView[];
  /** HOW-117 (R15): the feature's own workspaces a flow may be checked in (registered repos) */
  flowWorkspaces: string[];
}

/** a rectangle in SCENE coordinates; the canvas host converts it with its own scroll and zoom */
export interface SceneRect { x: number; y: number; width: number; height: number }

/**
 * HOW-116: FC-6's fold plus what the page needs to draw it — run names, each component's label
 * and files, a ghost rectangle per removed box (R7), and the UNBOUND arrows of the approved
 * drawing an unproven link can be captioned on (R8). Derived on every read; nothing is stored.
 */
export interface WhereView extends WhereResult {
  /** FCD-1's summary sentence */
  summary: string;
  drift: number;
  runs: Record<string, { name: string; status: FeatureRunStatus; workspace: string | null }>;
  /** run id → component id → what the panel says about it */
  components: Record<string, Record<string, { label: string; status: string | null; files: string[] }>>;
  /** R7: a box removed after build, at its last known place (the newest revision's scene that had it) */
  ghosts: Array<{ slug: string; name: string; rect: SceneRect | null }>;
  /** R8: an unbound arrow in the approved drawing joining an unproven link's two boxes */
  unprovenArrows: Array<{ from: string; to: string; element_id: string }>;
}

export interface PlanAsk {
  run_id: string;
  label: string;
  title: string;
}

/** run id → its tag, from the FIRST line only; `null` = read and not a feature run */
const tagCache = new Map<string, FeatureRunTag | null>();

/** the first line of a run log (`run-started`), without reading the rest */
export function firstLine(path: string): string | null {
  let fd: number;
  try { fd = openSync(path, "r"); } catch { return null; }
  try {
    let acc = Buffer.alloc(0);
    for (let window = 4096, pos = 0; window <= 16 * 1024 * 1024; window *= 2) {
      const buf = Buffer.alloc(window);
      const n = readSync(fd, buf, 0, window, pos);
      if (n === 0) return null;
      acc = Buffer.concat([acc, buf.subarray(0, n)]);
      pos += n;
      const nl = acc.indexOf(0x0a);
      if (nl >= 0) return acc.subarray(0, nl).toString("utf8");
    }
    return null;
  } finally {
    closeSync(fd);
  }
}

export function runTag(runsDir: string, runId: string): FeatureRunTag | null {
  const key = `${runsDir}\0${runId}`;
  if (tagCache.has(key)) return tagCache.get(key)!;
  const line = firstLine(join(runsDir, runId, "run.jsonl"));
  if (line === null) return null; // not written yet: ask again next time
  let tag: FeatureRunTag | null = null;
  try {
    const e = JSON.parse(line) as { type?: string; feature?: unknown; inputs?: Record<string, unknown> };
    tag = e.type === "run-started" ? featureRunTag(e) : null;
  } catch { tag = null; }
  tagCache.set(key, tag);
  return tag;
}

/** feature id → its name; a feature is never renamed (log/feature-events.ts), so a hit is final */
const nameCache = new Map<string, string>();

/**
 * HOW-122: a feature's name, from its log's first line (`feature-created`), for the run side's
 * "Part of <name>" chip and the Runs row. Null for a feature that does not exist (yet) — not
 * cached, so one created later resolves — and the viewer falls back to the id.
 */
export function featureName(featuresDir: string, id: string): string | null {
  const key = `${featuresDir}\0${id}`;
  const hit = nameCache.get(key);
  if (hit !== undefined) return hit;
  if (!FEATURE_ID.test(id)) return null;
  const line = firstLine(featurePaths(featuresDir, id).log);
  if (line === null) return null;
  try {
    const e = JSON.parse(line) as { type?: string; name?: unknown };
    if (e.type === "feature-created" && typeof e.name === "string" && e.name) {
      nameCache.set(key, e.name);
      return e.name;
    }
  } catch { /* a torn first line: ask again next time */ }
  return null;
}

/**
 * every run that carries this feature's tag, with its status — except the co-pilot's (HOW-126):
 * it questions the drawing and builds nothing, so it is no phase, rollup, box or Where child
 */
export function featureRuns(ctx: FeatureCtx, id: string): FeatureRunView[] {
  if (!existsSync(ctx.runsDir)) return [];
  const out: FeatureRunView[] = [];
  // sorted: readdir order is the filesystem's (name order on APFS, hash order on ext4), and the
  // Review tab and map proof list runs in this order, so it must not depend on the machine
  for (const runId of readdirSync(ctx.runsDir).sort()) {
    const tag = runTag(ctx.runsDir, runId);
    if (!tag || tag.feature !== id) continue;
    if (parseCopilotRunId(runId)) continue;
    const info = ctx.runInfo(runId);
    if (!info || info.graph === COPILOT_GRAPH) continue;
    out.push({ id: runId, name: info.name ?? info.goal ?? runId, graph: info.graph, status: info.status, boxes: tag.boxes });
  }
  return out;
}

function sceneOf(featuresDir: string, id: string, hash: string | null): { scene: StoredScene | null; error: string | null } {
  if (hash === null) return { scene: null, error: null };
  const r = readStoredScene(featuresDir, id, hash);
  return r.ok ? { scene: r.scene, error: null } : { scene: null, error: r.reason };
}

export function listFeatures(ctx: FeatureCtx): FeatureSummary[] {
  if (!existsSync(ctx.featuresDir)) return [];
  const out: FeatureSummary[] = [];
  for (const id of readdirSync(ctx.featuresDir)) {
    if (!featureExists(ctx.featuresDir, id)) continue;
    const state = foldFeature(readFeatureEvents(ctx.featuresDir, id));
    const runs = featureRuns(ctx, id);
    // HOW-117: a qa-flow run is proof, not a build — it counts as waiting, never toward the phase or drift
    const builds = runs.filter(isBuild);
    out.push({
      id, name: state.name || id, phase: phaseOf(state, builds), workspaces: state.workspaces,
      rollup: rollupStatus(runs.map((r) => r.status)), waiting: runs.filter((r) => r.status === "needs-input").length,
      updated: state.updated, closed: state.closed, drift: state.revisions.length > 0 ? driftCount(whereFold(state.revisions, whereChildren(ctx, builds))) : null,
    });
  }
  return sortFeatures(out);
}

/** FCD-2: a feature with a run waiting on you first, then the latest update; Closed last */
export function sortFeatures<T extends Pick<FeatureSummary, "closed" | "waiting" | "updated">>(list: readonly T[]): T[] {
  return [...list].sort((a, b) =>
    Number(a.closed) - Number(b.closed)
    || Number(b.waiting > 0) - Number(a.waiting > 0)
    || (b.updated ?? "").localeCompare(a.updated ?? ""));
}

/** HOW-117: a run that builds the feature — every feature run but a qa-flow check of one of its flows */
const isBuild = (r: { graph: string }) => r.graph !== QA_FLOW_GRAPH;

export function featureView(ctx: FeatureCtx, id: string): FeatureView {
  const state = foldFeature(readFeatureEvents(ctx.featuresDir, id));
  const { scene, error } = sceneOf(ctx.featuresDir, id, state.latestScene);
  const picture = resolvePicture(state, scene);
  const all = featureRuns(ctx, id);
  // HOW-117: qa-flow runs are the Proof lens's; Build, the phase and the Where lens see builds only
  const runs = byUrgency(all.filter(isBuild));
  const rev = latestRevision(state);
  const known = new Set(state.boxes.map((b) => b.slug));
  const boxNames = new Map<string, string>([...(rev?.boxes ?? []), ...state.boxes].map((b) => [b.slug, b.name]));
  const order = [...new Set([...(rev?.boxes ?? []).map((b) => b.slug), ...state.boxes.map((b) => b.slug)])];
  // HOW-115: the plan run lists every box (it plans them all) but builds none, so it is never on one
  const onBoxes = (r: FeatureRunView) => r.graph !== PLAN_GRAPH && r.boxes.some((b) => known.has(b) || boxNames.has(b));
  const byBox = order.map((slug) => ({ slug, name: boxNames.get(slug) ?? slug, runs: runs.filter((r) => onBoxes(r) && r.boxes.includes(slug)).map((r) => r.id) })).filter((g) => g.runs.length > 0);
  const notOnBox = runs.filter((r) => !onBoxes(r)).map((r) => r.id);
  const launch = launchView(ctx, id);
  return {
    id, state,
    phase: phaseOf(state, runs),
    latestScene: state.latestScene,
    approvedScene: rev?.scene_hash ?? null,
    sceneError: error && state.latestScene ? { unreadable: state.latestScene, previous: state.previousScenes[0] ?? null, reason: error } : null,
    picture,
    problems: error ? [] : approvalProblems(state, scene, picture),
    unapproved: unapprovedChanges(state, picture),
    runs, byBox, notOnBox,
    waiting: runs.filter((r) => r.status === "needs-input").map((r) => r.id),
    launch,
    proposal: launch?.state === "launched" ? openProposal(ctx.runsDir, launch.run_id) : null,
    planAsk: launch?.state === "launched" ? planAsk(ctx.runsDir, launch.run_id) : null,
    where: rev ? whereView(ctx, id, state, runs) : null,
    copilot: copilotView(ctx, id),
    flows: flowViews(state.flows, all, ctx.runsDir, firstLine),
    flowWorkspaces: flowWorkspaces(state.workspaces, (ctx.repoNames ?? ctx.workspaceNames)()),
  };
}

// ---------------------------------------------------------------------------------------
// HOW-116: the Where lens (FC-6, R7, R8; S3 "What this means for the build" → PR 2)

interface ChildRead {
  map: WhereChild["map"];
  labels: Record<string, { label: string; status: string | null; files: string[] }>;
  cwd: string | null;
  repo: boolean;
  head: string | null;
}

/** run id → what its log said, keyed by the log's size and mtime: a finished run never changes */
const childCache = new Map<string, { stamp: string; read: ChildRead }>();

/**
 * One child's change_map — the WRITTEN, unveiled `change_map` value (web/derive.ts
 * deriveContextTable, the context table the Context tab shows) through asChangeMap — and where it
 * worked: `run-started.cwd` and the last `reconciled` git head, for the 2c map proof.
 */
export function readChild(runsDir: string, runId: string): ChildRead {
  const path = runLogOf(runsDir, runId);
  let stamp = "";
  try { const st = statSync(path); stamp = `${st.size}:${st.mtimeMs}`; } catch { return { map: null, labels: {}, cwd: null, repo: false, head: null }; }
  const key = `${runsDir}\0${runId}`;
  const hit = childCache.get(key);
  if (hit && hit.stamp === stamp) return hit.read;
  const events = readLog(path);
  const entry = deriveContextTable(events).find((c) => c.key === CHANGE_MAP_KEY);
  const cm = entry && entry.written && !entry.veiled ? asChangeMap(entry.value) : null;
  const started = events.find((e) => e.type === "run-started");
  let head: string | null = null;
  for (const e of events) if (e.type === "reconciled" && e.git.head) head = e.git.head;
  const read: ChildRead = {
    map: cm ? {
      components: cm.components.map((c) => ({ id: c.id, status: c.status, label: c.label, how: c.how ?? [], ...(c.feature_box ? { feature_box: c.feature_box } : {}), ...(c.none_kind ? { none_kind: c.none_kind } : {}) })),
      links: cm.links.map((l) => ({ from: l.from, to: l.to })),
    } : null,
    labels: Object.fromEntries((cm?.components ?? []).map((c) => [c.id, { label: c.label, status: c.status ?? null, files: filesOf(c) }])),
    cwd: started?.type === "run-started" ? started.cwd ?? null : null,
    repo: started?.type === "run-started" ? started.folder_kind === "repo" : false,
    head,
  };
  childCache.set(key, { stamp, read });
  return read;
}

/** FC-6's child state from the run's status: done → succeeded, terminally failed → failed, else running */
export const childState = (s: FeatureRunStatus): ChildState => (s === "done" ? "succeeded" : s === "failed-terminal" ? "failed" : "running");

/**
 * The children FC-6 judges: every run featureRuns found except the plan run (it plans every box
 * and builds none). featureRuns stays the ONE way a feature's runs are found.
 */
export function whereChildren(ctx: Pick<FeatureCtx, "runsDir">, runs: readonly FeatureRunView[]): WhereChild[] {
  return runs.filter((r) => r.graph !== PLAN_GRAPH).map((r) => ({ run: r.id, boxes: r.boxes, state: childState(r.status), map: readChild(ctx.runsDir, r.id).map }));
}

/** the workspace a run worked in: the configured workspace whose path is its cwd */
export function workspaceOf(paths: Record<string, string>, cwd: string | null): string | null {
  if (!cwd) return null;
  const strip = (p: string) => p.replace(/\/+$/, "");
  for (const [name, path] of Object.entries(paths)) if (strip(path) === strip(cwd)) return name;
  return null;
}

const rectOf = (el: SceneElement | undefined): SceneRect | null =>
  el && typeof el.x === "number" && typeof el.y === "number" ? { x: el.x, y: el.y, width: Math.max(0, el.width ?? 0), height: Math.max(0, el.height ?? 0) } : null;

export function whereView(ctx: FeatureCtx, id: string, state: FeatureState, runs: readonly FeatureRunView[]): WhereView {
  const children = whereChildren(ctx, runs);
  const w = whereFold(state.revisions, children);
  const paths = ctx.workspacePaths?.() ?? {};
  const rev = latestRevision(state)!;
  const approved = sceneOf(ctx.featuresDir, id, rev.scene_hash).scene;

  // R7: the newest revision that still had the slug places its ghost, from that revision's scene
  const ghosts = w.removedAfterBuild.map(({ slug }) => {
    for (let i = state.revisions.length - 1; i >= 0; i--) {
      const r = state.revisions[i]!;
      const b = r.boxes.find((x) => x.slug === slug);
      if (!b) continue;
      const scene = sceneOf(ctx.featuresDir, id, r.scene_hash).scene;
      return { slug, name: b.name, rect: rectOf(scene?.elements.find((e) => e.id === b.element_id && e.isDeleted !== true)) };
    }
    return { slug, name: slug, rect: null };
  });

  // R8: an UNBOUND arrow whose ends the drawing attaches to the two boxes of an unproven link
  const elementOf = new Map(rev.boxes.map((b) => [b.slug, b.element_id]));
  const bound = new Set(rev.links.map((l) => l.element_id));
  const arrows = (approved?.elements ?? []).filter((e) => e.type === "arrow" && e.isDeleted !== true && !bound.has(e.id));
  const unprovenArrows: WhereView["unprovenArrows"] = [];
  for (const u of w.unprovenLinks) {
    const a = elementOf.get(u.from), b = elementOf.get(u.to);
    const hit = arrows.find((e) => {
      const s = e.startBinding?.elementId, t = e.endBinding?.elementId;
      return (s === a && t === b) || (s === b && t === a);
    });
    if (hit) unprovenArrows.push({ from: u.from, to: u.to, element_id: hit.id });
  }

  const byId = new Map(runs.map((r) => [r.id, r]));
  const runsOut: WhereView["runs"] = {};
  const components: WhereView["components"] = {};
  for (const c of children) {
    const r = byId.get(c.run)!;
    const read = readChild(ctx.runsDir, c.run);
    runsOut[c.run] = { name: r.name, status: r.status, workspace: workspaceOf(paths, read.cwd) };
    components[c.run] = read.labels;
  }
  return { ...w, summary: whereSummary(w), drift: driftCount(w), runs: runsOut, components, ghosts, unprovenArrows };
}

/** the plan run's standing ask, summarised the way the Runs list and the inbox say it; null when none */
export function planAsk(runsDir: string, runId: string): PlanAsk | null {
  const path = runLogOf(runsDir, runId);
  if (!existsSync(path)) return null;
  const ask = deriveStatus(readLog(path)).ask;
  if (!ask) return null;
  const s = parkSummary({ code: ask.code ?? null, node: ask.node, ask: ask.ask ?? null });
  return { run_id: runId, label: s.label, title: s.title };
}

const strings = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : []);

/**
 * The plan run's current proposal round while it is undecided (engine/slice-decision.ts is the
 * one place that says what the round is), as the slices and the boxes each names. A tolerant
 * read: a round that is not a slice plan has no slices, never a throw.
 */
export function openProposal(runsDir: string, runId: string): { run_id: string; slices: ProposedSlice[] } | null {
  const path = runLogOf(runsDir, runId);
  if (!existsSync(path)) return null;
  const events = readLog(path);
  const round = currentProposal(events);
  if (!round || findDecision(events, round.proposal_id)) return null;
  // a round the run has moved past (a redraw in flight) is not open either
  if (events.some((e) => e.seq > round.seq && e.type === "node-started" && e.node === round.node)) return null;
  const plan = round.proposal as { slices?: unknown } | null;
  const slices = Array.isArray(plan?.slices) ? plan.slices : [];
  return {
    run_id: runId,
    slices: slices.flatMap((x): ProposedSlice[] => {
      if (!x || typeof x !== "object") return [];
      const o = x as Record<string, unknown>;
      if (typeof o.id !== "string") return [];
      return [{ id: o.id, title: typeof o.title === "string" ? o.title : o.id, boxes: strings(o.boxes), neighbours: strings(o.neighbours) }];
    }),
  };
}

// ---------------------------------------------------------------------------------------
// routes

const launchCtxOf = (ctx: FeatureCtx): LaunchCtx => ({
  featuresDir: ctx.featuresDir, runsDir: ctx.runsDir, repoNames: ctx.repoNames ?? ctx.workspaceNames, ...(ctx.spawnRun ? { spawnRun: ctx.spawnRun } : {}),
});

/** HOW-117: what web/feature-flows.ts needs — this file's lock-held writer, the registry and the spawn seam */
const flowDepsOf = (ctx: FeatureCtx, id: string): FlowDeps => ({
  featuresDir: ctx.featuresDir, runsDir: ctx.runsDir, repoNames: ctx.repoNames ?? ctx.workspaceNames,
  spawnRun: ctx.spawnRun ?? defaultSpawn,
  decide: (build) => decide(ctx.featuresDir, id, ({ state }) => build(state) as Decision),
  readState: () => foldFeature(readFeatureEvents(ctx.featuresDir, id)),
});

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", "cache-control": "no-store" } });
const respond = (r: RouteResult) => json(r.body, r.status);
const readBody = async (req: Request): Promise<Record<string, unknown>> => {
  const b = (await req.json().catch(() => null)) as unknown;
  return b && typeof b === "object" && !Array.isArray(b) ? (b as Record<string, unknown>) : {};
};

/**
 * `/api/features…`. Returns null for a path it does not own. guardRequest (web/server.ts) has
 * already run: Host, Origin, the write token and a JSON body.
 */
export async function handleFeatureRoute(req: Request, url: URL, ctx: FeatureCtx): Promise<Response | null> {
  const p = url.pathname;
  if (!p.startsWith("/api/features")) return null;
  if (p === "/api/features") {
    if (req.method === "GET") return json(listFeatures(ctx));
    if (req.method === "POST") {
      const b = await readBody(req);
      const r = createFeature(ctx.featuresDir, { name: b.name, goal: b.goal, workspaces: b.workspaces }, ctx.workspaceNames());
      return r.ok ? json({ id: r.id }, 201) : json({ error: r.error }, 422);
    }
    return json({ error: "method not allowed" }, 405);
  }
  const m = p.match(/^\/api\/features\/([^/]+)(?:\/(.+))?$/);
  if (!m) return null;
  const id = decodeURIComponent(m[1]!);
  if (!FEATURE_ID.test(id)) return json({ error: "not a feature id" }, 400);
  if (!featureExists(ctx.featuresDir, id)) return json({ error: "unknown feature" }, 404);
  const sub = m[2] ?? "";
  const dir = ctx.featuresDir;

  if (sub === "" && req.method === "GET") return json(featureView(ctx, id));
  // HOW-116 (FC-6 2c): the map proof — its own route, so an extraction never holds up the page's poll
  if (sub === "proof" && req.method === "GET") return json(await (await import("./feature-proof")).featureProof(ctx, id));
  if (sub === "scene" && req.method === "GET") return respond(loadScene(dir, id, url.searchParams.get("hash")));
  if (sub === "scene" && req.method === "PUT") return respond(await saveScene(dir, id, (await readBody(req)) as unknown as SaveSceneBody));
  // HOW-126 (CP-2): the PNG of a saved scene, stored once by its hash for the co-pilot
  const pm = sub.match(/^previews\/([^/]+)$/);
  if (pm && req.method === "PUT") return respond(savePreview(dir, id, decodeURIComponent(pm[1]!), await readBody(req)));
  if (req.method !== "POST") return json({ error: "method not allowed" }, 405);
  const b = await readBody(req);
  if (sub === "boxes") return respond(bindBox(dir, id, b));
  const bm = sub.match(/^boxes\/([^/]+)$/);
  if (bm) return respond(boxAction(dir, id, decodeURIComponent(bm[1]!), b));
  if (sub === "links") return respond(bindLink(dir, id, b));
  const lm = sub.match(/^links\/([^/]+)\/unbind$/);
  if (lm) return respond(unbindLink(dir, id, decodeURIComponent(lm[1]!)));
  if (sub === "decisions") return respond(pinDecision(dir, id, b));
  const dm = sub.match(/^decisions\/([^/]+)$/);
  if (dm) return respond(editDecision(dir, id, decodeURIComponent(dm[1]!), b));
  if (sub === "approve") {
    // HOW-115 (FC-4): Approve, then launch the plan through the ONE launcher. The approval
    // stands whatever the launch says; a launch that could not start is reported beside it.
    const approved = approve(dir, id, b);
    if (approved.status !== 200) return respond(approved);
    const launched = claimAndLaunchPlan(launchCtxOf(ctx), id);
    return json({ ...(approved.body as object), launch: launched.status === 200 ? (launched.body as { launch: unknown }).launch : null, ...(launched.status === 200 ? {} : { launch_error: (launched.body as { error?: string }).error }) });
  }
  // HOW-115: "Launch did not start" → Retry (and the CLI's `feature launch <id> --retry`)
  if (sub === "launch") return respond(claimAndLaunchPlan(launchCtxOf(ctx), id, { retry: b.retry === true }));
  // HOW-126 (D3, D7): Question my drawing, Send and Skip — the one way in to the co-pilot
  // HOW-131 (CP-8): Accept / Dismiss a sketch — before the co-pilot route, which it is not a press of
  if (sub === "copilot/ghost") return respond(decideGhost(ctx, id, b));
  if (sub === "copilot") return respond(pressCopilot(ctx, id, b));
  // HOW-117 (FC-8): the Proof lens — save a flow, and check one with a qa-flow run
  if (sub === "flows") return respond(saveFlow(flowDepsOf(ctx, id), b));
  const fm = sub.match(/^flows\/([^/]+)\/run$/);
  if (fm) return respond(runFlow(flowDepsOf(ctx, id), id, decodeURIComponent(fm[1]!), b));
  if (sub === "close") return respond(closeFeature(dir, id));
  if (sub === "reopen") return respond(reopenFeature(dir, id));
  return json({ error: "unknown feature route" }, 404);
}
