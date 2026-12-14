// HOW-142: a parked run rings — end to end, through the real CLI, on whichever platform runs
// this. `howdah watchdog` is started as its own process over a temp home whose heartbeat names
// a dead pid, with NO stub and NO notify switch, so the real `osNotifier` picks the platform's
// backend and spawns it. What it finds on PATH is a recording script under the deliverer's name
// (`notify-send` on Linux, `terminal-notifier` on macOS), so the ring is proven without posting
// anything on the machine running the suite. The Linux leg is the ticket's "a parked run rings
// on Linux"; CI's ubuntu job is what runs it.
import { expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { selfCommand } from "../install/assets";

const DELIVERER = process.platform === "linux" ? "notify-send" : process.platform === "darwin" ? "terminal-notifier" : null;

test.skipIf(DELIVERER === null)("a dead harness rings through the platform's notifier, and the record is stamped", async () => {
  const home = mkdtempSync(join(tmpdir(), "howdah-ring-"));
  const bin = join(home, "bin");
  const out = join(home, "rang.txt");
  mkdirSync(bin);
  mkdirSync(join(home, "attention"));
  // one argument per line, the program's own name first
  const script = `#!/bin/sh\n{ basename "$0"; printf '%s\\n' "$@"; } > "${out}"\n`;
  for (const name of ["notify-send", "terminal-notifier"]) {
    writeFileSync(join(bin, name), script);
    chmodSync(join(bin, name), 0o755);
  }
  // a pid that is provably dead, and a heartbeat far older than the stale threshold
  const corpse = Bun.spawn(["true"]);
  await corpse.exited;
  writeFileSync(join(home, "heartbeat.json"), JSON.stringify({ pid: corpse.pid, at: new Date(Date.now() - 3_600_000).toISOString() }));

  const env: Record<string, string | undefined> = { ...process.env, HOWDAH_HOME: home, PATH: `${bin}:${process.env.PATH ?? ""}` };
  delete env.HOWDAH_STUB;
  delete env.HOWDAH_NOTIFY;
  delete env.HOWDAH_PORT;
  // the same argv the systemd timer runs (watchdog/systemd.ts)
  const p = Bun.spawn(selfCommand(["watchdog"]), { env, stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
  expect({ code, stderr }).toEqual({ code: 0, stderr: "" });
  const result = JSON.parse(stdout.trim().split("\n").pop() ?? "{}") as { harnessDead: boolean; notified: string[] };
  expect(result.harnessDead).toBe(true);

  const rang = readFileSync(out, "utf8");
  expect(rang.split("\n")[0]).toBe(DELIVERER!);
  expect(rang).toContain("Howdah needs you — howdah · __harness__");
  expect(rang).toContain(`harness process ${corpse.pid} is dead`);
  expect(rang).toContain("http://localhost:4711/attention");

  const record = JSON.parse(readFileSync(join(home, "attention", "howdah___harness___1.json"), "utf8")) as { notified_at?: string; notified_via?: string };
  expect(record.notified_at).toBeDefined();
  expect(record.notified_via).toBeUndefined();
}, 30_000);
