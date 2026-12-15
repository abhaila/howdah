// HOW-142: the reproduction. The OS ring is built for macOS whatever the platform: on Linux
// `makeOsNotifier` still hands `osascript` (or `terminal-notifier`) to the spawn, and neither
// exists there, so a parked run does not ring. The ticket's rule: Linux rings through
// `notify-send` when it is on PATH, and otherwise spawns nothing (the browser notification is
// what is left) — never a macOS binary.
//
// HOW-85: this file is run at the merge-base too, so it imports only what existed before the
// fix, and the options are a plain object so `platform` is not an excess-property error there.
import { describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { makeOsNotifier, type Notification } from "./attention";

const n: Notification = {
  title: "Howdah needs you — r · implement",
  body: "needs your reply",
  link: "http://localhost:4711/run/r#needs-input",
};

function linuxNotifier(onPath: string[]) {
  const spawned: string[][] = [];
  const opts = {
    home: mkdtempSync(join(tmpdir(), "howdah-attn-linux-")),
    platform: "linux",
    env: {},
    which: (bin: string) => (onPath.includes(bin) ? `/usr/bin/${bin}` : null),
    spawn: (argv: string[]) => void spawned.push(argv),
  };
  return { spawned, notifier: makeOsNotifier(opts) };
}

describe("HOW-142: a parked run rings on Linux", () => {
  test("with notify-send on PATH, the ring is notify-send carrying the title, the reason and the link", async () => {
    const { spawned, notifier } = linuxNotifier(["notify-send"]);
    await notifier(n);
    expect(spawned).toHaveLength(1);
    const argv = spawned[0] ?? [];
    expect(argv[0]).toBe("notify-send");
    expect(argv).toContain(n.title);
    const rest = argv.slice(1).join("\n");
    expect(rest).toContain(n.body);
    expect(rest).toContain(n.link);
  });

  test("with no notify-send, nothing is spawned and nothing throws — never a macOS binary", async () => {
    const { spawned, notifier } = linuxNotifier([]);
    await notifier(n);
    expect(spawned).toEqual([]);
  });
});
