#!/usr/bin/env bun
/**
 * A fake `claude` binary for executor tests: speaks the stream-json wire protocol
 * (verified shapes from agent-deck spikes) without spending tokens. Reads the user turn
 * from stdin, streams deltas, optionally demands a permission (FAKE_CLAUDE_ASK=1) and
 * honours the control_response, then emits the outputs contract and a result event.
 *
 * FAKE_CAPTURE=<file> appends the exact prompt text of EVERY user turn received on stdin
 * (one JSON string per line, in order) so tests can prove rendered_hash covers the bytes
 * of the first turn (system-map 0.1); an in-session repair turn lands on a later line.
 * FAKE_CLAUDE_ARGV=<file> appends this spawn's argv (one JSON array per line) — HOW-33 pins
 * that a resolved effort reaches the CLI as `--effort <level>`.
 * FAKE_CLAUDE_DROP_OUTPUTS=1 ends the first turn in prose with no contract.
 * FAKE_CLAUDE_QUESTION asks the OPERATOR a question (HOW-25) — see the block below.
 * FAKE_CLAUDE_TODO=1 writes a TodoWrite plan twice, the second over 400 chars (HOW-49).
 * FAKE_CLAUDE_STEER=1 holds a tool call open and delivers a steer after it (HOW-47).
 * FAKE_CLAUDE_TRY_EDIT / FAKE_CLAUDE_TRY_EXIT_PLAN ask permission the way plan mode does (HOW-53).
 * FAKE_CLAUDE_INIT=<jsonl> replays a captured startup (hooks + init) (HOW-55).
 * FAKE_CLAUDE_IGNORE_TERM=1 ignores SIGTERM, starts a grandchild that ignores it too, finishes
 *   a normal turn and then NEVER exits, not even when stdin closes (HOW-98);
 *   FAKE_CLAUDE_PIDFILE=<file> receives "<own pid> <grandchild pid>".
 * FAKE_CLAUDE_RATELIMIT=1 emits the REAL `rate_limit_event` (`rate_limit_info`), read from the
 *   capture in adapter/fixtures/claude-steer.jsonl rather than written here (HOW-96: this file
 *   once sent a `rate_limit` shape the real CLI never did, and the adapter matched it);
 *   FAKE_CLAUDE_RATELIMIT_STATUS=<status> overrides its `status`, e.g. `rejected`.
 * FAKE_CLAUDE_CONTEXT (HOW-14), shapes from claude 2.1.283's SDK types, not a captured turn:
 *   compact  emit a `compact_boundary` mid-turn, then finish normally
 *   exceed   end the first turn with `result { is_error: true, result: "Prompt is too long" }`
 *   exceed-once  as `exceed` for the first spawn only; FAKE_CLAUDE_CONTEXT_STATE=<file> remembers
 *                it across the one-process-per-attempt spawns
 *
 * FAKE_CLAUDE_SCRIPT=<file.json> scripts whole turns (system-map 1c E2E): a list of turns,
 * each `{ match, outputs?, edits?, commit? }`. A turn applies when `match` is one of the output
 * keys the contract demands; turns are consumed in order (a `<file>.state` file remembers which
 * ran, across the one-process-per-turn spawns), and the last matching turn repeats once the
 * others are used. `edits` ({path, content} | {path, delete: true}) are applied relative to the
 * cwd — the run's worktree — and `commit` commits everything with that message. Keys the turn
 * does not set get the usual fake values. HOW-86: `bash` ([{command, output}]) emits a Bash
 * tool_use + tool_result pair per entry before the turn's text, so the evidence check has a
 * real recorded command to compare a cited one against.
 */
import { appendFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

// HOW-80: FAKE_ENV_CAPTURE=<file> records the NAMES this process was given, so a test can prove
// a variable outside the agent allowlist never reached the agent
if (process.env.FAKE_ENV_CAPTURE) writeFileSync(process.env.FAKE_ENV_CAPTURE, JSON.stringify(Object.keys(process.env).sort()));

const out = (o: unknown) => process.stdout.write(JSON.stringify(o) + "\n");
if (process.env.FAKE_CLAUDE_ARGV) appendFileSync(process.env.FAKE_CLAUDE_ARGV, JSON.stringify(process.argv.slice(2)) + "\n");

const decoder = new TextDecoder();
let buffer = "";
const lines: string[] = [];
let wake: () => void = () => {};

(async () => {
  for await (const chunk of Bun.stdin.stream()) {
    buffer += decoder.decode(chunk, { stream: true });
    let nl;
    while ((nl = buffer.indexOf("\n")) >= 0) {
      lines.push(buffer.slice(0, nl));
      buffer = buffer.slice(nl + 1);
      wake();
    }
  }
})();

async function nextLine(): Promise<string> {
  for (;;) {
    const line = lines.shift();
    if (line !== undefined) return line;
    await new Promise<void>((r) => (wake = r));
  }
}

// FAKE_CAPTURE_ARGV=<file>: the argv this binary was spawned with, one JSON array per spawn
if (process.env.FAKE_CAPTURE_ARGV) appendFileSync(process.env.FAKE_CAPTURE_ARGV, JSON.stringify(process.argv.slice(2)) + "\n");

const userTurn = JSON.parse(await nextLine()) as { message: { content: Array<{ text: string }> } };
const promptText = userTurn.message.content[0]?.text ?? "";
if (process.env.FAKE_CAPTURE) appendFileSync(process.env.FAKE_CAPTURE, JSON.stringify(promptText) + "\n");

// HOW-55: FAKE_CLAUDE_INIT=<jsonl> replays a CAPTURED startup — hook events and the real `init`
// (adapter/fixtures/claude-init-*.jsonl) — instead of the minimal init, so the environment the
// executor records comes from what the CLI actually reports
if (process.env.FAKE_CLAUDE_INIT)
  for (const line of readFileSync(process.env.FAKE_CLAUDE_INIT, "utf8").split("\n")) { if (line.trim()) process.stdout.write(line + "\n"); }
else out({ type: "system", subtype: "init", session_id: "fake-session-0001" });
out({ type: "stream_event", event: { type: "content_block_delta", delta: { type: "text_delta", text: "Working on it — " } } });
out({ type: "stream_event", event: { type: "content_block_delta", delta: { type: "text_delta", text: "doing the thing. 🐘" } } });

const contextMode = process.env.FAKE_CLAUDE_CONTEXT;
if (contextMode === "compact")
  out({ type: "system", subtype: "compact_boundary", session_id: "fake-session-0001", compact_metadata: { trigger: "auto", pre_tokens: 167000 } });
const contextState = process.env.FAKE_CLAUDE_CONTEXT_STATE;
const exceedOnce = contextMode === "exceed-once" && contextState !== undefined && !existsSync(contextState);
if (exceedOnce) writeFileSync(contextState!, "exceeded");
if (contextMode === "exceed" || exceedOnce) {
  // HOW-36: FAKE_CLAUDE_EXCEED_TOOLS=1 — do some real-looking work first (read, edit, run a
  // failing test, say what comes next), so the retry's handoff has something to carry
  if (process.env.FAKE_CLAUDE_EXCEED_TOOLS === "1") {
    const tool = (id: string, name: string, input: unknown, result: string, isError = false) => {
      out({ type: "assistant", message: { role: "assistant", content: [{ type: "tool_use", id, name, input }] } });
      out({ type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: id, content: result, is_error: isError }] } });
    };
    tool("toolu_x1", "Read", { file_path: "src/parser.ts" }, "export function parse() {}");
    tool("toolu_x2", "Edit", { file_path: "src/parser.ts", old_string: "{}", new_string: "{ return null; }" }, "edited");
    tool("toolu_x3", "Bash", { command: "bun test src/parser.test.ts" }, "1 fail: expected null-safe parse", true);
    out({ type: "stream_event", event: { type: "content_block_delta", delta: { type: "text_delta", text: "Next I will make parse() handle an empty token list." } } });
  }
  out({ type: "result", subtype: "success", is_error: true, usage: { input_tokens: 200000, output_tokens: 0 }, total_cost_usd: 0, result: "Prompt is too long" });
  process.exit(0);
}

if (process.env.FAKE_CLAUDE_ASK === "1") {
  // FAKE_CLAUDE_ASK_DELAY_MS: think a while first, so a test can act before the ask arrives
  if (process.env.FAKE_CLAUDE_ASK_DELAY_MS) await Bun.sleep(Number(process.env.FAKE_CLAUDE_ASK_DELAY_MS));
  out({
    type: "control_request",
    request_id: "req-42",
    request: {
      subtype: "can_use_tool", tool_name: "Write", display_name: "Write",
      input: { file_path: "out.txt", content: "hi" },
      permission_suggestions: [{ type: "setMode", mode: "acceptEdits", destination: "session" }],
    },
  });
  // wait for the control_response before continuing — the real CLI blocks here too
  for (;;) {
    const line = JSON.parse(await nextLine()) as any;
    if (line.type === "control_response" && line.response?.request_id === "req-42") {
      const behavior = line.response?.response?.behavior;
      out({ type: "stream_event", event: { type: "content_block_delta", delta: { type: "text_delta", text: behavior === "allow" ? " Permission granted, wrote the file." : " Denied, skipping the write." } } });
      break;
    }
  }
}

/**
 * HOW-25: an AskUserQuestion, in the exact envelope the real CLI sends — captured into
 * adapter/fixtures/claude-ask-user-question.jsonl. It is a `can_use_tool` carrying
 * `requires_user_interaction`, NOT a permission, and the only channel back is the deny
 * `message`, so the fake asserts what the real one does: it blocks until answered, and it
 * echoes the message it was given so a test can prove the operator's words got through.
 *
 * FAKE_CLAUDE_QUESTION=1        one single-select question
 * FAKE_CLAUDE_QUESTION=multi    two questions, the second multi-select
 * FAKE_CLAUDE_QUESTION_DIE=1    exit while the question is still pending (the freeze case)
 */
if (process.env.FAKE_CLAUDE_QUESTION) {
  const multi = process.env.FAKE_CLAUDE_QUESTION === "multi";
  const questions = [
    {
      question: "Which approach should I take?",
      header: "Approach",
      options: [
        { label: "Approach A", description: "Take Approach A." },
        { label: "Approach B", description: "Take Approach B." },
      ],
      multiSelect: false,
    },
    ...(multi
      ? [{
          question: "Which files may I touch?",
          header: "Scope",
          options: [{ label: "src" }, { label: "tests" }],
          multiSelect: true,
        }]
      : []),
  ];
  const toolUseId = "toolu_fake_auq_01";
  out({ type: "assistant", message: { role: "assistant", content: [{ type: "tool_use", id: toolUseId, name: "AskUserQuestion", input: { questions } }] } });
  out({
    type: "control_request",
    request_id: "req-auq",
    request: {
      subtype: "can_use_tool", tool_name: "AskUserQuestion", display_name: "AskUserQuestion",
      input: { questions }, tool_use_id: toolUseId, requires_user_interaction: true,
    },
  });
  if (process.env.FAKE_CLAUDE_QUESTION_DIE === "1") process.exit(7); // nobody will ever answer
  for (;;) {
    const line = JSON.parse(await nextLine()) as any;
    if (line.type === "control_response" && line.response?.request_id === "req-auq") {
      const message = String(line.response?.response?.message ?? "");
      if (process.env.FAKE_CAPTURE_ANSWER) writeFileSync(process.env.FAKE_CAPTURE_ANSWER, message);
      out({ type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: toolUseId, content: message, is_error: true }] } });
      out({ type: "stream_event", event: { type: "content_block_delta", delta: { type: "text_delta", text: ` Got it: ${message}` } } });
      break;
    }
  }
}

/**
 * HOW-38 — stuck detection and the turn ceiling.
 * FAKE_CLAUDE_REPEAT=<n>       issue n Bash calls with byte-identical arguments, each answered
 *                              by a tool_result (FAKE_CLAUDE_REPEAT_FAIL=1: every one is_error)
 * FAKE_CLAUDE_REPEAT_DENY=1    gate every call behind a can_use_tool request and report the
 *                              operator's deny as the result, the way the real CLI does
 * FAKE_CLAUDE_HANG=1           start a grandchild (`sleep 300`) and never finish the turn;
 *                              FAKE_CLAUDE_PIDFILE=<file> receives "<own pid> <child pid>"
 */
if (process.env.FAKE_CLAUDE_HANG === "1") {
  const child = Bun.spawn(["sleep", "300"], { stdout: "ignore", stderr: "ignore" });
  if (process.env.FAKE_CLAUDE_PIDFILE) writeFileSync(process.env.FAKE_CLAUDE_PIDFILE, `${process.pid} ${child.pid}`);
  out({ type: "assistant", message: { role: "assistant", content: [{ type: "tool_use", id: "toolu_hang", name: "Bash", input: { command: "sleep 300" } }] } });
  await new Promise(() => {}); // a turn that never ends
}
const repeat = Number(process.env.FAKE_CLAUDE_REPEAT ?? 0);
for (let i = 0; i < repeat; i++) {
  const id = `toolu_rep_${i}`;
  const input = { command: "bun test engine/flaky.test.ts", description: "run the failing test" };
  out({ type: "assistant", message: { role: "assistant", content: [{ type: "tool_use", id, name: "Bash", input }] } });
  if (process.env.FAKE_CLAUDE_REPEAT_DENY === "1") {
    out({ type: "control_request", request_id: `req-rep-${i}`, request: { subtype: "can_use_tool", tool_name: "Bash", input, tool_use_id: id } });
    for (;;) {
      const line = JSON.parse(await nextLine()) as any;
      if (line.type === "control_response" && line.response?.request_id === `req-rep-${i}`) {
        const message = String(line.response?.response?.message ?? "denied");
        out({ type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: id, content: message, is_error: true }] } });
        break;
      }
    }
    continue;
  }
  const fail = process.env.FAKE_CLAUDE_REPEAT_FAIL === "1";
  out({ type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: id, content: fail ? "error: expected 2, got 3\n1 fail" : "12 pass", is_error: fail }] } });
  await Bun.sleep(5);
}

/**
 * HOW-39 — FAKE_CLAUDE_EDIT=1 makes one Edit, honouring a `--settings` PostToolUse hook the way
 * claude 2.1.296 does (adapter/fixtures/claude-posttooluse-hook.jsonl): the hook command runs
 * with the PostToolUse JSON on stdin and claude's environment, BEFORE the tool_result is
 * emitted, and its `additionalContext` goes to the model — not to the stream. The fake "model"
 * repeats it in its final words so a test can prove it got there.
 */
let hookContext = "";
if (process.env.FAKE_CLAUDE_EDIT === "1") {
  const id = "toolu_edit_1";
  const input = { file_path: "src/a.ts", old_string: "1", new_string: "2" };
  out({ type: "assistant", message: { role: "assistant", content: [{ type: "tool_use", id, name: "Edit", input }] } });
  const argv = process.argv.slice(2);
  const settingsAt = argv.indexOf("--settings");
  if (settingsAt >= 0) {
    const settings = JSON.parse(argv[settingsAt + 1]!) as { hooks?: { PostToolUse?: Array<{ matcher: string; hooks: Array<{ command: string }> }> } };
    for (const group of settings.hooks?.PostToolUse ?? []) {
      if (!new RegExp(`^(${group.matcher})$`).test("Edit")) continue;
      for (const h of group.hooks) {
        const r = Bun.spawnSync(["bash", "-c", h.command], {
          stdin: new TextEncoder().encode(JSON.stringify({ hook_event_name: "PostToolUse", tool_name: "Edit", tool_input: input, tool_response: {}, tool_use_id: id, cwd: process.cwd() })),
          env: process.env, stdout: "pipe", stderr: "pipe",
        });
        try { hookContext += (JSON.parse(new TextDecoder().decode(r.stdout)) as any).hookSpecificOutput?.additionalContext ?? ""; } catch {}
      }
    }
  }
  out({ type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: id, content: "The file src/a.ts has been updated.", is_error: false }] } });
  if (hookContext) out({ type: "stream_event", event: { type: "content_block_delta", delta: { type: "text_delta", text: ` The hook told me: ${hookContext.replace(/\n/g, " ")}` } } });
}

/**
 * HOW-49: FAKE_CLAUDE_TODO=1 keeps a plan the way the real CLI does — a TodoWrite tool call
 * carrying the WHOLE list, called twice so "the latest one wins" is observable, the second
 * long enough (>400 chars) that the executor's normal clipping would cut it mid-JSON.
 */
if (process.env.FAKE_CLAUDE_TODO === "1") {
  const todo = (id: string, todos: Array<{ content: string; status: string; activeForm: string }>) => {
    out({ type: "assistant", message: { role: "assistant", content: [{ type: "tool_use", id, name: "TodoWrite", input: { todos } }] } });
    out({ type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: id, content: "Todos have been modified successfully." }] } });
  };
  todo("toolu_todo_1", [{ content: "Read the ticket", status: "in_progress", activeForm: "Reading the ticket" }]);
  const long = "x".repeat(120);
  todo("toolu_todo_2", [
    { content: "Read the ticket", status: "completed", activeForm: "Reading the ticket" },
    { content: `Write the derivation ${long}`, status: "in_progress", activeForm: "Writing the derivation" },
    { content: `Write the panel ${long}`, status: "pending", activeForm: "Writing the panel" },
    { content: "Commit", status: "pending", activeForm: "Committing" },
  ]);
}

/**
 * HOW-47: FAKE_CLAUDE_STEER=1 — a turn the operator can steer, in the shape the spike recorded
 * against claude 2.1.296 (adapter/fixtures/claude-steer.jsonl): a Bash tool call is emitted,
 * the "tool" runs for up to FAKE_CLAUDE_STEER_WAIT_MS, and a user message that arrives on stdin
 * meanwhile is delivered AFTER the tool_result — echoed back as `user { isReplay: true }`, as
 * `--replay-user-messages` does — and adopted in the same turn. FAKE_CAPTURE records it like any
 * other user turn. The tool finishes early once a steer has arrived.
 */
if (process.env.FAKE_CLAUDE_STEER === "1") {
  const toolId = "toolu_fake_steer_01";
  out({ type: "assistant", message: { role: "assistant", content: [{ type: "tool_use", id: toolId, name: "Bash", input: { command: "sleep 5 && echo built" } }] } });
  const deadline = Date.now() + Number(process.env.FAKE_CLAUDE_STEER_WAIT_MS ?? 5000);
  let steer: string | null = null;
  while (Date.now() < deadline && steer === null) {
    const line = lines.shift();
    if (line !== undefined) {
      const msg = JSON.parse(line) as any;
      if (msg.type === "user") steer = String(msg.message?.content?.[0]?.text ?? "");
    } else await Bun.sleep(20);
  }
  out({ type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: toolId, content: "built", is_error: false }] } });
  if (steer !== null) {
    if (process.env.FAKE_CAPTURE) appendFileSync(process.env.FAKE_CAPTURE, JSON.stringify(steer) + "\n");
    out({ type: "user", message: { role: "user", content: [{ type: "text", text: steer }] }, isReplay: true });
    if (steer.startsWith("[OPERATOR STOP")) {
      /**
       * HOW-48: a soft stop. The obedient agent (cwc's observed behaviour) says where it is and
       * ends its turn with NO outputs object. FAKE_CLAUDE_IGNORE_STOP=1 plays the agent that
       * keeps calling tools anyway, so the executor's hard-stop guard can be exercised.
       */
      if (process.env.FAKE_CLAUDE_IGNORE_STOP === "1") {
        for (let i = 2; i < 8; i++) {
          out({ type: "assistant", message: { role: "assistant", content: [{ type: "tool_use", id: `toolu_fake_more_${i}`, name: "Bash", input: { command: `echo ${i}` } }] } });
          out({ type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: `toolu_fake_more_${i}`, content: String(i) }] } });
          out({ type: "stream_event", event: { type: "content_block_delta", delta: { type: "text_delta", text: ` still going ${i}.` } } });
          await Bun.sleep(30);
        }
      } else {
        const where = " Stopping here as asked. The derivation is written and committed; the panel is not started yet.";
        out({ type: "stream_event", event: { type: "content_block_delta", delta: { type: "text_delta", text: where } } });
        out({ type: "result", subtype: "success", is_error: false, usage: { input_tokens: 100, output_tokens: 20 }, total_cost_usd: 0.001, result: where.trim() });
        process.exit(0);
      }
    } else out({ type: "stream_event", event: { type: "content_block_delta", delta: { type: "text_delta", text: ` Steered: ${steer.split("\n")[1] ?? steer}.` } } });
  }
}

/**
 * HOW-53: FAKE_CLAUDE_TRY_EDIT=1 — the agent tries to change a file, the way plan mode lets it:
 * NOT refused by the CLI, but routed to the permission-prompt tool as a `can_use_tool` for Edit
 * (adapter/fixtures/claude-plan-mode-edit.jsonl). Only an `allow` writes `edited.txt` in the cwd,
 * so a test can prove the change never happened. FAKE_CLAUDE_TRY_EXIT_PLAN=1 then asks for
 * ExitPlanMode, as a plan-mode agent does at the end (claude-plan-mode-review.jsonl).
 */
async function askPermission(id: string, toolName: string, input: Record<string, unknown>, onAllow: () => void, extra: Record<string, unknown> = {}) {
  const toolUseId = `toolu_fake_${id}`;
  out({ type: "assistant", message: { role: "assistant", content: [{ type: "tool_use", id: toolUseId, name: toolName, input }] } });
  out({ type: "control_request", request_id: id, request: { subtype: "can_use_tool", tool_name: toolName, display_name: toolName, input, tool_use_id: toolUseId, ...extra } });
  for (;;) {
    const line = JSON.parse(await nextLine()) as any;
    if (line.type !== "control_response" || line.response?.request_id !== id) continue;
    const decision = line.response?.response;
    if (decision?.behavior === "allow") onAllow();
    out({ type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: toolUseId, content: decision?.behavior === "allow" ? "done" : String(decision?.message ?? "denied"), is_error: decision?.behavior !== "allow" }] } });
    return;
  }
}
if (process.env.FAKE_CLAUDE_TRY_EDIT === "1")
  await askPermission("req-edit", "Edit", { file_path: join(process.cwd(), "edited.txt"), old_string: "a", new_string: "b" }, () => writeFileSync(join(process.cwd(), "edited.txt"), "edited"));
if (process.env.FAKE_CLAUDE_TRY_EXIT_PLAN === "1")
  // the real CLI flags ExitPlanMode as needing a person, as it flags AskUserQuestion
  await askPermission("req-exit", "ExitPlanMode", { plan: "# Done\nreviewed" }, () => {}, { requires_user_interaction: true });

if (process.env.FAKE_CLAUDE_RATELIMIT === "1") {
  const captured = readFileSync(join(import.meta.dir, "../../adapter/fixtures/claude-steer.jsonl"), "utf8")
    .split("\n").filter((l) => l.trim()).map((l) => JSON.parse(l) as Record<string, any>)
    .find((e) => e.type === "rate_limit_event");
  if (!captured) throw new Error("fake-claude: no rate_limit_event in claude-steer.jsonl");
  const status = process.env.FAKE_CLAUDE_RATELIMIT_STATUS;
  out(status ? { ...captured, rate_limit_info: { ...captured.rate_limit_info, status } } : captured);
}

// derive the demanded output keys from the appended contract so tests exercise parsing
const demandedKeys = (text: string) => [...text.matchAll(/"([\w.]+)": <value>/g)].map((m) => m[1]!);
const fakeValue = (k: string) => (k === "review_verdict" ? (process.env.FAKE_CLAUDE_VERDICT ?? "pass") : `fake ${k}`);
const keys = demandedKeys(promptText);
const outputs: Record<string, unknown> = Object.fromEntries(keys.map((k) => [k, fakeValue(k)]));

interface ScriptTurn {
  match: string;
  outputs?: Record<string, unknown>;
  edits?: Array<{ path: string; content?: string; delete?: boolean }>;
  commit?: string;
  /** HOW-86: Bash calls this turn makes — a tool_use + tool_result pair each, content as given
   *  (a string, or claude's array of text blocks) */
  bash?: Array<{ command: string; output: unknown }>;
}
const scriptPath = process.env.FAKE_CLAUDE_SCRIPT;
if (scriptPath) {
  const turns = (JSON.parse(readFileSync(scriptPath, "utf8")) as { turns: ScriptTurn[] }).turns;
  const statePath = `${scriptPath}.state`;
  const used: number[] = existsSync(statePath) ? JSON.parse(readFileSync(statePath, "utf8")) : [];
  const candidates = turns.map((t, i) => [t, i] as const).filter(([t]) => keys.includes(t.match));
  const pick = candidates.find(([, i]) => !used.includes(i)) ?? candidates.at(-1);
  if (pick) {
    const [turn, i] = pick;
    writeFileSync(statePath, JSON.stringify([...used, i]));
    for (const edit of turn.edits ?? []) {
      const target = join(process.cwd(), edit.path);
      if (edit.delete) rmSync(target, { force: true });
      else {
        mkdirSync(dirname(target), { recursive: true });
        writeFileSync(target, edit.content ?? "");
      }
    }
    if (turn.commit) {
      const git = (...args: string[]) => Bun.spawnSync(["git", "-c", "user.name=fake", "-c", "user.email=fake@fake", "-c", "commit.gpgsign=false", ...args], { cwd: process.cwd() });
      git("add", "-A");
      git("commit", "-q", "-m", turn.commit);
    }
    for (const [n, b] of (turn.bash ?? []).entries()) {
      const id = `toolu_fake_bash_${i}_${n}`;
      out({ type: "assistant", message: { role: "assistant", content: [{ type: "tool_use", id, name: "Bash", input: { command: b.command } }] } });
      out({ type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: id, content: b.output, is_error: false }] } });
    }
    Object.assign(outputs, turn.outputs ?? {});
  }
}

// HOW-98: the CLI that hangs the runner — deaf to SIGTERM, with a grandchild (the dev server an
// agent left running) that is deaf to it as well and holds the inherited stdout/stderr open.
// Only a SIGKILL to the whole group ends them.
const ignoreTerm = process.env.FAKE_CLAUDE_IGNORE_TERM === "1";
if (ignoreTerm) {
  process.on("SIGTERM", () => {});
  const grandchild = Bun.spawn(["bash", "-c", "trap '' TERM; sleep 300"], { stdin: "ignore", stdout: "inherit", stderr: "inherit" });
  if (process.env.FAKE_CLAUDE_PIDFILE) writeFileSync(process.env.FAKE_CLAUDE_PIDFILE, `${process.pid} ${grandchild.pid}`);
}

// FAKE_CLAUDE_HOLD_MS=<ms> keeps the turn LIVE that long after its work and before its result
// — a turn someone can watch (HOW-49's panel) or steer (HOW-47) while it is still running
if (process.env.FAKE_CLAUDE_HOLD_MS) await Bun.sleep(Number(process.env.FAKE_CLAUDE_HOLD_MS));

// total_cost_usd is SESSION-CUMULATIVE on the real CLI (adapter/fixtures/claude-turn-cache.jsonl),
// so a repair turn's result reports the running total, exactly as claude does
let sessionCost = 0;
const emitResult = (result: string) => {
  sessionCost = Math.round((sessionCost + 0.0042) * 1e6) / 1e6;
  out({
    type: "result", subtype: "success", is_error: false,
    usage: { input_tokens: 321, cache_read_input_tokens: 1000, cache_creation_input_tokens: 200, output_tokens: 45 }, total_cost_usd: sessionCost,
    result,
  });
};

// FAKE_CLAUDE_DROP_OUTPUTS=1 reproduces the live failure (6a31486): a long turn ending in
// prose with no contract. The real CLI stays open for more stdin turns, so the executor's
// repair turn is answered on the same session — with the outputs this turn produced.
if (process.env.FAKE_CLAUDE_DROP_OUTPUTS === "1" && keys.length) {
  emitResult("Verified the shared renderer and the affected integration cases. No files modified.");
  const repair = JSON.parse(await nextLine()) as { message: { content: Array<{ text?: string }> } };
  const repairText = repair.message.content[0]?.text ?? "";
  if (process.env.FAKE_CAPTURE) appendFileSync(process.env.FAKE_CAPTURE, JSON.stringify(repairText) + "\n");
  const repaired = Object.fromEntries(demandedKeys(repairText).map((k) => [k, k in outputs ? outputs[k] : fakeValue(k)]));
  emitResult(`All done.\n{"outputs": ${JSON.stringify(repaired)}}`);
  // FAKE_CLAUDE_TRAILING_EMPTY_RESULT=1: a second, empty result straight after the repaired one,
  // as claude 2.1.322 sent on a live repair turn (implement-ticket-deep-review-mwc18kso)
  if (process.env.FAKE_CLAUDE_TRAILING_EMPTY_RESULT === "1") emitResult("");
} else {
  emitResult(`All done.\n{"outputs": ${JSON.stringify(outputs)}}`);
  /**
   * HOW-51: FAKE_CLAUDE_REPAIR_OUTPUTS=<json> — if the executor REFUSES what this turn returned
   * and asks again on the same session, answer the repair turn with these outputs (the repair
   * text is captured like any user turn). Without a repair turn the executor closes stdin and
   * this exits as before.
   */
  if (process.env.FAKE_CLAUDE_REPAIR_OUTPUTS) {
    const next = await Promise.race([nextLine(), Bun.sleep(3000).then(() => null)]);
    if (next) {
      const repairText = (JSON.parse(next) as { message: { content: Array<{ text?: string }> } }).message.content[0]?.text ?? "";
      if (process.env.FAKE_CAPTURE) appendFileSync(process.env.FAKE_CAPTURE, JSON.stringify(repairText) + "\n");
      emitResult(`Fixed.\n{"outputs": ${JSON.stringify({ ...outputs, ...JSON.parse(process.env.FAKE_CLAUDE_REPAIR_OUTPUTS) })}}`);
    }
  }
}
if (ignoreTerm) setInterval(() => {}, 1 << 30); // stays, whatever stdin does; only SIGKILL ends it
else process.exit(0);
