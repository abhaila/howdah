/**
 * HOW-144: the quickstart's commands are RUN, so the guide cannot go stale.
 *
 * `docs/quickstart.md` is the one page a newcomer reads, and a guide rots silently: a verb is
 * renamed, a flag goes, and the first thing a new user types fails. So every command in one of
 * its ```sh blocks is extracted and driven here as a real subprocess against a temporary
 * HOWDAH_HOME with HOWDAH_STUB=1 — no agent is spawned, no token is spent, nothing rings
 * (the stub implies HOWDAH_NOTIFY=off).
 *
 * The gate is CLASSIFY OR FAIL. Each command must match exactly one rule below, and a command
 * the rules do not know fails the test naming its line — adding a step to the guide means
 * saying here how it is checked. Only what cannot run in a test is excused, each with its
 * reason: the clone and the install (network), and the logins (interactive), which are instead
 * held equal to `core/harnesses.ts`, so a renamed login verb fails too.
 *
 * The troubleshooting table is held to `parkSummary`'s own words (core/park-summary.ts): the
 * label, title and hint of every code it names appear verbatim, so the guide and the card a
 * user is looking at cannot disagree.
 *
 * This file is outside tsconfig's `include` (docs/ is not a source directory), so `bun test`
 * runs it and `bun run check` does not read it.
 */
import { expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HARNESS_NAMES, harnessSpec } from "../core/harnesses";
import { parkSummary } from "../core/park-summary";
import { readLog } from "../log/write";

const ROOT = join(import.meta.dir, "..");
const GUIDE = readFileSync(join(import.meta.dir, "quickstart.md"), "utf8");
/** HOW-142: the notifier's row is named per platform, and Linux also reports the watchdog's timer */
const PLATFORM_ROWS = process.platform === "linux" ? ["notifications", "watchdog"] : process.platform === "darwin" ? ["clickable notifications"] : [];
// the guide explains every platform's rows, whichever machine runs this
for (const name of ["clickable notifications", "notifications", "watchdog"]) if (!GUIDE.includes(`| \`${name}\` |`)) throw new Error(`quickstart.md does not explain doctor's \`${name}\` line`);
/** what an unknown verb prints — a guide command answered with this is no longer understood */
const TOP_LEVEL_USAGE = "usage: howdah setup|";

/** Every command in a ```sh block, in order, backslash continuations joined. */
function guideCommands(md: string): string[] {
  const out: string[] = [];
  for (const block of md.matchAll(/```sh\n([\s\S]*?)```/g)) {
    const body = (block[1] ?? "").replace(/\\\n\s*/g, "");
    for (const line of body.split("\n")) {
      const cmd = line.trim();
      if (cmd !== "" && !cmd.startsWith("#")) out.push(cmd);
    }
  }
  return out;
}

type Check =
  /** cannot run in a test; `reason` says why, and the shape is all that is held */
  | { kind: "not-run"; reason: string }
  /** interactive; held equal to a harness's `<binary> <loginVerb>` instead */
  | { kind: "login" }
  /** runs to completion and must exit 0 */
  | { kind: "ok" }
  /** runs to completion; may refuse (exit 1), but the verb and its arguments must be understood */
  | { kind: "understood" }
  /** never returns by itself: started, watched until it is serving, then stopped */
  | { kind: "up" }
  | { kind: "web" };

const RULES: [RegExp, Check][] = [
  [/^git clone https:\/\/github\.com\/\S+\/howdah\.git$/, { kind: "not-run", reason: "network; the test already runs inside the clone" }],
  [/^cd howdah$/, { kind: "not-run", reason: "the test already runs inside the clone" }],
  [/^bun install$/, { kind: "not-run", reason: "network; the suite could not have started without it" }],
  [/^(claude|codex|cursor-agent) [a-z ]*login$/, { kind: "login" }],
  // doctor exits 1 on a machine missing a harness (CI is one); resolve-effect refuses when
  // nothing is ambiguous, which is every stub run
  [/^bun cli\/main\.ts doctor$/, { kind: "understood" }],
  [/^bun cli\/main\.ts resolve-effect \S+ \S+ (happened|not-happened)$/, { kind: "understood" }],
  [/^bun cli\/main\.ts up$/, { kind: "up" }],
  [/^bun run web$/, { kind: "web" }],
  [/^bun cli\/main\.ts (setup|workspace add|workspace list|run|runs|reply|resume|pause|abort)( |$)/, { kind: "ok" }],
];

function classify(cmd: string): Check {
  const hits = RULES.filter(([re]) => re.test(cmd));
  const first = hits[0];
  if (hits.length !== 1 || first === undefined)
    throw new Error(`docs/quickstart.md has a command this test has no rule for (${hits.length} rules match): ${cmd}\nAdd a rule to docs/quickstart.test.ts saying how it is checked.`);
  return first[1];
}

/** Run one guide command to completion, from the clone, in the stub home. */
async function sh(cmd: string, env: Record<string, string | undefined>) {
  const p = Bun.spawn(["bash", "-c", cmd], { cwd: ROOT, env, stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
  return { code, stdout, stderr, all: stdout + stderr };
}

/**
 * Start a command that never returns, wait until `ready` says it is serving, run `then`, and
 * stop it. It is spawned as its own process group and the GROUP is signalled: `bun run web` is
 * a parent of the server, and killing only the parent would leave the port held.
 */
async function serve(cmd: string, env: Record<string, string | undefined>, ready: (output: string) => boolean, then: () => Promise<void> = async () => {}) {
  const child = spawn("bash", ["-c", cmd], { cwd: ROOT, env: env as NodeJS.ProcessEnv, detached: true, stdio: ["ignore", "pipe", "pipe"] });
  let output = "";
  let exited: number | null | undefined;
  child.stdout?.on("data", (d: Buffer) => (output += d.toString()));
  child.stderr?.on("data", (d: Buffer) => (output += d.toString()));
  child.on("exit", (code) => (exited = code));
  try {
    const deadline = Date.now() + 90_000;
    while (!ready(output)) {
      if (exited !== undefined) throw new Error(`\`${cmd}\` exited ${exited} before it was ready:\n${output}`);
      if (Date.now() > deadline) throw new Error(`\`${cmd}\` was not ready after 90s:\n${output}`);
      await Bun.sleep(100);
    }
    await then();
  } finally {
    if (child.pid !== undefined && exited === undefined) {
      try {
        process.kill(-child.pid, "SIGTERM");
      } catch {
        // already gone
      }
    }
  }
}

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const s = createServer();
    s.on("error", reject);
    s.listen(0, "127.0.0.1", () => {
      const a = s.address();
      s.close(() => (a !== null && typeof a === "object" ? resolve(a.port) : reject(new Error("no port"))));
    });
  });
}

/**
 * `reply` to a parked run whose runner is gone starts a DETACHED resume and returns at once. A
 * reader types the next command seconds later; this loop types it milliseconds later, inside
 * that runner's start-up, where `resume` is refused ("locked by pid …, which is not its
 * runner"). So wait for what the reader would see: the retry parked again (the stub's
 * executor throws every time) and its runner let go.
 */
async function replySettled(runDir: string): Promise<void> {
  const deadline = Date.now() + 30_000;
  for (;;) {
    const events = readLog(join(runDir, "run.jsonl"));
    const resolved = events.findLastIndex((e) => e.type === "attention-resolved");
    const parkedAgain = resolved !== -1 && events.slice(resolved + 1).some((e) => e.type === "attention-raised");
    if (parkedAgain && !existsSync(join(runDir, "runner.pid"))) return;
    if (Date.now() > deadline) throw new Error(`the resume \`reply\` started did not park again within 30s (${runDir})`);
    await Bun.sleep(50);
  }
}

const COMMANDS = guideCommands(GUIDE);

test("the guide still walks every step the ticket names", () => {
  expect(COMMANDS.length).toBeGreaterThan(10);
  for (const step of ["git clone ", "bun install", "bun cli/main.ts setup", "bun cli/main.ts doctor", "bun cli/main.ts workspace add my-app ~/code/my-app --verify ", "bun cli/main.ts run quick-task ", "bun cli/main.ts run implement-ticket ", "bun run web", "bun cli/main.ts reply "])
    expect(COMMANDS.some((c) => c.startsWith(step))).toBe(true);
  // a first quick-task comes before a first implement-ticket
  expect(COMMANDS.findIndex((c) => c.includes("run quick-task"))).toBeLessThan(COMMANDS.findIndex((c) => c.includes("run implement-ticket")));
});

test("install is the clone path: one marked line says a one-command install is coming, and no command assumes a `howdah` binary", () => {
  expect(GUIDE).toMatch(/^> \*\*Coming:\*\* a one-command install \(HOW-141\)/m);
  expect(COMMANDS.filter((c) => /^howdah( |$)/.test(c))).toEqual([]);
});

test("the README's opening links the quickstart", () => {
  const top = readFileSync(join(ROOT, "README.md"), "utf8").split("\n").slice(0, 12).join("\n");
  expect(top).toContain("](docs/quickstart.md)");
});

test("every login command is a harness's own, from core/harnesses.ts", () => {
  const known = HARNESS_NAMES.map((h) => `${harnessSpec(h).binary} ${harnessSpec(h).loginVerb}`);
  const logins = COMMANDS.filter((c) => classify(c).kind === "login");
  expect(logins.length).toBeGreaterThanOrEqual(2);
  for (const c of logins) expect(known).toContain(c);
});

test("every command in the guide runs against a temp HOWDAH_HOME with HOWDAH_STUB=1", async () => {
  // not removed afterwards: `reply` starts a detached resume that may still be writing, and
  // the other CLI tests leave their homes to the OS for the same reason
  const base = mkdtempSync(join(tmpdir(), "howdah-quickstart-"));
  const home = join(base, "home");
  const repo = join(base, "my-app");
  mkdirSync(repo);
  const env: Record<string, string | undefined> = { ...process.env, HOWDAH_HOME: home, HOWDAH_STUB: "1" };
  // the fixture repository is made in its own directory, never from the clone
  const made = Bun.spawnSync(["bash", "-c", "git init -q . && git -c user.name=quickstart -c user.email=quickstart@example.invalid commit -q --allow-empty -m init"], { cwd: repo });
  expect(made.exitCode).toBe(0);

  const ran: string[] = [];
  for (const written of COMMANDS) {
    const check = classify(written);
    // the ONE rewrite: the reader's repository is the fixture. Everything else runs as written.
    const cmd = written.replaceAll("~/code/my-app", repo);
    if (check.kind === "not-run" || check.kind === "login") continue;
    ran.push(written);
    if (check.kind === "ok") {
      const r = await sh(cmd, env);
      if (r.code !== 0) throw new Error(`\`${written}\` exited ${r.code}:\n${r.all}`);
      const replied = /^bun cli\/main\.ts reply (\S+) /.exec(written)?.[1];
      if (replied !== undefined) await replySettled(join(home, "runs", replied));
    } else if (check.kind === "understood") {
      const r = await sh(cmd, env);
      expect([0, 1]).toContain(r.code);
      if (r.all.includes(TOP_LEVEL_USAGE) || /^usage: /m.test(r.all)) throw new Error(`\`${written}\` is no longer understood:\n${r.all}`);
      if (written.endsWith(" doctor")) {
        // every line the guide's table explains that doctor prints on any machine
        for (const name of ["claude CLI", "codex CLI", "cursor CLI", "fallback chain", "gh CLI", "git", "HOWDAH_HOME", "config", "runs dir", "user settings", ...PLATFORM_ROWS, "howdah up heartbeat"]) {
          expect(GUIDE).toContain(`\`${name}\``);
          expect(r.stdout).toMatch(new RegExp(`^[✓✗—] ${name} `, "m"));
        }
      }
    } else if (check.kind === "up") {
      await serve(cmd, env, () => existsSync(join(home, "heartbeat.json")));
    } else {
      const port = await freePort();
      // the port goes in the ENVIRONMENT, as the guide says it may; the command is unchanged
      await serve(cmd, { ...env, HOWDAH_PORT: String(port) }, (o) => o.includes("howdah viewer:"), async () => {
        const res = await fetch(`http://127.0.0.1:${port}/`);
        expect(res.status).toBe(200);
        expect(await res.text()).toContain("<html");
      });
    }
  }

  // nothing was skipped by accident: all but the excused commands ran
  expect(ran.length).toBe(COMMANDS.filter((c) => !["not-run", "login"].includes(classify(c).kind)).length);

  // the two runs the guide starts are real runs of the graphs it names, in the registered repo
  expect(JSON.parse(readFileSync(join(home, "config.json"), "utf8")).repos["my-app"]).toMatchObject({ path: repo, verifyCommand: "npm test" });
  const task = readLog(join(home, "runs", "first-task", "run.jsonl")).find((e) => e.type === "run-started");
  expect(task).toMatchObject({ graph: "quick-task" });
  expect(Object.keys((task as { inputs?: object } | undefined)?.inputs ?? {})).toContain("goal");
  const ticket = readLog(join(home, "runs", "first-ticket", "run.jsonl")).find((e) => e.type === "run-started");
  expect(ticket).toMatchObject({ graph: "implement-ticket" });
  expect(Object.keys((ticket as { inputs?: object } | undefined)?.inputs ?? {})).toEqual(expect.arrayContaining(["goal", "work"]));
  // and the reply reached the run it was addressed to
  expect(readLog(join(home, "runs", "first-task", "run.jsonl")).some((e) => e.type === "attention-resolved")).toBe(true);
}, 240_000);

test("troubleshooting uses parkSummary's own wording for every park code it names", () => {
  const section = GUIDE.slice(GUIDE.indexOf("## Troubleshooting"));
  expect(section.startsWith("## Troubleshooting")).toBe(true);
  const rows = [...section.matchAll(/^\| `([a-z-]+)` \| (.*) \|$/gm)];
  const codes = rows.map((r) => r[1] ?? "");
  // the two the ticket names, and enough of the rest to be a troubleshooting section
  expect(codes).toEqual(expect.arrayContaining(["harness-unauthenticated", "graph-changed"]));
  expect(codes.length).toBeGreaterThanOrEqual(8);
  for (const row of rows) {
    const code = row[1] ?? "";
    const cells = (row[2] ?? "").split(" | ");
    const s = parkSummary({ code });
    // a code parkSummary does not know reads as the fallback — the guide may not name one
    expect(`${code}: ${s.label}`).not.toBe(`${code}: Needs you`);
    expect(`${code}: ${cells[0]}`).toBe(`${code}: ${s.label}`);
    expect(`${code}: ${cells[1]}`).toBe(`${code}: ${s.title}`);
    if (s.hint !== null) expect(`${code}: ${cells[2]}`).toBe(`${code}: ${s.hint}`);
  }
});
