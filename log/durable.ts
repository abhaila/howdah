/**
 * HOW-92: the two syncs fsync(2) does not give on macOS.
 *
 * On APFS fsync only hands the data to the drive, whose cache can still lose it on power loss.
 * `fcntl(fd, F_FULLFSYNC)` asks the drive to flush that cache too. It costs milliseconds where
 * fsync costs tens of microseconds (measured on this machine: ~4.4 ms vs ~0.026 ms), so the log
 * spends it only on control events (log/write.ts `syncLevelOf`).
 *
 * Node has no binding for it, so it goes through `bun:ffi` to libc's `fcntl`. That is the only
 * FFI in the codebase and it is loaded lazily and only on darwin. A filesystem that refuses
 * F_FULLFSYNC (fcntl returns -1, e.g. some network or FUSE mounts) falls back to fsync, which
 * is no weaker than what the log did before this ticket.
 *
 * `syncDir` makes a newly created file's directory entry durable: without it a power loss can
 * keep the file's bytes and lose its name.
 */
import { dlopen, FFIType } from "bun:ffi";
import { closeSync, fsyncSync, openSync } from "node:fs";

/** <sys/fcntl.h> on darwin */
const F_FULLFSYNC = 51;

type Fcntl = (fd: number, cmd: number, arg: number) => number;
let fcntl: Fcntl | null | undefined;

function loadFcntl(): Fcntl | null {
  if (fcntl !== undefined) return fcntl;
  fcntl = null;
  if (process.platform !== "darwin") return fcntl;
  try {
    const lib = dlopen("libc.dylib", {
      // variadic in C; F_FULLFSYNC ignores its third argument, so declaring it fixed is safe
      fcntl: { args: [FFIType.i32, FFIType.i32, FFIType.i32], returns: FFIType.i32 },
    });
    fcntl = lib.symbols.fcntl as Fcntl;
  } catch {
    fcntl = null; // no libc to open: fsync is the best we have
  }
  return fcntl;
}

/**
 * Flush `fd` through to stable storage. Returns which call did it, so a test can prove the full
 * sync really ran rather than its fallback.
 */
export function fullSync(fd: number): "fullfsync" | "fsync" {
  const f = loadFcntl();
  if (f !== null && f(fd, F_FULLFSYNC, 0) !== -1) return "fullfsync";
  fsyncSync(fd);
  return "fsync";
}

/** Sync a directory, so the entries created in it survive power loss. `full: false` is fsync. */
export function syncDir(dir: string, full = true): void {
  const fd = openSync(dir, "r");
  try {
    if (full) fullSync(fd);
    else fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}
