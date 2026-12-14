/**
 * HOW-77: fake harness CLIs for the status verdict's tests — a temp dir put on a probe's PATH,
 * so no test ever asks this machine's real claude or codex.
 */
import { chmodSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/** write an executable shell script named `name` into `dir` */
export function fakeBin(dir: string, name: string, script: string): void {
  mkdirSync(dir, { recursive: true });
  const p = join(dir, name);
  writeFileSync(p, `#!/bin/sh\n${script}\n`);
  chmodSync(p, 0o755);
}

/** a claude that is logged in and a codex that is not — the ticket's machine */
export function fakeHarnessDir(opts: { codexHangs?: boolean; counter?: string } = {}): string {
  const dir = mkdtempSync(join(tmpdir(), "howdah-fakebin-"));
  const count = opts.counter ? `echo x >> "${opts.counter}"\n` : "";
  fakeBin(dir, "claude", `${count}case "$1" in --version) echo "2.1.300 (Claude Code)";; auth) echo '{"loggedIn": true}';; esac`);
  fakeBin(
    dir,
    "codex",
    opts.codexHangs
      ? `case "$1" in --version) echo "codex-cli 0.162.1";; login) /bin/sleep 30;; esac`
      : `case "$1" in --version) echo "codex-cli 0.162.1";; login) echo "Not logged in"; exit 1;; esac`,
  );
  return dir;
}

