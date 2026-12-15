/**
 * HOW-92 fix: which sync each write uses, observed through an injected syncer, plus the
 * per-path stream queue and the runner lock's durable create.
 *
 * Kept apart from log/durability.test.ts on purpose: that file is the reproduction, which the
 * verify step runs against the merge-base with HEAD's copy placed in, so it may import only what
 * exists there. These tests exercise the fix's own exports (`./durable`, `CONTROL_TYPES`,
 * `flushAllStreams`, `Syncer`, the lockfile's `durable` option).
 */
import { afterEach, describe, expect, spyOn, test } from "bun:test";
import * as fs from "node:fs";
import { spawnSync } from "node:child_process";
import { appendFileSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CONTROL_TYPES, EventLog, flushAllStreams, readLog, type Syncer } from "./write";
import { fullSync, syncDir } from "./durable";
import type { FeatureEvent } from "./feature-events";
import type { RunEvent } from "./events";

const dir = () => mkdtempSync(join(tmpdir(), "howdah-durable-"));

const chunk = (i: number): RunEvent => ({
  type: "chunk", node: "build", visit: 1, turn: 1, index: i, kind: "text", content: `delta ${i}`,
});
const finished = (visit: number): RunEvent => ({
  type: "node-finished", node: "build", visit, status: "succeeded", writes: {},
});

function counting() {
  const calls: string[] = [];
  const syncer: Syncer = {
    full: () => { calls.push("full"); },
    data: () => { calls.push("data"); },
    dir: (p) => { calls.push(`dir:${p}`); },
  };
  return { calls, syncer };
}

/** a log whose file already exists, so the dir sync of creation is out of the way */
function seeded(opts: { flushMs?: number } = {}) {
  const c = counting();
  const log = new EventLog(join(dir(), "run.jsonl"), undefined, { syncer: c.syncer, ...opts });
  log.append({ type: "run-started", graph: "g", inputs: {}, pinned_prompts: {} });
  c.calls.length = 0;
  return { log, calls: c.calls };
}

const controlEvents: RunEvent[] = [
  { type: "side-effect-intent", node: "n", effect: "e", attempt: "n#1" } as unknown as RunEvent,
  { type: "side-effect-done", node: "n", effect: "e", attempt: "n#1", proof: {} } as unknown as RunEvent,
  { type: "side-effect-resolved", node: "n", effect: "e", verdict: "happened" } as unknown as RunEvent,
  finished(1),
  { type: "edge-taken", from: "build", to: "review" } as unknown as RunEvent,
  { type: "attention-raised", node: "build", reason: "parked" } as unknown as RunEvent,
];

describe("HOW-92: sync levels", () => {
  test("every control type is in CONTROL_TYPES", () => {
    for (const e of controlEvents) expect(CONTROL_TYPES.has(e.type)).toBe(true);
    expect(CONTROL_TYPES.has("plan-launch-claimed")).toBe(true);
    expect(CONTROL_TYPES.has("plan-launched")).toBe(true);
  });

  test("each run control event is fully synced, once", () => {
    for (const e of controlEvents) {
      const { log, calls } = seeded();
      log.append(e);
      expect({ type: e.type, calls }).toEqual({ type: e.type, calls: ["full"] });
    }
  });

  test("the Feature log's launch claim and launch are fully synced", () => {
    const c = counting();
    const log = new EventLog<FeatureEvent>(join(dir(), "feature.jsonl"), undefined, { syncer: c.syncer });
    log.append({ type: "feature-created", name: "f", workspaces: ["w"], goal: "g" });
    c.calls.length = 0;
    log.append({ type: "plan-launch-claimed", revision: 1, run_id: "r" });
    log.append({ type: "plan-launched", revision: 1, run_id: "r" });
    expect(c.calls).toEqual(["full", "full"]);
  });

  test("any other event is fsynced; a chunk is not synced at all", () => {
    const { log, calls } = seeded();
    log.append({ type: "node-started", node: "build", visit: 1 } as unknown as RunEvent);
    expect(calls).toEqual(["data"]);
    calls.length = 0;
    log.append(chunk(0));
    expect(calls).toEqual([]);
  });

  test("a batch syncs at its strongest level, once", () => {
    const { log, calls } = seeded();
    log.appendAll([finished(1), controlEvents[4]!]);
    expect(calls).toEqual(["full"]);
    calls.length = 0;
    log.appendAll([chunk(0), { type: "node-started", node: "build", visit: 2 } as unknown as RunEvent]);
    expect(calls).toEqual(["data"]);
  });

  test("a new log syncs its directory and that directory's parent once, never again", () => {
    const root = dir();
    const runDir = join(root, "runs", "r1");
    const c = counting();
    const log = new EventLog(join(runDir, "run.jsonl"), undefined, { syncer: c.syncer });
    log.append(chunk(0));
    // a chunk-only first write still syncs the bytes the new name points at
    expect(c.calls).toEqual(["data", `dir:${runDir}`, `dir:${join(root, "runs")}`]);
    c.calls.length = 0;
    log.append(chunk(1));
    log.append(finished(1));
    expect(c.calls).toEqual(["full"]);
  });

  test.skipIf(process.platform !== "darwin")("the real full sync is F_FULLFSYNC, not its fallback", () => {
    const d = dir();
    const p = join(d, "f");
    writeFileSync(p, "x");
    const fd = fs.openSync(p, "r+");
    try {
      expect(fullSync(fd)).toBe("fullfsync");
    } finally {
      fs.closeSync(fd);
    }
    expect(() => syncDir(d)).not.toThrow();
  });

  // HOW-142: off macOS there is no F_FULLFSYNC, and the full sync must be a plain fsync, never a
  // throw and never a silent no-op
  test.skipIf(process.platform === "darwin")("off macOS the full sync falls back to fsync", () => {
    const d = dir();
    const p = join(d, "f");
    writeFileSync(p, "x");
    const fd = fs.openSync(p, "r+");
    try {
      expect(fullSync(fd)).toBe("fsync");
    } finally {
      fs.closeSync(fd);
    }
    expect(() => syncDir(d)).not.toThrow();
  });
});

describe("HOW-92: streamed chunks", () => {
  const indexes = (events: readonly { type: string }[]) =>
    events.filter((e) => e.type === "chunk").map((e) => (e as unknown as { index: number }).index);

  test("streamed chunks land in ONE write ahead of the next append, synced by it", () => {
    const { log, calls } = seeded({ flushMs: 60_000 });
    const before = readFileSync(log.path, "utf8");
    for (let i = 0; i < 3; i++) log.stream(chunk(i));
    expect(readFileSync(log.path, "utf8")).toBe(before); // nothing written yet
    const park = log.append(controlEvents[5]!);
    expect(calls).toEqual(["full"]);
    const events = log.read();
    expect(events.map((e) => e.seq)).toEqual([1, 2, 3, 4, 5]);
    expect(events.slice(1, 4).map((e) => e.type)).toEqual(["chunk", "chunk", "chunk"]);
    expect(park.seq).toBe(5);
  });

  test("a read in this process sees what it streamed, through any instance or readLog", () => {
    const { log } = seeded({ flushMs: 60_000 });
    log.stream(chunk(0));
    log.stream(chunk(1));
    expect(indexes(readLog(log.path))).toEqual([0, 1]);
    log.stream(chunk(2));
    expect(indexes(new EventLog(log.path).read())).toEqual([0, 1, 2]);
    log.stream(chunk(3));
    expect(indexes(log.since(4))).toEqual([3]);
  });

  test("an appendIf build sees streamed chunks, and does not deadlock", () => {
    const { log } = seeded({ flushMs: 60_000 });
    log.stream(chunk(0));
    log.stream(chunk(1));
    let seen: number[] = [];
    const out = log.appendIf((events) => { seen = indexes(events); return finished(1); });
    expect(seen).toEqual([0, 1]);
    expect(out?.seq).toBe(4);
    log.stream(chunk(2));
    const all = log.appendAllIf((events) => { seen = indexes(events); return [finished(2)]; });
    expect(seen).toEqual([0, 1, 2]);
    expect(all.map((e) => e.seq)).toEqual([6]);
  });

  test("the timer writes a stream within flushMs, unsynced", async () => {
    const { log, calls } = seeded({ flushMs: 20 });
    log.stream(chunk(0));
    log.stream(chunk(1));
    await Bun.sleep(80);
    const text = readFileSync(log.path, "utf8");
    expect(text.split("\n").filter(Boolean)).toHaveLength(3);
    expect(calls).toEqual([]);
  });

  test("a timed flush into a directory that was deleted drops the queue and does not throw", async () => {
    const d = dir();
    const log = new EventLog(join(d, "run.jsonl"), undefined, { flushMs: 10 });
    log.stream(chunk(0));
    fs.rmSync(d, { recursive: true, force: true });
    const write = spyOn(process.stderr, "write").mockImplementation(() => true);
    try {
      await Bun.sleep(60);
      expect(write.mock.calls.some((c) => String(c[0]).includes("dropped 1 streamed events"))).toBe(true);
    } finally {
      write.mockRestore();
    }
  });

  test("256 queued events are written without waiting for the timer", () => {
    const { log } = seeded({ flushMs: 60_000 });
    for (let i = 0; i < 256; i++) log.stream(chunk(i));
    expect(readFileSync(log.path, "utf8").split("\n").filter(Boolean)).toHaveLength(257);
  });

  test("streaming onto a torn tail still cuts the tail first", () => {
    const { log } = seeded({ flushMs: 60_000 });
    appendFileSync(log.path, '{"type":"chunk","se');
    log.stream(chunk(0));
    flushAllStreams();
    const events = readLog(log.path);
    expect(events.map((e) => e.seq)).toEqual([1, 2]);
  });

  test("a process that streams and exits normally leaves every chunk in the file", () => {
    const p = join(dir(), "run.jsonl");
    const script = `
      import { EventLog } from ${JSON.stringify(join(import.meta.dir, "write.ts"))};
      const log = new EventLog(process.argv[2], undefined, { flushMs: 60000 });
      for (let i = 0; i < 50; i++) log.stream({ type: "chunk", node: "n", visit: 1, turn: 1, index: i, kind: "text", content: "x" });
      process.exit(0);
    `;
    const file = join(dir(), "streamer.ts");
    writeFileSync(file, script);
    const r = spawnSync(process.execPath, [file, p], { encoding: "utf8" });
    expect(r.status).toBe(0);
    const events = readLog(p);
    expect(events.map((e) => e.seq)).toEqual([...Array(50).keys()].map((i) => i + 1));
  });

  test("two processes streaming at once get unique, contiguous seqs", () => {
    const p = join(dir(), "run.jsonl");
    const file = join(dir(), "streamer.ts");
    writeFileSync(file, `
      import { EventLog } from ${JSON.stringify(join(import.meta.dir, "write.ts"))};
      const [path, startAt] = process.argv.slice(2);
      while (Date.now() < Number(startAt)) {}
      const log = new EventLog(path, undefined, { flushMs: 5 });
      for (let i = 0; i < 300; i++) {
        log.stream({ type: "chunk", node: "p" + process.pid, visit: 1, turn: 1, index: i, kind: "text", content: "x" });
        if (i % 50 === 0) log.append({ type: "node-started", node: "p" + process.pid, visit: i + 1 });
        Bun.sleepSync(0.1);
      }
    `);
    const startAt = String(Date.now() + 400);
    const procs = [0, 1].map(() => Bun.spawn([process.execPath, file, p, startAt]));
    return Promise.all(procs.map((x) => x.exited)).then((codes) => {
      expect(codes).toEqual([0, 0]);
      const events = readLog(p);
      expect(events.map((e) => e.seq)).toEqual([...Array(612).keys()].map((i) => i + 1));
      // each process's chunks stay in the order it streamed them
      for (const node of new Set(events.filter((e) => e.type === "chunk").map((e) => (e as { node: string }).node))) {
        const mine = events.filter((e) => e.type === "chunk" && (e as { node: string }).node === node);
        expect(indexes(mine)).toEqual([...Array(300).keys()]);
      }
    });
  }, 30_000);
});

describe("HOW-92: a paused runner keeps its streamed tail", () => {
  test("SIGTERM writes the queued stream, then the process still dies of SIGTERM", async () => {
    const p = join(dir(), "run.jsonl");
    const file = join(dir(), "streamer.ts");
    writeFileSync(file, `
      import { EventLog } from ${JSON.stringify(join(import.meta.dir, "write.ts"))};
      const log = new EventLog(process.argv[2], undefined, { flushMs: 60000 });
      for (let i = 0; i < 20; i++) log.stream({ type: "chunk", node: "n", visit: 1, turn: 1, index: i, kind: "text", content: "x" });
      console.log("ready");
      setInterval(() => {}, 1000);
    `);
    const proc = Bun.spawn([process.execPath, file, p], { stdout: "pipe" });
    const reader = proc.stdout.getReader();
    await reader.read(); // "ready"
    proc.kill("SIGTERM");
    await proc.exited;
    expect(proc.signalCode).toBe("SIGTERM");
    expect(readLog(p).map((e) => e.seq)).toEqual([...Array(20).keys()].map((i) => i + 1));
  }, 15_000);
});

describe("HOW-92: the runner lock is durable on create, the per-append lock is not", () => {
  let restore: (() => void) | undefined;
  afterEach(() => { restore?.(); restore = undefined; });

  /** fsync(2) calls, each named by what the fd is (a directory or a file) */
  function spyFsync() {
    const saved = process.env.HOWDAH_LOG_FULLSYNC;
    process.env.HOWDAH_LOG_FULLSYNC = "off"; // syncDir uses fsync, so one spy sees every sync
    const seen: ("dir" | "file")[] = [];
    const real = fs.fsyncSync;
    const spy = spyOn(fs, "fsyncSync").mockImplementation((fd: number) => {
      seen.push(fs.fstatSync(fd).isDirectory() ? "dir" : "file");
      real(fd);
    });
    restore = () => {
      spy.mockRestore();
      if (saved === undefined) delete process.env.HOWDAH_LOG_FULLSYNC;
      else process.env.HOWDAH_LOG_FULLSYNC = saved;
    };
    return seen;
  }

  test("a durable acquire syncs the file and its directory, once per creation", async () => {
    const { tryAcquireLock, releaseHeld } = await import("./lockfile");
    const p = join(dir(), "runner.pid");
    const seen = spyFsync();
    expect(tryAcquireLock(p, 60_000, { durable: true }).ok).toBe(true);
    expect(seen).toEqual(["file", "dir"]);
    seen.length = 0;
    expect(tryAcquireLock(p, 60_000, { durable: true }).ok).toBe(false); // held: refused, no sync
    expect(seen).toEqual([]);
    releaseHeld(p);
    expect(tryAcquireLock(p, 60_000, { durable: true }).ok).toBe(true);
    expect(seen).toEqual(["file", "dir"]);
    releaseHeld(p);
  });

  test("without the option nothing is synced, and a chunk append never syncs its .lock", async () => {
    const { tryAcquireLock, releaseHeld } = await import("./lockfile");
    const d = dir();
    const log = new EventLog(join(d, "run.jsonl"));
    log.append({ type: "run-started", graph: "g", inputs: {}, pinned_prompts: {} });
    const seen = spyFsync();
    const p = join(d, "other.lock");
    expect(tryAcquireLock(p, 60_000).ok).toBe(true);
    releaseHeld(p);
    for (let i = 0; i < 5; i++) log.append(chunk(i));
    expect(seen).toEqual([]);
  });

  test("claimRunner takes runner.pid durably", async () => {
    const { claimRunner, releaseRunner } = await import("../engine/control");
    const runDir = dir();
    const seen = spyFsync();
    expect(claimRunner(runDir)).toBeNull();
    expect(seen).toEqual(["file", "dir"]);
    releaseRunner(runDir);
  });

  test.skipIf(process.platform !== "darwin")("a durable acquire goes through the real F_FULLFSYNC", async () => {
    const { tryAcquireLock, releaseHeld } = await import("./lockfile");
    const saved = process.env.HOWDAH_LOG_FULLSYNC;
    delete process.env.HOWDAH_LOG_FULLSYNC;
    restore = () => { if (saved !== undefined) process.env.HOWDAH_LOG_FULLSYNC = saved; };
    const p = join(dir(), "runner.pid");
    expect(tryAcquireLock(p, 60_000, { durable: true }).ok).toBe(true);
    expect(readFileSync(p, "utf8").length).toBeGreaterThan(0);
    releaseHeld(p);
  });

  test("a sync that fails after the create releases the lock and throws", async () => {
    const { tryAcquireLock } = await import("./lockfile");
    const p = join(dir(), "runner.pid");
    spyFsync();
    const spy = spyOn(fs, "fsyncSync").mockImplementation(() => { throw new Error("EIO"); });
    const prev = restore;
    restore = () => { spy.mockRestore(); prev?.(); };
    expect(() => tryAcquireLock(p, 60_000, { durable: true })).toThrow("EIO");
    expect(fs.existsSync(p)).toBe(false);
  });
});
