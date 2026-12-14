/**
 * What it means when a harness CLI dies before it says anything.
 *
 * Both agent executors spawn a CLI and read stream-json off stdout. Until now neither read
 * the process's EXIT CODE, so a CLI that never started — most often because it is not logged
 * in — looked identical to one that ran and produced nothing. The attempt then fell through
 * to the outputs check and parked as `attempt-failed` with "[output contract violation]",
 * which blames the model for a problem the model never saw. Worse, the CLI's own explanation
 * ("Please run /login") went to a stderr file in the run dir that nothing in the viewer reads.
 *
 * So: classify the exit here, once, for every harness. An auth failure gets its own ParkCode
 * so the operator is told what is actually wrong and which verb fixes it, and every other
 * startup failure at least carries the CLI's own words instead of a contract complaint.
 *
 * The auth patterns are matched against stderr text, which is a harness's wording and can
 * change. That is why a miss degrades to `attempt-failed` WITH the stderr tail attached
 * rather than to a wrong diagnosis: an unrecognised message still reaches the human intact.
 *
 * HOW-14: the second failure that is not the model breaking its contract is a turn that ran
 * out of context window. The adapters decide THAT from the harness's own signal (claude's
 * "Prompt is too long" result, codex's `contextWindowExceeded`); this file words what the
 * operator is told, beside the auth wording, because both answer "why did this attempt fail
 * when the agent did nothing wrong". The words matter for a second reason: the allowance
 * fallback reads failed attempts' reasons with RATE_LIMIT_TEXT, so a reason that said
 * "exhausted" or "limit" would hop harnesses — which does nothing for a full context.
 * (HOW-76 narrowed that read to the CLI's own words — `rateLimitEvidence` — but the context
 * wording still keeps clear of the regex, so it never depends on that narrowing.)
 */
import { harnessNames, harnessSpec, harnessSpecForCommand, isHarness, type HarnessName } from "../../core/harnesses";
import type { ParkCode } from "../../log/events";

/** how much of stderr is worth putting in front of a human (and into the run log) */
export const STDERR_TAIL_CHARS = 600;

/**
 * Wording seen from `claude` and `codex` when credentials are missing or expired. Kept
 * deliberately broad: a false positive here names the wrong fix, but a false negative loses
 * nothing, because the fallback still shows the operator the raw text.
 *
 * HOW-17: nothing was added for cursor. cursor-agent is not installed here, so its
 * logged-out wording has never been seen, and a pattern invented for it could only mislead.
 * An unmatched message still degrades to attempt-failed WITH the stderr tail attached — the
 * operator reads what the CLI said, which beats a confident wrong diagnosis.
 */
const AUTH_PATTERNS = [
  /\/login\b/i,
  /\bplease log ?in\b/i,
  /\bnot logged ?in\b/i,
  /\blog in to (your )?(anthropic|openai|claude|codex)\b/i,
  /\binvalid api key\b/i,
  /\bauthentication (failed|required|error)\b/i,
  /\bunauthorized\b/i,
  /\boauth token (has )?expired\b/i,
  /\bcredentials? (are )?(missing|invalid|expired)\b/i,
  /\bsession (has )?expired\b/i,
  /\b401\b/,
];

export function looksUnauthenticated(stderr: string): boolean {
  return AUTH_PATTERNS.some((re) => re.test(stderr));
}

/**
 * The wording that makes a failed attempt read as "out of allowance" to the engine's harness
 * fallback (engine/run.ts). It lives here, not in the engine, so the context-exhaustion text
 * below can be tested against the very regex it must not trip.
 */
export const RATE_LIMIT_TEXT = /\b(rate.?limit|usage limit|session limit|quota|allowance|exhausted)\b/i;

/**
 * HOW-76: is this failed attempt's REASON real evidence that the harness ran out of
 * allowance? Only text the harness itself produced counts: a turn error (claude's `result`
 * error, codex's failed turn or refused request — the executors word those `turn error: …`)
 * or a CLI that died before speaking, quoting its stderr (`classifyHarnessExit`). Never the
 * agent's assistant text or tool output, and never an outputs-contract refusal, which may
 * quote what the agent wrote: an agent writing about fallback and allowance used to hop the
 * run onto a harness nobody chose. The other evidence, the harness's own `allowance` event,
 * is read by the engine directly.
 */
export function rateLimitEvidence(reason: string | undefined): boolean {
  if (reason === undefined) return false;
  const fromCli = reason.startsWith("turn error: ") || /^\S+ exited -?\d+ before producing any output/.test(reason);
  return fromCli && RATE_LIMIT_TEXT.test(reason);
}

/**
 * HOW-76: a harness that started and then reported a turn error. A 401 / invalid API key is
 * the existing `harness-unauthenticated` (the fix is a login, not a retry); anything else is
 * `attempt-failed` with exactly the `turn error: …` reason and note the executors always wrote.
 */
export function turnErrorFailure(harness: string, message: string): { code: ParkCode; reason: string; note: string } {
  if (looksUnauthenticated(message)) {
    const spec = harnessSpecForCommand(harness);
    const login = spec ? `${spec.binary} ${spec.loginVerb}` : `${harness} auth login`;
    return {
      code: "harness-unauthenticated",
      reason: `${harness} is not logged in: its turn failed with an authentication error. Log in with \`${login}\`, then resume this run.\n\n${harness} said:\n${message}`,
      note: `\n[turn error: ${message}]`,
    };
  }
  return { code: "attempt-failed", reason: `turn error: ${message}`, note: `\n[turn error: ${message}]` };
}

/**
 * HOW-76: the park when a harness is out of allowance and no harness left in the fallback
 * chain is set up on this machine. Names both facts and both remedies, so the operator does
 * not have to work out why the run did not simply move on.
 */
export function noUsableFallbackReason(
  from: string,
  evidence: { resetsAt?: string; said?: string },
  unusable: readonly HarnessName[],
): string {
  const out = evidence.resetsAt
    ? `${from} reports its allowance is exhausted (resets ${evidence.resetsAt})`
    : evidence.said
      ? `${from} reports it is out of allowance — ${from} said: ${evidence.said.length > 200 ? `${evidence.said.slice(0, 200)}…` : evidence.said}`
      : `${from} reports its allowance is exhausted`;
  const missing = unusable
    .map((h) => {
      const spec = harnessSpec(h);
      return `${h} is not logged in (or not installed) — run \`${spec.binary} ${spec.loginVerb}\``;
    })
    .join("; ");
  return (
    `${out}; no fallback harness is set up on this machine: ${missing}. ` +
    `Log one in and retry this step, or wait for ${from}'s allowance to reset and retry.`
  );
}

/**
 * HOW-14: what the operator is told when a turn's context window filled. Deliberately avoids
 * every RATE_LIMIT_TEXT word (pinned in harness-failure.test.ts) — see the header.
 */
export function contextExhaustedFailure(harness: string): { code: ParkCode; reason: string; note: string } {
  return {
    code: "context-exhausted",
    reason:
      `${harness} ran out of context window space before finishing this step. Work may be ` +
      `partly done in the worktree; resume (or reply) to retry, and the next attempt starts ` +
      `with a re-entry briefing telling it to get its bearings first.`,
    note: `\n[${harness} ran out of context window space — this attempt cannot finish]`,
  };
}

/**
 * HOW-14: the transcript line for a mid-turn compaction (claude `compact_boundary`, codex
 * `contextCompaction`). Not a failure — it lives beside contextExhaustedFailure so both
 * executors word the two context facts in one place.
 */
export function compactionNote(trigger?: string, preTokens?: number): string {
  const how = trigger ? ` (${trigger})` : "";
  const size = preTokens !== undefined ? `~${preTokens} tokens summarised` : "earlier turns summarised";
  return `\n[context compacted${how}: ${size} — earlier turns are now a summary]`;
}

/** the last of stderr, trimmed and collapsed, safe to put in a log line */
export function stderrTail(stderr: string, max = STDERR_TAIL_CHARS): string {
  const t = stderr.trim();
  if (!t) return "";
  const tail = t.length > max ? `…${t.slice(-max)}` : t;
  return tail.split("\n").map((l) => l.trimEnd()).filter(Boolean).join("\n");
}

export interface HarnessExit {
  harness: string;
  /** null when the process was killed or never reported one */
  exitCode: number | null;
  stderr: string;
  /** did the CLI emit ANY parsable protocol output before dying? */
  sawOutput: boolean;
}

/**
 * null means "this exit is not itself the failure" — the caller carries on to its own turn
 * error and outputs checks, which have better information than an exit code does.
 */
export function classifyHarnessExit({ harness, exitCode, stderr, sawOutput }: HarnessExit):
  | { code: ParkCode; reason: string; note: string }
  | null {
  // A CLI that spoke the protocol did start. Whatever went wrong after that belongs to the
  // turn error or the outputs contract, which say more than "exit 1" ever could.
  if (sawOutput) return null;
  if (exitCode === 0 || exitCode === null) return null;

  const tail = stderrTail(stderr);
  if (looksUnauthenticated(stderr)) {
    // HOW-17: the login verb comes off the harness table, not a two-way ternary. `harness`
    // is whatever the executor spawned — a name, a binary, or a test fake's path — so a
    // command we do not recognise keeps the old generic wording rather than guessing.
    const spec = harnessSpecForCommand(harness);
    const login = spec ? `${spec.binary} ${spec.loginVerb}` : `${harness} auth login`;
    return {
      code: "harness-unauthenticated",
      reason:
        `${harness} is not logged in (exit ${exitCode}). Log in with \`${login}\`, ` +
        `then resume this run.` + (tail ? `\n\n${harness} said:\n${tail}` : ""),
      note: `\n[${harness} is not logged in — exit ${exitCode} before any output]${tail ? `\n${tail}` : ""}`,
    };
  }
  return {
    code: "attempt-failed",
    reason:
      `${harness} exited ${exitCode} before producing any output.` +
      (tail ? `\n\n${harness} said:\n${tail}` : ` Nothing was written to stderr either.`),
    note: `\n[${harness} exited ${exitCode} before any output]${tail ? `\n${tail}` : ""}`,
  };
}

/**
 * Runs a harness's own auth-status subcommand. `claude auth status` prints JSON carrying
 * `loggedIn`; `codex login status` prints a line and exits non-zero when logged out; cursor
 * declares `cursor-agent status`. All are local and free, which is why this can be a
 * `doctor` check rather than a test run.
 *
 * `unknown` when the CLI is absent, has no probe on the table, or answers in wording we do
 * not recognise — an old CLI must not be reported as logged out. Being on PATH is not being
 * logged in, and that rule now holds for three harnesses: cursor-agent's own wording is
 * unverified here, so its status output falls through to the generic exit-code reading
 * rather than to an invented pattern.
 */
export function probeAuth(harness: string, run = defaultRun): "in" | "out" | "unknown" {
  // HOW-17: the argv is read off the harness table, so a new harness arrives here with its
  // entry rather than through an edit nobody remembers to make. Three different "we cannot
  // ask" cases end up with no argv, and all three must read as `unknown`: a name no entry
  // answers to, an `internal` harness (probing opencode would spawn claude's own probe and
  // report the answer under opencode's name), and a CLI with no auth-status subcommand.
  const spec = isHarness(harness) ? harnessSpec(harness) : undefined;
  const argv = spec && spec.status !== "internal" ? spec.authProbe : undefined;
  if (!argv) return "unknown";
  return readAuthAnswer(run([...argv]));
}

/**
 * HOW-77: how an auth-status answer is READ, apart from how it is asked — so the Settings
 * screen's async probe (engine/harness-status.ts) reaches the same verdict as `probeAuth` without
 * a second reading of the CLI's words. `null` (not on PATH, timed out, killed) is `unknown`.
 */
export function readAuthAnswer(r: { code: number; stdout: string; stderr: string } | null): "in" | "out" | "unknown" {
  if (r === null) return "unknown";
  const text = `${r.stdout}\n${r.stderr}`;
  // claude: JSON with an explicit boolean, which beats guessing from the exit code
  const m = text.match(/"loggedIn"\s*:\s*(true|false)/);
  if (m) return m[1] === "true" ? "in" : "out";
  if (/\bnot logged ?in\b|\bplease (run )?.*login\b/i.test(text)) return "out";
  if (r.code === 0 && /\blogged in\b/i.test(text)) return "in";
  if (r.code === 0) return "unknown"; // exit 0 with wording we do not recognise
  return "out";
}

/**
 * HOW-86: the harnesses set up on this machine — every non-internal harness whose own auth
 * probe says it is logged in. `unknown` (not installed, or wording we do not recognise) is not
 * set up: reviewer independence must never move a step onto a harness it cannot vouch for.
 */
export function readyHarnesses(probe: (h: string) => "in" | "out" | "unknown" = probeAuth, env: Record<string, string | undefined> = process.env): HarnessName[] {
  // HOWDAH_READY_HARNESSES (comma-separated, may be empty) declares the answer instead of
  // probing — how the test suite stays off the machine's real CLIs
  const declared = env.HOWDAH_READY_HARNESSES;
  if (declared !== undefined) return declared.split(",").map((h) => h.trim()).filter(isHarness).filter((h) => harnessSpec(h).status !== "internal");
  return harnessNames().filter((h) => harnessSpec(h).status !== "internal" && probe(h) === "in");
}

/** HOW-77: how long an auth-status probe may take before it reads as `unknown` */
export const PROBE_TIMEOUT_MS = 5000;

export interface ProbeRun {
  (argv: string[]): { code: number; stdout: string; stderr: string } | null;
}

const defaultRun: ProbeRun = (argv) => {
  try {
    // HOW-77: a hung status subcommand must never stall the engine (readyHarnesses) — and a
    // probe that did not answer is `unknown`, never logged in
    const r = Bun.spawnSync(argv, { stdout: "pipe", stderr: "pipe", env: { ...process.env }, timeout: PROBE_TIMEOUT_MS });
    if (r.signalCode || r.exitedDueToTimeout) return null;
    const dec = new TextDecoder();
    return { code: r.exitCode ?? 1, stdout: dec.decode(r.stdout), stderr: dec.decode(r.stderr) };
  } catch {
    return null; // not on PATH
  }
};
