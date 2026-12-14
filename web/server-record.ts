/**
 * Where the viewer server is (HOW-147): `$HOWDAH_HOME/server.json`, written when it starts
 * listening.
 *
 * A Mac app inherits no shell environment, so it cannot see `HOWDAH_PORT`, and nothing reads
 * config.json `viewerBase`. A viewer on a custom port therefore looked like "Howdah isn't
 * running" to anything that was not started from the operator's shell. So the server says
 * where it is: `base` is the address it actually BOUND (port 0 records the real port), never
 * the one it was asked for.
 *
 * THIS IS LIVENESS, NOT RUN STATE. It sits beside `heartbeat.json` and `viewer.json`
 * (engine/viewer-presence.ts) for the same reason they exist: no run log implies which port a
 * process is listening on, so this is not a sidecar of something the log already says, and it
 * is no event.
 *
 * It is overwritten on every start and NEVER removed on stop: a second server on the same home
 * may have written a newer record, and a delete would take that one. Staleness is the reader's
 * to judge, by the pid — a record whose pid is dead is ignored. This module only writes; the
 * reader is a later ticket, and its order is server.json, then config.json `viewerBase`, then
 * http://127.0.0.1:4711.
 */
import { join } from "node:path";
import { writeFileAtomic } from "../engine/atomic-write";

export interface ServerRecord {
  /** the address the server bound, e.g. `http://127.0.0.1:4711` */
  base: string;
  /** the server's process — a reader ignores the record once this pid is dead */
  pid: number;
  /** when it started listening (ISO 8601) */
  started_at: string;
}

export const serverRecordPath = (home: string): string => join(home, "server.json");

/** `host` is the interface the server bound; `port` is the BOUND port (`server.port`) */
export function writeServerRecord(home: string, host: string, port: number, clock: () => Date = () => new Date()): ServerRecord {
  const record: ServerRecord = { base: `http://${host}:${port}`, pid: process.pid, started_at: clock().toISOString() };
  writeFileAtomic(serverRecordPath(home), JSON.stringify(record));
  return record;
}
