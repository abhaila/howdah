/**
 * Durable append-only run log (shaping A5.2 / D10).
 *
 * One JSONL file per run. HOW-92: how hard a write is pushed to disk follows WHAT the event is,
 * because the three costs differ by orders of magnitude (measured on APFS, Bun: write 0.003 ms,
 * fsync 0.026 ms, F_FULLFSYNC 4.4 ms; a locked append was 0.18 ms, mostly lockfile + tail scan):
 *   - CONTROL events (`CONTROL_TYPES`: side-effect intent/done/resolved, node-finished,
 *     edge-taken, a park, and the Feature log's launch claim) get the FULL sync — F_FULLFSYNC on
 *     macOS (log/durable.ts), since fsync there leaves the data in the drive's cache and a power
 *     loss could drop an acknowledged intent, so the effect would run again without a probe;
 *   - a `chunk` gets NO sync. The page cache survives the death of the process, so a crash never
 *     needed one; only power loss can lose it, and only what came after the last control event,
 *     because a sync flushes the whole file and every unsynced chunk before it goes with it;
 *   - everything else is fsynced, as before.
 * A batch is synced at the strongest level any of its events needs. The first write to a new
 * file also syncs its directory and that directory's parent, once, so the name survives too.
 *
 * Streaming (HOW-92). A harness emits chunks many times a second, and each locked append pays a
 * lock and a tail scan. `stream(event)` queues the event instead, in a buffer kept PER LOG PATH
 * for the whole process (so every EventLog instance and a bare `readLog` see one queue), and it
 * is written as one batch: every `flushMs` (250 ms), at 256 queued events, before ANY other
 * append to that log in this process (in the same single write, ahead of it — so a
 * `turn-finalized`, a `node-finished` or a park always lands after the chunks that preceded it),
 * before any read of it in this process, and on exit or SIGTERM/SIGINT/SIGHUP. The queue is a pre-write buffer,
 * never a store: nothing reads it except to write it, seq and ts are stamped under the lock at
 * write time, and the file stays the only record. What it costs: a SIGKILL or a power loss can
 * drop the last ≤250 ms of streamed chunks (the ticket's trade), and a write from ANOTHER process
 * (a reply from the viewer) can take a seq between a chunk's arrival and its write — nothing
 * routes on that order (steer delivery keys on tool ids).
 *
 * Reading tolerates a torn final line (the one legal corruption for an append-only file
 * killed mid-write): the last line is dropped iff it fails to parse.
 *
 * Locked append (system-map 0.5 / eng review outside voice #2). A run log has several
 * writers in different processes — the engine runner, `cli/main.ts reply|jump`, and the web
 * server answering an ask — each with its own EventLog instance. `seq` used to be read once
 * at construction and then counted in memory, so two writers stamped duplicate seqs, and a
 * check-then-append ("no decision yet → append one") could land twice. Now every write:
 *   1. takes `<path>.lock`, created O_EXCL holding the writer's PID. A lock whose PID is dead
 *      (or that is empty and older than `staleLockMs`) is broken — a runner killed while
 *      holding it must not wedge the run. A live holder is waited on with a growing backoff
 *      until `lockTimeoutMs`, then we throw naming the lock and holder rather than hang;
 *   2. reads the tail seq from the FILE, scanning only its last few KB (chunk streams append
 *      many times a second and run.jsonl reaches MBs, so a full read per append is O(n²));
 *   3. stamps seq = tail + 1, appends, syncs at the batch's level, releases.
 * `appendIf(build)` runs `build` over the whole log inside the same critical section, so a
 * decision that depends on what the log already holds is atomic across processes.
 * `appendAllIf(build)` is the same for several events that must land together (system-map
 * 1a: a redesign request and its jump) — one lock, one write, one fsync. `appendAll(events)`
 * is that write with no condition (HOW-89: a step's `node-finished` and the `edge-taken` or
 * park that follows it, so no crash or pause SIGKILL can land between the two).
 * The lockfile primitives live in log/lockfile.ts (shared with the engine's runner lock).
 *
 * A torn tail is repaired under the lock before appending: its bytes are cut (they were
 * never an event — readLog already drops them), or a complete final line that only lost its
 * "\n" is terminated. Without this the next event fuses onto the torn bytes and turns a
 * legal torn tail into mid-file corruption that readLog rejects forever.
 */
import { appendFileSync, closeSync, existsSync, fstatSync, fsyncSync, ftruncateSync, mkdirSync, openSync, readFileSync, readSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fullSync, syncDir } from "./durable";
import type { RunEvent, Stamped } from "./events";
import { acquireLock, held, releaseLock } from "./lockfile";

/**
 * HOW-92: the events whose loss on power loss breaks the exactly-once and routing story, so they
 * pay the full sync. Strings, not a typed union, because the set spans two disjoint unions (the
 * run log's and the Feature log's `plan-launch-claimed`/`plan-launched`, HOW-115's exactly-once
 * pair).
 */
export const CONTROL_TYPES: ReadonlySet<string> = new Set([
  "side-effect-intent",
  "side-effect-done",
  "side-effect-resolved",
  "node-finished",
  "edge-taken",
  "attention-raised",
  "plan-launch-claimed",
  "plan-launched",
]);

export type SyncLevel = "full" | "data" | "none";

/** the strongest sync any event in the batch needs */
export function syncLevelOf(events: readonly { type: string }[]): SyncLevel {
  let level: SyncLevel = "none";
  for (const e of events) {
    if (CONTROL_TYPES.has(e.type)) return "full";
    if (e.type !== "chunk") level = "data";
  }
  return level;
}

/** How each level reaches the disk. Injectable so tests can see which level a write used. */
export interface Syncer {
  full(fd: number): void;
  data(fd: number): void;
  /** a newly created log's directory (called for it and for its parent) */
  dir(path: string): void;
}

/** HOWDAH_LOG_FULLSYNC=off downgrades the full sync to fsync (the test suite's preload sets it) */
const fullSyncOn = () => process.env.HOWDAH_LOG_FULLSYNC !== "off";

export const defaultSyncer: Syncer = {
  full: (fd) => { if (fullSyncOn()) fullSync(fd); else fsyncSync(fd); },
  data: (fd) => fsyncSync(fd),
  dir: (path) => syncDir(path, fullSyncOn()),
};

export interface EventLogOptions {
  /** How long a writer waits on a live lock holder before throwing. Default 5s. */
  lockTimeoutMs?: number;
  /** Age after which a lock with no readable PID (holder died mid-create) is broken. Default 2s. */
  staleLockMs?: number;
  /** HOW-92: how long a streamed chunk may wait in memory before it is written. Default 250ms. */
  flushMs?: number;
  /** HOW-92: tests only — observe which sync each write used. */
  syncer?: Syncer;
}

const DEFAULT_LOCK_TIMEOUT_MS = 5_000;
const DEFAULT_STALE_LOCK_MS = 2_000;
/** First tail window; doubles until it holds a complete line. Most events are well under this. */
const TAIL_WINDOW = 16 * 1024;
const NL = 0x0a;
const DEFAULT_FLUSH_MS = 250;
/** a streamed batch is written once it holds this many events, whatever the timer says */
const MAX_PENDING = 256;

/**
 * HOW-92: streamed events not yet written, per resolved log path, for the whole process. `log`
 * is the instance that writes them (its clock, lock options and syncer).
 */
interface Pending {
  events: { type: string }[];
  timer: ReturnType<typeof setTimeout> | undefined;
  log: EventLog<any>;
}
const pending = new Map<string, Pending>();
let exitHooked = false;

/**
 * Pause and abort stop a live runner with SIGTERM (engine/control.ts interruptRunner), and its
 * default action skips the "exit" event, so the turn the operator paused would lose its last
 * streamed chunks. The stream's hook writes them, then — if nothing else in the process handles
 * the signal — removes itself and re-raises it, so the default action (die) still happens.
 */
const TERMINATING: NodeJS.Signals[] = ["SIGTERM", "SIGINT", "SIGHUP"];
function onTerminatingSignal(sig: NodeJS.Signals): void {
  flushAllStreams();
  if (process.listenerCount(sig) === 1) {
    process.removeListener(sig, onTerminatingSignal);
    process.kill(process.pid, sig);
  }
}

/** write every log's queued stream; the exit hook, and for tests */
export function flushAllStreams(): void {
  for (const p of [...pending.values()]) {
    try {
      p.log.flush();
    } catch (err) {
      process.stderr.write(`howdah: could not flush streamed events to ${p.log.path}: ${String(err)}\n`);
    }
  }
}


/**
 * HOW-114 (FC-1): the log is generic over its event union, defaulting to RunEvent, so the
 * Feature log (log/feature-events.ts) shares the lock, fsync and torn-tail rules without a
 * second implementation — and every existing run call site still types to RunEvent. The two
 * unions are disjoint and live in different directories (runs/ vs features/), so no run
 * reader can ever be handed a feature event.
 */
export class EventLog<E extends { type: string } = RunEvent> {
  private readonly lockPath: string;
  private readonly lockTimeoutMs: number;
  private readonly staleLockMs: number;
  private readonly key: string;
  private readonly flushMs: number;
  private readonly syncer: Syncer;

  constructor(
    readonly path: string,
    private readonly clock: () => Date = () => new Date(),
    opts: EventLogOptions = {},
  ) {
    mkdirSync(dirname(path), { recursive: true });
    this.key = resolve(path);
    this.lockPath = `${this.key}.lock`;
    this.lockTimeoutMs = opts.lockTimeoutMs ?? DEFAULT_LOCK_TIMEOUT_MS;
    this.staleLockMs = opts.staleLockMs ?? DEFAULT_STALE_LOCK_MS;
    this.flushMs = opts.flushMs ?? DEFAULT_FLUSH_MS;
    this.syncer = opts.syncer ?? defaultSyncer;
    // Resume-safe by construction: there is no in-memory seq to seed — every write reads the
    // tail from the file under the lock, so an instance never goes stale behind other writers.
  }

  /**
   * Append one event, synced at its level (HOW-92: a chunk is written but not synced). Returns
   * the stamped event as written. Anything this process streamed to the log is written first.
   */
  append(event: E): (E & Stamped) {
    return this.withLock(() => this.appendLocked(event));
  }

  /**
   * HOW-92: queue a high-frequency event (a harness's streamed chunk) to be written in a batch —
   * see the header for when. Not for anything a decision depends on: use `append`.
   */
  stream(event: E): void {
    let p = pending.get(this.key);
    if (p === undefined) {
      p = { events: [], timer: undefined, log: this };
      pending.set(this.key, p);
    }
    p.events.push(event);
    if (!exitHooked) {
      exitHooked = true;
      process.on("exit", flushAllStreams);
      for (const sig of TERMINATING) process.on(sig, onTerminatingSignal);
    }
    if (p.events.length >= MAX_PENDING && !held.has(this.lockPath)) {
      this.flush();
      return;
    }
    if (p.timer === undefined) this.scheduleFlush(p);
  }

  /**
   * The stream's timer. A failed write (the lock busy past its timeout) keeps the queue and tries
   * again; a log whose directory is gone has nowhere to be written, so its queue is dropped with
   * a line on stderr rather than retried forever. Never throws: it runs from a timer.
   */
  private scheduleFlush(p: Pending): void {
    const timer = setTimeout(() => {
      if (pending.get(this.key) !== p) return;
      p.timer = undefined;
      try {
        p.log.flush();
      } catch (err) {
        if (!existsSync(dirname(this.key))) {
          if (pending.get(this.key) === p) pending.delete(this.key);
          process.stderr.write(`howdah: dropped ${p.events.length} streamed events, ${dirname(this.key)} is gone\n`);
          return;
        }
        process.stderr.write(`howdah: could not flush streamed events to ${this.path}: ${String(err)}\n`);
        const now = pending.get(this.key);
        if (now !== undefined && now.timer === undefined) this.scheduleFlush(now);
      }
    }, this.flushMs);
    timer.unref?.(); // never keeps a process alive; the exit hook writes what is left
    p.timer = timer;
  }

  /** Write whatever this process has streamed to this log. A no-op when nothing is queued. */
  flush(): void {
    if (!pending.has(this.key) || held.has(this.lockPath)) return;
    this.withLock(() => { this.writeLocked([]); });
  }

  /**
   * HOW-89: several events as ONE transition — stamped consecutively, one lock, one write, one
   * fsync, so no crash can leave the first without the rest. Returns the stamped events.
   */
  appendAll(events: E[]): (E & Stamped)[] {
    return events.length === 0 ? [] : this.withLock(() => this.writeLocked(events));
  }

  /**
   * Atomic check-then-append: `build` sees every event currently in the log, under the same
   * lock every other writer takes. Returns the stamped event, or null if `build` declined.
   * `build` must not write to this log itself (that throws — it would deadlock otherwise).
   */
  appendIf(build: (events: (E & Stamped)[]) => E | null): (E & Stamped) | null {
    return this.withLock(() => {
      this.writeLocked([]); // HOW-92: build sees what this process streamed
      const next = build(readLog<E>(this.path));
      return next === null ? null : this.appendLocked(next);
    });
  }

  /**
   * appendIf for several events: all of them or none, stamped consecutively, written with a
   * single write + fsync so no other writer can interleave and no crash can split them
   * between two appends. Returns the stamped events ([] if `build` declined).
   */
  appendAllIf(build: (events: (E & Stamped)[]) => E[]): (E & Stamped)[] {
    return this.withLock(() => {
      this.writeLocked([]); // HOW-92: build sees what this process streamed
      const next = build(readLog<E>(this.path));
      return next.length === 0 ? [] : this.writeLocked(next);
    });
  }

  read(): (E & Stamped)[] {
    return readLog<E>(this.path);
  }

  /** Events after a given seq — the SSE/tail primitive for the viewer. */
  since(seq: number): (E & Stamped)[] {
    return this.read().filter((e) => e.seq > seq);
  }

  private withLock<T>(fn: () => T): T {
    if (held.has(this.lockPath)) {
      throw new Error(
        `${this.lockPath}: re-entrant log write — append/appendIf called while this process already holds the lock (writing from inside an appendIf build?)`,
      );
    }
    acquireLock(this.lockPath, this.lockTimeoutMs, this.staleLockMs);
    held.add(this.lockPath);
    try {
      return fn();
    } finally {
      held.delete(this.lockPath);
      releaseLock(this.lockPath);
    }
  }

  /** Caller holds the lock. */
  private appendLocked(event: E): (E & Stamped) {
    return this.writeLocked([event])[0]!;
  }

  /**
   * HOW-92: `events` behind everything this process queued for the log, in ONE write. Returns
   * only `events` stamped. If the write throws, the queue is put back, so nothing is lost to a
   * failed attempt. Caller holds the lock.
   */
  private writeLocked(events: E[]): (E & Stamped)[] {
    const p = pending.get(this.key);
    const queued = (p?.events ?? []) as E[];
    if (p !== undefined) {
      if (p.timer !== undefined) clearTimeout(p.timer);
      pending.delete(this.key);
    }
    if (queued.length + events.length === 0) return [];
    try {
      return this.appendLockedAll([...queued, ...events]).slice(queued.length);
    } catch (err) {
      if (queued.length > 0) {
        const now = pending.get(this.key);
        if (now === undefined) pending.set(this.key, { events: queued, timer: undefined, log: this });
        else now.events.unshift(...queued);
      }
      throw err;
    }
  }

  /** The one write path. Caller holds the lock. */
  private appendLockedAll(events: E[]): (E & Stamped)[] {
    const created = !existsSync(this.path);
    const fd = openSync(this.path, "a+");
    try {
      const tail = scanTail(fd, this.path);
      if (tail.truncateTo !== undefined) ftruncateSync(fd, tail.truncateTo);
      const ts = this.clock().toISOString();
      const stamped = events.map((e, i): (E & Stamped) => ({ ...e, seq: tail.seq + 1 + i, ts }));
      appendFileSync(fd, (tail.unterminated ? "\n" : "") + stamped.map((e) => JSON.stringify(e) + "\n").join(""));
      const level = syncLevelOf(events);
      if (level === "full") this.syncer.full(fd);
      else if (level === "data") this.syncer.data(fd);
      if (created) {
        // HOW-92: the file's name must survive too — once, when it is born. The parent's entry
        // is the run dir (runs/<id>) or features/<id>, usually made just before the first write.
        if (level === "none") this.syncer.data(fd); // a name pointing at unsynced bytes is no use
        const dir = dirname(this.key);
        this.syncer.dir(dir);
        this.syncer.dir(dirname(dir));
      }
      return stamped;
    } finally {
      closeSync(fd);
    }
  }
}

/**
 * The viewer's live-stream primitive: events appended since the last call, read from the byte
 * the previous call stopped at, never the whole file again. The per-run SSE route used to call
 * readLog() every 500ms per open tab — on a 13 MB, 55k-event log with five tabs open that was
 * ten full parses a second on the one thread every route shares, and the viewer sat on a blank
 * page. A line is parsed only once it is newline-terminated, so a torn tail (a write in
 * progress) waits in the buffer for its next bytes rather than being read as corrupt; a file
 * that SHRANK (the writer truncates a torn tail before appending, or the log was replaced) is
 * re-read from the start, and callers filter by seq, so a replayed event is never a duplicate.
 */
export class LogTail<E extends { type: string } = RunEvent> {
  private offset = 0;
  private partial = "";
  /** streaming, so a multi-byte character split across two reads is decoded whole */
  private decoder = new TextDecoder();
  constructor(private readonly path: string) {}

  /** the events whose lines completed since the last call (all of them, on the first) */
  next(): (E & Stamped)[] {
    if (!existsSync(this.path)) return [];
    const fd = openSync(this.path, "r");
    try {
      const size = fstatSync(fd).size;
      if (size < this.offset) { this.offset = 0; this.partial = ""; this.decoder = new TextDecoder(); }
      if (size === this.offset) return [];
      const buf = Buffer.alloc(size - this.offset);
      let read = 0;
      while (read < buf.length) {
        const n = readSync(fd, buf, read, buf.length - read, this.offset + read);
        if (n === 0) break;
        read += n;
      }
      const text = this.partial + this.decoder.decode(buf.subarray(0, read), { stream: true });
      const lastNl = text.lastIndexOf("\n");
      // bytes up to the last newline are consumed; what follows waits for its newline
      const complete = lastNl === -1 ? "" : text.slice(0, lastNl + 1);
      this.partial = lastNl === -1 ? text : text.slice(lastNl + 1);
      this.offset += read;
      const events: (E & Stamped)[] = [];
      for (const line of complete.split("\n")) {
        if (line.length === 0) continue;
        try {
          events.push(JSON.parse(line) as (E & Stamped));
        } catch {
          /* a complete line that is not JSON: skipped, as readLog would have thrown on it */
        }
      }
      return events;
    } finally {
      closeSync(fd);
    }
  }
}

/**
 * HOW-91: a log with an unparseable line that is NOT its final one — never a torn write, so
 * it will not heal by waiting. Typed so the supervisor can raise attention for it instead of
 * skipping the run every tick forever; the message is unchanged.
 */
/** what `readLog(path)` returns for a run log */
export type RunLogEvents = (RunEvent & Stamped)[];

export class CorruptLogError extends Error {
  constructor(readonly path: string, readonly line: number | null, message: string) {
    super(message);
    this.name = "CorruptLogError";
  }
}

/**
 * Generic like EventLog, defaulting to the run log. `ReturnType<typeof readLog>` instantiates a
 * generic at its CONSTRAINT, not its default, so a caller naming the run log's type writes
 * `RunLogEvents` (below) instead.
 */
export function readLog<E extends { type: string } = RunEvent>(path: string): (E & Stamped)[] {
  if (pending.size > 0) flushBeforeRead(path);
  if (!existsSync(path)) return [];
  const lines = readFileSync(path, "utf8").split("\n").filter((l) => l.length > 0);
  const events: (E & Stamped)[] = [];
  for (let i = 0; i < lines.length; i++) {
    try {
      events.push(JSON.parse(lines[i]!) as E & Stamped);
    } catch (err) {
      if (i === lines.length - 1) break; // torn tail from a mid-write crash — legal
      throw new CorruptLogError(path, i + 1, `${path}:${i + 1}: corrupt event line`);
    }
  }
  return events;
}

/**
 * HOW-92: a read in this process sees what this process streamed. Skipped while this process
 * holds the log's lock (an appendIf build reads under it, after the queue was written). A flush
 * that fails (the lock busy past its timeout) is not the reader's problem: the read goes on and
 * the timer retries.
 */
function flushBeforeRead(path: string): void {
  const p = pending.get(resolve(path));
  if (p === undefined) return;
  try {
    p.log.flush();
  } catch {
    /* read what the file holds; the queue is kept for the next flush */
  }
}

// ---------------------------------------------------------------------------------------
// tail scan

interface Tail {
  /** seq of the last complete event, 0 for an empty log. */
  seq: number;
  /** Byte offset to cut the file to: the final line failed to parse (torn write). */
  truncateTo?: number;
  /** The final line parsed but lacks its "\n" — the next write must start a new line. */
  unterminated: boolean;
}

/** Find the tail seq reading only the end of the file, growing the window as needed. */
function scanTail(fd: number, path: string): Tail {
  const size = fstatSync(fd).size;
  for (let window = TAIL_WINDOW; ; window *= 2) {
    const start = Math.max(0, size - window);
    const buf = Buffer.alloc(size - start);
    const got = readSync(fd, buf, 0, buf.length, start);
    const tail = parseTail(buf.subarray(0, got), start, path);
    if (tail !== undefined) return tail;
  }
}

/**
 * Walk lines backwards from the end of `buf` (the file's bytes from `start`). Same rules as
 * readLog: blank lines are ignored, the final non-blank line is dropped iff it fails to
 * parse, and any other unparseable line is corruption. Returns undefined when the window
 * does not reach back to a line start and `start > 0` — the caller widens and retries.
 */
function parseTail(buf: Buffer, start: number, path: string): Tail | undefined {
  const endsWithNewline = buf.length > 0 && buf[buf.length - 1] === NL;
  let lineEnd = endsWithNewline ? buf.length - 1 : buf.length; // exclusive, excludes "\n"
  let isFinal = true;
  let truncateTo: number | undefined;
  for (;;) {
    const prevNl = lineEnd === 0 ? -1 : buf.lastIndexOf(NL, lineEnd - 1);
    if (prevNl === -1 && start > 0) return undefined; // this line may begin before the window
    const lineStart = prevNl + 1;
    if (lineStart < lineEnd) {
      const seq = parseSeq(buf.subarray(lineStart, lineEnd), path, start + lineStart);
      if (seq !== undefined) {
        return { seq, truncateTo, unterminated: isFinal && !endsWithNewline };
      }
      if (!isFinal) throw new CorruptLogError(path, null, `${path}: corrupt event line before the tail (byte ${start + lineStart})`);
      truncateTo = start + lineStart; // torn tail: cut it, never append after it
      isFinal = false;
    }
    if (prevNl === -1) return { seq: 0, truncateTo, unterminated: false }; // reached file start
    lineEnd = prevNl;
  }
}

/**
 * undefined = not JSON (a torn write, which readLog would drop too). Valid JSON without an
 * integer seq is not torn — it is a line readLog would keep — so it throws rather than being
 * cut: truncation only ever removes bytes readLog already ignores.
 */
function parseSeq(line: Buffer, path: string, offset: number): number | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(line.toString("utf8"));
  } catch {
    return undefined;
  }
  const seq = typeof parsed === "object" && parsed !== null ? (parsed as { seq?: unknown }).seq : undefined;
  if (typeof seq === "number" && Number.isInteger(seq)) return seq;
  throw new Error(`${path}: event line at byte ${offset} has no integer seq`);
}
