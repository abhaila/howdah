/**
 * HOW-111: one QA VISIT, composed the way phase 3a's `qa.ts` would compose it (R14):
 *
 *   take the workspace's QA lock (qa-lock.ts; waits logged as chunks in this run's log)
 *     → start ONE preview of Howdah's own viewer (preview.ts; temp HOWDAH_HOME seeded with one run)
 *     → run the visit body against it
 *     → kill the preview in this visit's `finally`, then PROVE it is gone (the port refuses).
 *
 * The target app is Howdah's own viewer, `bun run web` from this repo (R15) — never an employer app.
 */
import { mkdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { EventLog } from "../../log/write";
import { startPreview, type PreviewHandle } from "../../engine/executors/preview";
import { withQaLock } from "../../engine/executors/qa-lock";
import { seedFixtureRun } from "./seed";

export const REPO = resolve(import.meta.dir, "../..");
export const QA_NODE = "qa.run";

export interface VisitRecord {
  bootMs: number | null;
  lockWaitMs: number;
  previewStartedAt: number | null;
  previewStoppedAt: number | null;
  portRefusedAfterStop: boolean | null;
  previewError?: string;
}

export function openRunLog(runDir: string): { log: EventLog; say: (s: string) => void } {
  mkdirSync(runDir, { recursive: true });
  const log = new EventLog(join(runDir, "run.jsonl"));
  let index = 0;
  const say = (content: string) => {
    log.append({ type: "chunk", node: QA_NODE, visit: 1, turn: 1, index: index++, kind: "text", content });
  };
  return { log, say };
}

export async function qaVisit<T>(opts: {
  home: string; workspace: string; runDir: string; say: (s: string) => void;
  body: (preview: PreviewHandle, shotsDir: string) => Promise<T>;
}): Promise<{ record: VisitRecord; result: T | null }> {
  const shotsDir = join(opts.runDir, "qa", `${QA_NODE}@1`);
  mkdirSync(shotsDir, { recursive: true });
  const record: VisitRecord = { bootMs: null, lockWaitMs: 0, previewStartedAt: null, previewStoppedAt: null, portRefusedAfterStop: null };
  let lastReported = -1;
  const result = await withQaLock(opts.home, opts.workspace, {
    onWait: ({ holder, waitedMs }) => {
      const s = Math.floor(waitedMs / 1000);
      if (s !== lastReported) { lastReported = s; opts.say(`waiting on the QA lock for workspace ${opts.workspace} (held by pid ${holder ?? "unknown"}) — ${s}s`); }
    },
    onAcquired: ({ waitedMs }) => { record.lockWaitMs = waitedMs; opts.say(`acquired the QA lock for workspace ${opts.workspace} after ${(waitedMs / 1000).toFixed(1)}s`); },
  }, async () => {
    const start = await startPreview({
      command: "bun run web", cwd: REPO, logFile: join(shotsDir, "preview.log"),
      prepareHome: async (home) => { await seedFixtureRun(home); },
    });
    if (!start.ok) { record.previewError = start.reason; opts.say(`preview failed: ${start.reason}`); return null; }
    const preview = start.preview;
    record.bootMs = preview.bootMs;
    record.previewStartedAt = Date.now() - preview.bootMs;
    opts.say(`preview up: ${preview.command} on ${preview.url} in ${preview.bootMs}ms`);
    try {
      return await opts.body(preview, shotsDir);
    } finally {
      await preview.stop();
      record.previewStoppedAt = Date.now();
      record.portRefusedAfterStop = await fetch(preview.url, { signal: AbortSignal.timeout(2000) }).then(() => false, () => true);
      opts.say(`preview stopped; port ${preview.port} ${record.portRefusedAfterStop ? "refuses connections" : "STILL ANSWERS"}`);
    }
  });
  return { record, result };
}
