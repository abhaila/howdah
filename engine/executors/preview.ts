/**
 * The harness-owned preview (HOW-111, Feature Canvas R14 and FC-8), factored out of
 * `evidence:screenshot` (HOW-52) so that evidence and the future QA node (`qa.ts`, D2) start,
 * wait on and kill a preview the same way.
 *
 *   - the command runs under `bash -c` in its OWN process group, on a FREE port (`{port}` in the
 *     command, plus `PORT` and `HOWDAH_PORT`), with a TEMP `HOWDAH_HOME` and `HOWDAH_STUB=1`, so it
 *     never reads or touches the operator's real runs and never spends tokens;
 *   - it is ready at the first HTTP answer below 500 on the ready path, polled until
 *     `readyTimeoutMs` (default 60s) or until the command exits;
 *   - stdout and stderr are appended to `logFile`;
 *   - `stop()` is the teardown evidence always had: SIGTERM to the group, 2s, SIGKILL to the
 *     group (twice, for children that ignored TERM after bash exited), then the temp home is
 *     removed. It is idempotent, so a caller's `finally` can always call it.
 *
 * R14: the OWNER of a preview is the visit that started it — the caller starts it inside its
 * `try` and calls `stop()` in that visit's `finally`. Nothing here outlives the visit.
 * `bootMs` (spawn → first ready answer) is measured so a per-workspace ready timeout can be
 * chosen from evidence rather than guessed.
 */
import { appendFileSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { freePort } from "./cdp";
import { signalGroup } from "./shell";

export interface PreviewOpts {
  /** the shell command; `{port}` is replaced with the chosen port */
  command: string;
  cwd: string;
  /** polled until it answers below 500 (default "/") */
  readyPath?: string;
  /** default 60s */
  readyTimeoutMs?: number;
  /** stdout + stderr are appended here (the file is truncated first) */
  logFile: string;
  /** runs against the fresh temp HOWDAH_HOME before the command is spawned (e.g. to seed a run) */
  prepareHome?: (home: string) => void | Promise<void>;
  /** extra environment for the command */
  env?: Record<string, string>;
  /** called once the port is chosen, just before the command is spawned */
  onSpawn?: (info: { port: number; command: string }) => void;
}

export interface PreviewHandle {
  port: number;
  /** http://127.0.0.1:<port> */
  url: string;
  /** the command after `{port}` substitution */
  command: string;
  home: string;
  /** spawn → first ready answer, in ms */
  bootMs: number;
  stop(): Promise<void>;
}

export type PreviewStart =
  | { ok: true; preview: PreviewHandle }
  | { ok: false; command: string; port: number; readyUrl: string; exited: number | null | undefined; waitedMs: number; reason: string };

export async function startPreview(opts: PreviewOpts): Promise<PreviewStart> {
  const port = freePort();
  const home = mkdtempSync(join(tmpdir(), "howdah-preview-home-"));
  const command = opts.command.replaceAll("{port}", String(port));
  writeFileSync(opts.logFile, "");
  try {
    await opts.prepareHome?.(home);
  } catch (err) {
    try { rmSync(home, { recursive: true, force: true }); } catch {}
    throw err;
  }

  opts.onSpawn?.({ port, command });
  const spawnedAt = Date.now();
  const proc = Bun.spawn(["bash", "-c", command], {
    cwd: opts.cwd,
    env: { ...process.env, ...opts.env, PORT: String(port), HOWDAH_PORT: String(port), HOWDAH_HOME: home, HOWDAH_STUB: "1" },
    stdout: "pipe", stderr: "pipe", detached: true,
  });
  const drain = async (stream: ReadableStream<Uint8Array>) => {
    const dec = new TextDecoder();
    for await (const b of stream) appendFileSync(opts.logFile, dec.decode(b, { stream: true }));
  };
  void drain(proc.stdout).catch(() => {});
  void drain(proc.stderr).catch(() => {});
  let exited: number | null | undefined;
  void proc.exited.then((c) => { exited = c; }, () => { exited = null; });

  let stopped: Promise<void> | null = null;
  const stop = () =>
    (stopped ??= (async () => {
      // the whole group: a dev server forks watchers and workers that would outlive bash
      signalGroup(proc.pid, "SIGTERM");
      const gone = await Promise.race([proc.exited.then(() => true), Bun.sleep(2000).then(() => false)]);
      if (!gone) signalGroup(proc.pid, "SIGKILL");
      signalGroup(proc.pid, "SIGKILL"); // children that ignored TERM after bash itself exited
      try { rmSync(home, { recursive: true, force: true }); } catch {}
    })());

  const readyUrl = `http://127.0.0.1:${port}${opts.readyPath ?? "/"}`;
  const readyBy = spawnedAt + (opts.readyTimeoutMs ?? 60_000);
  let ready = false;
  try {
    while (!ready && Date.now() < readyBy && exited === undefined) {
      try {
        const r = await fetch(readyUrl, { signal: AbortSignal.timeout(2000) });
        await r.body?.cancel();
        ready = r.status < 500;
      } catch { /* not listening yet */ }
      if (!ready) await Bun.sleep(200);
    }
  } catch (err) {
    await stop();
    throw err;
  }
  const waitedMs = Date.now() - spawnedAt;
  if (!ready) {
    // read why BEFORE the kill — stop() makes every preview "exit"
    const exitedBeforeStop = exited;
    const reason = exitedBeforeStop !== undefined
      ? `the preview command exited (${exitedBeforeStop === null ? "on a signal" : `code ${exitedBeforeStop}`}) before it served ${readyUrl}`
      : `the preview did not answer ${readyUrl} within ${Math.round((readyBy - spawnedAt) / 1000)}s`;
    await stop();
    return { ok: false, command, port, readyUrl, exited: exitedBeforeStop, waitedMs, reason };
  }
  return { ok: true, preview: { port, url: `http://127.0.0.1:${port}`, command, home, bootMs: waitedMs, stop } };
}
