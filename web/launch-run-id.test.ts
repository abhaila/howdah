/**
 * HOW-120: two runs of the same graph launched in the same millisecond must be two runs.
 * The id used to be `<graph>-<Date.now() base36>`, so two launches in one millisecond got the
 * same id and the second was refused (runner lock / the #71 already-started guard) or wrote
 * into the first run's directory. This drives the real launch route and the real CLI under
 * HOWDAH_STUB=1 (no tokens), with the clock frozen so both requests share one millisecond.
 */
import { afterAll, expect, setSystemTime, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHowdahServer } from "./server";
import { withApiToken } from "./test-token";

const fetch = withApiToken(globalThis.fetch);

const ROOT = join(import.meta.dir, "..");
const home = mkdtempSync(join(tmpdir(), "howdah-launch-id-"));
const runsDir = join(home, "runs");
mkdirSync(runsDir, { recursive: true });
writeFileSync(join(home, "config.json"), JSON.stringify({ repos: {}, folders: {} }));

const procs: Promise<number>[] = [];
const server = createHowdahServer({
  runsDir, attentionDir: join(home, "attention"), port: 0, repoRoot: ROOT,
  spawnRun: (argv) => {
    const p = Bun.spawn(["bun", join(ROOT, "cli", "main.ts"), ...argv], {
      cwd: ROOT, stdout: "ignore", stderr: "pipe",
      env: { ...process.env, HOWDAH_HOME: home, HOWDAH_STUB: "1" },
    });
    procs.push(p.exited);
  },
});
const url = (p: string) => `http://localhost:${server.port}${p}`;
afterAll(() => { setSystemTime(); server.stop(true); });

const launch = () =>
  fetch(url("/api/runs"), {
    method: "POST",
    headers: { origin: `http://localhost:${server.port}`, "content-type": "application/json" },
    body: JSON.stringify({ graph: "write-doc", inputs: { goal: "g", work: "w" } }),
  });

test("HOW-120: two launches of one graph in the same millisecond start two runs", async () => {
  setSystemTime(new Date("2026-12-13T12:00:00.000Z"));
  const [a, b] = await Promise.all([launch(), launch()]);
  setSystemTime();
  expect(a.status).toBe(202);
  expect(b.status).toBe(202);
  const idA = ((await a.json()) as { id: string }).id;
  const idB = ((await b.json()) as { id: string }).id;
  expect(idA).toStartWith("write-doc-");
  expect(idB).toStartWith("write-doc-");
  expect(idA).not.toBe(idB);

  const codes = await Promise.all(procs);
  expect(codes).toEqual([0, 0]);
  const dirs = readdirSync(runsDir).filter((d) => existsSync(join(runsDir, d, "run.jsonl")));
  expect(dirs.sort()).toEqual([idA, idB].sort());
  for (const id of [idA, idB]) {
    const started = readFileSync(join(runsDir, id, "run.jsonl"), "utf8")
      .split("\n").filter((l) => l.includes(`"type":"run-started"`));
    expect(started.length).toBe(1);
  }
}, 60_000);
