/**
 * The workspace-wide QA lock (HOW-111, Feature Canvas R14). A QA visit owns a whole preview of
 * the workspace's stack (preview.ts), and two children of one feature launched together must not
 * boot two stacks against one machine's ports, database and browser at once — so one QA visit
 * per workspace runs at a time and the others WAIT, and say so.
 *
 * Built on `log/lockfile.ts` rather than written fresh: an O_EXCL file holding the holder's
 * identity (`<pid> <start>`), broken only when that holder is provably dead or its PID reused.
 * A runner killed with -9 mid-QA therefore never wedges the workspace.
 *
 * Waiting is reported, never silent: `onWait` fires on every poll with who holds it and for how
 * long we have waited, and `onAcquired` once with the total. The caller logs those as ordinary
 * `chunk` events in its own run log (spike scope: no new event type — see
 * docs/designs/feature-canvas-s2.md for which waits deserve one later).
 */
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { releaseHeld, tryAcquireLock } from "../../log/lockfile";

/** an empty lock file older than this is a holder that died between create and write */
const EMPTY_LOCK_STALE_MS = 10_000;

export function qaLockPath(home: string, workspace: string): string {
  return join(home, "locks", `qa-${workspace.replace(/[^A-Za-z0-9._-]/g, "_")}.lock`);
}

export interface QaLockOpts {
  onWait?: (w: { holder: number | undefined; waitedMs: number }) => void;
  onAcquired?: (a: { waitedMs: number }) => void;
  /** first poll interval; doubles to 5s (default 250ms) */
  pollMs?: number;
  /** give up after this long (default: wait forever — a QA visit is worth waiting for) */
  timeoutMs?: number;
}

export class QaLockTimeout extends Error {}

export async function withQaLock<T>(home: string, workspace: string, opts: QaLockOpts, fn: () => Promise<T>): Promise<T> {
  const path = qaLockPath(home, workspace);
  mkdirSync(join(home, "locks"), { recursive: true });
  const started = Date.now();
  let poll = opts.pollMs ?? 250;
  for (;;) {
    const got = tryAcquireLock(path, EMPTY_LOCK_STALE_MS);
    if (got.ok) break;
    const waitedMs = Date.now() - started;
    if (opts.timeoutMs !== undefined && waitedMs >= opts.timeoutMs)
      throw new QaLockTimeout(`waited ${Math.round(waitedMs / 1000)}s for the QA lock on workspace ${workspace} (held by pid ${got.holder ?? "unknown"})`);
    opts.onWait?.({ holder: got.holder, waitedMs });
    await Bun.sleep(poll);
    poll = Math.min(poll * 2, 5000);
  }
  try {
    opts.onAcquired?.({ waitedMs: Date.now() - started });
    return await fn();
  } finally {
    releaseHeld(path);
  }
}
