/**
 * HOW-92 benchmark: what one log write costs, by kind. Not a test — `bun log/bench.ts [N]`.
 *
 * Prints ms per event for: a chunk through `append` (locked, before HOW-92 also fsynced), a chunk
 * through `stream` (queued, written in batches; includes the final flush), a control event
 * (`node-finished`, the full sync — F_FULLFSYNC on macOS) and an ordinary event (`node-started`,
 * fsync). Runs against whatever log/write.ts is checked out; a write.ts without `stream` (main
 * before HOW-92) skips that row.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EventLog } from "./write";
import type { RunEvent } from "./events";

const N = Number(process.argv[2] ?? "2000");
const root = mkdtempSync(join(tmpdir(), "howdah-bench-"));

const chunk = (i: number): RunEvent => ({
  type: "chunk", node: "build", visit: 1, turn: 1, index: i, kind: "text", content: `token delta number ${i} `,
});

function fresh(name: string): EventLog {
  const log = new EventLog(join(root, name, "run.jsonl"));
  log.append({ type: "run-started", graph: "g", inputs: {}, pinned_prompts: {} });
  return log;
}

function time(label: string, n: number, body: () => void): void {
  const t = performance.now();
  body();
  const ms = performance.now() - t;
  console.log(`${label.padEnd(36)} ${(ms / n).toFixed(4).padStart(9)} ms/event   (n=${n}, ${ms.toFixed(0)} ms total)`);
}

console.log(`platform ${process.platform}, bun ${Bun.version}, N=${N}`);

{
  const log = fresh("append");
  time("chunk via append", N, () => { for (let i = 0; i < N; i++) log.append(chunk(i)); });
}
{
  const log = fresh("stream") as EventLog & { stream?: (e: RunEvent) => void; flush?: () => void };
  if (typeof log.stream === "function") {
    time("chunk via stream (+ final flush)", N, () => {
      for (let i = 0; i < N; i++) log.stream!(chunk(i));
      log.flush!();
    });
  } else {
    console.log("chunk via stream                     (no stream() on this branch)");
  }
}
{
  const log = fresh("control");
  const n = Math.min(N, 200);
  time("control event (node-finished)", n, () => {
    for (let i = 0; i < n; i++) log.append({ type: "node-finished", node: "build", visit: i + 1, status: "succeeded", writes: {} });
  });
}
{
  const log = fresh("plain");
  const n = Math.min(N, 500);
  time("ordinary event (node-started)", n, () => {
    for (let i = 0; i < n; i++) log.append({ type: "node-started", node: "build", visit: i + 1 } as unknown as RunEvent);
  });
}

rmSync(root, { recursive: true, force: true });
