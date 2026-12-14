/**
 * HOW-142: the two things the viewer opens on the operator's own machine — a terminal sitting
 * in a run's folder with a harness's login command ready (POST …/harness-login), and the run
 * folder in the file manager (POST …/open-run-folder). Both were written for macOS; this module
 * says what each is per platform, as PURE functions over `platform`, `env` and `which`, so one
 * test file covers macOS and Linux and nothing here opens anything. web/server.ts spawns the
 * argv through its seams (`openTerminal`, `openPath`), which tests replace with recorders.
 *
 * Linux has no one terminal, so the operator names theirs: `$TERMINAL` (words split on
 * whitespace, used only when its first word is on PATH), else Debian's `x-terminal-emulator`.
 * No list of terminals is guessed at. With neither, the answer is null and the route says so,
 * returning the command for the operator to run.
 */
type Which = (bin: string) => string | null;

export interface OpenEnv {
  platform: string;
  env: Record<string, string | undefined>;
  which: Which;
}

/**
 * The argv that opens a terminal in `dir` running `command`, or null when this machine has no
 * terminal we can name. `command` is built by the caller from the harness table's constants;
 * `dir` is the only untrusted part. On macOS it is escaped into the AppleScript literal (a
 * quote in a directory name would otherwise end it); on Linux it is a POSITIONAL argument of
 * `sh -c` and is never interpolated into the script. The Linux shell stays open after the
 * command (`exec $SHELL`), so a failed login is still readable.
 */
export function terminalArgv(o: OpenEnv & { dir: string; command: string }): string[] | null {
  if (o.platform === "darwin") {
    const script = `tell application "Terminal" to do script "cd ${o.dir.replace(/(["\\$`])/g, "\\$1")} && ${o.command}"`;
    return ["osascript", "-e", script, "-e", 'tell application "Terminal" to activate'];
  }
  if (o.platform !== "linux") return null;
  const named = (o.env.TERMINAL ?? "").trim().split(/\s+/).filter((w) => w !== "");
  const term =
    named[0] !== undefined && o.which(named[0]) ? named : o.which("x-terminal-emulator") ? ["x-terminal-emulator"] : null;
  if (!term) return null;
  return [...term, "-e", "sh", "-c", `cd "$1" && ${o.command}; exec "\${SHELL:-sh}"`, "sh", o.dir];
}

/** the binary that opens a folder in the platform's file manager */
export function folderOpener(platform: string): string {
  return platform === "darwin" ? "open" : platform === "win32" ? "explorer" : "xdg-open";
}

/** The argv that opens `path` in the file manager, or null when the opener is not on PATH. */
export function openFolderArgv(o: Pick<OpenEnv, "platform" | "which"> & { path: string }): string[] | null {
  const opener = folderOpener(o.platform);
  return o.which(opener) ? [opener, o.path] : null;
}
