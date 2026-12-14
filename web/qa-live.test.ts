/**
 * HOW-118 (FC-10): the live QA frame's dedicated route — one JPEG with ?once=1, an MJPEG stream
 * otherwise that ends when the frame goes, and nothing outside the run's qa-live/ folder.
 */
import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EventLog } from "../log/write";
import { createHowdahServer } from "./server";
import { QA_LIVE_BOUNDARY, serveQaLive } from "./qa-live";

const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3, 0xff, 0xd9]);

function home() {
  const h = mkdtempSync(join(tmpdir(), "howdah-qalive-"));
  const runDir = join(h, "runs", "r1");
  new EventLog(join(runDir, "run.jsonl")).append({ type: "run-started", graph: "g", inputs: {}, pinned_prompts: {} });
  return { h, runsDir: join(h, "runs"), runDir, frame: join(runDir, "qa-live", "frame.jpg") };
}

async function readUntil(reader: ReadableStreamDefaultReader<Uint8Array>, want: (s: string) => boolean, ms = 5000): Promise<string> {
  let text = "";
  const until = Date.now() + ms;
  while (Date.now() < until) {
    const r = await Promise.race([reader.read(), Bun.sleep(until - Date.now()).then(() => ({ done: true, value: undefined }))]);
    if (r.value) text += Buffer.from(r.value).toString("latin1");
    if (want(text) || r.done) return text;
  }
  return text;
}

describe("GET /api/runs/:id/qa-live", () => {
  test("?once=1 serves the frame uncached; no frame is a 404; the evidence route still refuses it", async () => {
    const { h, runsDir, frame } = home();
    const server = createHowdahServer({ runsDir, attentionDir: join(h, "attention"), port: 0, graphs: {} });
    const get = (p: string) => fetch(`http://localhost:${server.port}${p}`);
    try {
      expect((await get("/api/runs/r1/qa-live?once=1")).status).toBe(404);
      mkdirSync(join(frame, ".."), { recursive: true });
      writeFileSync(frame, JPEG);
      const ok = await get("/api/runs/r1/qa-live?once=1");
      expect(ok.status).toBe(200);
      expect(ok.headers.get("content-type")).toBe("image/jpeg");
      expect(ok.headers.get("cache-control")).toBe("no-store");
      expect(Buffer.from(await ok.arrayBuffer())).toEqual(JPEG);
      const viaFile = await get("/api/runs/r1/file/qa-live/frame.jpg"); // not an evidence path: never the frame
      expect(viaFile.headers.get("content-type")).not.toBe("image/jpeg");
      expect(Buffer.from(await viaFile.arrayBuffer()).includes(JPEG)).toBe(false);
      expect((await get("/api/runs/r1/file/evidence/..%2Fqa-live%2Fframe.jpg")).status).toBe(400);
      expect((await get("/api/runs/..%2Fr1/qa-live?once=1")).status).toBe(400);
      // a URL parser normalises `%2E%2E` away before any route sees it; it never reaches a frame
      expect((await get("/api/runs/%2E%2E/qa-live?once=1")).headers.get("content-type")).not.toBe("image/jpeg");
    } finally {
      server.stop(true);
    }
  });

  test("a symlinked frame pointing out of qa-live/ is refused", () => {
    const { h, runsDir, frame } = home();
    mkdirSync(join(frame, ".."), { recursive: true });
    writeFileSync(join(h, "secret.jpg"), "secret");
    symlinkSync(join(h, "secret.jpg"), frame);
    expect(serveQaLive(new Request("http://x/?once=1"), runsDir, "r1").status).toBe(400);
  });

  test("the stream sends a part per new frame and ends once the frame is gone", async () => {
    const { runsDir, frame } = home();
    mkdirSync(join(frame, ".."), { recursive: true });
    writeFileSync(frame, JPEG);
    const res = serveQaLive(new Request("http://x/"), runsDir, "r1", { pollMs: 20, goneMs: 100 });
    expect(res.headers.get("content-type")).toBe(`multipart/x-mixed-replace; boundary=${QA_LIVE_BOUNDARY}`);
    const reader = res.body!.getReader();
    const first = await readUntil(reader, (s) => s.includes("\xff\xd9"));
    expect(first).toContain(`--${QA_LIVE_BOUNDARY}\r\nContent-Type: image/jpeg\r\nContent-Length: ${JPEG.length}\r\n\r\n`);
    expect(first).toContain(JPEG.toString("latin1"));
    await Bun.sleep(30);
    writeFileSync(frame, Buffer.concat([JPEG, Buffer.from("x")]));
    const second = await readUntil(reader, (s) => s.includes(`Content-Length: ${JPEG.length + 1}`));
    expect(second).toContain(`Content-Length: ${JPEG.length + 1}`);
    rmSync(frame);
    const end = await readUntil(reader, (s) => s.includes(`--${QA_LIVE_BOUNDARY}--`));
    expect(end).toContain(`--${QA_LIVE_BOUNDARY}--`);
    expect((await reader.read()).done).toBe(true);
  });

  test("an aborted request ends the stream", async () => {
    const { runsDir, frame } = home();
    mkdirSync(join(frame, ".."), { recursive: true });
    writeFileSync(frame, JPEG);
    const ac = new AbortController();
    const res = serveQaLive(new Request("http://x/", { signal: ac.signal }), runsDir, "r1", { pollMs: 20, goneMs: 10_000 });
    const reader = res.body!.getReader();
    await readUntil(reader, (s) => s.includes("\xff\xd9"));
    ac.abort();
    const end = await readUntil(reader, (s) => s.includes(`--${QA_LIVE_BOUNDARY}--`), 1000);
    expect(end).toContain(`--${QA_LIVE_BOUNDARY}--`);
  });
});
