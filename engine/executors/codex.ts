/**
 * Codex executor (T16): one `codex app-server` child per attempt, JSON-RPC over stdio
 * (newline-delimited). Wire shapes verified against the generated v2 schema for the
 * installed CLI (0.154.0): initialize {clientInfo} → thread/start {cwd, approvalPolicy,
 * sandbox, model} → turn/start {threadId, input:[{type:"text",text}], effort?}.
 *
 * Approvals arrive as server→client REQUESTS (item/<kind>/requestApproval), answered
 * with {decision} on the same id — routed through the same attention round-trip as claude:
 * durable ask, human replies in the web card, executor answers the wire.
 *
 * EVERY server request is answered, or the turn hangs. The app-server has ten request kinds
 * (adapter/codex.ts) and this executor used to answer two; the others were ignored, which
 * held a thread open for ten hours on an MCP connector asking to be re-authenticated. Now:
 * a permission (command, file change, extra permission profile) parks `codex_approval` and is
 * answered allow/deny; a `request_user_input` question is the HOW-25 question card
 * (`user-question`), answered mid-turn in codex's own answer shape; an MCP elicitation in
 * `url` mode parks `mcp-elicitation` quoting the message and the URL (done = accept, a deny =
 * decline); confirmation-only forms use the question card, while forms requiring data
 * are declined with a note; and a kind the adapter does not model is refused with a JSON-RPC error
 * naming it. A park that ends with the harness gone, or past the configured wait, fails the
 * attempt with that reason — nothing waits in silence (same contract as claude.ts).
 *
 * ONE CONNECTION, MANY THREADS. Codex's `multi_agent` feature (stable, on by default in
 * 0.162.1) lets the model `spawn_agent` sub-threads, and their notifications arrive on this
 * same stdio connection under THEIR `threadId`. Every notification is therefore keyed on the
 * thread this executor opened: a sub-agent's `turn/completed` is not our turn's end, its
 * deltas are not our text, and its finished message is a tagged note in the transcript, never
 * the final message the outputs contract is read from. Before that, a reviewer that fanned
 * out to three sub-agents ended its turn on the first one's report, spent the repair turn on
 * the second's, and failed the outputs contract with three reports interleaved word by word.
 *
 * PIN NOTE: the protocol is a moving target (S3-Q4). `howdah doctor` asserts the version.
 *
 * The prompt is sent UNCHANGED: the engine already appended the outputs contract before
 * hashing (system-map 0.1), and codex gets no skill hint (core/template.ts skillsForHarness).
 * The one in-session repair turn (buildRepairInstruction) is a follow-up turn on the same
 * thread, outside rendered_hash by design — the hash covers the first turn only.
 *
 * HOW-14: `turn/completed` with `turn.status: "failed"` is a FAILED turn. It used to set
 * the same flag a successful one did, so every failed codex turn fell through to the outputs
 * check and was reported as an output contract violation — blaming the model. It is now a
 * `turn error` carrying codex's own message, gets no repair turn, and when codex says the
 * context window filled (`contextWindowExceeded`) it fails `context-exhausted` instead.
 *
 * HOW-97: an error RESPONSE to one of our own requests REJECTS it (`CodexRpcError`). It used to
 * resolve with the error object, so a `turn/start` codex refused (a model it does not accept,
 * an exhausted quota) was ignored and the executor waited for a `turn/completed` that never
 * comes — the run said "running" forever. Now the attempt fails at once with `turn error:
 * <codex's message>`; a quota message there still reads as rate-limited (RATE_LIMIT_TEXT), so
 * the engine's allowance hop applies as before. And no codex turn waits forever any more: it
 * gets a default ceiling (DEFAULT_TURN_TIMEOUT_MS) when its node sets none, and an idle
 * watchdog (DEFAULT_IDLE_TIMEOUT_MS of no app-server event, not counting a tool call in flight
 * or an operator ask). Both kill the group and park `turn-timeout`, which never hops harnesses.
 */
import { agentEnvironment, environmentFiles } from "./agent-env";
import { writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { Executor } from "../run";
import { JsonlChunkParser } from "../../adapter/parse";
import {
  mapCodexEvent, buildCodexApprovalResponse, buildCodexPermissionsResponse, buildCodexUserInputResponse,
  buildCodexElicitationResponse, buildCodexErrorResponse, codexUsage,
} from "../../adapter/codex";
import type { TurnUsage } from "../../adapter/events";
import { answersToReplyText, askReason, normalizeAskPayload, parseFreeTextAnswer, validateAnswers, type UserQuestion } from "../../core/ask";
import { ASK_IN_OUTPUT_REFUSAL } from "../../core/answer";
import { isDenyReply } from "./reply";
import { buildRepairInstruction, checkWrites, parseOutputs } from "./outputs";
import { RanCommands } from "./ran-commands";
import type { GraphSpec, MaterialiseBodies } from "../../core/graph-spec";
import { classifyHarnessExit, compactionNote, contextExhaustedFailure, turnErrorFailure } from "./harness-failure";
import { AttentionCenter, osNotifier, type Notifier } from "../attention";
import { readLog } from "../../log/write";
import { isAllowReply } from "./reply";
import { effectiveCwd } from "./worktree";
import { readWorktreeRecord } from "./worktree-record";
import { endGroup, killGroup, writeFrame } from "./shell";
import {
  DEFAULT_IDLE_TIMEOUT_MS, DEFAULT_TURN_TIMEOUT_MS, IdleWatch, ToolWatch, TurnCeiling,
  idleTimeoutReason, stuckReason, turnTimeoutReason, type StuckThresholds,
} from "./stuck";

/** HOW-97: codex answered one of our requests with a JSON-RPC error — codex's own words */
export class CodexRpcError extends Error {
  constructor(readonly method: string, readonly codexMessage: string) {
    super(`${method}: ${codexMessage}`);
    this.name = "CodexRpcError";
  }
}

export interface CodexExecutorOpts {
  /** HOW-56 T5: copies → text, so the outputs check can judge a `graph.draft` (outputs.ts) */
  materialise?: MaterialiseBodies;
  omittedSpecOf?: (name: string) => GraphSpec | undefined;
  attentionDir: string;
  binary?: string;
  model?: string;
  effort?: string;
  /**
   * a FIXED sandbox for every thread this executor opens (the read-only variant passes
   * "read-only"). Unset: codexSandbox() decides per attempt — `workspace-write` by default
   * (HOW-80), `danger-full-access` only on an explicit opt-in.
   */
  sandbox?: string;
  /** HOW-80: the per-workspace opt-in — config.json `codexSandbox: "danger-full-access"` on the workspace at this path */
  sandboxFor?: (repoPath: string) => string | undefined;
  /** HOW-80: extra environment variable names the workspace at this path passes to its agents (agent-env.ts) */
  agentEnvFor?: (repoPath: string) => string[];
  askPollMs?: number;
  /** how long a park may wait for an answer before the attempt fails with that reason; default forever */
  askTimeoutMs?: number;
  notifiers?: Notifier[];
  viewerBase?: string;
  /** HOW-38: config.json `stuck` thresholds */
  stuck?: StuckThresholds;
  /** HOW-98: grace between SIGTERM and SIGKILL to the app-server's process group (default 2000ms) */
  killGraceMs?: number;
  /** HOW-97: the turn ceiling when the node sets no `turnTimeoutMs` (default DEFAULT_TURN_TIMEOUT_MS) */
  turnTimeoutMs?: number;
  /** HOW-97: silence from the app-server before a turn is stopped (default DEFAULT_IDLE_TIMEOUT_MS) */
  idleTimeoutMs?: number;
}

/**
 * The thread's sandbox. Codex has no permission MODES, so the one mode that must hold is
 * mapped here: "plan" (a `readOnly` node, system-map 1a D6/5A — resolveAgentConfig forces it
 * over every override, and over the Claude→Codex fallback) opens a read-only sandbox, never
 * a writable one. HOW-80: everything else defaults to `workspace-write`; full access is an
 * explicit opt-in — a node's `permissionMode: "bypassPermissions"` (codex has no forced mode,
 * so a node's setting reaches here) or the workspace's configured `codexSandbox`.
 */
export function codexSandbox(permissionMode: string | undefined, configured?: string): string {
  if (permissionMode === "plan") return "read-only";
  if (permissionMode === "bypassPermissions") return "danger-full-access";
  return configured ?? "workspace-write";
}

/**
 * HOW-34: one turn's usage from two thread-total snapshots. A figure either snapshot lacks
 * stays unknown; the price is always null (codex reports none).
 */
export function usageDelta(now: TurnUsage | undefined, before: TurnUsage | undefined): TurnUsage | undefined {
  if (!now) return undefined;
  if (!before) return now;
  const minus = (a?: number, b?: number) => (a === undefined ? undefined : b === undefined ? a : Math.max(0, a - b));
  return {
    input_tokens: minus(now.input_tokens, before.input_tokens),
    ...(now.cache_read_input_tokens !== undefined ? { cache_read_input_tokens: minus(now.cache_read_input_tokens, before.cache_read_input_tokens) } : {}),
    output_tokens: minus(now.output_tokens, before.output_tokens),
    cost_usd: null,
    cost_source: "unpriced",
  };
}

/**
 * Sent as the thread's `developerInstructions`. Codex has no Skill tool, but the operator's
 * Claude-Code-shaped plugins still fire their SessionStart hooks here (the sequence plugin's
 * `default-behaviour`: "Use the `Skill` tool … Never use the Read tool on skill files"), and
 * repos inject "you MUST invoke the `kotlin-engineer` skill". Together those deadlocked every
 * Codex review on a Kotlin repo: the model refused to read SKILL.md and refused to work until
 * a tool that is not on the wire had been called, then parked `no-progress`. This names how a
 * skill is invoked on THIS harness. Logged on `agent-environment`, since it is agent input.
 */
export const CODEX_SKILL_INSTRUCTIONS =
  "Howdah harness note: this Codex session has no `Skill` tool. Wherever any instruction tells you to " +
  "invoke, load or use a skill, invoke it by reading that skill's SKILL.md with your file tools and " +
  "following it. Reading SKILL.md is how a skill is invoked here; it is not a prohibited fallback. " +
  "Skills live under the skill roots listed in your instructions, `.agents/skills/<name>/SKILL.md` " +
  "or `.claude/skills/<name>/SKILL.md` in the repository. A missing Skill tool is never a reason to stop.";

export function codexExecutor(opts: CodexExecutorOpts): Executor {
  return async ({ nodeId, def, visit, runId, cwd, log, renderedPrompt, agentConfig, reads, refuseAsks, outputTypes }) => {
    if (def.kind !== "agent") throw new Error("codexExecutor on non-agent node");
    const writeKeys = Object.keys(def.writes ?? {});
    // HOW-86: every shell command of the attempt, in full, so a command row is checked against it
    const ran = new RanCommands("codex");
    const check = (w: Record<string, unknown>) => checkWrites(w, reads ?? {}, { materialise: opts.materialise, omittedSpecOf: opts.omittedSpecOf, ranCommands: ran.list(), cwd: effectiveCwd(log.path, cwd) ?? dirname(log.path), types: outputTypes }); // HOW-51, HOW-56 T5, HOW-86, HOW-102, HOW-128
    // HOW-55: codex has no switch for the operator's own config, so what it reads regardless is
    // recorded — hashed — on every attempt; a run can say what it ran with even where it cannot choose
    // HOW-80: an allowlist, never the runner's whole environment; the names (not values) and the
    // sandbox the thread opens are recorded with the rest of the agent's environment
    const repoPath = readWorktreeRecord(dirname(log.path))?.repo ?? cwd;
    const allowed = agentEnvironment("codex", repoPath !== undefined ? (opts.agentEnvFor?.(repoPath) ?? []) : []);
    const sandbox = codexSandbox(agentConfig?.permissionMode, opts.sandbox ?? (repoPath !== undefined ? opts.sandboxFor?.(repoPath) : undefined));
    log.append({ type: "agent-environment", node: nodeId, visit, harness: "codex", setting_sources: null, inherits_user: true,
      permission_mode: sandbox, env_names: allowed.names,
      developer_instructions: CODEX_SKILL_INSTRUCTIONS,
      files: environmentFiles("codex", effectiveCwd(log.path, cwd), true) });
    const prompt = renderedPrompt ?? ""; // exactly what rendered_hash covers (system-map 0.1)

    // ChatGPT app connectors (codex's `apps` feature: Linear, Notion… as `codex_apps` MCP tools)
    // are off for a run: they live on the operator's ChatGPT login, and when that lapses every
    // call parks the run on a "reconnect" ask nobody headless can answer — a publish step hit it
    // twice in one visit. The operator's own codex keeps them; the override is per spawn.
    const proc = Bun.spawn([opts.binary ?? "codex", "app-server", "-c", "features.apps=false"], {
      cwd: effectiveCwd(log.path, cwd) ?? dirname(log.path),
      env: allowed.env,
      stdin: "pipe",
      stdout: "pipe",
      stderr: "pipe", // verbose traces incl. full system prompts — file only, never UI
      detached: true, // HOW-38: a stuck or timed-out turn ends the whole group
    });
    const stderrChunks: string[] = [];
    const stderrDone = (async () => {
      for await (const c of proc.stderr) stderrChunks.push(new TextDecoder().decode(c));
    })();

    let rpcId = 0;
    const pending = new Map<number, { resolve: (result: any) => void; reject: (err: Error) => void; method: string }>();
    const request = (method: string, params: unknown): Promise<any> => {
      const id = ++rpcId;
      // HOW-98: a guarded write; a request that never reached the pipe fails now rather than
      // waiting for a reply that cannot come
      if (!writeFrame(proc.stdin, JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n"))
        return Promise.reject(new Error(`the harness exited before ${method} could be sent`));
      idle.start(); // HOW-97: from the first request on, silence is counted
      return new Promise((resolve, reject) => pending.set(id, { resolve, reject, method }));
    };

    let index = 0;
    let accumulated = "";
    let finalMessage: string | undefined;
    let turnDone: () => void = () => {}; // reassigned when the turn begins
    /** HOW-34: codex reports THREAD totals; each turn records the delta from the last one */
    let totals: TurnUsage | undefined;
    let totalsBefore: TurnUsage | undefined;
    const turnUsages: Array<TurnUsage | undefined> = [];
    let turn = 0; // HOW-34: 1 for the attempt's turn, 2 for the outputs repair
    /**
     * Two different things, deliberately NOT one variable (they were, and it made the repair
     * guard below read as a missing check):
     *   rpcFault  — an error RESPONSE to one of our own requests: the app-server refused us,
     *               so the thread is not in a state worth asking anything else of.
     *   notice    — an error NOTIFICATION. Codex emits these for startup noise (expired MCP
     *               server auth, observed live) and keeps working, so it is not fatal on its
     *               own; only a turn that never completes is.
     */
    let rpcFault: string | undefined;
    let notice: string | undefined;
    let turnCompleted = false;
    /** HOW-97: codex's message when it answered one of our requests with an error (the attempt's end) */
    let refused: string | undefined;
    /** HOW-14: codex's own message for a turn that completed with status "failed" */
    let turnFailed: string | undefined;
    /** HOW-14: codex said the context window filled (on the failed turn, or an error notice) */
    let contextExceeded = false;
    /**
     * The exit code the app-server reached ON ITS OWN. Read before the `finally` kills it,
     * because a kill would overwrite it and make "we shut it down" look like "it crashed".
     * null therefore means it was still alive, which is the normal path.
     */
    let selfExit: number | null = null;
    const chunk = (kind: "text" | "thinking" | "tool_call" | "tool_result", content: string, tool?: { id?: string; name?: string; input_hash?: string; is_error?: boolean }) =>
      log.stream({
        type: "chunk", node: nodeId, visit, turn: Math.max(turn, 1), index: index++, kind, content, tool_id: tool?.id, tool_name: tool?.name,
        ...(tool?.input_hash !== undefined ? { input_hash: tool.input_hash } : {}),
        ...(tool?.is_error !== undefined ? { is_error: tool.is_error } : {}),
      });
    // HOW-38: stuck detection (warn + stop; codex gets no mid-turn reminder) and the ceiling
    const watch = new ToolWatch({ harness: "codex", log, node: nodeId, visit, thresholds: opts.stuck, note: (t) => chunk("text", t), enabled: agentConfig?.stuckDetection !== false });
    // HOW-97: a codex turn always has a ceiling — the node's, else the default
    const ceilingMs = agentConfig?.turnTimeoutMs ?? opts.turnTimeoutMs ?? DEFAULT_TURN_TIMEOUT_MS;
    const ceiling = new TurnCeiling(ceilingMs, () => killGroup(proc.pid));
    ceiling.start();
    const idleMs = opts.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS;
    const idle = new IdleWatch(idleMs, () => killGroup(proc.pid));
    /** HOW-97: tool calls in flight (ours and sub-agents'); the idle watch holds while any is open */
    const openTools = new Set<string>();
    const toolOpened = (id: string) => { if (openTools.size === 0) idle.pause(); openTools.add(id); };
    const toolClosed = (id: string) => { if (openTools.delete(id) && openTools.size === 0) idle.resume(); };

    let harnessGone = false;
    void proc.exited.then(() => { harnessGone = true; }, () => { harnessGone = true; });
    /** the thread this attempt opened; a notification from any other thread is a sub-agent's */
    let ownThread: string | undefined;
    /** a park that ended without an answer is a FAILED attempt with a stated cause, never a hang */
    let stopped: string | null = null;

    /** the one wait behind every kind of park: durable ask, notify, poll for the reply */
    const awaitOperator = async (
      reason: string,
      ask: Record<string, unknown>,
    ): Promise<{ ok: true; reply: string; answers?: unknown } | { ok: false; reason: string }> => {
      // HOWDAH_STUB / HOWDAH_NOTIFY=off silence this ring inside osNotifier (HOW-106)
      const center = new AttentionCenter(opts.attentionDir, opts.notifiers ?? [osNotifier], { viewerBase: opts.viewerBase });
      // durable BEFORE delivered (engine/attention.ts): the record outlives a kill -9
      const raised = log.append({ type: "attention-raised", node: nodeId, visit, reason, ask });
      ceiling.pause(); // a human's thinking time is not the agent's (HOW-38)
      idle.pause(); // nor is it silence from the harness (HOW-97)
      await center.raise({ run: runId, node: nodeId, visit, reason }).catch(() => {});
      const deadline = opts.askTimeoutMs === undefined ? null : Date.now() + opts.askTimeoutMs;
      for (;;) {
        await Bun.sleep(opts.askPollMs ?? 400);
        const resolved = readLog(log.path).find((e) => e.type === "attention-resolved" && e.seq > raised.seq && e.node === nodeId && e.visit === visit); // HOW-73: a sibling branch may be asking too
        if (resolved && resolved.type === "attention-resolved") {
          ceiling.start();
          idle.resume();
          return { ok: true, reply: (resolved.reply ?? "").trim(), answers: resolved.answers };
        }
        if (harnessGone) return { ok: false, reason: `the harness exited while it was waiting for you to answer: ${reason}` };
        if (deadline !== null && Date.now() > deadline) return { ok: false, reason: `nobody answered within the configured wait: ${reason}` };
      }
    };

    const send = (frame: string): boolean => writeFrame(proc.stdin, frame); // HOW-98: EPIPE-guarded

    /** a permission: command, file change, or (0.162.1) an extra permission profile */
    const answerApproval = async (rpcRequestId: string, toolName: string, input: unknown) => {
      const got = await awaitOperator(`${toolName} needs approval`, { kind: "codex_approval", request_id: rpcRequestId, tool_name: toolName, input });
      if (!got.ok) { stopped = got.reason; killGroup(proc.pid); return; } // nothing answers a dead park: end the turn
      const allow = isAllowReply(got.reply);
      if (!allow) watch.markDenied(String((input as { id?: unknown } | null)?.id ?? ""));
      if (toolName === "permissions") send(buildCodexPermissionsResponse(rpcRequestId, allow ? (input as { permissions?: unknown }).permissions : {}));
      else send(buildCodexApprovalResponse(rpcRequestId, allow ? "approved" : "denied"));
      chunk("tool_result", allow ? "approval granted" : `approval denied: ${got.reply}`, { name: toolName });
    };

    /**
     * HOW-25 for codex: `request_user_input`. The questions go into the park in the shape the
     * question card draws; the answer goes back keyed by codex's OWN question ids (core/ask.ts
     * numbers them q0.. in order, so the two line up by index). A payload the model cannot
     * read is refused on the wire with a note, never left waiting.
     */
    const answerQuestion = async (rpcRequestId: string, raw: unknown) => {
      // HOW-125 (D8): on a graph that refuses mid-turn asks the question is refused on the wire
      // with the reason — it belongs in the step's output — and nothing parks or rings
      if (refuseAsks) {
        send(buildCodexErrorResponse(rpcRequestId, ASK_IN_OUTPUT_REFUSAL));
        chunk("text", "\n[codex asked the operator mid-turn — refused: this step asks its question in its output]");
        return;
      }
      const questions = normalizeAskPayload(raw);
      const ownIds = ((raw as { questions?: Array<{ id?: unknown }> } | null)?.questions ?? []).map((q) => (typeof q?.id === "string" ? q.id : null));
      if (!questions || ownIds.some((id) => id === null)) {
        send(buildCodexErrorResponse(rpcRequestId, "howdah could not read the request_user_input questions"));
        chunk("text", "\n[codex asked a question howdah could not read — refused on the wire]");
        return;
      }
      const got = await awaitOperator(askReason(questions), { kind: "user-question", request_id: rpcRequestId, tool_name: "request_user_input", questions });
      if (!got.ok) { stopped = got.reason; killGroup(proc.pid); return; } // nothing answers a dead park: end the turn
      const answers = validateAnswers(questions, got.answers) ?? parseFreeTextAnswer(questions, got.reply);
      const byOwnId: Record<string, { answers: string[] }> = {};
      for (const a of answers) {
        const i = questions.findIndex((q) => q.id === a.id);
        const own = ownIds[i];
        if (own === undefined || own === null) continue;
        byOwnId[own] = { answers: [...a.selected, ...(a.other ? [a.other] : [])] };
      }
      send(buildCodexUserInputResponse(rpcRequestId, byOwnId));
      chunk("tool_result", answersToReplyText(questions, answers) || "(no answer)", { name: "request_user_input" });
    };

    /**
     * An MCP server asking the HUMAN. `url` mode is a place to go (captured: "Reconnect Linear
     * on ChatGPT…" + the link): park with both, and any reply that is not a refusal means it
     * was done. Empty-object forms ask for consent through the existing question card.
     * Other schemas remain unsupported; never invent their requested field values.
     */
    const answerElicitation = async (ev: { id: string; server: string; mode: string; message: string; url?: string; requestedSchema?: unknown }) => {
      const schema = ev.requestedSchema as Record<string, unknown> | null | undefined;
      const confirmation = ev.mode === "form" && schema?.type === "object"
        && Object.keys(schema).every((k) => ["type", "properties", "required", "additionalProperties", "title", "description", "$schema"].includes(k))
        && schema.properties !== null && typeof schema.properties === "object"
        && !Array.isArray(schema.properties) && Object.keys(schema.properties).length === 0
        && (schema.required === undefined || (Array.isArray(schema.required) && schema.required.length === 0));
      if (confirmation) {
        const questions = normalizeAskPayload({ questions: [{
          header: ev.server, question: ev.message,
          options: [{ label: "Allow", description: "Allow this MCP request." }, { label: "Deny", description: "Decline this MCP request." }],
        }] })!;
        const got = await awaitOperator(askReason(questions), { kind: "user-question", request_id: ev.id, tool_name: "mcp-elicitation", questions });
        if (!got.ok) { stopped = got.reason; killGroup(proc.pid); return; }
        const answers = validateAnswers(questions, got.answers) ?? parseFreeTextAnswer(questions, got.reply);
        const accept = answers.length === 1 && answers[0]!.selected.length === 1
          && answers[0]!.selected[0] === "Allow" && !answers[0]!.other;
        send(buildCodexElicitationResponse(ev.id, accept ? "accept" : "decline", accept ? {} : undefined));
        chunk("tool_result", accept ? "elicitation accepted" : "elicitation declined", { name: ev.server });
        return;
      }
      if (ev.mode !== "url") {
        send(buildCodexElicitationResponse(ev.id, "decline"));
        chunk("text", `\n[${ev.server} asked for a ${ev.mode} form howdah cannot draw — declined: ${ev.message}]`);
        return;
      }
      const reason = `${ev.server} needs you: ${ev.message}${ev.url ? ` ${ev.url}` : ""}`;
      const got = await awaitOperator(reason, { kind: "mcp-elicitation", request_id: ev.id, server: ev.server, mode: ev.mode, message: ev.message, url: ev.url });
      if (!got.ok) { stopped = got.reason; killGroup(proc.pid); return; } // nothing answers a dead park: end the turn
      const accept = !isDenyReply(got.reply);
      send(buildCodexElicitationResponse(ev.id, accept ? "accept" : "decline"));
      chunk("tool_result", accept ? `elicitation accepted: ${got.reply || "done"}` : `elicitation declined: ${got.reply}`, { name: ev.server });
    };

    /**
     * What a sub-agent thread's notification contributes: its tool calls, so the transcript
     * and the HOW-38 stuck detector see work that is really happening (names unchanged, so
     * log/trajectory.ts classifies them like any other), and its finished message as a note
     * naming the thread. Never a text delta — three threads' deltas interleave word by word —
     * and never a turn end, which is the hang-then-fail this guards against.
     */
    const subagent = (raw: Record<string, any>, from: string) => {
      const tag = `sub-agent ${from.slice(0, 8)}`;
      if (raw.method === "item/completed" && raw.params?.item?.type === "agentMessage") {
        const text = String(raw.params.item.text ?? "").trim();
        if (text) chunk("text", `\n[${tag} reported]\n${text}\n`);
        return;
      }
      for (const ev of mapCodexEvent(raw)) {
        if (ev.type === "tool_call") {
          const summary = JSON.stringify(ev.input).slice(0, 400);
          chunk("tool_call", summary, { id: ev.id, name: ev.name, input_hash: watch.call(ev.id, ev.name, ev.input, summary) });
          toolOpened(`${from}:${ev.id}`);
        } else if (ev.type === "tool_result") {
          toolClosed(`${from}:${ev.id}`);
          chunk("tool_result", ev.content.slice(0, 400), { id: ev.id, ...(ev.is_error !== undefined ? { is_error: ev.is_error } : {}) });
          if (watch.result(ev.id, ev.is_error === true, ev.content)?.kind === "stop") killGroup(proc.pid);
        } else if (ev.type === "error") {
          chunk("text", `\n[${tag} notice: ${ev.message}]`);
        }
      }
    };

    const parser = new JsonlChunkParser();
    const pump = (async () => {
      for await (const bytes of proc.stdout) {
        for (const record of parser.push(bytes)) {
          if (!record.ok) continue;
          const raw = record.value as Record<string, any>;
          idle.touch(); // HOW-97: the app-server said something

          // RPC responses to our requests; an error REJECTS (HOW-97), it is not a result
          if (raw.id !== undefined && raw.method === undefined) {
            const waiting = pending.get(Number(raw.id));
            pending.delete(Number(raw.id));
            if (raw.error) {
              rpcFault = String(raw.error.message ?? "codex rpc error");
              waiting?.reject(new CodexRpcError(waiting.method, rpcFault));
            } else waiting?.resolve(raw.result);
            continue;
          }
          // a notification from a thread we did not open is a sub-agent's (header comment)
          const from = raw.method !== undefined && raw.id === undefined ? raw.params?.threadId : undefined;
          if (typeof from === "string" && ownThread !== undefined && from !== ownThread) {
            subagent(raw, from);
            continue;
          }
          // capture the completed agent message for the outputs contract
          if (raw.method === "item/completed" && raw.params?.item?.type === "agentMessage")
            finalMessage = String(raw.params.item.text ?? "");
          if (raw.method === "thread/tokenUsage/updated") {
            const t = raw.params?.tokenUsage?.total;
            if (t) totals = codexUsage(t);
          }
          // turn/completed is handled after mapping, where turn_end says whether it FAILED

          for (const ev of mapCodexEvent(raw)) {
            switch (ev.type) {
              case "text_delta":
                accumulated += ev.text;
                chunk("text", ev.text);
                break;
              case "tool_call": {
                const summary = JSON.stringify(ev.input).slice(0, 400);
                chunk("tool_call", summary, { id: ev.id, name: ev.name, input_hash: watch.call(ev.id, ev.name, ev.input, summary) });
                ran.call(ev.id, ev.name, ev.input);
                toolOpened(ev.id);
                break;
              }
              case "tool_result":
                toolClosed(ev.id);
                chunk("tool_result", ev.content.slice(0, 400), { id: ev.id, ...(ev.is_error !== undefined ? { is_error: ev.is_error } : {}) });
                ran.result(ev.id, ev.content);
                if (watch.result(ev.id, ev.is_error === true, ev.content)?.kind === "stop") killGroup(proc.pid);
                break;
              case "permission_request":
                if (ev.requires_user_interaction) await answerQuestion(ev.id, ev.input);
                else await answerApproval(ev.id, ev.tool_name, ev.input);
                break;
              case "elicitation":
                await answerElicitation(ev);
                break;
              case "unsupported_request":
                // answered, not ignored: an unanswered request holds the turn open forever
                send(buildCodexErrorResponse(ev.id, `howdah does not handle ${ev.method}`));
                chunk("text", `\n[codex asked for ${ev.method}, which howdah does not handle — refused on the wire]`);
                break;
              case "rate_limit":
                log.append({ type: "allowance", harness: "codex", state: ev.state, remaining: ev.remaining, resets_at: ev.resets_at, raw: ev.raw });
                break;
              case "turn_end":
                turnCompleted = true;
                if (ev.error !== undefined) turnFailed = ev.error;
                if (ev.context_exceeded) contextExceeded = true;
                turnDone();
                break;
              case "context_compacted":
                chunk("text", compactionNote(ev.trigger, ev.pre_tokens));
                break;
              case "error":
                if (ev.context_exceeded) contextExceeded = true;
                // NOT fatal: codex emits error notifications for startup noise (expired
                // MCP server auth, observed live) and keeps working. Record it; the turn
                // fails only if it never completes.
                chunk("text", `\n[codex notice: ${ev.message}]`);
                notice = ev.message;
                break;
            }
          }
        }
      }
      turnDone(); // stream closed
      // a killed app-server (HOW-38) answers nothing more: release every request still waiting
      for (const { resolve } of pending.values()) resolve(undefined);
      pending.clear();
    })();

    try {
      await request("initialize", { clientInfo: { name: "howdah", version: "0.0.1" } });
      const thread = await request("thread/start", {
        cwd: effectiveCwd(log.path, cwd) ?? dirname(log.path),
        approvalPolicy: "on-request",
        sandbox,
        developerInstructions: CODEX_SKILL_INSTRUCTIONS,
        ...((agentConfig?.model ?? opts.model) ? { model: agentConfig?.model ?? opts.model } : {}),
      });
      const threadId = thread?.threadId ?? thread?.thread?.id;
      if (!threadId) throw new Error(`thread/start gave no threadId: ${JSON.stringify(thread).slice(0, 200)}`);
      ownThread = String(threadId);

      const runTurn = async (text: string): Promise<void> => {
        turn++;
        const done = new Promise<void>((r) => (turnDone = r));
        await request("turn/start", {
          threadId,
          input: [{ type: "text", text }],
          ...((agentConfig?.effort ?? opts.effort) ? { effort: agentConfig?.effort ?? opts.effort } : {}),
        });
        await done;
        turnUsages[turn - 1] = usageDelta(totals, totalsBefore);
        totalsBefore = totals;
      };

      await runTurn(prompt);

      // One repair turn on the SAME thread when the contract is missing — the work is already
      // done there, so this is far cheaper than parking and re-running the node. Guarded the
      // way THIS harness decides failure: the turn completed (claude's equivalent is
      // !turnError, because for claude any turn error fails the attempt) and the app-server
      // did not fault on us. A mere notice must not skip the repair, or benign startup noise
      // would park a run whose work is already done.
      const firstParse = writeKeys.length ? parseOutputs(finalMessage ?? accumulated, writeKeys, check) : { ok: true as const };
      if (turnCompleted && turnFailed === undefined && !rpcFault && writeKeys.length && !firstParse.ok) {
        // HOW-51: a value the outputs check refused is named, so the repair fixes THAT
        const refused = "refused" in firstParse && firstParse.refused ? firstParse.problem : undefined;
        chunk("text", refused ? `\n[outputs refused — ${refused} — asking again]` : "\n[outputs object missing — asking for it]");
        finalMessage = undefined;
        accumulated = "";
        await runTurn(buildRepairInstruction(writeKeys, refused));
      }
    } catch (err) {
      // HOW-97: codex REFUSED a request (turn/start with a model it does not take, a spent
      // quota…): the attempt fails below with codex's own words, never by waiting
      if (err instanceof CodexRpcError) refused = err.codexMessage;
      // HOW-38: an app-server WE killed fails whatever it was doing; that is the timeout or the
      // stuck streak speaking, reported below — anything else is a real fault
      else if (!ceiling.fired && !idle.fired && !watch.stopped && !stopped) throw err;
    } finally {
      ceiling.clear();
      idle.clear();
      selfExit = proc.exitCode; // non-null here = it died before we asked it to
      // HOW-98: the app-server and everything it started (MCP servers, a dev server a command
      // left running) end with the attempt; a server that ignores SIGTERM is SIGKILLed, so the
      // await is bounded
      await endGroup(proc.pid, proc.exited, opts.killGraceMs);
      await pump.catch(() => {});
      await stderrDone.catch(() => {});
      if (stderrChunks.length)
        writeFileSync(join(dirname(log.path), `codex-${nodeId.replace(/[^\w.-]/g, "_")}-v${visit}.stderr.log`), stderrChunks.join(""));
    }

    // one turn-finalized per turn started (at least one: a thread that died before its first
    // turn still finalizes, with whatever codex had reported — or nothing, which reads unknown)
    for (let t = 1; t <= Math.max(turn, 1); t++)
      log.append({ type: "turn-finalized", node: nodeId, visit, turn: t, usage: turnUsages[t - 1] ?? (t === Math.max(turn, 1) ? usageDelta(totals, totalsBefore) : undefined) });
    // HOW-38: WE ended it — before the startup check, whose exit reading would be ours
    if (ceiling.fired) {
      const reason = turnTimeoutReason(ceilingMs);
      chunk("text", `\n[${reason}]`);
      return { status: "failed", writes: {}, reason, code: "turn-timeout" };
    }
    if (idle.fired) {
      const reason = idleTimeoutReason(idleMs);
      chunk("text", `\n[${reason}]`);
      return { status: "failed", writes: {}, reason, code: "turn-timeout" };
    }
    if (watch.stopped) {
      const reason = stuckReason(watch.stopped);
      chunk("text", `\n[${reason}]`);
      return { status: "failed", writes: {}, reason, code: "stuck" };
    }
    // a park that ended without an answer: the stated cause, before any reading of the exit
    if (stopped) {
      chunk("text", `\n[${stopped}]`);
      return { status: "failed", writes: {}, reason: stopped };
    }
    // an app-server that died without ever answering us did not start: name the cause
    // (usually "not logged in") rather than reporting a stream that ended
    const startup = classifyHarnessExit({
      harness: opts.binary ?? "codex",
      exitCode: selfExit,
      stderr: stderrChunks.join(""),
      sawOutput: index > 0 || turnCompleted || rpcFault !== undefined,
    });
    if (startup) {
      chunk("text", startup.note);
      return { status: "failed", writes: {}, reason: startup.reason, code: startup.code };
    }
    // HOW-14: a context window that filled — on a failed turn, or a stream that ended without
    // one after codex said so — is its own park, never an outputs complaint or an allowance hop
    if (contextExceeded && (turnFailed !== undefined || !turnCompleted)) {
      const failure = contextExhaustedFailure("codex");
      chunk("text", failure.note);
      return { status: "failed", writes: {}, reason: failure.reason, code: failure.code };
    }
    if (turnFailed !== undefined) {
      // HOW-76: a 401 from a harness that did start is a login problem, not a failed attempt
      const failure = turnErrorFailure("codex", turnFailed);
      chunk("text", failure.note);
      return { status: "failed", writes: {}, reason: failure.reason, code: failure.code };
    }
    // HOW-97: a refused request ends the attempt even if a turn/completed raced in behind it
    if (!turnCompleted || refused !== undefined) {
      const why = refused ?? rpcFault ?? notice ?? "app-server stream ended before turn/completed";
      const failure = turnErrorFailure("codex", why);
      chunk("text", failure.note);
      return { status: "failed", writes: {}, reason: failure.reason, code: failure.code };
    }
    const parsed = parseOutputs(finalMessage ?? accumulated, writeKeys, check);
    if (!parsed.ok) {
      chunk("text", `\n[output contract violation: ${parsed.problem}]`);
      return { status: "failed", writes: {}, reason: `output contract violation: ${parsed.problem}` };
    }
    return { status: "succeeded", writes: parsed.writes };
  };
}
