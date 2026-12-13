/**
 * HOW-111 (R14): the workspace-wide QA lock — one QA visit per workspace at a time, the others
 * wait and say so, a dead holder never wedges the workspace, and a throwing visit still lets go.
 */
import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { QaLockTimeout, qaLockPath, withQaLock } from "./qa-lock";

const home = () => mkdtempSync(join(tmpdir(), "howdah-qa-lock-"));

describe("withQaLock", () => {
  test("two visits on one workspace never overlap, and the second one's wait is reported", async () => {
    const h = home();
    const spans: Array<{ who: string; from: number; to: number }> = [];
    const waits: number[] = [];
    let acquiredAfter = -1;
    const visit = (who: string, opts = {}) =>
      withQaLock(h, "howdah", { pollMs: 20, ...opts }, async () => {
        const from = Date.now();
        await Bun.sleep(150);
        spans.push({ who, from, to: Date.now() });
      });
    const first = visit("a");
    await Bun.sleep(10);
    const second = visit("b", { onWait: (w: { waitedMs: number }) => waits.push(w.waitedMs), onAcquired: (a: { waitedMs: number }) => (acquiredAfter = a.waitedMs) });
    await Promise.all([first, second]);
    const [a, b] = spans;
    expect(a!.who).toBe("a");
    expect(b!.who).toBe("b");
    expect(b!.from).toBeGreaterThanOrEqual(a!.to);
    expect(waits.length).toBeGreaterThan(0);
    expect(acquiredAfter).toBeGreaterThan(50);
    expect(existsSync(qaLockPath(h, "howdah"))).toBe(false);
  });

  test("different workspaces do not wait on each other", async () => {
    const h = home();
    let waited = false;
    await Promise.all([
      withQaLock(h, "one", {}, () => Bun.sleep(100)),
      withQaLock(h, "two", { onWait: () => (waited = true) }, () => Bun.sleep(100)),
    ]);
    expect(waited).toBe(false);
  });

  test("a lock left by a dead process is broken, not waited on", async () => {
    const h = home();
    mkdirSync(join(h, "locks"), { recursive: true });
    // a pid that is not running, with a start time it never had
    const dead = Bun.spawnSync(["bash", "-c", "echo $$"]).stdout.toString().trim();
    writeFileSync(qaLockPath(h, "howdah"), `${dead} Thu Jan  1 00:00:00 1970`);
    let waited = false;
    const ran = await withQaLock(h, "howdah", { onWait: () => (waited = true) }, async () => "ran");
    expect(ran).toBe("ran");
    expect(waited).toBe(false);
  });

  test("the lock is released when the visit throws", async () => {
    const h = home();
    await expect(withQaLock(h, "howdah", {}, async () => { throw new Error("boom"); })).rejects.toThrow("boom");
    expect(existsSync(qaLockPath(h, "howdah"))).toBe(false);
    expect(await withQaLock(h, "howdah", {}, async () => 1)).toBe(1);
  });

  test("a bounded wait gives up naming the holder", async () => {
    const h = home();
    const holding = withQaLock(h, "howdah", {}, () => Bun.sleep(300));
    await Bun.sleep(10);
    await expect(withQaLock(h, "howdah", { pollMs: 20, timeoutMs: 60 }, async () => 1)).rejects.toBeInstanceOf(QaLockTimeout);
    await holding;
  });
});
