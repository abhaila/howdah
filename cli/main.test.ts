/**
 * system-map 1a CLI verbs, driven as real subprocesses (the verbs exist for scripts, so
 * the exit code IS the contract): approve / comment / send-feedback / redesign, plus a
 * CLI-vs-web race on one proposal round.
 */
import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { consumeAndRedraw, seedAwaitingRun } from "../engine/slice-decision.fixtures";
import { claimRunner, releaseRunner } from "../engine/control";
import { EventLog, readLog } from "../log/write";
import { processStart } from "../log/lockfile";
import { AttentionCenter } from "../engine/attention";
import { notifierCheck, splitProposalFlag } from "./main";
import { notifierStatus } from "../engine/attention";
import { createHowdahServer } from "../web/server";
import { withApiToken } from "../web/test-token";

// HOW-81: every write to the viewer carries its token, read from the shell it serves
const fetch = withApiToken(globalThis.fetch);

const MAIN = join(import.meta.dir, "main.ts");

function home() {
  const base = mkdtempSync(join(tmpdir(), "howdah-cli-"));
  const runsDir = join(base, "runs");
  mkdirSync(runsDir, { recursive: true });
  return { base, runsDir };
}

async function cli(base: string, ...args: string[]) {
  const p = Bun.spawn(["bun", MAIN, ...args], {
    env: { ...process.env, HOWDAH_HOME: base, HOWDAH_STUB: "1" },
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
  return { code, stdout: stdout.trim(), stderr: stderr.trim() };
}

describe("approval verbs (system-map 1a)", () => {
  test("approve: exit 0 and says which round; again: exit 0, idempotent; one decision event", async () => {
    const { base, runsDir } = home();
    const run = seedAwaitingRun(runsDir, "r1");
    const first = await cli(base, "approve", "r1");
    expect(first).toMatchObject({ code: 0, stdout: `approved proposal #${run.round.proposal_id}` });
    const again = await cli(base, "approve", "r1");
    expect(again).toMatchObject({ code: 0, stdout: `proposal #${run.round.proposal_id} was already approved` });
    expect(run.events().filter((e) => e.type === "slice-approved")).toHaveLength(1);
  }, 20000);

  test("comment then send-feedback: exit 0; feedback after approval: exit 1 naming the approval", async () => {
    const { base, runsDir } = home();
    const run = seedAwaitingRun(runsDir, "r2");
    const pinned = await cli(base, "comment", "r2", "route:/users", "paginate", "this", "list");
    expect(pinned.code).toBe(0);
    expect(pinned.stdout).toMatch(/^pinned c\d+ to route:\/users on proposal #\d+$/);
    expect(run.events().find((e) => e.type === "comment-pinned")).toMatchObject({ entity_id: "route:/users", text: "paginate this list" });
    expect(await cli(base, "send-feedback", "r2")).toMatchObject({ code: 0, stdout: `sent feedback on proposal #${run.round.proposal_id}` });

    const other = seedAwaitingRun(runsDir, "r3");
    await cli(base, "approve", "r3");
    const refused = await cli(base, "send-feedback", "r3");
    expect(refused.code).toBe(1);
    expect(refused.stderr).toMatch(/already approved at \d\d:\d\d \[already-decided\]$/);
    expect(other.events().filter((e) => e.type === "slice-feedback-sent")).toHaveLength(0);
  }, 20000);

  test("refusals exit 1: unknown run, empty feedback, blank comment, redesign of an unregistered graph", async () => {
    const { base, runsDir } = home();
    seedAwaitingRun(runsDir, "r4");
    const unknown = await cli(base, "approve", "nope");
    expect(unknown.code).toBe(1);
    expect(unknown.stderr).toContain("unknown run: nope [unknown-run]");
    const empty = await cli(base, "send-feedback", "r4");
    expect(empty.code).toBe(1);
    expect(empty.stderr).toContain("no comments are pinned");
    expect((await cli(base, "comment", "r4", "e")).code).toBe(1);
    const redesign = await cli(base, "redesign", "r4", "try", "again");
    expect(redesign.code).toBe(1);
    expect(redesign.stderr).toContain("not registered in graphs/index.ts [unknown-graph]");
  }, 20000);

  test("CLI and web racing on one round land exactly one decision", async () => {
    const { base, runsDir } = home();
    const server = createHowdahServer({ runsDir, attentionDir: join(base, "attention"), port: 0, resumeRun: () => {} });
    try {
      for (const [i, webApproves] of [true, false, true].entries()) {
        const id = `race${i}`;
        const run = seedAwaitingRun(runsDir, id);
        const web = fetch(`http://localhost:${server.port}/api/runs/${id}/comments`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ entity_id: "e", text: "c" }),
        }).then(() =>
          fetch(`http://localhost:${server.port}/api/runs/${id}/approval`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ approved: webApproves, proposal_id: run.round.proposal_id }),
          }),
        );
        const [res, out] = await Promise.all([web, cli(base, "approve", id)]);
        const decisions = run.events().filter((e) => e.type === "slice-approved" || e.type === "slice-feedback-sent");
        expect(decisions).toHaveLength(1);
        if (webApproves) {
          // same decision from both sides: both succeed, one of them idempotently
          expect(res.status).toBe(200);
          expect(out.code).toBe(0);
        } else {
          // different decisions: exactly one side wins, the other is refused
          const winners = [res.status === 200, out.code === 0].filter(Boolean);
          expect(winners).toHaveLength(1);
          if (res.status !== 200) expect(((await res.json()) as { code: string }).code).toBe("already-decided");
        }
      }
    } finally {
      server.stop(true);
    }
  }, 30000);

  test("--proposal binds the verb to a round: current → ok, superseded → exit 1, malformed → exit 1", async () => {
    const { base, runsDir } = home();
    const run = seedAwaitingRun(runsDir, "bind");
    const r1 = run.round;
    expect((await cli(base, "comment", "bind", "e", "first", "--proposal", String(r1.proposal_id))).code).toBe(0);
    expect((await cli(base, "send-feedback", "bind", "--proposal", String(r1.proposal_id))).code).toBe(0);
    const r2 = consumeAndRedraw(run.log, { v: 2 });
    const stale = await cli(base, "approve", "bind", "--proposal", String(r1.proposal_id));
    expect(stale.code).toBe(1);
    expect(stale.stderr).toContain(`proposal #${r1.proposal_id} was superseded by #${r2.proposal_id}`);
    const bad = await cli(base, "approve", "bind", "--proposal", "latest");
    expect(bad.code).toBe(1);
    expect(bad.stderr).toContain("--proposal needs a proposal id");
    expect(await cli(base, "approve", "--proposal", String(r2.proposal_id), "bind")).toMatchObject({ code: 0, stdout: `approved proposal #${r2.proposal_id}` });
  }, 30000);
});

describe("one runner per run (system-map 1a review item 2)", () => {
  test("`resume` while another live runner holds the run exits quietly and appends nothing; once released it runs", async () => {
    const { base, runsDir } = home();
    const runDir = join(runsDir, "held");
    const log = new EventLog(join(runDir, "run.jsonl"));
    log.append({ type: "run-started", graph: "write-doc", inputs: { goal: "g", work: "w" }, pinned_prompts: {} });
    expect(claimRunner(runDir)).toBeNull(); // this test process is the live runner
    try {
      const before = log.read().length;
      const out = await cli(base, "resume", "held");
      expect(out.code).toBe(0);
      expect(out.stdout).toBe(`run held already has a live runner (pid ${process.pid}) — nothing to do`);
      expect(log.read()).toHaveLength(before);
      // a second claim in the same process is refused too (two engines in one process)
      expect(claimRunner(runDir)).toMatchObject({ pid: process.pid, genuine: true });
    } finally {
      releaseRunner(runDir);
    }
    const out = await cli(base, "resume", "held");
    expect(out.stdout).not.toContain("already has a live runner");
    expect(log.read().some((e) => e.type === "node-started")).toBe(true);
  }, 30000);
});


describe("runner lock escape hatch (system-map 1a re-review item 1)", () => {
  function heldRun(base: string, runsDir: string, id: string) {
    const runDir = join(runsDir, id);
    const log = new EventLog(join(runDir, "run.jsonl"));
    log.append({ type: "run-started", graph: "write-doc", inputs: { goal: "g", work: "w" }, pinned_prompts: {} });
    return { runDir, log };
  }

  test("a legacy lock naming a live bun process that is NOT this run's runner: attention + exit 1; --force breaks it", async () => {
    const { base, runsDir } = home();
    const { runDir, log } = heldRun(base, runsDir, "stuck");
    const impostor = Bun.spawn(["bun", "-e", "await Bun.sleep(30000)"]);
    try {
      await Bun.sleep(100);
      writeFileSync(join(runDir, "runner.pid"), String(impostor.pid));
      const out = await cli(base, "resume", "stuck");
      expect(out.code).toBe(1);
      expect(out.stderr).toContain(`run stuck is locked by pid ${impostor.pid}`);
      expect(out.stderr).toContain("`resume stuck --force` breaks the lock");
      const pending = new AttentionCenter(join(base, "attention"), []).pending();
      expect(pending).toEqual([expect.objectContaining({ run: "stuck", node: "runner-lock", reason: expect.stringContaining("--force") })]);
      expect(log.read()).toHaveLength(1);

      const forced = await cli(base, "resume", "stuck", "--force");
      expect(forced.stderr).not.toContain("cannot force");
      expect(log.read().some((e) => e.type === "node-started")).toBe(true);
    } finally {
      impostor.kill(9);
      await impostor.exited;
    }
  }, 30000);

  test("--force never breaks a GENUINE live runner (identity matches)", async () => {
    const { base, runsDir } = home();
    const { runDir, log } = heldRun(base, runsDir, "genuine");
    const runner = Bun.spawn(["sleep", "30"]);
    try {
      const identity = `${runner.pid} ${processStart(runner.pid)}`;
      writeFileSync(join(runDir, "runner.pid"), identity);
      const out = await cli(base, "resume", "genuine", "--force");
      expect(out.code).toBe(1);
      expect(out.stderr).toContain(`cannot force: pid ${runner.pid} is this run's live runner`);
      expect(readFileSync(join(runDir, "runner.pid"), "utf8")).toBe(identity);
      expect(log.read()).toHaveLength(1);
      // without --force: a genuine runner owns the run, quietly
      expect(await cli(base, "resume", "genuine")).toMatchObject({ code: 0, stdout: `run genuine already has a live runner (pid ${runner.pid}) — nothing to do` });
    } finally {
      runner.kill(9);
      await runner.exited;
    }
  }, 30000);
});

describe("--proposal parsing never eats comment text (re-review item 4)", () => {
  test("leading flag, `--` separator, and text that mentions --proposal", () => {
    expect(splitProposalFlag(["r1", "--proposal", "7"])).toEqual({ proposalId: 7, rest: ["r1"] });
    expect(splitProposalFlag(["r1", "--proposal", "7", "e1", "some", "text"], 2)).toEqual({ proposalId: 7, rest: ["r1", "e1", "some", "text"] });
    expect(splitProposalFlag(["r1", "e1", "the", "--proposal", "flag", "is", "odd"], 2)).toEqual({
      proposalId: undefined,
      rest: ["r1", "e1", "the", "--proposal", "flag", "is", "odd"],
    });
    expect(splitProposalFlag(["r1", "e1", "--", "--proposal", "9"], 2)).toEqual({ proposalId: undefined, rest: ["r1", "e1", "--proposal", "9"] });
    expect(() => splitProposalFlag(["r1", "--proposal", "x"])).toThrow("--proposal needs a proposal id");
  });

  test("a comment whose text contains --proposal is pinned verbatim", async () => {
    const { base, runsDir } = home();
    const run = seedAwaitingRun(runsDir, "txt");
    const out = await cli(base, "comment", "txt", "e1", "why", "is", "--proposal", "12", "here");
    expect(out.code).toBe(0);
    expect(run.events().find((e) => e.type === "comment-pinned")).toMatchObject({ text: "why is --proposal 12 here" });
  }, 20000);
});

describe("legacy locks held by cli/main.ts and the `up` supervisor (final review items 2, 3)", () => {
  test("--force refuses a legacy holder running cli/main.ts that does not name the run (maybe an old `run <graph>`)", async () => {
    const { base, runsDir } = home();
    const runDir = join(runsDir, "old");
    new EventLog(join(runDir, "run.jsonl")).append({ type: "run-started", graph: "write-doc", inputs: { goal: "g", work: "w" }, pinned_prompts: {} });
    const oldRunner = Bun.spawn(["bun", "-e", "setInterval(()=>{},1e9)", "/somewhere/cli/main.ts"]);
    try {
      await Bun.sleep(200);
      writeFileSync(join(runDir, "runner.pid"), String(oldRunner.pid));
      const plain = await cli(base, "resume", "old");
      expect(plain.code).toBe(1);
      expect(plain.stderr).toContain("runs cli/main.ts but does not name this run — it may be an older runner of it; pause or abort it");
      const forced = await cli(base, "resume", "old", "--force");
      expect(forced.code).toBe(1);
      expect(forced.stderr).toContain(`cannot force: pid ${oldRunner.pid} runs cli/main.ts and may be this run's (older) runner`);
      expect(readFileSync(join(runDir, "runner.pid"), "utf8")).toBe(String(oldRunner.pid));
      expect(oldRunner.exitCode).toBeNull();
    } finally {
      oldRunner.kill(9);
      await oldRunner.exited;
    }
  }, 30000);

  test("`up` raises runner-lock attention (once) for a run locked by a non-runner, instead of skipping silently", async () => {
    const { base, runsDir } = home();
    const runDir = join(runsDir, "wedged");
    new EventLog(join(runDir, "run.jsonl")).append({ type: "run-started", graph: "write-doc", inputs: { goal: "g", work: "w" }, pinned_prompts: {} });
    const bystander = Bun.spawn(["bun", "-e", "setInterval(()=>{},1e9)"]);
    try {
      await Bun.sleep(200);
      writeFileSync(join(runDir, "runner.pid"), String(bystander.pid));
      await cli(base, "up", "--once");
      await cli(base, "up", "--once");
      const pending = new AttentionCenter(join(base, "attention"), []).pending();
      expect(pending).toEqual([expect.objectContaining({ run: "wedged", node: "runner-lock", reason: expect.stringContaining("resume wedged --force") })]);
      expect(bystander.exitCode).toBeNull();
    } finally {
      bystander.kill(9);
      await bystander.exited;
    }
  }, 30000);
});

describe("doctor: clickable notifications (HOW-68 D18)", () => {
  test("the row is optional, names what the operator gets, and carries the one-line fix", () => {
    const missing = notifierCheck(notifierStatus(() => null, "darwin"));
    expect(missing[0]).toBe("clickable notifications");
    expect(missing[1]).toBe(false);
    expect(missing[3]).toBe(true); // optional: Howdah still rings, so doctor does not fail on it
    expect(missing[2]).toContain("Script Editor");
    expect(missing[2]).toContain("`brew install terminal-notifier`");
    const present = notifierCheck(notifierStatus(() => "/opt/homebrew/bin/terminal-notifier", "darwin"));
    expect(present[1]).toBe(true);
    expect(present[2]).not.toContain("brew install");
  });

  test("`doctor` prints the row", async () => {
    const { base } = home();
    const r = await cli(base, "doctor");
    // doctor probes whatever CLIs this machine has; give a slow runner room (each row names
    // its notifier whether or not it is installed, so PATH does not decide the test)
    if (process.platform === "darwin") {
      expect(r.stdout).toMatch(/clickable notifications\s+terminal-notifier/);
      expect(r.stdout).not.toMatch(/^. watchdog /m);
    } else if (process.platform === "linux") {
      // HOW-142: on Linux doctor reports the notifier and the watchdog's timer
      expect(r.stdout).toMatch(/^[✓—] notifications\s+notify-send/m);
      expect(r.stdout).toMatch(/^[✓—] watchdog\s+howdah-watchdog\.timer/m);
    }
  }, 30_000);

  test("HOW-142: off macOS the row is `notifications`, and a missing notifier is reported, not failed", () => {
    const missing = notifierCheck(notifierStatus(() => null, "linux"));
    expect(missing[0]).toBe("notifications");
    expect(missing[1]).toBe(false);
    expect(missing[3]).toBe(true);
    expect(missing[2]).toContain("no system notification is sent");
    expect(missing[2]).toContain("`sudo apt install libnotify-bin`");
    const present = notifierCheck(notifierStatus((b) => (b === "notify-send" ? "/usr/bin/notify-send" : null), "linux"));
    expect(present.slice(0, 2)).toEqual(["notifications", true]);
    expect(present[2]).not.toContain("apt install");
  });

  test("HOW-142: `setup` under HOWDAH_STUB installs no timer and writes no unit", async () => {
    const { base } = home();
    const config = mkdtempSync(join(tmpdir(), "howdah-xdg-"));
    const p = Bun.spawn(["bun", MAIN, "setup"], { env: { ...process.env, HOWDAH_HOME: base, HOWDAH_STUB: "1", XDG_CONFIG_HOME: config }, stdout: "pipe", stderr: "pipe" });
    const [stdout, code] = await Promise.all([new Response(p.stdout).text(), p.exited]);
    expect(code).toBe(0);
    expect(stdout).toContain("Howdah setup complete");
    expect(readdirSync(config)).toEqual([]);
    if (process.platform === "linux") expect(stdout).toContain("watchdog timer: not installed, because HOWDAH_STUB is set");
    else expect(stdout).not.toContain("watchdog timer");
  }, 30_000);
});

describe("a crashing runner is seen, backed off and parked (HOW-91)", () => {
  const seedMissingGraph = (runsDir: string, id: string) => {
    const runDir = join(runsDir, id);
    new EventLog(join(runDir, "run.jsonl")).append({ type: "run-started", graph: "no-such-graph", inputs: {}, pinned_prompts: {} });
    return { runDir, events: () => readLog(join(runDir, "run.jsonl")) };
  };

  test("`resume` of a run whose graph is gone: exit 1 each time, recorded each time, parked engine-error on the third", async () => {
    const { base, runsDir } = home();
    const run = seedMissingGraph(runsDir, "gone");
    for (let i = 1; i <= 3; i++) {
      const r = await cli(base, "resume", "gone");
      expect(r.code).toBe(1);
      expect(r.stderr).toContain('uses unknown graph "no-such-graph"');
      expect(run.events().filter((e) => e.type === "runner-crashed")).toHaveLength(i);
    }
    const park = run.events().findLast((e) => e.type === "attention-raised");
    expect(park).toMatchObject({ code: "engine-error", reason: expect.stringContaining('unknown graph "no-such-graph"') });
    expect(new AttentionCenter(join(base, "attention"), []).pending()).toHaveLength(1);
  }, 60_000);

  test("`up` writes the spawned resume's stderr into the run dir, then waits out the backoff instead of respawning", async () => {
    const { base, runsDir } = home();
    const run = seedMissingGraph(runsDir, "crashy");
    const stderrLog = join(run.runDir, "resume.stderr.log");
    expect((await cli(base, "up", "--once")).code).toBe(0);
    const deadline = Date.now() + 20_000;
    while (Date.now() < deadline && !(existsSync(stderrLog) && readFileSync(stderrLog, "utf8").includes("unknown graph") && run.events().some((e) => e.type === "runner-crashed")))
      await Bun.sleep(100);
    expect(readFileSync(stderrLog, "utf8")).toContain('uses unknown graph "no-such-graph"');
    expect(run.events().filter((e) => e.type === "runner-crashed")).toHaveLength(1);
    // inside the 30s backoff: the next tick spawns nothing
    const before = readFileSync(stderrLog, "utf8");
    expect((await cli(base, "up", "--once")).stdout).not.toContain("resuming dead run crashy");
    await Bun.sleep(1500);
    expect(readFileSync(stderrLog, "utf8")).toBe(before);
    expect(run.events().filter((e) => e.type === "runner-crashed")).toHaveLength(1);
  }, 60_000);

  test("`up` rings once for a log corrupt in its middle; a torn final line is still resumed", async () => {
    const { base, runsDir } = home();
    const bad = join(runsDir, "bad");
    new EventLog(join(bad, "run.jsonl")).append({ type: "run-started", graph: "write-doc", inputs: { goal: "g", work: "w" }, pinned_prompts: {} });
    const good = readFileSync(join(bad, "run.jsonl"), "utf8");
    writeFileSync(join(bad, "run.jsonl"), `${good}{not json\n${good.replace('"seq":1', '"seq":2')}`);
    const torn = join(runsDir, "torn");
    new EventLog(join(torn, "run.jsonl")).append({ type: "run-started", graph: "write-doc", inputs: { goal: "g", work: "w" }, pinned_prompts: {} });
    writeFileSync(join(torn, "run.jsonl"), `${readFileSync(join(torn, "run.jsonl"), "utf8")}{"seq":2,"ts":"2026`);
    await cli(base, "up", "--once");
    await cli(base, "up", "--once");
    const pending = new AttentionCenter(join(base, "attention"), []).pending();
    // Only `bad`'s records are asserted exactly: `torn`'s detached resume really runs and, under
    // HOWDAH_STUB, parks with its own attention record whenever it finishes — before or after
    // this read, which made a whole-list toEqual a race.
    expect(pending.filter((p) => p.run === "bad")).toEqual([expect.objectContaining({ id: "bad:log-corrupt:0", run: "bad", reason: expect.stringContaining("run.jsonl:2: corrupt event line") })]);
    expect(pending.filter((p) => p.node === "log-corrupt").map((p) => p.run)).toEqual(["bad"]); // a torn tail never rings as corrupt
    expect(existsSync(join(torn, "resume.stderr.log"))).toBe(true); // spawned: the torn tail is legal
    expect(existsSync(join(bad, "resume.stderr.log"))).toBe(false);
  }, 60_000);
});

describe("CLI abort ends a parked run, and resume honours it (HOW-121)", () => {
  // A run parked by the real engine: HOWDAH_STUB=1 executors park instead of spawning an agent,
  // and the runner exits — so nothing is left to read control.json at a node boundary.
  async function parkedRun(base: string, runsDir: string, id: string) {
    const log = new EventLog(join(runsDir, id, "run.jsonl"));
    log.append({ type: "run-started", graph: "write-doc", inputs: { goal: "g", work: "w" }, pinned_prompts: {} });
    expect((await cli(base, "resume", id)).code).toBe(0);
    expect(log.read().at(-1)).toMatchObject({ type: "attention-raised" });
    expect(log.read().some((e) => e.type === "run-finished")).toBe(false);
    return log;
  }

  test("`abort` of a parked run finishes it as aborted", async () => {
    const { base, runsDir } = home();
    const log = await parkedRun(base, runsDir, "parked");
    const out = await cli(base, "abort", "parked");
    expect(out.code).toBe(0);
    expect(log.read().filter((e) => e.type === "run-finished")).toEqual([expect.objectContaining({ outcome: "aborted" })]);
  }, 30_000);

  test("`resume` after `abort` does not clear the abort and re-run the parked step", async () => {
    const { base, runsDir } = home();
    const log = await parkedRun(base, runsDir, "parked2");
    const startsBefore = log.read().filter((e) => e.type === "node-started").length;
    expect((await cli(base, "abort", "parked2")).code).toBe(0);
    await cli(base, "resume", "parked2");
    expect(log.read().filter((e) => e.type === "node-started")).toHaveLength(startsBefore);
    expect(log.read().filter((e) => e.type === "run-finished")).toEqual([expect.objectContaining({ outcome: "aborted" })]);
  }, 30_000);
});

describe("CLI abort interrupts a live run and is idempotent (HOW-121)", () => {
  const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };

  test("`abort` of a live run stops it mid-turn: runner and harness killed, the log sealed aborted", async () => {
    const { base, runsDir } = home();
    const dir = join(runsDir, "live");
    mkdirSync(dir, { recursive: true });
    const scratch = mkdtempSync(join(tmpdir(), "howdah-cli-live-"));
    const promptsDir = join(scratch, "prompts");
    mkdirSync(promptsDir);
    const fixture = join(import.meta.dir, "..", "engine", "fixtures", "parallel-review.ts");
    const pidsDir = join(scratch, "pids");
    mkdirSync(pidsDir);
    const script = join(scratch, "runner.ts");
    // a real Engine — it claims runner.pid as `<pid> <start>`, so it is a PROVEN runner — whose
    // agents each wait on a `sleep` child, the stand-in for a harness mid-turn
    writeFileSync(script, `
      import { writeFileSync } from "node:fs";
      import { join } from "node:path";
      import { Engine } from ${JSON.stringify(join(import.meta.dir, "..", "engine", "run.ts"))};
      import { parallelReview, PARALLEL_PROMPTS } from ${JSON.stringify(fixture)};
      for (const [id, body] of Object.entries(PARALLEL_PROMPTS))
        writeFileSync(join(${JSON.stringify(promptsDir)}, id + ".md"), "---\\nid: " + id + "\\nversion: 1\\n---\\n" + body);
      const engine = new Engine(parallelReview(), {
        dir: ${JSON.stringify(dir)}, promptsDir: ${JSON.stringify(promptsDir)},
        executors: {
          command: async () => ({ status: "succeeded", writes: { summary: "s" } }),
          agent: async ({ nodeId }) => {
            const child = Bun.spawn(["sleep", "60"]);
            writeFileSync(join(${JSON.stringify(pidsDir)}, nodeId), String(child.pid));
            await child.exited;
            return { status: "failed", writes: {} };
          },
        },
      });
      await engine.start({ goal: "g" });
    `);
    const runner = Bun.spawn(["bun", script], { stdout: "ignore", stderr: "ignore" });
    const branches = ["review_security", "review_tests", "review_ux"];
    const ready = () => branches.every((b) => existsSync(join(pidsDir, b)));
    for (let i = 0; i < 200 && !ready(); i++) await Bun.sleep(50);
    expect(ready()).toBe(true);
    const children = branches.map((b) => Number(readFileSync(join(pidsDir, b), "utf8")));

    const out = await cli(base, "abort", "live");
    expect(out).toMatchObject({ code: 0, stdout: "aborted — interrupted live runner" });
    await runner.exited;
    for (let i = 0; i < 40 && children.some(alive); i++) await Bun.sleep(50);
    expect(children.filter(alive)).toEqual([]);
    const events = readLog(join(dir, "run.jsonl"));
    expect(events.filter((e) => e.type === "run-finished")).toEqual([expect.objectContaining({ outcome: "aborted" })]);
    expect(events.at(-1)).toMatchObject({ type: "run-finished", outcome: "aborted" });
    expect(events.some((e) => e.type === "node-finished" && e.node === "fan")).toBe(false);
  }, 30_000);

  test("`resume` of a run the old CLI left half-aborted (control.json only) finishes it, re-running nothing", async () => {
    const { base, runsDir } = home();
    const log = new EventLog(join(runsDir, "legacy", "run.jsonl"));
    log.append({ type: "run-started", graph: "write-doc", inputs: { goal: "g", work: "w" }, pinned_prompts: {} });
    expect((await cli(base, "resume", "legacy")).code).toBe(0);
    const starts = log.read().filter((e) => e.type === "node-started").length;
    writeFileSync(join(runsDir, "legacy", "control.json"), JSON.stringify({ command: "abort" }));
    const out = await cli(base, "resume", "legacy");
    expect(out).toMatchObject({ code: 0, stdout: "run legacy had a pending abort — aborted, not resumed" });
    expect(log.read().filter((e) => e.type === "node-started")).toHaveLength(starts);
    expect(log.read().at(-1)).toMatchObject({ type: "run-finished", outcome: "aborted" });
  }, 30_000);

  test("`abort` of a finished run says so and appends nothing; of an unknown run exits 1", async () => {
    const { base, runsDir } = home();
    const log = new EventLog(join(runsDir, "done", "run.jsonl"));
    log.append({ type: "run-started", graph: "write-doc", inputs: {}, pinned_prompts: {} });
    log.append({ type: "run-finished", outcome: "success" });
    const before = log.read().length;
    expect(await cli(base, "abort", "done")).toMatchObject({ code: 0, stdout: "run done already finished: success" });
    expect(log.read()).toHaveLength(before);
    expect(existsSync(join(runsDir, "done", "control.json"))).toBe(false);
    const unknown = await cli(base, "abort", "nope");
    expect(unknown.code).toBe(1);
    expect(unknown.stderr).toContain("unknown run: nope");
    expect(existsSync(join(runsDir, "nope"))).toBe(false);
  }, 30_000);
});
