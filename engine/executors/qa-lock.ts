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
 * long we have waited, and `onAcquired` once with the total.
 *
 * HOW-117: the holder also names its RUN. log/lockfile.ts's `<pid> <start>` is what liveness is
 * read from, so it is left alone; a sibling `<lock>.holder.json` ({run, node, visit, pid}) is
 * written just after the lock is taken and removed just before it is let go. A waiter reports
 * `holderRun` only while that record's pid is the lock's own holder, so a record left behind by
 * a holder killed with -9 never names the wrong run. engine/executors/qa.ts logs the start of a
 * wait as a first-class `qa-lock-waiting` event, so the viewer can say "waiting for QA on
 * workspace X (held by run Y)".
 */
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { releaseHeld, tryAcquireLock } from "../../log/lockfile";

/** an empty lock file older than this is a holder that died between create and write */
const EMPTY_LOCK_STALE_MS = 10_000;

export function qaLockPath(home: string, workspace: string): string {
  return join(home, "locks", `qa-${workspace.replace(/[^A-Za-z0-9._-]/g, "_")}.lock`);
}

/** who holds a workspace's QA lock, beside the lock file itself */
export interface QaLockHolder {
  run: string;
  node: string;
  visit: number;
}

export function qaLockHolderPath(home: string, workspace: string): string {
  return `${qaLockPath(home, workspace)}.holder.json`;
}

/** the run named by the holder record, only while that record belongs to the lock's live holder pid */
export function readQaLockHolder(home: string, workspace: string, holderPid: number | undefined): (QaLockHolder & { pid: number }) | null {
  try {
    const r = JSON.parse(readFileSync(qaLockHolderPath(home, workspace), "utf8")) as Partial<QaLockHolder & { pid: number }>;
    if (typeof r.run !== "string" || typeof r.pid !== "number" || (holderPid !== undefined && r.pid !== holderPid)) return null;
    return { run: r.run, node: String(r.node ?? ""), visit: Number(r.visit ?? 0), pid: r.pid };
  } catch {
    return null;
  }
}

export interface QaLockOpts {
  /** HOW-117: who this visit is — written beside the lock so a waiter can name the run */
  holder?: QaLockHolder;
  onWait?: (w: { holder: number | undefined; holderRun?: string; waitedMs: number }) => void;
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
    const named = readQaLockHolder(home, workspace, got.holder);
    opts.onWait?.({ holder: got.holder, ...(named ? { holderRun: named.run } : {}), waitedMs });
    await Bun.sleep(poll);
    poll = Math.min(poll * 2, 5000);
  }
  const holderFile = qaLockHolderPath(home, workspace);
  try {
    if (opts.holder) writeFileSync(holderFile, JSON.stringify({ ...opts.holder, pid: process.pid }));
    else rmSync(holderFile, { force: true }); // never leave a previous holder's name on our lock
    opts.onAcquired?.({ waitedMs: Date.now() - started });
    return await fn();
  } finally {
    try { rmSync(holderFile, { force: true }); } catch {}
    releaseHeld(path);
  }
}
