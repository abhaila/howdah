/**
 * A harness CLI that dies before it speaks.
 *
 * The case that drove this: `claude` was not logged in. It wrote "Please run /login" to
 * stderr and exited, and because nothing read the exit code the attempt fell through to the
 * outputs check and parked as `attempt-failed` with "[output contract violation]" — the model
 * blamed for a problem it never saw, while the CLI's own explanation sat in a stderr file the
 * viewer never reads.
 *
 * What is pinned here: an exit that produced no protocol output is diagnosed from the exit
 * code and stderr, an auth failure gets its own park code so the operator is told which verb
 * fixes it, an unrecognised failure still carries the CLI's words, and a CLI that DID speak
 * is left alone so the turn-error and outputs paths keep their better information.
 */
import { describe, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Engine } from "../run";
import { claudeExecutor } from "./claude";
import { defineGraph } from "../../core/graph";
import { REPLY_RULES } from "../control";
import { RATE_LIMIT_TEXT, classifyHarnessExit, noUsableFallbackReason, rateLimitEvidence, turnErrorFailure, compactionNote, contextExhaustedFailure, looksUnauthenticated, probeAuth, stderrTail, type ProbeRun } from "./harness-failure";
import { harnessNames, harnessSpec } from "../../core/harnesses";

const exit = (over: Partial<Parameters<typeof classifyHarnessExit>[0]> = {}) =>
  classifyHarnessExit({ harness: "claude", exitCode: 1, stderr: "", sawOutput: false, ...over });

describe("classifying a harness exit", () => {
  test("an auth failure is named, with the CLI's own words and the verb that fixes it", () => {
    const c = exit({ stderr: "Invalid API key · Please run /login" });
    expect(c?.code).toBe("harness-unauthenticated");
    expect(c?.reason).toContain("not logged in");
    expect(c?.reason).toContain("claude auth login");
    expect(c?.reason).toContain("Please run /login"); // the operator sees what the CLI said
  });

  test("codex is told to run ITS login verb, not claude's", () => {
    const c = exit({ harness: "codex", stderr: "not logged in" });
    expect(c?.reason).toContain("codex login");
    expect(c?.reason).not.toContain("auth login");
  });

  test("an unrecognised startup failure still reaches the human intact", () => {
    const c = exit({ exitCode: 127, stderr: "dyld: Library not loaded: libfoo.dylib" });
    // no guess about auth, but no contract complaint either
    expect(c?.code).toBe("attempt-failed");
    expect(c?.reason).toContain("exited 127 before producing any output");
    expect(c?.reason).toContain("libfoo.dylib");
  });

  test("a silent non-zero exit says so rather than inventing a cause", () => {
    expect(exit({ exitCode: 3 })?.reason).toContain("Nothing was written to stderr");
  });

  test("a CLI that spoke the protocol is not this module's business", () => {
    // even with auth-shaped noise on stderr: it started, so the turn error knows more
    expect(exit({ sawOutput: true, stderr: "unauthorized" })).toBeNull();
  });

  test("a clean exit, and one WE killed, are both left alone", () => {
    expect(exit({ exitCode: 0 })).toBeNull();
    expect(exit({ exitCode: null, stderr: "please log in" })).toBeNull(); // null = we killed it
  });

  test("the stderr tail is trimmed from the END and stays bounded", () => {
    const long = "x".repeat(50) + "\n" + "y".repeat(2000);
    const tail = stderrTail(long, 100);
    expect(tail.length).toBeLessThanOrEqual(102);
    expect(tail.endsWith("y")).toBe(true);
    expect(stderrTail("   \n  \n ")).toBe("");
  });

  test("the auth patterns cover the wordings both CLIs actually use", () => {
    for (const s of [
      "Please run /login",
      "You are not logged in",
      "Invalid API key",
      "Authentication failed",
      "401 Unauthorized",
      "OAuth token has expired",
      "credentials are invalid",
    ])
      expect(looksUnauthenticated(s)).toBe(true);
    for (const s of ["rate limit exceeded", "ENOENT", "model overloaded"]) expect(looksUnauthenticated(s)).toBe(false);
  });
});

describe("probing whether a harness is logged in", () => {
  const fake = (out: string, code = 0): ProbeRun => () => ({ code, stdout: out, stderr: "" });

  test("claude's JSON is believed over the exit code", () => {
    expect(probeAuth("claude", fake('{"loggedIn": true, "email": "x@y.z"}'))).toBe("in");
    expect(probeAuth("claude", fake('{"loggedIn": false}'))).toBe("out");
    // exit 0 with loggedIn:false must still read as out — the boolean is the answer
    expect(probeAuth("claude", fake('{"loggedIn": false}', 0))).toBe("out");
  });

  test("codex's prose is read, in both directions", () => {
    expect(probeAuth("codex", fake("Logged in using an API key - sk-***"))).toBe("in");
    expect(probeAuth("codex", fake("Not logged in", 1))).toBe("out");
  });

  test("an absent CLI or an unknown harness is `unknown`, never `out`", () => {
    // an old CLI without the subcommand must not be reported as logged out
    expect(probeAuth("claude", () => null)).toBe("unknown");
    expect(probeAuth("nonesuch", fake("whatever"))).toBe("unknown");
    expect(probeAuth("claude", fake("some future wording", 0))).toBe("unknown");
  });

  test("what is spawned is the table's declared probe, for every harness", () => {
    // not a second list maintained here: cursor is probed because its entry says how to ask
    const spawnedFor = (name: string): string[] | undefined => {
      let spawned: string[] | undefined;
      probeAuth(name, (argv) => {
        spawned = argv;
        return { code: 0, stdout: "", stderr: "" };
      });
      return spawned;
    };
    expect(spawnedFor("cursor")).toEqual(["cursor-agent", "status"]);
    for (const name of harnessNames()) {
      const spec = harnessSpec(name);
      const expected = spec.status === "internal" ? undefined : (spec.authProbe as string[] | undefined);
      expect(spawnedFor(name)).toEqual(expected);
    }
  });

  test("a harness with no CLI of its own is never probed — opencode runs through claude's", () => {
    // probing it would spawn `claude auth status` and report the answer under opencode's name
    let spawned = false;
    expect(probeAuth("opencode", () => {
      spawned = true;
      return { code: 0, stdout: '{"loggedIn": true}', stderr: "" };
    })).toBe("unknown");
    expect(spawned).toBe(false);
  });
});

describe("the park it produces", () => {
  const rule = REPLY_RULES["harness-unauthenticated"];

  test("a reply rule exists for the code, and it accepts the retry on an agent node", () => {
    expect(rule).toBeDefined();
    expect(rule({ node: "draft", run: "r1", kind: "agent", retryOverBudget: undefined, requires: undefined })).toEqual({ accept: true });
  });

  test("a refusal leads with logging in, because that is what actually unblocks the run", () => {
    const r = rule({ node: "cmd", run: "r1", kind: "command", retryOverBudget: undefined, requires: undefined });
    expect(r.accept).toBe(false);
    expect(r.accept === false && r.message).toContain("log the harness in first");
  });
});

describe("end to end, against a CLI that is not logged in", () => {
  /** a `claude` that behaves exactly as a logged-out one does: stderr, no stdout, exit 1 */
  function loggedOutBinary(dir: string): string {
    const p = join(dir, "logged-out-claude");
    writeFileSync(p, "#!/bin/sh\necho 'Invalid API key · Please run /login' >&2\nexit 1\n");
    chmodSync(p, 0o755);
    return p;
  }

  test("the run parks on harness-unauthenticated, naming the cause instead of the contract", async () => {
    const dir = mkdtempSync(join(tmpdir(), "howdah-auth-"));
    const prompts = mkdtempSync(join(tmpdir(), "howdah-p-"));
    writeFileSync(join(prompts, "doc.draft.md"), `---\nid: doc.draft\nversion: 1\n---\nDraft toward {{ context.goal }}.\n`);
    const graph = defineGraph<{ goal: string; doc_summary: string }>({
      name: "mini-auth",
      entry: "draft",
      inputs: ["goal"],
      nodes: {
        draft: { kind: "agent", prompt: "doc.draft", reads: ["goal"], writes: { doc_summary: { scope: "sticky" } } },
        done: { kind: "terminal", outcome: "success" },
      },
      edges: [{ from: "draft", to: "done" }],
    });
    const engine = new Engine(graph, {
      dir,
      promptsDir: prompts,
      executors: { agent: claudeExecutor({ attentionDir: join(dir, "attn"), binary: loggedOutBinary(dir), askPollMs: 30, notifiers: [] }) },
    });

    const result = await engine.start({ goal: "anything" });
    expect(result).toMatchObject({ state: "parked", node: "draft", code: "harness-unauthenticated" });
    expect(result).toHaveProperty("reason");
    const reason = (result as { reason: string }).reason;
    expect(reason).toContain("not logged in");
    expect(reason).toContain("claude auth login");
    // the regression: this used to be an outputs-contract complaint about the model
    expect(reason).not.toContain("output contract");

    const events = engine.log.read();
    const park: any = events.findLast((e: any) => e.type === "attention-raised");
    expect(park.code).toBe("harness-unauthenticated");
    // and the CLI's own words are IN THE LOG, not only in a stderr file nothing reads
    const text = events.filter((e: any) => e.type === "chunk").map((e: any) => e.content).join("");
    expect(text).toContain("Please run /login");
  }, 20_000);
});

describe("a CLI that is gone before the prompt is written", () => {
  /**
   * The race the test above lost on a slow CI runner ("executor threw: EPIPE: broken pipe,
   * send"), made deterministic: the binary closes its stdin and exits before reading a byte,
   * and the prompt is far larger than a pipe buffer, so the write CANNOT complete.
   */
  test("the broken pipe is not the reason: the exit is still classified as not logged in", async () => {
    const dir = mkdtempSync(join(tmpdir(), "howdah-epipe-"));
    const prompts = mkdtempSync(join(tmpdir(), "howdah-p-"));
    writeFileSync(join(prompts, "doc.draft.md"), `---\nid: doc.draft\nversion: 1\n---\nDraft toward {{ context.goal }}.\n${"lorem ipsum dolor sit amet ".repeat(40_000)}\n`);
    const bin = join(dir, "gone-claude");
    writeFileSync(bin, "#!/bin/sh\nexec 0<&-\necho 'Invalid API key · Please run /login' >&2\nexit 1\n");
    chmodSync(bin, 0o755);
    const graph = defineGraph<{ goal: string; doc_summary: string }>({
      name: "mini-epipe",
      entry: "draft",
      inputs: ["goal"],
      nodes: {
        draft: { kind: "agent", prompt: "doc.draft", reads: ["goal"], writes: { doc_summary: { scope: "sticky" } } },
        done: { kind: "terminal", outcome: "success" },
      },
      edges: [{ from: "draft", to: "done" }],
    });
    const engine = new Engine(graph, {
      dir,
      promptsDir: prompts,
      executors: { agent: claudeExecutor({ attentionDir: join(dir, "attn"), binary: bin, askPollMs: 30, notifiers: [] }) },
    });
    const result = await engine.start({ goal: "anything" });
    expect(result).toMatchObject({ state: "parked", node: "draft", code: "harness-unauthenticated" });
    expect((result as { reason: string }).reason).not.toContain("EPIPE");
  }, 20_000);
});

// HOW-14: the engine's allowance fallback reads a failed attempt's text with RATE_LIMIT_TEXT.
// Every word written for a full context window is checked against THAT regex, not a copy.
describe("context exhaustion wording (HOW-14)", () => {
  test("the regex still recognises an allowance failure (the test below is not vacuous)", () => {
    for (const t of ["You've hit your session limit", "rate limit reached", "quota", "allowance exhausted"])
      expect(RATE_LIMIT_TEXT.test(t)).toBe(true);
  });

  test("reason and note never read as an allowance failure, for every harness name", () => {
    for (const harness of [...harnessNames(), "/tmp/fake-claude.ts"]) {
      const f = contextExhaustedFailure(harness);
      expect(f.code).toBe("context-exhausted");
      expect(RATE_LIMIT_TEXT.test(f.reason)).toBe(false);
      expect(RATE_LIMIT_TEXT.test(f.note)).toBe(false);
      expect(f.reason).toContain("context window");
      expect(f.reason).not.toContain("output contract");
    }
  });

  test("the compaction note says what happened, with or without a size, and is not an allowance failure", () => {
    expect(compactionNote("auto", 167000)).toBe("\n[context compacted (auto): ~167000 tokens summarised — earlier turns are now a summary]");
    expect(compactionNote()).toBe("\n[context compacted: earlier turns summarised — earlier turns are now a summary]");
    expect(RATE_LIMIT_TEXT.test(compactionNote("auto", 1))).toBe(false);
  });

  test("a context-exhausted park accepts a reply and carries it into the retry", () => {
    expect(REPLY_RULES["context-exhausted"]({ run: "r", node: "n", kind: "agent" } as any)).toMatchObject({ accept: true });
  });
});

/**
 * HOW-76: only the harness's own words are evidence of a spent allowance. The incident: an
 * agent's reply talked about "rate limit … allowance exhausted", the attempt failed on its
 * outputs contract, and the run hopped to codex — which was not logged in.
 */
describe("HOW-76: rate-limit evidence, a 401 turn error, the no-fallback park", () => {
  test("a turn error or a CLI that died quoting a quota is evidence", () => {
    expect(rateLimitEvidence("turn error: You've hit your session limit · resets 4:10pm")).toBe(true);
    const died = classifyHarnessExit({ harness: "codex", exitCode: 1, stderr: "Error: usage limit reached for your plan", sawOutput: false });
    expect(died?.code).toBe("attempt-failed");
    expect(rateLimitEvidence(died!.reason)).toBe(true);
  });

  test("an outputs-contract refusal, a context exhaustion, a stuck call or a timeout never is", () => {
    expect(rateLimitEvidence("output contract violation: the agent wrote that the rate limit and allowance were exhausted")).toBe(false);
    expect(rateLimitEvidence(contextExhaustedFailure("claude").reason)).toBe(false);
    expect(rateLimitEvidence("stuck: Bash called 8 times with identical arguments while hitting the rate limit")).toBe(false);
    expect(rateLimitEvidence("turn-timeout: no result after 3600s (quota)")).toBe(false);
    expect(rateLimitEvidence(undefined)).toBe(false);
    // a turn error that is not about allowance is not evidence either
    expect(rateLimitEvidence("turn error: app-server stream ended before turn/completed")).toBe(false);
  });

  test("a 401 / invalid API key turn error is harness-unauthenticated, naming the login verb; anything else is unchanged", () => {
    const auth = turnErrorFailure("codex", "401 Unauthorized: Incorrect API key provided: sk-… invalid_api_key");
    expect(auth.code).toBe("harness-unauthenticated");
    expect(auth.reason).toContain("`codex login`");
    expect(auth.reason).toContain("invalid_api_key");
    expect(turnErrorFailure("claude", "Overloaded")).toEqual({
      code: "attempt-failed",
      reason: "turn error: Overloaded",
      note: "\n[turn error: Overloaded]",
    });
  });

  test("the no-fallback park names the spent harness, its reset, and how to set up each skipped one", () => {
    const withReset = noUsableFallbackReason("claude", { resetsAt: "2026-12-14T04:10:00Z" }, ["codex", "cursor"]);
    expect(withReset).toContain("claude reports its allowance is exhausted (resets 2026-12-14T04:10:00Z)");
    expect(withReset).toContain("`codex login`");
    expect(withReset).toContain(`\`${harnessSpec("cursor").binary} login\``);
    const fromText = noUsableFallbackReason("claude", { said: "turn error: You've hit your session limit" }, ["codex"]);
    expect(fromText).toContain("claude said: turn error: You've hit your session limit");
  });
});
