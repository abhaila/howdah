#!/usr/bin/env bun
/**
 * HOW-111 spike S2, R14: two queued children, one workspace, one QA lock.
 *
 *   bun tools/qa-spike/queue.ts [--boots 5]
 *
 * Starts two CHILD PROCESSES at once — as two runners of one feature's children would be — each
 * with its own run dir under one temp HOWDAH_HOME, both on workspace "howdah". Each child runs one
 * QA visit (visit.ts): it takes the QA lock, owns ONE preview of Howdah's viewer, drives it through
 * the hand-written browser tool WITHOUT an agent (no tokens: navigate, screenshot), and kills the
 * preview in its `finally`. The parent then reads both run logs and checks:
 *   - the second child's log holds its lock waits, as chunks;
 *   - the two preview lifetimes do not overlap;
 *   - each port refused connections after its visit.
 * Then `--boots` more sequential visits measure the viewer's boot time.
 * Results go to tools/qa-spike/results/queue.json.
 */
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { findHeadlessBrowser } from "../../engine/executors/cdp";
import { QaBrowser } from "../../engine/executors/qa-browser-mcp";
import { readLog } from "../../log/write";
import { openRunLog, qaVisit, type VisitRecord } from "./visit";

const argv = process.argv.slice(2);
const arg = (f: string, d?: string) => { const i = argv.indexOf(f); return i >= 0 ? argv[i + 1] : d; };

async function child(home: string, name: string): Promise<void> {
  const runDir = join(home, "runs", name);
  const { say } = openRunLog(runDir);
  const { record } = await qaVisit({
    home, workspace: "howdah", runDir, say,
    body: async (preview, shotsDir) => {
      const b = new QaBrowser({ outDir: shotsDir, browser: findHeadlessBrowser() });
      try {
        await b.call("navigate", { url: `${preview.url}/` });
        await b.call("screenshot", { name: "runs-list" });
        await Bun.sleep(1500); // hold the lock long enough that the other child must wait
      } finally { await b.close(); }
    },
  });
  writeFileSync(join(runDir, "visit.json"), JSON.stringify({ pid: process.pid, ...record }, null, 2));
}

if (arg("--child")) {
  await child(arg("--home")!, arg("--child")!);
  process.exit(0);
}

const home = mkdtempSync(join(tmpdir(), "qa-spike-queue-"));
console.log(`home ${home}`);
const spawnChild = (name: string) => Bun.spawn(["bun", import.meta.path, "--child", name, "--home", home], { stdout: "inherit", stderr: "inherit" });
const a = spawnChild("child-a");
await Bun.sleep(50); // a head start, so the order is known; the lock decides the rest
const b = spawnChild("child-b");
const codes = await Promise.all([a.exited, b.exited]);

const visit = (name: string) => JSON.parse(readFileSync(join(home, "runs", name, "visit.json"), "utf8")) as VisitRecord & { pid: number };
const va = visit("child-a"), vb = visit("child-b");
const [first, second] = va.previewStartedAt! < vb.previewStartedAt! ? [va, vb] : [vb, va];
const secondName = second === va ? "child-a" : "child-b";
const lines = (name: string) => readLog(join(home, "runs", name, "run.jsonl")).filter((e) => e.type === "chunk").map((e) => (e as { content: string }).content);
const overlap = second.previewStartedAt! < first.previewStoppedAt!;
const waitLines = lines(secondName).filter((l) => l.startsWith("waiting on the QA lock") || l.startsWith("acquired"));

// boot time: sequential visits, each a fresh `bun run web` (it bundles the app at every start)
const boots: number[] = [va.bootMs!, vb.bootMs!];
for (let i = 0; i < Number(arg("--boots", "5")); i++) {
  const runDir = join(home, "runs", `boot-${i + 1}`);
  const { say } = openRunLog(runDir);
  const { record } = await qaVisit({ home, workspace: "howdah", runDir, say, body: async () => {} });
  boots.push(record.bootMs!);
}
const sorted = [...boots].sort((x, y) => x - y);
const result = {
  at: new Date().toISOString(),
  childExitCodes: codes,
  children: { "child-a": va, "child-b": vb },
  previewsOverlap: overlap,
  secondChildWaitedMs: second.lockWaitMs,
  secondChildLogLines: waitLines,
  portsRefusedAfterStop: [va.portRefusedAfterStop, vb.portRefusedAfterStop],
  screenshots: ["child-a", "child-b"].map((n) => readdirSync(join(home, "runs", n, "qa", "qa.run@1")).filter((f) => f.endsWith(".png"))),
  bootMs: { all: boots, min: sorted[0], median: sorted[Math.floor(sorted.length / 2)], max: sorted[sorted.length - 1] },
};
mkdirSync(join(import.meta.dir, "results"), { recursive: true });
writeFileSync(join(import.meta.dir, "results", "queue.json"), JSON.stringify(result, null, 2) + "\n");
console.log(JSON.stringify(result, null, 2));
const ok = codes.every((c) => c === 0) && !overlap && waitLines.length > 1 && result.portsRefusedAfterStop.every(Boolean);
console.log(ok ? "QUEUE: PASS" : "QUEUE: FAIL");
process.exit(ok ? 0 : 1);
