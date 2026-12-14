// HOW-142: the watchdog's systemd user timer — the unit texts, the install with every command
// recorded instead of run, each reason it declines, and doctor's row. Nothing here calls the
// real systemctl or writes outside a temp dir.
import { describe, expect, test } from "bun:test";
import { CRON_FALLBACK, installWatchdogTimer, systemdUnits, systemdUserDir, watchdogStatus, type RunResult } from "./systemd";

const ok: RunResult = { code: 0, stderr: "" };

function recorder(answers: (argv: string[]) => RunResult = () => ok) {
  const ran: string[][] = [];
  const written: Record<string, string> = {};
  return {
    ran,
    written,
    run: (argv: string[]) => { ran.push(argv); return answers(argv); },
    writeFile: (path: string, text: string) => void (written[path] = text),
  };
}
const which = (bin: string) => `/usr/bin/${bin}`;
const env = { HOME: "/home/op", PATH: "/usr/local/bin:/usr/bin" };

describe("systemdUnits", () => {
  test("a oneshot service that runs the watchdog over this home, and a timer every minute", () => {
    const { service, timer } = systemdUnits({ exec: ["/usr/local/bin/howdah", "watchdog"], home: "/home/op/.howdah", path: "/usr/bin:/bin" });
    expect(service).toContain("Type=oneshot\n");
    expect(service).toContain('ExecStart="/usr/local/bin/howdah" "watchdog"\n');
    expect(service).toContain('Environment="HOWDAH_HOME=/home/op/.howdah"\n');
    expect(service).toContain('Environment="PATH=/usr/bin:/bin"\n');
    expect(timer).toContain("OnBootSec=60\n");
    expect(timer).toContain("OnUnitActiveSec=60\n");
    expect(timer).toContain("AccuracySec=1s\n");
    expect(timer).toContain("[Install]\nWantedBy=timers.target\n");
  });

  test("a path with a space, a quote, a percent or a dollar is one quoted word systemd reads back as written", () => {
    const { service } = systemdUnits({ exec: ["/opt/my bun/bun", '/src/a"b/100%/$x/main.ts', "watchdog"], home: "/h o/%h", path: "/p" });
    expect(service).toContain('ExecStart="/opt/my bun/bun" "/src/a\\"b/100%%/$$x/main.ts" "watchdog"\n');
    expect(service).toContain('Environment="HOWDAH_HOME=/h o/%%h"\n');
  });
});

describe("installWatchdogTimer", () => {
  test("on Linux it writes both units under the user's systemd dir, reloads, and enables the timer", () => {
    const r = recorder();
    const out = installWatchdogTimer({ home: "/home/op/.howdah", platform: "linux", env, which, run: r.run, writeFile: r.writeFile, exec: ["/usr/local/bin/howdah", "watchdog"] });
    expect(out.installed).toBe(true);
    expect(out.detail).toContain("howdah-watchdog.timer");
    expect(Object.keys(r.written).sort()).toEqual([
      "/home/op/.config/systemd/user/howdah-watchdog.service",
      "/home/op/.config/systemd/user/howdah-watchdog.timer",
    ]);
    expect(r.written["/home/op/.config/systemd/user/howdah-watchdog.service"]).toContain('Environment="PATH=/usr/local/bin:/usr/bin"');
    expect(r.ran).toEqual([
      ["systemctl", "--user", "show-environment"],
      ["systemctl", "--user", "daemon-reload"],
      ["systemctl", "--user", "enable", "--now", "howdah-watchdog.timer"],
    ]);
  });

  test("XDG_CONFIG_HOME moves the units; a bare command is resolved to an absolute path", () => {
    expect(systemdUserDir({ XDG_CONFIG_HOME: "/x/cfg", HOME: "/home/op" })).toBe("/x/cfg/systemd/user");
    const r = recorder();
    installWatchdogTimer({ home: "/h", platform: "linux", env: { ...env, XDG_CONFIG_HOME: "/x/cfg" }, which, run: r.run, writeFile: r.writeFile, exec: ["bun", "/src/cli/main.ts", "watchdog"] });
    expect(r.written["/x/cfg/systemd/user/howdah-watchdog.service"]).toContain('ExecStart="/usr/bin/bun" "/src/cli/main.ts" "watchdog"');
  });

  test("off Linux it does nothing and has nothing to say", () => {
    const r = recorder();
    expect(installWatchdogTimer({ home: "/h", platform: "darwin", env, which, run: r.run, writeFile: r.writeFile })).toEqual({ installed: false, detail: "" });
    expect(r.ran).toEqual([]);
    expect(r.written).toEqual({});
  });

  test("under HOWDAH_STUB it touches nothing and says why", () => {
    const r = recorder();
    const out = installWatchdogTimer({ home: "/h", platform: "linux", env: { ...env, HOWDAH_STUB: "1" }, which, run: r.run, writeFile: r.writeFile });
    expect(out.installed).toBe(false);
    expect(out.detail).toContain("HOWDAH_STUB");
    expect(r.ran).toEqual([]);
    expect(r.written).toEqual({});
  });

  test("no systemctl, or no user manager: nothing written, one sentence naming cron", () => {
    const none = recorder();
    const a = installWatchdogTimer({ home: "/h", platform: "linux", env, which: () => null, run: none.run, writeFile: none.writeFile });
    expect(a).toMatchObject({ installed: false });
    expect(a.detail).toContain("systemctl is not on PATH");
    expect(a.detail).toContain(CRON_FALLBACK);
    expect(none.ran).toEqual([]);

    const container = recorder(() => ({ code: 1, stderr: "Failed to connect to bus: No medium found" }));
    const b = installWatchdogTimer({ home: "/h", platform: "linux", env, which, run: container.run, writeFile: container.writeFile, exec: ["/b", "watchdog"] });
    expect(b.installed).toBe(false);
    expect(b.detail).toContain("Failed to connect to bus");
    expect(b.detail).toContain(CRON_FALLBACK);
    expect(container.written).toEqual({});
  });

  test("a failed enable or an unwritable directory is reported, never thrown", () => {
    const r = recorder((argv) => (argv.includes("enable") ? { code: 1, stderr: "nope" } : ok));
    const a = installWatchdogTimer({ home: "/h", platform: "linux", env, which, run: r.run, writeFile: r.writeFile, exec: ["/b", "watchdog"] });
    expect(a.installed).toBe(false);
    expect(a.detail).toContain("enable --now howdah-watchdog.timer");
    const b = installWatchdogTimer({ home: "/h", platform: "linux", env, which, run: () => ok, writeFile: () => { throw new Error("EACCES"); }, exec: ["/b", "watchdog"] });
    expect(b.installed).toBe(false);
    expect(b.detail).toContain("EACCES");
  });
});

describe("watchdogStatus (doctor's row)", () => {
  test("Linux: active passes; anything else is an optional row naming `howdah setup`", () => {
    const asked: string[][] = [];
    const active = watchdogStatus("linux", (argv) => { asked.push(argv); return ok; });
    expect(asked).toEqual([["systemctl", "--user", "is-active", "--quiet", "howdah-watchdog.timer"]]);
    expect(active).toMatchObject(["watchdog", true, expect.stringContaining("is active"), true]);
    const missing = watchdogStatus("linux", () => ({ code: 3, stderr: "" }))!;
    expect(missing[1]).toBe(false);
    expect(missing[3]).toBe(true);
    expect(missing[2]).toContain("`howdah setup`");
  });

  test("no row off Linux", () => {
    expect(watchdogStatus("darwin", () => { throw new Error("asked"); })).toBeNull();
  });
});
