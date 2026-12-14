/**
 * HOW-77: ONE verdict on each harness — installed, its version, logged in — shared by
 * `howdah doctor` and the Settings screen's `GET /api/harnesses`. Before this, doctor carried
 * the verdict inline, so a second caller would have been a second probe that could disagree.
 *
 * The auth answer is read by `readAuthAnswer` (engine/executors/harness-failure.ts), the same
 * reader `probeAuth` — and so readyHarnesses, the HOW-76 hop check — uses. What differs is only
 * how it is ASKED: here every harness is asked at once, asynchronously and with a timeout, so a
 * server request never blocks the event loop and a hung CLI reads as `unknown`, never "in".
 *
 * `usable` is readyHarnesses' rule: on PATH and the CLI's own probe says logged in. Unknown is
 * not set up.
 */
import { readdirSync, statSync, existsSync } from "node:fs";
import { join } from "node:path";
import { harnessNames, harnessSpec, type HarnessName, type HarnessStatus } from "../core/harnesses";
import { readAuthAnswer } from "./executors/harness-failure";
import { readLog } from "../log/write";
import type { AllowanceState, RunEvent } from "../log/events";

export type AuthVerdict = "in" | "out" | "unknown" | "not-probed";

export interface HarnessStatusRow {
  name: HarnessName;
  tier: HarnessStatus;
  binary: string;
  /** null for an internal harness, which has no CLI of its own */
  installed: boolean | null;
  version?: string;
  auth: AuthVerdict;
  /** the exact command that logs it in */
  login: string;
  usable: boolean;
  /** why it is not usable, in the operator's words */
  reason?: string;
}

export interface StatusOpts {
  env?: Record<string, string | undefined>;
  timeoutMs?: number;
}

export const STATUS_TIMEOUT_MS = 5000;

interface Ran {
  code: number;
  stdout: string;
  stderr: string;
}

/** spawn with a deadline; null when it could not start, timed out or was killed */
async function runWithTimeout(argv: string[], env: Record<string, string | undefined>, timeoutMs: number): Promise<Ran | null> {
  let proc: ReturnType<typeof Bun.spawn>;
  try {
    proc = Bun.spawn(argv, { stdout: "pipe", stderr: "pipe", stdin: "ignore", env: env as Record<string, string> });
  } catch {
    return null;
  }
  // A race, not just a kill: a killed shell can leave a grandchild holding the pipes open, and
  // waiting for its output would hang exactly as long as the CLI did.
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<null>((resolve) => {
    timer = setTimeout(() => {
      try {
        proc.kill("SIGKILL");
      } catch {
        /* already gone */
      }
      resolve(null);
    }, timeoutMs);
  });
  const answer = (async (): Promise<Ran | null> => {
    try {
      const [code, stdout, stderr] = await Promise.all([
        proc.exited,
        new Response(proc.stdout as ReadableStream).text(),
        new Response(proc.stderr as ReadableStream).text(),
      ]);
      return proc.signalCode ? null : { code, stdout, stderr };
    } catch {
      return null;
    }
  })();
  try {
    return await Promise.race([answer, deadline]);
  } finally {
    clearTimeout(timer);
  }
}

async function statusOf(name: HarnessName, env: Record<string, string | undefined>, timeoutMs: number): Promise<HarnessStatusRow> {
  const spec = harnessSpec(name);
  const login = `${spec.binary} ${spec.loginVerb}`;
  const base = { name, tier: spec.status, binary: spec.binary, login };
  if (spec.status === "internal")
    return { ...base, installed: null, auth: "not-probed", usable: false, reason: "runs through the claude executor; not probed on its own" };
  const path = Bun.which(spec.binary, { PATH: env.PATH ?? "" });
  if (!path) return { ...base, installed: false, auth: "unknown", usable: false, reason: `not on PATH — install ${spec.binary}` };
  const [ver, authRun] = await Promise.all([
    runWithTimeout([path, "--version"], env, timeoutMs),
    spec.authProbe ? runWithTimeout([path, ...spec.authProbe.slice(1)], env, timeoutMs) : Promise.resolve(null),
  ]);
  const version = ver && ver.code === 0 ? ver.stdout.trim().split("\n")[0] : undefined;
  const auth = readAuthAnswer(authRun);
  const row: HarnessStatusRow = { ...base, installed: true, ...(version ? { version } : {}), auth, usable: auth === "in" };
  if (auth === "out") row.reason = `not logged in — run \`${login}\``;
  else if (auth === "unknown") row.reason = `could not tell — no answer within ${Math.round(timeoutMs / 1000)}s, or wording Howdah does not recognise`;
  return row;
}

/** every harness on the table, probed at once */
export async function harnessStatuses(opts: StatusOpts = {}): Promise<HarnessStatusRow[]> {
  const env = opts.env ?? process.env;
  const timeoutMs = opts.timeoutMs ?? STATUS_TIMEOUT_MS;
  return Promise.all(harnessNames().map((h) => statusOf(h, env, timeoutMs)));
}

export interface AllowanceSeen {
  state: AllowanceState;
  remaining?: number;
  resets_at?: string;
  limit_type?: string;
  run: string;
  ts: string;
}

/**
 * The newest `allowance` event per harness across the most recently written run logs. Derived
 * from the logs each time, never stored (the log is the only storage).
 */
export function latestAllowance(runsDir: string, recent = 20): Partial<Record<HarnessName, AllowanceSeen>> {
  if (!existsSync(runsDir)) return {};
  const logs: { run: string; path: string; mtime: number }[] = [];
  for (const run of readdirSync(runsDir)) {
    const path = join(runsDir, run, "run.jsonl");
    try {
      logs.push({ run, path, mtime: statSync(path).mtimeMs });
    } catch {
      /* not a run */
    }
  }
  logs.sort((a, b) => b.mtime - a.mtime);
  const out: Partial<Record<HarnessName, AllowanceSeen>> = {};
  for (const { run, path } of logs.slice(0, recent)) {
    let events: ReturnType<typeof readLog<RunEvent>>;
    try {
      events = readLog<RunEvent>(path);
    } catch {
      continue; // a corrupt log says nothing about allowance
    }
    for (const e of events) {
      if (e.type !== "allowance") continue;
      const prev = out[e.harness as HarnessName];
      if (prev && prev.ts > e.ts) continue; // a tie: the later line in the log wins
      out[e.harness as HarnessName] = {
        state: e.state,
        ...(e.remaining !== undefined ? { remaining: e.remaining } : {}),
        ...(e.resets_at !== undefined ? { resets_at: e.resets_at } : {}),
        ...(e.limit_type !== undefined ? { limit_type: e.limit_type } : {}),
        run,
        ts: e.ts,
      };
    }
  }
  return out;
}
