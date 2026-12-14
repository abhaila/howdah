/**
 * The asset pack — HOW-141. Everything an installed `howdah` reads at run time (the built
 * viewer, `web/public`, `prompts/`, the map's queries, versioned sources and grammars) travels
 * inside the binary as ONE embedded file, and is unpacked once per build to a cache directory
 * (install/assets.ts says where).
 *
 * The format is small enough to own, so no tar dependency:
 *
 *   gzip( u32-BE manifest length | manifest JSON | file bytes, back to back )
 *   manifest = [{ path, offset, length }]   offsets are relative to the first file byte
 *
 * Paths are repo-relative with forward slashes. `unpackTo` refuses a path that could leave the
 * destination, and writes into a temp sibling that is renamed into place, so two processes
 * unpacking the same build at once (a runner, the server, a child run) cannot see half a tree:
 * the first rename wins and the loser removes its own copy.
 */
import { existsSync, mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { gunzipSync, gzipSync } from "node:zlib";

export interface PackEntry {
  path: string;
  bytes: Uint8Array;
}

interface ManifestRow {
  path: string;
  offset: number;
  length: number;
}

/** the marker a complete unpack ends with; a directory without it is not trusted */
export const COMPLETE_MARKER = ".complete";

function safePath(path: string): boolean {
  if (path === "" || path.startsWith("/") || path.includes("\\") || path.includes("\0")) return false;
  return path.split("/").every((seg) => seg !== "" && seg !== "." && seg !== "..");
}

export function writePack(entries: PackEntry[]): Uint8Array {
  const rows: ManifestRow[] = [];
  let offset = 0;
  for (const e of entries) {
    if (!safePath(e.path)) throw new Error(`asset pack: unsafe path "${e.path}"`);
    rows.push({ path: e.path, offset, length: e.bytes.byteLength });
    offset += e.bytes.byteLength;
  }
  const manifest = new TextEncoder().encode(JSON.stringify(rows));
  const out = new Uint8Array(4 + manifest.byteLength + offset);
  new DataView(out.buffer).setUint32(0, manifest.byteLength);
  out.set(manifest, 4);
  let at = 4 + manifest.byteLength;
  for (const e of entries) {
    out.set(e.bytes, at);
    at += e.bytes.byteLength;
  }
  return gzipSync(out);
}

export function readPack(packed: Uint8Array): PackEntry[] {
  const raw = new Uint8Array(gunzipSync(packed));
  if (raw.byteLength < 4) throw new Error("asset pack: truncated");
  const manifestLength = new DataView(raw.buffer, raw.byteOffset, raw.byteLength).getUint32(0);
  const start = 4 + manifestLength;
  if (start > raw.byteLength) throw new Error("asset pack: truncated manifest");
  const rows = JSON.parse(new TextDecoder().decode(raw.subarray(4, start))) as ManifestRow[];
  return rows.map((r) => {
    if (!safePath(r.path)) throw new Error(`asset pack: unsafe path "${r.path}"`);
    if (start + r.offset + r.length > raw.byteLength) throw new Error(`asset pack: "${r.path}" runs past the end`);
    return { path: r.path, bytes: raw.subarray(start + r.offset, start + r.offset + r.length) };
  });
}

/**
 * Unpack into `dest`, atomically. Returns false when `dest` was already complete (nothing
 * read, nothing written) and true when this call, or a concurrent one, put it there.
 */
export function unpackTo(dest: string, packed: () => Uint8Array): boolean {
  if (existsSync(join(dest, COMPLETE_MARKER))) return false;
  const temp = `${dest}.tmp-${process.pid}-${Math.random().toString(36).slice(2, 10)}`;
  try {
    mkdirSync(temp, { recursive: true });
    for (const e of readPack(packed())) {
      const file = join(temp, e.path);
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, e.bytes);
    }
    writeFileSync(join(temp, COMPLETE_MARKER), "");
    // a directory with no marker is a tree something damaged; it is replaced, never trusted
    if (existsSync(dest) && !existsSync(join(dest, COMPLETE_MARKER))) rmSync(dest, { recursive: true, force: true });
    try {
      renameSync(temp, dest);
    } catch (err) {
      // another process renamed first: its tree is the same build's, so ours is the spare
      if (!existsSync(join(dest, COMPLETE_MARKER))) throw err;
    }
    return true;
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
}
