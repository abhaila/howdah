/**
 * HOW-114 R5 / R9 / OV-12: the autosave state machine, driven with fake timers and a recorded
 * fetch — idle 2 s, hash-dedup, flush on leave, approve-after-flush ordering, conflict stops it.
 */
import { describe, expect, test } from "bun:test";
import { createAutosave, drawingHash, keptCopyToOffer, keptKey, type Drawing, type SaveState } from "./autosave";

function harness(opts: { base?: string | null; initial?: Drawing; respond?: (body: Record<string, unknown>, n: number) => { status: number; body: unknown } } = {}) {
  const timers: Array<{ fn: () => void; at: number; id: number }> = [];
  let now = 0;
  let nextId = 1;
  const calls: Array<{ url: string; init: RequestInit; body: Record<string, unknown> }> = [];
  const states: SaveState[] = [];
  const store = new Map<string, string>();
  let n = 0;
  const fakeFetch = (async (url: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body)) as Record<string, unknown>;
    calls.push({ url, init, body });
    const i = n++;
    const r = opts.respond?.(body, i) ?? { status: 200, body: { scene_hash: `h${i + 1}` } };
    return new Response(JSON.stringify(r.body), { status: r.status });
  }) as unknown as typeof fetch;
  const a = createAutosave({
    featureId: "f-1", base: opts.base ?? null, ...(opts.initial ? { initial: opts.initial } : {}), onState: (s) => states.push(s), fetch: fakeFetch,
    setTimeout: (fn, ms) => { const id = nextId++; timers.push({ fn, at: now + ms, id }); return id; },
    clearTimeout: (id) => { const i = timers.findIndex((t) => t.id === id); if (i >= 0) timers.splice(i, 1); },
    storage: { getItem: (k) => store.get(k) ?? null, setItem: (k, v) => void store.set(k, v), removeItem: (k) => void store.delete(k) },
  });
  const advance = async (ms: number) => {
    now += ms;
    for (const t of [...timers].filter((t) => t.at <= now)) { timers.splice(timers.indexOf(t), 1); t.fn(); }
    for (let i = 0; i < 20; i++) await Promise.resolve();
    await new Promise((r) => setTimeout(r, 5));
  };
  return { a, calls, states, store, advance };
}

const drawing = (...ids: string[]): Drawing => ({ elements: ids.map((id) => ({ id, type: "rectangle", x: 0, y: 0 })), files: {} });

describe("autosave (R5)", () => {
  test("nothing before 2 s idle; one save after it, with base_hash", async () => {
    const h = harness({ base: "h0" });
    h.a.change(drawing("a"));
    await h.advance(1500);
    h.a.change(drawing("a", "b")); // still moving: the timer restarts
    await h.advance(1900);
    expect(h.calls).toHaveLength(0);
    await h.advance(200);
    expect(h.calls).toHaveLength(1);
    expect(h.calls[0]!.init.method).toBe("PUT");
    expect(h.calls[0]!.url).toBe("/api/features/f-1/scene");
    expect(h.calls[0]!.body).toMatchObject({ base_hash: "h0", elements: [{ id: "a" }, { id: "b" }] });
    expect(h.states.at(-1)).toEqual({ kind: "saved", hash: "h1" });
  });

  test("no save when the hash is unchanged (a selection or a pan changes no element)", async () => {
    const d = drawing("a");
    const { hash } = await drawingHash(d);
    const h = harness({ base: hash });
    h.a.change(drawing("a"));
    await h.advance(2100);
    expect(h.calls).toHaveLength(0);
    expect(h.states.at(-1)).toEqual({ kind: "saved", hash });
  });

  test("a pointer move is not an edit: no 'Saving…', no timer, until an element's version moves", async () => {
    const at = (v: number): Drawing => ({ elements: [{ id: "a", type: "rectangle", version: v }], files: {} });
    const h = harness({ base: "h0", initial: at(1) });
    for (let i = 0; i < 50; i++) h.a.change(at(1)); // Excalidraw raises onChange for every pointer move
    await h.advance(2100);
    expect(h.states).toEqual([]);
    expect(h.calls).toHaveLength(0);
    h.a.change(at(2));
    expect(h.states).toEqual([{ kind: "pending" }]);
    await h.advance(2000);
    expect(h.calls).toHaveLength(1);
  });

  test("the next save is based on the hash the last one returned", async () => {
    const h = harness({ base: null });
    h.a.change(drawing("a"));
    await h.advance(2000);
    h.a.change(drawing("a", "b"));
    await h.advance(2000);
    expect(h.calls.map((c) => c.body.base_hash)).toEqual([null, "h1"]);
  });

  test("flush saves at once (leaving the page, unmount); pagehide keeps a local copy and sends keepalive", async () => {
    const h = harness();
    h.a.change(drawing("a"));
    const hash = await h.a.flush();
    expect(hash).toBe("h1");
    expect(h.calls).toHaveLength(1);
    h.a.change(drawing("a", "b"));
    h.a.pagehide();
    expect(JSON.parse(h.store.get(keptKey("f-1"))!)).toMatchObject({ base: "h1", elements: [{ id: "a" }, { id: "b" }] });
    expect(h.calls).toHaveLength(2);
    expect(h.calls[1]!.init.keepalive).toBe(true);
  });

  test("approve awaits the flush, then posts the hash it saved", async () => {
    const order: string[] = [];
    const h = harness({ respond: () => { order.push("save"); return { status: 200, body: { scene_hash: "saved-hash" } }; } });
    h.a.change(drawing("a"));
    const approve = async () => { const hash = await h.a.flush(); order.push(`approve ${hash}`); };
    await approve();
    expect(order).toEqual(["save", "approve saved-hash"]);
  });

  test("a 409 is a conflict and stops autosaving; flush resolves null", async () => {
    const h = harness({ base: "h0", respond: () => ({ status: 409, body: { error: "This drawing changed in another tab", latest: "other" } }) });
    h.a.change(drawing("a"));
    await h.advance(2000);
    expect(h.states.at(-1)).toEqual({ kind: "conflict", latest: "other" });
    h.a.change(drawing("a", "b"));
    await h.advance(5000);
    expect(h.calls).toHaveLength(1);
    expect(await h.a.flush()).toBeNull();
  });

  test("a failed save is an error with retry, never lost", async () => {
    let fail = true;
    const h = harness({ respond: () => (fail ? { status: 500, body: { error: "disk full" } } : { status: 200, body: { scene_hash: "ok" } }) });
    h.a.change(drawing("a"));
    await h.advance(2000);
    expect(h.states.at(-1)).toEqual({ kind: "error", message: "disk full" });
    fail = false;
    expect(await h.a.retry()).toBe("ok");
    expect(h.states.at(-1)).toEqual({ kind: "saved", hash: "ok" });
  });

  test("an image the server holds is sent by sha; a 422 missing_files resends the data", async () => {
    const png = `data:image/png;base64,${btoa("bytes")}`;
    const d: Drawing = { elements: [{ id: "i", type: "image", fileId: "f1" }], files: { f1: { id: "f1", mimeType: "image/png", dataURL: png } } };
    const first = harness();
    first.a.change(d);
    await first.a.flush();
    expect(first.calls[0]!.body.files).toMatchObject({ f1: { dataURL: png } });

    const { refs } = await drawingHash(d);
    const h = harness({ respond: (body, n) => (n === 0 ? { status: 422, body: { missing_files: ["f1"] } } : { status: 200, body: { scene_hash: "x", seen: body } }) });
    const known = createAutosave({ featureId: "f", base: null, knownShas: [refs.f1!.sha], onState: () => {}, fetch: (async (u: string, i: RequestInit) => { h.calls.push({ url: u, init: i, body: JSON.parse(String(i.body)) }); return new Response(JSON.stringify(h.calls.length === 1 ? { missing_files: ["f1"] } : { scene_hash: "x" }), { status: h.calls.length === 1 ? 422 : 200 }); }) as unknown as typeof fetch });
    known.change(d);
    expect(await known.flush()).toBe("x");
    expect(h.calls[0]!.body.files).toEqual({ f1: { mimeType: "image/png", sha: refs.f1!.sha } });
    expect(h.calls[1]!.body.files).toMatchObject({ f1: { dataURL: png } });
  });
});

describe("the kept copy (OV-12)", () => {
  test("offered when it differs from the latest scene; dropped when it was saved after all", async () => {
    const store = new Map<string, string>();
    const storage = { getItem: (k: string) => store.get(k) ?? null, removeItem: (k: string) => void store.delete(k) };
    const d = drawing("a", "b");
    store.set(keptKey("f"), JSON.stringify({ base: "h0", elements: d.elements, files: {}, at: "t" }));
    expect(await keptCopyToOffer("f", "h0", storage)).toMatchObject({ base: "h0" });
    const { hash } = await drawingHash(d);
    expect(await keptCopyToOffer("f", hash, storage)).toBeNull();
    expect(store.has(keptKey("f"))).toBe(false);
  });
});
