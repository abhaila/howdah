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
 *     R17), and otherwise appends `feature-approved` — and stops. Launching the plan is HOW-115.
 *
 * The id is a directory name, so every entry point refuses one that does not match FEATURE_ID
 * (finding 2-3). A feature's runs are found by reading ONLY the first line of each run log —
 * `run-started`, which never changes — cached by run id (finding 4-1), through `featureRunTag`.
 */
import { closeSync, existsSync, fsyncSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, renameSync, writeSync } from "node:fs";
import { join } from "node:path";
import {
  approvalProblems, BOXABLE, boxSlugFor, byUrgency, canonicalScene, dataUrlBytes, FEATURE_ID, featureRunTag, foldFeature,
  latestRevision, newFeatureId, phaseOf, resolvePicture, rollupStatus, sceneHash, sha256Hex, snapshotOf, unapprovedChanges,
  type ApprovalProblem, type FeatureRunStatus, type FeatureRunTag, type FeatureState, type FileRef, type Phase, type Picture,
  type SceneElement, type UnapprovedChange,
} from "../core/feature";
import type { FeatureEvent, LoggedFeatureEvent } from "../log/feature-events";
import { EventLog } from "../log/write";

// ---------------------------------------------------------------------------------------
// paths

export const featuresDirOf = (home: string) => join(home, "features");

export function featurePaths(featuresDir: string, id: string) {
  if (!FEATURE_ID.test(id)) throw new Error(`not a feature id: ${JSON.stringify(id)}`);
  const dir = join(featuresDir, id);
  return { dir, log: join(dir, "feature.jsonl"), scenes: join(dir, "scenes"), files: join(dir, "files") };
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
function decide(featuresDir: string, id: string, build: (d: Decided) => Decision, opts: { allowClosed?: boolean } = {}): RouteResult {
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

/** POST /decisions {text, tradeoff, boxes}: pin a decision to bound boxes (FC-7) */
export function pinDecision(featuresDir: string, id: string, body: { text?: unknown; tradeoff?: unknown; boxes?: unknown }, newId: () => string = () => `d-${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`): RouteResult {
  const t = text(body.text);
  if (!t) return refusal(400, { error: "a decision needs its text" });
  return decide(featuresDir, id, ({ state }) => {
    const boxes = boxList(body.boxes, state);
    if (!Array.isArray(boxes)) return boxes;
    return { type: "decision-pinned", id: newId(), text: t, tradeoff: text(body.tradeoff) ?? "", boxes };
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
    const revision = (latestRevision(state)?.revision ?? 0) + 1;
    return { type: "feature-approved", revision, scene_hash: hash, ...snapshotOf(picture) };
  });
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
  /** FC-6's drift count arrives with the Where lens (HOW-116) */
  drift: null;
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

/** every run that carries this feature's tag, with its status */
export function featureRuns(ctx: FeatureCtx, id: string): FeatureRunView[] {
  if (!existsSync(ctx.runsDir)) return [];
  const out: FeatureRunView[] = [];
  for (const runId of readdirSync(ctx.runsDir)) {
    const tag = runTag(ctx.runsDir, runId);
    if (!tag || tag.feature !== id) continue;
    const info = ctx.runInfo(runId);
    if (!info) continue;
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
    out.push({
      id, name: state.name || id, phase: phaseOf(state, runs), workspaces: state.workspaces,
      rollup: rollupStatus(runs.map((r) => r.status)), waiting: runs.filter((r) => r.status === "needs-input").length,
      updated: state.updated, closed: state.closed, drift: null,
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

export function featureView(ctx: FeatureCtx, id: string): FeatureView {
  const state = foldFeature(readFeatureEvents(ctx.featuresDir, id));
  const { scene, error } = sceneOf(ctx.featuresDir, id, state.latestScene);
  const picture = resolvePicture(state, scene);
  const runs = byUrgency(featureRuns(ctx, id));
  const rev = latestRevision(state);
  const known = new Set(state.boxes.map((b) => b.slug));
  const boxNames = new Map<string, string>([...(rev?.boxes ?? []), ...state.boxes].map((b) => [b.slug, b.name]));
  const order = [...new Set([...(rev?.boxes ?? []).map((b) => b.slug), ...state.boxes.map((b) => b.slug)])];
  const byBox = order.map((slug) => ({ slug, name: boxNames.get(slug) ?? slug, runs: runs.filter((r) => r.boxes.includes(slug)).map((r) => r.id) })).filter((g) => g.runs.length > 0);
  const notOnBox = runs.filter((r) => !r.boxes.some((b) => known.has(b) || boxNames.has(b))).map((r) => r.id);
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
  };
}

// ---------------------------------------------------------------------------------------
// routes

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
  if (sub === "scene" && req.method === "GET") return respond(loadScene(dir, id, url.searchParams.get("hash")));
  if (sub === "scene" && req.method === "PUT") return respond(await saveScene(dir, id, (await readBody(req)) as unknown as SaveSceneBody));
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
  if (sub === "approve") return respond(approve(dir, id, b));
  if (sub === "close") return respond(closeFeature(dir, id));
  if (sub === "reopen") return respond(reopenFeature(dir, id));
  return json({ error: "unknown feature route" }, 404);
}
