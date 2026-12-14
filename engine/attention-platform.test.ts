// HOW-142: the OS ring per platform — the backend choice, the notify-send argv, what doctor and
// Settings are told, and what happens to a record when this machine has nothing to ring with.
// (engine/attention-linux.test.ts is the ticket's reproduction and stays as it was written.)
import { describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AttentionCenter, linuxNotifierArgv, makeOsNotifier, notifierBackend, notifierStatus, type Notification } from "./attention";
import { check } from "../watchdog/check";

const dir = () => mkdtempSync(join(tmpdir(), "howdah-attn-plat-"));
const on = (...bins: string[]) => (bin: string) => (bins.includes(bin) ? `/usr/bin/${bin}` : null);
const n: Notification = { title: "Howdah needs you — r · implement", body: "needs your reply", link: "http://localhost:4711/run/r#needs-input" };

describe("notifierBackend", () => {
  test("one backend per platform, decided by what is on PATH", () => {
    expect(notifierBackend("darwin", on("terminal-notifier"))).toEqual({ kind: "macos-clickable", path: "/usr/bin/terminal-notifier" });
    expect(notifierBackend("darwin", on("notify-send"))).toEqual({ kind: "macos-osascript" });
    expect(notifierBackend("linux", on("notify-send", "terminal-notifier"))).toEqual({ kind: "linux-notify-send", path: "/usr/bin/notify-send" });
    expect(notifierBackend("linux", on("terminal-notifier"))).toEqual({ kind: "none" });
    expect(notifierBackend("win32", on("notify-send"))).toEqual({ kind: "none" });
  });
});

describe("the Linux ring", () => {
  test("is an argv for notify-send: app name, title, then the reason with the link spelled out", () => {
    expect(linuxNotifierArgv(n)).toEqual(["notify-send", "--app-name=Howdah", "--", n.title, `needs your reply\n${n.link}`]);
  });

  test("the body's markup characters are escaped; the title is plain text", () => {
    const argv = linuxNotifierArgv({ ...n, title: "a <b> & c", body: "if x < 3 && y > 2" });
    expect(argv[3]).toBe("a <b> & c");
    expect(argv[4]).toBe(`if x &lt; 3 &amp;&amp; y &gt; 2\n${n.link}`);
  });

  test("makeOsNotifier on Linux spawns it; with no notify-send it answers unavailable and spawns nothing", async () => {
    const spawned: string[][] = [];
    const mk = (which: (b: string) => string | null) => makeOsNotifier({ home: dir(), platform: "linux", env: {}, which, spawn: (a) => void spawned.push(a) });
    expect(await mk(on("notify-send"))(n)).toBeUndefined();
    expect(spawned).toEqual([linuxNotifierArgv(n)]);
    spawned.length = 0;
    expect(await mk(on("osascript", "terminal-notifier"))(n)).toBe("unavailable");
    expect(spawned).toEqual([]);
  });

  test("notifications off still wins over a missing notifier", async () => {
    const notifier = makeOsNotifier({ home: dir(), platform: "linux", env: { HOWDAH_STUB: "1" }, which: () => null, spawn: () => { throw new Error("spawned"); } });
    expect(await notifier(n)).toBe("suppressed");
  });
});

describe("a ring nothing could make is not recorded as made", () => {
  test("unavailable: the record is on disk, unstamped, and still due on every tick", async () => {
    const home = dir();
    const spawned: string[][] = [];
    const center = new AttentionCenter(join(home, "attention"), [makeOsNotifier({ home, platform: "linux", env: {}, which: () => null, spawn: (a) => void spawned.push(a) })]);
    const r = await center.raise({ run: "r", node: "implement", visit: 1, reason: "needs your reply" });
    expect(r.notified_at).toBeUndefined();
    expect(center.pending()).toHaveLength(1);
    expect(center.pending()[0]!.notified_at).toBeUndefined();
    expect((await center.reRaise(30 * 60_000)).map((d) => d.id)).toEqual(["r:implement:1"]);
    expect(spawned).toEqual([]);
  });

  test("a watchdog tick with no notifier says it notified nothing, and rings once notify-send is installed", async () => {
    const home = dir();
    const attentionDir = join(home, "attention");
    const spawned: string[][] = [];
    await new AttentionCenter(attentionDir, [makeOsNotifier({ home, platform: "linux", env: {}, which: () => null, spawn: (a) => void spawned.push(a) })]).raise({ run: "howdah", node: "__harness__", visit: 1, reason: "harness process 1 is dead" });
    const tick = (which: (b: string) => string | null) =>
      check({ attentionDir, heartbeatPath: join(home, "heartbeat.json"), notifiers: [makeOsNotifier({ home, platform: "linux", env: {}, which, spawn: (a) => void spawned.push(a) })] });
    expect((await tick(() => null)).notified).toEqual([]);
    expect(spawned).toEqual([]);
    expect((await tick(on("notify-send"))).notified).toEqual(["howdah:__harness__:1"]);
    expect(spawned).toHaveLength(1);
    expect(spawned[0]![0]).toBe("notify-send");
    expect(new AttentionCenter(attentionDir, []).pending()[0]!.notified_at).toBeDefined();
  });

  test("one notifier that delivered is enough to stamp", async () => {
    const home = dir();
    const center = new AttentionCenter(join(home, "attention"), [async () => "unavailable", async () => {}]);
    expect((await center.raise({ run: "r", node: "n", visit: 1, reason: "x" })).notified_at).toBeDefined();
  });

  test("an escalation through a notifier that is unavailable is not stamped as posted", async () => {
    const home = dir();
    const center = new AttentionCenter(join(home, "attention"), []);
    await center.raise({ run: "r", node: "n", visit: 1, reason: "x" });
    expect(await center.escalate(0, async () => "unavailable")).toEqual([]);
    expect(center.pending()[0]!.escalated_at).toBeUndefined();
  });
});

describe("notifierStatus off macOS", () => {
  test("Linux with notify-send: available, nothing to fix", () => {
    const s = notifierStatus(on("notify-send"), "linux");
    expect(s).toMatchObject({ os: "linux", available: true, clickable: false, path: "/usr/bin/notify-send" });
    expect(s.detail).toContain("notify-send");
    expect(s.fix).toBeUndefined();
  });

  test("Linux without it: not available, says only the browser notification rings, and how to install it", () => {
    const s = notifierStatus(() => null, "linux");
    expect(s).toMatchObject({ os: "linux", available: false, path: null, fix: "sudo apt install libnotify-bin" });
    expect(s.detail).toContain("no system notification is sent");
    expect(s.detail).toContain("browser notification");
  });

  test("macOS always has a ring; another platform says it has none", () => {
    expect(notifierStatus(() => null, "darwin")).toMatchObject({ os: "macos", available: true });
    expect(notifierStatus(() => null, "win32")).toMatchObject({ os: "other", available: false });
  });
});
