/**
 * HOW-114 (FC-1, R16): `bun cli/main.ts feature new` as a real subprocess — the exit code is
 * the contract for scripts.
 */
import { expect, test } from "bun:test";
import { mkdtempSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readLog } from "../log/write";
import type { FeatureEvent } from "../log/feature-events";

const MAIN = join(import.meta.dir, "main.ts");

async function cli(base: string, ...args: string[]) {
  const p = Bun.spawn(["bun", MAIN, ...args], { env: { ...process.env, HOWDAH_HOME: base, HOWDAH_STUB: "1", HOWDAH_PORT: "4799" }, stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
  return { code, stdout: stdout.trim(), stderr: stderr.trim() };
}

test("feature new: a feature over two workspaces; an unknown workspace exits 1 naming it", async () => {
  const base = mkdtempSync(join(tmpdir(), "howdah-cli-feature-"));
  writeFileSync(join(base, "config.json"), JSON.stringify({ repos: { api: { path: "/tmp/api" } }, folders: { web: { path: "/tmp/web" } } }));
  const ok = await cli(base, "feature", "new", "Billing", "--workspace", "api", "--workspace", "web", "--goal", "Bill customers monthly");
  expect(ok.code).toBe(0);
  const [id, url] = ok.stdout.split("\n");
  expect(id).toMatch(/^billing-[a-z0-9]{6}$/);
  expect(url).toBe(`http://localhost:4799/features/${id}`);
  const events = readLog<FeatureEvent>(join(base, "features", id!, "feature.jsonl"));
  expect(events).toEqual([expect.objectContaining({ type: "feature-created", name: "Billing", workspaces: ["api", "web"], goal: "Bill customers monthly" })]);

  const bad = await cli(base, "feature", "new", "Other", "--workspace", "nope", "--goal", "g");
  expect(bad.code).toBe(1);
  expect(bad.stderr).toContain('unknown workspace "nope"');
  const noGoal = await cli(base, "feature", "new", "Other", "--workspace", "api");
  expect(noGoal.code).toBe(1);
  expect(noGoal.stderr).toContain("goal");
  const noName = await cli(base, "feature", "new", "--workspace", "api", "--goal", "g");
  expect(noName.code).toBe(1);
  expect(noName.stderr).toContain("name");
  expect(readdirSync(join(base, "features"))).toEqual([id!]);
}, 30_000);

test("HOW-115 feature launch: an unknown or unapproved feature exits 1 with the reason", async () => {
  const base = mkdtempSync(join(tmpdir(), "howdah-cli-feature-"));
  writeFileSync(join(base, "config.json"), JSON.stringify({ repos: { api: { path: "/tmp/api" } }, folders: {} }));
  const made = await cli(base, "feature", "new", "Billing", "--workspace", "api", "--goal", "Bill monthly");
  const id = made.stdout.split("\n")[0]!;
  const unapproved = await cli(base, "feature", "launch", id);
  expect(unapproved.code).toBe(1);
  expect(unapproved.stderr).toContain("Approve the drawing first");
  const missing = await cli(base, "feature", "launch", "no-such-feature");
  expect(missing.code).toBe(1);
  expect(missing.stderr).toContain('no feature "no-such-feature"');
  const events = readLog<FeatureEvent>(join(base, "features", id, "feature.jsonl"));
  expect(events.filter((e) => e.type.startsWith("plan-"))).toEqual([]);
}, 30_000);
