/**
 * Durable append-only run log (shaping A5.2 / D10).
 *
 * One JSONL file per run. Every append hits disk synchronously before returning — the
 * durability contract is "if append() returned, a crash cannot lose it". No buffering,
 * no batch flush: chunk events during streaming are exactly the writes a crash must
 * preserve, so they are exactly the writes that cannot sit in memory.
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
 *   3. stamps seq = tail + 1, appends, fsyncs, releases.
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
import type { RunEvent, Stamped } from "./events";
import { acquireLock, held, releaseLock } from "./lockfile";

export interface EventLogOptions {
  /** How long a writer waits on a live lock holder before throwing. Default 5s. */
  lockTimeoutMs?: number;
  /** Age after which a lock with no readable PID (holder died mid-create) is broken. Default 2s. */
  staleLockMs?: number;
}

const DEFAULT_LOCK_TIMEOUT_MS = 5_000;
const DEFAULT_STALE_LOCK_MS = 2_000;
/** First tail window; doubles until it holds a complete line. Most events are well under this. */
const TAIL_WINDOW = 16 * 1024;
const NL = 0x0a;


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

  constructor(
    readonly path: string,
    private readonly clock: () => Date = () => new Date(),
    opts: EventLogOptions = {},
  ) {
    mkdirSync(dirname(path), { recursive: true });
    this.lockPath = `${resolve(path)}.lock`;
    this.lockTimeoutMs = opts.lockTimeoutMs ?? DEFAULT_LOCK_TIMEOUT_MS;
    this.staleLockMs = opts.staleLockMs ?? DEFAULT_STALE_LOCK_MS;
    // Resume-safe by construction: there is no in-memory seq to seed — every write reads the
    // tail from the file under the lock, so an instance never goes stale behind other writers.
  }

  /** Append one event durably. Returns the stamped event as written. */
  append(event: E): (E & Stamped) {
    return this.withLock(() => this.appendLocked(event));
  }

  /**
   * HOW-89: several events as ONE transition — stamped consecutively, one lock, one write, one
   * fsync, so no crash can leave the first without the rest. Returns the stamped events.
   */
  appendAll(events: E[]): (E & Stamped)[] {
    return events.length === 0 ? [] : this.withLock(() => this.appendLockedAll(events));
  }

  /**
   * Atomic check-then-append: `build` sees every event currently in the log, under the same
   * lock every other writer takes. Returns the stamped event, or null if `build` declined.
   * `build` must not write to this log itself (that throws — it would deadlock otherwise).
   */
  appendIf(build: (events: (E & Stamped)[]) => E | null): (E & Stamped) | null {
    return this.withLock(() => {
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
      const next = build(readLog<E>(this.path));
      return next.length === 0 ? [] : this.appendLockedAll(next);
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

  /** The one write path. Caller holds the lock. */
  private appendLocked(event: E): (E & Stamped) {
    return this.appendLockedAll([event])[0]!;
  }

  private appendLockedAll(events: E[]): (E & Stamped)[] {
    const fd = openSync(this.path, "a+");
    try {
      const tail = scanTail(fd, this.path);
      if (tail.truncateTo !== undefined) ftruncateSync(fd, tail.truncateTo);
      const ts = this.clock().toISOString();
      const stamped = events.map((e, i): (E & Stamped) => ({ ...e, seq: tail.seq + 1 + i, ts }));
      appendFileSync(fd, (tail.unterminated ? "\n" : "") + stamped.map((e) => JSON.stringify(e) + "\n").join(""));
      fsyncSync(fd);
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
