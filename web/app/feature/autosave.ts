/**
 * Saving the drawing (HOW-114; docs/designs/feature-canvas.md R5, R9, R12, OV-12).
 *
 * Excalidraw reports a change on every pointer move, so this saves when the canvas has been
 * IDLE for 2 s and the scene's hash differs from the last one saved or loaded — selection, pan
 * and zoom change no element, so they never save (R5). It also saves when the page is left
 * (`flush()` on in-app navigation and unmount; on `pagehide`, a `keepalive` request when the
 * body is small enough) and immediately before Approve, which awaits `flush()` and sends the
 * hash it got back.
 *
 * Every save names the scene it was drawn on (`base_hash`). The server refuses one whose base is
 * not the latest (R9): this moves to `conflict` and STOPS — no later save may silently overwrite
 * the other tab's drawing. The page offers Reload, and this tab's copy as a download.
 *
 * `pagehide` cannot wait for a response, and `keepalive` bodies are capped near 64 KB, so it
 * ALWAYS writes a localStorage copy too (OV-12); the next visit offers it back when it differs
 * from the latest saved scene.
 *
 * Everything that touches the world is injected (fetch, timers, storage, hashing), so the tests
 * drive it with fake timers and a recorded fetch. A failed save is `error` — muted, never red,
 * with Retry — and keeps the scene pending.
 */
import { canonicalScene, dataUrlBytes, sceneHash, sha256Hex, type FileRef, type SceneElement } from "../../../core/feature";

export const IDLE_MS = 2000;
/** under the ~64 KB keepalive ceiling, with room for headers */
export const KEEPALIVE_MAX = 60 * 1024;

export type SaveState =
  | { kind: "saved"; hash: string | null }
  | { kind: "pending" }
  | { kind: "saving" }
  | { kind: "error"; message: string }
  | { kind: "conflict"; latest: string | null };

export interface DrawingFiles {
  [fileId: string]: { id?: string; mimeType?: string; dataURL?: string } | unknown;
}

export interface Drawing {
  elements: readonly Record<string, unknown>[];
  files: DrawingFiles;
}

/** what is kept in localStorage on pagehide, and offered back next time */
export interface KeptCopy {
  base: string | null;
  elements: Record<string, unknown>[];
  files: DrawingFiles;
  at: string;
}

export interface AutosaveDeps {
  featureId: string;
  /** the hash of the scene the page loaded (null: no scene yet) */
  base: string | null;
  /** images the server already holds, by sha — their data need not be sent again (R12) */
  knownShas?: Iterable<string>;
  onState: (s: SaveState) => void;
  /** the drawing the canvas opened with: a change that leaves every element at its version is not an edit */
  initial?: Drawing;
  fetch?: typeof fetch;
  setTimeout?: (fn: () => void, ms: number) => unknown;
  clearTimeout?: (t: unknown) => void;
  storage?: Pick<Storage, "getItem" | "setItem" | "removeItem"> | null;
  now?: () => Date;
  idleMs?: number;
}

export const keptKey = (featureId: string) => `howdah.feature.${featureId}.kept`;

const live = (els: readonly Record<string, unknown>[]) => els.filter((e) => e.isDeleted !== true);

type FileEntry = { mimeType: string; dataURL: string };
const asFile = (v: unknown): FileEntry | null => {
  const f = v as { mimeType?: unknown; dataURL?: unknown } | null;
  return f && typeof f.dataURL === "string" ? { mimeType: typeof f.mimeType === "string" ? f.mimeType : "application/octet-stream", dataURL: f.dataURL } : null;
};

/** the files the live elements use, by id */
function usedFiles(d: Drawing): Record<string, FileEntry> {
  const used = new Set(live(d.elements).map((e) => e.fileId).filter((f): f is string => typeof f === "string"));
  const out: Record<string, FileEntry> = {};
  for (const id of used) { const f = asFile(d.files[id]); if (f) out[id] = f; }
  return out;
}

/** the hash a drawing would save as: what the server computes, computed here too (core/feature.ts) */
export async function drawingHash(d: Drawing, shaCache = new Map<string, string>()): Promise<{ hash: string; refs: Record<string, FileRef> }> {
  const refs: Record<string, FileRef> = {};
  for (const [id, f] of Object.entries(usedFiles(d))) {
    let sha = shaCache.get(id);
    if (!sha) {
      const bytes = dataUrlBytes(f.dataURL);
      sha = bytes ? await sha256Hex(bytes) : "";
      shaCache.set(id, sha);
    }
    refs[id] = { sha, mimeType: f.mimeType };
  }
  return { hash: await sceneHash(canonicalScene(d.elements as unknown as SceneElement[], refs)), refs };
}

export interface Autosave {
  /** Excalidraw reported a change: (re)start the idle timer */
  change: (d: Drawing) => void;
  /** save now if anything is unsaved; resolves to the saved hash (null when it could not) */
  flush: () => Promise<string | null>;
  /** the page is going away: keep a local copy, and send a keepalive save if it is small */
  pagehide: () => void;
  /** after an error: try again */
  retry: () => Promise<string | null>;
  /** the last drawing seen, for "Download your copy" */
  latest: () => Drawing | null;
  /** the hash of the last saved or loaded scene */
  savedHash: () => string | null;
  dispose: () => void;
}

/**
 * Which elements, at which versions, and which files: Excalidraw bumps an element's version on
 * every edit, and raises onChange for pointer moves, selection and scroll too. Comparing this
 * (cheap, per event) is what keeps a mouse move from showing "Saving…".
 */
export function drawingSignature(d: Drawing): string {
  let sig = "";
  for (const e of d.elements) sig += `${String(e.id)}:${String(e.version ?? "")}:${e.isDeleted === true ? "x" : ""};`;
  return `${sig}|${Object.keys(d.files ?? {}).sort().join(",")}`;
}

export function createAutosave(deps: AutosaveDeps): Autosave {
  const doFetch = deps.fetch ?? ((...a: Parameters<typeof fetch>) => fetch(...a));
  const setT = deps.setTimeout ?? ((fn: () => void, ms: number) => setTimeout(fn, ms));
  const clearT = deps.clearTimeout ?? ((t: unknown) => clearTimeout(t as ReturnType<typeof setTimeout>));
  const storage = deps.storage === undefined ? (typeof localStorage === "undefined" ? null : localStorage) : deps.storage;
  const idle = deps.idleMs ?? IDLE_MS;
  const url = `/api/features/${encodeURIComponent(deps.featureId)}/scene`;
  const known = new Set(deps.knownShas ?? []);
  const shaCache = new Map<string, string>();

  let saved: string | null = deps.base;
  let pending: Drawing | null = null;
  let last: Drawing | null = null;
  let timer: unknown = null;
  let inflight: Promise<string | null> | null = null;
  let stopped = false; // a conflict: no save may overwrite the other tab's drawing
  let disposed = false;
  let state: SaveState = { kind: "saved", hash: saved };
  let seen: string | null = deps.initial ? drawingSignature(deps.initial) : null;
  const set = (s: SaveState) => { state = s; if (!disposed) deps.onState(s); };

  const body = (d: Drawing, refs: Record<string, FileRef> | null, sendAll: boolean) => {
    const files: Record<string, { mimeType: string; sha?: string; dataURL?: string }> = {};
    for (const [id, f] of Object.entries(usedFiles(d))) {
      const sha = refs?.[id]?.sha;
      files[id] = sha && known.has(sha) && !sendAll ? { mimeType: f.mimeType, sha } : { mimeType: f.mimeType, dataURL: f.dataURL, ...(sha ? { sha } : {}) };
    }
    return JSON.stringify({ base_hash: saved, elements: live(d.elements), files });
  };

  async function save(d: Drawing): Promise<string | null> {
    const { hash, refs } = await drawingHash(d, shaCache);
    if (hash === saved) {
      if (pending === d) pending = null;
      set({ kind: "saved", hash: saved });
      return saved;
    }
    set({ kind: "saving" });
    let sendAll = false;
    for (let round = 0; round < 2; round++) {
      let res: Response;
      try {
        res = await doFetch(url, { method: "PUT", headers: { "content-type": "application/json" }, body: body(d, refs, sendAll) });
      } catch (err) {
        set({ kind: "error", message: err instanceof Error ? err.message : "the viewer's server did not answer" });
        return null;
      }
      const json = (await res.json().catch(() => ({}))) as { scene_hash?: string; latest?: string | null; error?: string; missing_files?: string[] };
      if (res.status === 422 && json.missing_files && !sendAll) { sendAll = true; continue; }
      if (res.status === 409 && "latest" in json) {
        stopped = true;
        clear();
        set({ kind: "conflict", latest: json.latest ?? null });
        return null;
      }
      if (!res.ok || typeof json.scene_hash !== "string") {
        set({ kind: "error", message: json.error ?? `the server answered ${res.status}` });
        return null;
      }
      saved = json.scene_hash;
      for (const r of Object.values(refs)) known.add(r.sha);
      if (pending === d) pending = null;
      set(pending ? { kind: "pending" } : { kind: "saved", hash: saved });
      return saved;
    }
    set({ kind: "error", message: "the server kept asking for the images" });
    return null;
  }

  function clear() {
    if (timer !== null) { clearT(timer); timer = null; }
  }

  /** run saves one at a time; a save asked for during one runs after it, with the newest drawing */
  function run(): Promise<string | null> {
    if (stopped) return Promise.resolve(null);
    if (inflight) return inflight.then(() => (pending && !stopped ? run() : saved));
    const d = pending ?? last;
    if (!d) return Promise.resolve(saved);
    inflight = save(d).finally(() => { inflight = null; });
    return inflight;
  }

  return {
    change(d) {
      if (stopped || disposed) return;
      const sig = drawingSignature(d);
      if (sig === seen) return; // a pointer move, a selection, a scroll: nothing to save
      seen = sig;
      last = d;
      pending = d;
      if (state.kind !== "saving" && state.kind !== "error") set({ kind: "pending" });
      clear();
      timer = setT(() => { timer = null; void run(); }, idle);
    },
    flush() {
      clear();
      if (stopped) return Promise.resolve(null);
      if (!pending && !inflight) return Promise.resolve(saved);
      return run();
    },
    pagehide() {
      if (!last) return;
      // OV-12: the local copy is the real protection; the keepalive is a best effort
      try {
        const kept: KeptCopy = { base: saved, elements: live(last.elements), files: usedFiles(last), at: (deps.now?.() ?? new Date()).toISOString() };
        storage?.setItem(keptKey(deps.featureId), JSON.stringify(kept));
      } catch { /* a full or refused store is not an error here */ }
      if (stopped || !pending) return;
      const b = body(last, null, true);
      if (b.length < KEEPALIVE_MAX) void doFetch(url, { method: "PUT", headers: { "content-type": "application/json" }, body: b, keepalive: true }).catch(() => {});
    },
    retry() {
      if (stopped) return Promise.resolve(null);
      if (!pending && last) pending = last;
      return run();
    },
    latest: () => last,
    savedHash: () => saved,
    dispose() { clear(); disposed = true; },
  };
}

/** the copy kept on the last pagehide, if it is still worth offering against `latest` */
export async function keptCopyToOffer(featureId: string, latest: string | null, storage: Pick<Storage, "getItem" | "removeItem"> | null = typeof localStorage === "undefined" ? null : localStorage): Promise<KeptCopy | null> {
  let kept: KeptCopy | null = null;
  try { kept = JSON.parse(storage?.getItem(keptKey(featureId)) ?? "null") as KeptCopy | null; } catch { kept = null; }
  if (!kept || !Array.isArray(kept.elements)) return null;
  const { hash } = await drawingHash({ elements: kept.elements, files: kept.files ?? {} });
  if (hash === latest) {
    // it was saved after all (the keepalive landed): nothing to offer
    try { storage?.removeItem(keptKey(featureId)); } catch { /* ignore */ }
    return null;
  }
  return kept;
}

export function forgetKeptCopy(featureId: string, storage: Pick<Storage, "removeItem"> | null = typeof localStorage === "undefined" ? null : localStorage): void {
  try { storage?.removeItem(keptKey(featureId)); } catch { /* ignore */ }
}

/** the `.excalidraw` file a refused tab offers as "Download your copy" (R9) */
export function excalidrawFile(d: Drawing): string {
  return JSON.stringify({ type: "excalidraw", version: 2, source: "howdah", elements: live(d.elements), appState: { viewBackgroundColor: "transparent" }, files: usedFiles(d) }, null, 2);
}
