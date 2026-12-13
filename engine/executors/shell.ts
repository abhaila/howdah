/**
 * `bash -c` with streaming and a timeout — the ONE copy shared by the general command executor
 * (T18, engine/executors/worktree.ts) and `verify:run` (HOW-12, engine/executors/verify.ts),
 * so the two cannot drift on how a script is spawned, streamed or killed.
 *
 * The script runs in its own process group (`detached`) and a timeout signals the GROUP: a
 * test runner forks workers, and killing only `bash` left those holding stdout open, so the
 * read loop — and the node — waited for them however long they took. SIGTERM first, then
 * SIGKILL after a short grace, so a runner that cleans up on TERM gets to.
 *
 * stderr is drained concurrently with stdout: reading it only after stdout closed let a
 * chatty stderr fill its pipe and block the child forever.
 */

export interface ShellResult {
  stdout: string;
  stderr: string;
  /** null when the process ended on a signal */
  exitCode: number | null;
  timedOut: boolean;
  durationMs: number;
}

export interface ShellOpts {
  cwd?: string;
  timeoutMs: number;
  /** each decoded stdout piece, as it arrives (the executors log these as chunks) */
  onStdout?: (text: string) => void;
  /** grace between SIGTERM and SIGKILL on timeout (default 2000ms) */
  killGraceMs?: number;
  /** injectable clock */
  now?: () => number;
}

/** signal a whole process group (a `detached` spawn leads its own) — also used by HOW-52's preview */
export function signalGroup(pid: number, signal: NodeJS.Signals): void {
  try {
    process.kill(-pid, signal);
  } catch {
    // the group is already gone
  }
}

/**
 * HOW-38: end a whole process group — SIGTERM, then SIGKILL after the grace — so a harness
 * killed for being stuck or past its ceiling leaves no grandchild (a test runner's workers, a
 * tool's shell) holding on. The group exists because the harness was spawned `detached`.
 */
export function killGroup(pid: number, graceMs = 2000): void {
  signalGroup(pid, "SIGTERM");
  setTimeout(() => signalGroup(pid, "SIGKILL"), graceMs).unref?.();
}

/** is any process of this group still alive? (a `detached` spawn's pid is its group id) */
export function groupAlive(pid: number): boolean {
  try {
    process.kill(-pid, 0);
    return true;
  } catch (e) {
    // EPERM means a member exists that we may not signal — still alive, as far as we can tell
    return (e as NodeJS.ErrnoException)?.code === "EPERM";
  }
}

/**
 * HOW-98: the ONE way an attempt's harness process is ended, on every path — not only the
 * stuck and timed-out ones. An agent starts dev servers, watchers and MCP servers; SIGTERM to
 * the CLI alone left all of them running after the run, and a CLI that ignored SIGTERM left
 * the runner on an unbounded `await proc.exited`. So: SIGTERM to the whole group, wait for it
 * to empty, SIGKILL whatever is left once the grace runs out, and only then await the leader —
 * which is now bounded, because SIGKILL cannot be ignored.
 */
export async function endGroup(pid: number, exited: Promise<unknown>, graceMs = 2000, pollMs = 50): Promise<void> {
  signalGroup(pid, "SIGTERM");
  const deadline = Date.now() + graceMs;
  let leaderGone = false;
  void exited.then(() => { leaderGone = true; }, () => { leaderGone = true; });
  while (Date.now() < deadline) {
    if (leaderGone && !groupAlive(pid)) break;
    await Bun.sleep(pollMs);
  }
  if (!leaderGone || groupAlive(pid)) {
    signalGroup(pid, "SIGKILL");
    // SIGKILL cannot be refused, but a killed member stays in the group until it is reaped;
    // wait (bounded) for that, so a caller that returns has really left nothing behind
    const reaped = Date.now() + Math.max(1000, graceMs);
    while (groupAlive(pid) && Date.now() < reaped) await Bun.sleep(pollMs);
  }
  await exited.catch(() => {});
}

/** the slice of a Bun stdin sink that `writeFrame` needs (a FileSink) */
export interface FrameSink {
  write(chunk: string): unknown;
  flush(): unknown;
}

/**
 * HOW-98: every write into a harness's stdin goes through here. The CLI can exit at any moment
 * — on its result, on a crash, killed — and a write after that is EPIPE: thrown synchronously,
 * or (for a write bigger than the pipe buffer) as a promise that rejects later. Unguarded, the
 * throw failed the attempt with "EPIPE: broken pipe" and, inside the steer timer's
 * `setInterval`, the rejection could crash the runner. Returns whether the frame was handed to
 * the pipe, so a caller can keep an undelivered steer undelivered.
 */
export function writeFrame(sink: FrameSink, frame: string): boolean {
  try {
    const wrote = sink.write(frame);
    if (wrote instanceof Promise) wrote.catch(() => {});
    const flushed = sink.flush();
    if (flushed instanceof Promise) flushed.catch(() => {});
    return true;
  } catch {
    return false;
  }
}

export async function runShell(script: string, opts: ShellOpts): Promise<ShellResult> {
  const now = opts.now ?? Date.now;
  const started = now();
  const proc = Bun.spawn(["bash", "-c", script], {
    cwd: opts.cwd,
    stdout: "pipe",
    stderr: "pipe",
    env: { ...process.env },
    detached: true,
  });
  let timedOut = false;
  let hardKill: ReturnType<typeof setTimeout> | undefined;
  const killer = setTimeout(() => {
    timedOut = true;
    signalGroup(proc.pid, "SIGTERM");
    hardKill = setTimeout(() => signalGroup(proc.pid, "SIGKILL"), opts.killGraceMs ?? 2000);
  }, opts.timeoutMs);

  const stderrText = new Response(proc.stderr).text();
  const decoder = new TextDecoder();
  let stdout = "";
  for await (const bytes of proc.stdout) {
    const text = decoder.decode(bytes, { stream: true });
    if (!text) continue;
    stdout += text;
    opts.onStdout?.(text);
  }
  const stderr = await stderrText;
  await proc.exited;
  clearTimeout(killer);
  if (hardKill) clearTimeout(hardKill);
  return { stdout, stderr, exitCode: proc.exitCode, timedOut, durationMs: now() - started };
}
