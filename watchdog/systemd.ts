/**
 * HOW-142: the watchdog's schedule on Linux — a systemd USER timer, installed by `howdah setup`.
 *
 * The watchdog (watchdog/check.ts, `howdah watchdog`) must run OUTSIDE the harness, every
 * minute, or `kill -9` with an ask pending never rings (shaping A7.2 / OV-10). On macOS that is
 * the launchd plist beside this file; Linux had nothing. A user timer needs no root, survives
 * the engine's death, and its service is started by the user manager, which already carries
 * DBUS_SESSION_BUS_ADDRESS — what `notify-send` needs to reach the desktop.
 *
 * Three parts, each testable without touching the machine:
 *   - `systemdUnits` is PURE: the two unit texts from the argv, the home and the PATH.
 *   - `installWatchdogTimer` writes them and enables the timer through injected `which`, `run`
 *     and `writeFile`. It never throws and never fails `setup`: off Linux, under HOWDAH_STUB
 *     (a test or a dry run must not install a timer on the machine running it), or with no
 *     usable `systemctl --user` (a container, WSL without systemd) it does nothing and says
 *     why in one sentence, naming cron as the way to run the same tick.
 *   - `watchdogStatus` is doctor's row: whether the timer is active.
 *
 * The service's ExecStart is `selfCommand(["watchdog"])` (install/assets.ts) — the binary
 * starting itself, or `bun cli/main.ts` from a checkout — so no unit names a checkout path by
 * hand, which is what the plist does.
 */
import { mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join } from "node:path";
import { writeFileAtomic } from "../engine/atomic-write";
import { selfCommand } from "../install/assets";

export const WATCHDOG_SERVICE = "howdah-watchdog.service";
export const WATCHDOG_TIMER = "howdah-watchdog.timer";
/** the fallback named whenever the timer cannot be installed */
export const CRON_FALLBACK = "run `howdah watchdog` every minute from cron instead";

/** one word of a unit file's command line or assignment: quoted, with systemd's own escapes */
function unitQuote(s: string): string {
  return `"${s.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/%/g, "%%")}"`;
}

/**
 * The two units. `exec[0]` must be absolute (systemd refuses a relative ExecStart). `$` is
 * doubled in ExecStart, where systemd would otherwise substitute a variable; Environment= does
 * not substitute, so it is left alone there.
 */
export function systemdUnits(o: { exec: string[]; home: string; path: string }): { service: string; timer: string } {
  const service = [
    "# Written by `howdah setup` (HOW-142). One watchdog tick; the timer beside it runs it every minute.",
    "[Unit]",
    "Description=Howdah watchdog: ring pending attention, notice a dead harness",
    "",
    "[Service]",
    "Type=oneshot",
    `Environment=${unitQuote(`HOWDAH_HOME=${o.home}`)}`,
    `Environment=${unitQuote(`PATH=${o.path}`)}`,
    `ExecStart=${o.exec.map((w) => unitQuote(w).replace(/\$/g, "$$$$")).join(" ")}`,
    "",
  ].join("\n");
  const timer = [
    "# Written by `howdah setup` (HOW-142). Remove with: systemctl --user disable --now howdah-watchdog.timer",
    "[Unit]",
    "Description=Run the Howdah watchdog every minute",
    "",
    "[Timer]",
    "OnBootSec=60",
    "OnUnitActiveSec=60",
    "AccuracySec=1s",
    "",
    "[Install]",
    "WantedBy=timers.target",
    "",
  ].join("\n");
  return { service, timer };
}

export interface RunResult { code: number; stderr: string }
type Run = (argv: string[]) => RunResult;
type Which = (bin: string) => string | null;

const realRun: Run = (argv) => {
  try {
    const r = Bun.spawnSync(argv, { stdout: "ignore", stderr: "pipe" });
    return { code: r.exitCode, stderr: new TextDecoder().decode(r.stderr).trim() };
  } catch (e) {
    return { code: 127, stderr: e instanceof Error ? e.message : String(e) };
  }
};

/** where a user's own units live */
export function systemdUserDir(env: Record<string, string | undefined> = process.env): string {
  return join(env.XDG_CONFIG_HOME?.trim() || join(env.HOME?.trim() || homedir(), ".config"), "systemd", "user");
}

export interface InstallResult {
  installed: boolean;
  /** one sentence for `setup` to print; "" where there is nothing to say (not Linux) */
  detail: string;
}

export function installWatchdogTimer(o: {
  /** the HOWDAH_HOME the watchdog ticks over */
  home: string;
  platform?: string;
  env?: Record<string, string | undefined>;
  which?: Which;
  run?: Run;
  writeFile?: (path: string, text: string) => void;
  /** default: `selfCommand(["watchdog"])` */
  exec?: string[];
}): InstallResult {
  const platform = o.platform ?? process.platform;
  const env = o.env ?? process.env;
  const which = o.which ?? ((b: string) => Bun.which(b));
  const run = o.run ?? realRun;
  if (platform !== "linux") return { installed: false, detail: "" };
  if (env.HOWDAH_STUB) return { installed: false, detail: "watchdog timer: not installed, because HOWDAH_STUB is set (a dry run changes nothing on this machine)" };
  const skipped = (why: string) => ({ installed: false, detail: `watchdog timer: not installed, because ${why} — ${CRON_FALLBACK}` });
  if (!which("systemctl")) return skipped("systemctl is not on PATH");
  // a container or WSL without systemd has the binary but no user manager to talk to
  const reachable = run(["systemctl", "--user", "show-environment"]);
  if (reachable.code !== 0) return skipped(`\`systemctl --user\` is not usable here${reachable.stderr ? ` (${lastLine(reachable.stderr)})` : ""}`);

  const exec = [...(o.exec ?? selfCommand(["watchdog"]))];
  const bin = exec[0] ?? "";
  if (!isAbsolute(bin)) {
    const resolved = which(bin);
    if (!resolved) return skipped(`${bin} is not on PATH`);
    exec[0] = resolved;
  }
  const dir = systemdUserDir(env);
  const units = systemdUnits({ exec, home: o.home, path: env.PATH ?? "/usr/local/bin:/usr/bin:/bin" });
  const write = o.writeFile ?? ((path: string, text: string) => { mkdirSync(dirname(path), { recursive: true }); writeFileAtomic(path, text); });
  try {
    write(join(dir, WATCHDOG_SERVICE), units.service);
    write(join(dir, WATCHDOG_TIMER), units.timer);
  } catch (e) {
    return skipped(`its units could not be written to ${dir} (${e instanceof Error ? e.message : String(e)})`);
  }
  for (const argv of [["systemctl", "--user", "daemon-reload"], ["systemctl", "--user", "enable", "--now", WATCHDOG_TIMER]]) {
    const r = run(argv);
    if (r.code !== 0) return skipped(`\`${argv.join(" ")}\` failed${r.stderr ? ` (${lastLine(r.stderr)})` : ""}`);
  }
  return { installed: true, detail: `watchdog timer: ${WATCHDOG_TIMER} runs \`howdah watchdog\` every minute (units in ${dir})` };
}

function lastLine(s: string): string {
  return s.trim().split("\n").pop() ?? "";
}

/**
 * doctor's row: `[name, pass, detail, optional]`, or null off Linux (macOS's launchd job is
 * installed by hand and has no row). Optional: a run still works without the watchdog; what is
 * lost is the ring after the harness dies.
 */
export function watchdogStatus(
  platform: string = process.platform,
  run: Run = realRun,
): [string, boolean, string, boolean] | null {
  if (platform !== "linux") return null;
  const active = run(["systemctl", "--user", "is-active", "--quiet", WATCHDOG_TIMER]).code === 0;
  return [
    "watchdog",
    active,
    active
      ? `${WATCHDOG_TIMER} is active — pending attention rings every minute, even after the harness dies`
      : `${WATCHDOG_TIMER} is not installed — run \`howdah setup\`, or ${CRON_FALLBACK}`,
    true,
  ];
}
