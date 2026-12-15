/**
 * HOW-92 reproduction: the log syncs every streamed chunk with fsync, and syncs control events
 * (intent, done, resolved, node-finished, edge-taken, park) with nothing stronger than that.
 *
 * On macOS fsync(2) only hands the data to the drive; F_FULLFSYNC is what makes it survive power
 * loss. The ticket asks for the reverse of today's cost profile: the full sync for the six control
 * events, and no sync per chunk (chunks are batched and made durable by the next control event's
 * whole-file flush).
 *
 * Both tests observe the log from outside: one counts fsync(2) calls a chunk append makes, the
 * other compares the wall time of a control append with a chunk append. On APFS F_FULLFSYNC costs
 * milliseconds where fsync costs tens of microseconds (measured: ~4.4 ms vs ~0.026 ms), so a
 * control event that really reaches the platter is an order of magnitude slower than a chunk that
 * is not synced at all. Today both pay the same fsync and the ratio sits near 1.
 */
import { afterEach, describe, expect, spyOn, test } from "bun:test";
import * as fs from "node:fs";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EventLog } from "./write";
import type { RunEvent } from "./events";

const dir = () => mkdtempSync(join(tmpdir(), "howdah-durable-"));

const chunk = (i: number): RunEvent => ({
  type: "chunk", node: "build", visit: 1, turn: 1, index: i, kind: "text", content: `delta ${i}`,
});
const finished = (visit: number): RunEvent => ({
  type: "node-finished", node: "build", visit, status: "succeeded", writes: {},
});

function median(xs: number[]): number {
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.floor(s.length / 2)]!;
}

describe("HOW-92: sync cost follows what the event is", () => {
  let restore: (() => void) | undefined;
  afterEach(() => { restore?.(); restore = undefined; });

  test("a streamed chunk appended to the log is not fsynced", () => {
    const log = new EventLog(join(dir(), "run.jsonl"));
    log.append({ type: "run-started", graph: "g", inputs: {}, pinned_prompts: {} });
    const spy = spyOn(fs, "fsyncSync");
    restore = () => spy.mockRestore();
    for (let i = 0; i < 20; i++) log.append(chunk(i));
    expect(spy).toHaveBeenCalledTimes(0);
    spy.mockRestore();
    restore = undefined;
    // and nothing was lost to the missing sync: the chunks are all in the file, in order
    const chunks = log.read().filter((e) => e.type === "chunk");
    expect(chunks.map((e) => (e as { index: number }).index)).toEqual([...Array(20).keys()]);
  });

  // A wall-time reading of the disk, so it runs only on a real Mac. CI's macOS runners sit on a
  // virtual disk where F_FULLFSYNC is nearly free (measured ratio 2.2-2.8, under the 5x below),
  // so there the clock cannot tell the two syncs apart. CI still proves the full sync
  // deterministically: log/durability-fix.test.ts checks F_FULLFSYNC itself runs (not its
  // fallback), and that each event gets its sync level through an injected syncer.
  test.skipIf(process.platform !== "darwin" || !!process.env.CI)(
    "a control event pays the full sync (F_FULLFSYNC) that a chunk does not",
    () => {
      // the suite's preload downgrades the full sync (HOWDAH_LOG_FULLSYNC=off); this test is
      // about the real one
      const saved = process.env.HOWDAH_LOG_FULLSYNC;
      delete process.env.HOWDAH_LOG_FULLSYNC;
      restore = () => { if (saved !== undefined) process.env.HOWDAH_LOG_FULLSYNC = saved; };
      const log = new EventLog(join(dir(), "run.jsonl"));
      log.append({ type: "run-started", graph: "g", inputs: {}, pinned_prompts: {} });
      const control: number[] = [];
      const chunks: number[] = [];
      for (let i = 0; i < 15; i++) {
        let t = performance.now();
        log.append(chunk(i));
        chunks.push(performance.now() - t);
        t = performance.now();
        log.append(finished(i + 1));
        control.push(performance.now() - t);
      }
      const ratio = median(control) / median(chunks);
      // F_FULLFSYNC on APFS is ~170x a plain fsync; demand a conservative 5x over an unsynced chunk.
      expect(ratio).toBeGreaterThan(5);
    },
  );
});
