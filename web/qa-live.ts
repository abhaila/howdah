/**
 * HOW-118 (Feature Canvas FC-10): the live QA frame, served. While a browser step runs,
 * qa-browser-mcp.ts keeps the screencast's latest frame at `runs/<id>/qa-live/frame.jpg`
 * (core/qa.ts QA_LIVE_FRAME). This is the dedicated route that serves it.
 *
 * The frame is LIVENESS, not run state (like heartbeat.json): nothing here reads the log, and
 * nothing is stored. A closed viewer loses nothing, because the per-step screenshots replay
 * afterwards from `qa.result`.
 *
 *   GET /api/runs/:id/qa-live?once=1   the current frame as one JPEG (404 when there is none)
 *   GET /api/runs/:id/qa-live          an MJPEG stream (multipart/x-mixed-replace) that an <img>
 *                                      plays natively, so the page needs no polling loop. A part
 *                                      is sent when the frame's mtime changes. The stream ends
 *                                      once the frame has been gone for QA_LIVE_GONE_MS (the step
 *                                      ended) or when the request is aborted.
 *
 * The file must resolve inside that run's own `qa-live/` folder, the same containment rule the
 * evidence route uses, so a crafted id or a symlink cannot read anything else.
 */
import { readFileSync, realpathSync, statSync } from "node:fs";
import { join, sep } from "node:path";
import { QA_LIVE_DIR, QA_LIVE_FRAME } from "../core/qa";

export const QA_LIVE_BOUNDARY = "howdah-frame";
export const QA_LIVE_POLL_MS = 200;
export const QA_LIVE_GONE_MS = 2000;

const err = (error: string, status: number) => Response.json({ error }, { status, headers: { "cache-control": "no-store" } });

/** the frame's real path when it exists inside the run's qa-live folder; a Response refusing otherwise */
export function liveFramePath(runsDir: string, runId: string): string | Response {
  if (!runId || runId === "." || runId === ".." || /[/\\\0]/.test(runId)) return err("not a run id", 400);
  const target = join(runsDir, runId, QA_LIVE_FRAME);
  let real: string;
  let root: string;
  try {
    real = realpathSync(target);
    root = realpathSync(join(runsDir, runId, QA_LIVE_DIR));
  } catch {
    return err("no live QA frame", 404);
  }
  if (!real.startsWith(root + sep)) return err("not a live QA frame", 400);
  return real;
}

const enc = new TextEncoder();

function part(bytes: Uint8Array): Uint8Array {
  const head = enc.encode(`--${QA_LIVE_BOUNDARY}\r\nContent-Type: image/jpeg\r\nContent-Length: ${bytes.length}\r\n\r\n`);
  const out = new Uint8Array(head.length + bytes.length + 2);
  out.set(head, 0);
  out.set(bytes, head.length);
  out.set(enc.encode("\r\n"), head.length + bytes.length);
  return out;
}

export function serveQaLive(req: Request, runsDir: string, runId: string, opts: { pollMs?: number; goneMs?: number } = {}): Response {
  const found = liveFramePath(runsDir, runId);
  if (found instanceof Response) return found;
  const url = new URL(req.url);
  if (url.searchParams.get("once")) {
    let bytes: Buffer;
    try { bytes = readFileSync(found); } catch { return err("no live QA frame", 404); }
    return new Response(new Uint8Array(bytes), { headers: { "content-type": "image/jpeg", "cache-control": "no-store" } });
  }

  const pollMs = opts.pollMs ?? QA_LIVE_POLL_MS;
  const goneMs = opts.goneMs ?? QA_LIVE_GONE_MS;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let done = false;
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      let lastMtime = -1;
      let goneSince: number | null = null;
      const finish = () => {
        if (done) return;
        done = true;
        if (timer) clearTimeout(timer);
        timer = null;
        try { controller.enqueue(enc.encode(`--${QA_LIVE_BOUNDARY}--\r\n`)); controller.close(); } catch {}
      };
      req.signal?.addEventListener("abort", finish, { once: true });
      const tick = () => {
        timer = null;
        if (done) return;
        try {
          const mtime = statSync(found).mtimeMs;
          goneSince = null;
          if (mtime !== lastMtime) {
            const bytes = readFileSync(found);
            lastMtime = mtime;
            controller.enqueue(part(bytes));
          }
        } catch {
          // the frame is replaced by rename: a moment without it is normal, a long one is the end
          goneSince ??= Date.now();
          if (Date.now() - goneSince >= goneMs) return finish();
        }
        timer = setTimeout(tick, pollMs);
      };
      tick();
    },
    cancel() {
      done = true;
      if (timer) clearTimeout(timer);
      timer = null;
    },
  });
  return new Response(stream, {
    headers: { "content-type": `multipart/x-mixed-replace; boundary=${QA_LIVE_BOUNDARY}`, "cache-control": "no-store" },
  });
}
