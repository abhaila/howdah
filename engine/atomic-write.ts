/**
 * Write a small file so a reader never sees half of it (HOW-94).
 *
 * Attention records, the heartbeat, viewer.json and server.json (HOW-147) are read by OTHER
 * processes — the watchdog, the viewer's server, the engine, a Mac app — at any moment. A plain `writeFileSync`
 * truncates and then fills, so a reader landing in between parsed a torn record and
 * `pending()` threw for the whole inbox. Writing a sibling temp file and `rename`-ing it into
 * place is atomic on one filesystem: a reader sees the old file or the new one, never a mix.
 *
 * The temp name ends in `.tmp`, never `.json`, so a directory scan that filters on `.json`
 * (AttentionCenter.pending) cannot pick one up mid-write.
 *
 * HOW-118: it also takes bytes — the live QA frame (qa-browser-mcp.ts) is a JPEG the viewer's
 * stream reads at any moment, and a torn frame is a broken image.
 */
import { renameSync, rmSync, writeFileSync } from "node:fs";

let seq = 0;

export function writeFileAtomic(path: string, data: string | Uint8Array): void {
  const tmp = `${path}.${process.pid}-${++seq}.tmp`;
  try {
    writeFileSync(tmp, data);
    renameSync(tmp, path);
  } catch (e) {
    rmSync(tmp, { force: true });
    throw e;
  }
}
