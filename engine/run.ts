/**
 * Engine assembly (T8): routing, visits/maxVisits, exactly-once side effects (OV-1),
 * run pinning (OV-2), resume-by-replay (R7).
 *
 * The engine owns the loop; EXECUTORS own the work. An executor gets the node, its
 * declared reads (already resolved through the ContextStore), the rendered prompt for
 * agent nodes, and an `effects` handle for side-effecting steps:
 *
 *   if (!(await effects.claim("create-pr"))) { const pr = await openPr(); effects.done("create-pr", pr); }
 *
 * claim() durably records the INTENT before the effect runs and answers "has this effect
 * already been proven done?". A crash between intent and done leaves an AMBIGUOUS record;
 * resume() probes it (did the PR appear?) before any retry — the effect never runs twice.
 *
 * Pinning: at start the engine snapshots every prompt this graph consumes into
 * <dir>/prompts/ and renders ONLY from that snapshot. Accepting a revision mid-run
 * changes nothing for this run — revisions apply to new runs (OV-2).
 *
 * Render proof (system-map 0.1): renderPrompt() assembles the COMPLETE prompt — template,
 * operator suffixes, skill hint, outputs contract (core/template.ts assemblePrompt) —
 * before hashing, and logs the suffix inputs (skills, output_keys, suffix_version) so
 * reconstruction can rebuild it. Executors send `renderedPrompt` unchanged.
 *
 * Visit budgets (system-map 0.3): maxVisits counts visits above a per-node floor that a
 * reset_budgets operator-jump sets (engine/replay.ts). Visit numbers themselves never reset.
 *
 * Park codes + replies (system-map 0.2): every park carries a machine-readable `code`
 * alongside its free-text reason; engine/control.ts decides per code what an operator
 * reply may do. A reply to a failed agent attempt reaches the retried prompt through the
 * replay-derived replyNote, assembled after the jump suffix (core/template.ts).
 *
 * Context exhaustion (HOW-14): an agent attempt that died because its context window filled
 * parks `context-exhausted` and NEVER takes the allowance hop — another harness does not make
 * a context window bigger, and its own fresh visit would start from nothing. The next attempt
 * of that node is rendered with a re-entry briefing (suffix v4) derived from the log
 * (reentryAfterVisit), so it holds across a resume in a fresh process.
 *
 * Approval (system-map 1a):
 *   - Proposal rounds (D15): when a node's successful write lands on an approval node's
 *     `proposal` key, the graph's validateProposal hook checks it (a refusal fails the
 *     attempt with the validator's message, logged as node-finished.refused, and the node's
 *     next attempt renders it — suffix v3, system-map 1c), then `ghost-proposed` is appended BEFORE that
 *     node's node-finished, with proposal_id = the event's own seq.
 *   - Awaiting (D4/3A): an approval executor returns `awaiting` while nobody has decided.
 *     The attempt ends "failed" in the ContextStore (veiled cleared keys come back), NO
 *     node-finished is logged, and the run parks `awaiting-approval`. Replay therefore keeps
 *     the node mid-flight and resume re-attempts the same visit — logging node-finished here
 *     would let a restart route onward on the previous visit's decision.
 *   - The `requires` gate (D3/2A, D18) is a pre-start check beside maxVisits: before
 *     node-started, so a refusal consumes no visit. `jump` can move a stopped run straight
 *     past the approval node; this is what stops it. It reads decision EVENTS only
 *     (engine/slice-decision.ts), never attention-resolved, because resume() auto-resolves.
 *   - Redesign seeding (D22): when an approval node's `redesignTo` node succeeds, the engine
 *     sets that approval's feedback key to the unconsumed redesign messages (else []). The
 *     key is engine-owned on that node — a value the executor wrote for it is replaced.
 *   - readOnly (D6/5A) is a hard constraint in resolveAgentConfig: always "plan".
 *   - One runner per run: start()/resume() hold `runner.pid` as a lockfile for the whole
 *     loop (engine/control.ts claimRunner) and return `busy` if another live runner has it —
 *     `up`, a decision route and a manual resume racing on one run start exactly one loop.
 *   - A graph with an approval node only runs in a git work tree: the fingerprint is what
 *     an approval binds to, and "no fingerprint" must never compare equal.
 *
 * Parallel steps (HOW-73): one attempt of a step is `runStep` — shared by the sequential loop
 * and every branch of a `parallel` node, so a branch has exactly a sequential step's budgets,
 * gates, effects and retries. `runStep` RETURNS a park rather than appending it; the loop
 * appends at once (a sequential run logs exactly what it did before), `runParallel` once for
 * the whole step after the running siblings have finished. See runParallel for resume.
 */
import { assetRoot } from "../install/assets";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { agentConfigOf, hasTools, independentHarness, inputKeys, isReviewerNode, nodeReads, resolveAgentConfigLayers, questionKey, seededInputs, type Graph, type NodeDef, type EdgeDef, type AgentConfig, type ApprovalNodeDef, type Harness, type ParallelNodeDef } from "../core/graph";
import { basename } from "node:path";
import { ContextStore } from "../core/context";
import { GRAPH_HASH_VERSION, INPUTS_NODE, contextDeclarations, describeShapeChange, expectedGraphHash, graphHash, graphHashVersion, graphShape, pinGraph, pinnedGraph, readPinnedShape, startedGraphHash } from "./graph-pin";
import { DEFAULT_CONTEXT_CAP, RENDER_VERSION, SUFFIX_VERSION, assemblePrompt, renderTemplate, renderedHash, skillsForHarness, splitFrontMatter } from "../core/template";
import { outputTypesFor, type OutputTypes } from "../core/output-types";
import { defaultHarness, fallbackWalk, harnessNames, harnessSpec, isHarness, type HarnessName } from "../core/harnesses";
import { EventLog } from "../log/write";
import { runInterventions } from "../log/intervention";
import type { LoggedEvent, ParkCode, RunEvent, RunOutcome } from "../log/events";
import { ACCEPTANCE_KEY, asAcceptance, disclosesAcceptance, evidenceSources, notProven, unmetCriteria, unprovable, type AcceptanceRow } from "../core/acceptance";
import { waivedCriteria } from "./acceptance-decision";
import { scopeForReview } from "./repair-scope";
import { softStopState, stopResumeFor, undeliveredSteers } from "./steer-state";
import { previousTree, sameTrees } from "./no-progress";
import { replayState, effectKey, parallelProgress, type AnswerNote, type ReplayedState } from "./replay";
import type { PromptId } from "../core/prompt-ids";
import { proposalHash } from "../core/proposal";
import { describeFingerprintChange, fingerprint, headTree, worktreeTree, type Fingerprint } from "./reconcile";
import { effectiveCwd } from "./executors/worktree-record";
import { pinnableText, promptReader } from "../prompts/pin";
import { currentProposal, findDecision, isApproved, nextSeq, pendingRedesigns, readBase } from "./slice-decision";
import { claimRunner, releaseRunner, type RunnerHolder } from "./control";
import { noUsableFallbackReason, rateLimitEvidence } from "./executors/harness-failure";
import { ForgeUnreachableError } from "./executors/git";
import { deriveHandoff } from "./handoff";

/** thread chunks the engine writes itself sort after an attempt's own output */
const ENGINE_NOTE_INDEX = 9998;

/** HOW-76: how long a readiness verdict (which harnesses are logged in) is trusted */
const READY_TTL_MS = 60_000;

/**
 * HOW-76: the reason a failed attempt ended with, as the engine wrote it into the attempt's own
 * note (`\n[failed: <reason>]` at ENGINE_NOTE_INDEX) — the executor's verdict, never the agent's
 * transcript. Read from the log, so a resume in a fresh process sees what this one saw.
 */
function attemptFailureReason(events: readonly LoggedEvent[], node: string, visit: number): string | undefined {
  const note = events.filter((e) => e.type === "chunk" && e.node === node && e.visit === visit && e.index === ENGINE_NOTE_INDEX).at(-1);
  if (note?.type !== "chunk") return undefined;
  const m = note.content.match(/^\n?\[failed: ([\s\S]*)\]$/);
  return m?.[1];
}
const ENGINE_FAILURE_INDEX = 9999;

export interface EffectsHandle {
  /** record intent; returns true if this effect is already proven done (skip it) */
  claim(effect: string): boolean;
  done(effect: string, result?: unknown): void;
}

export interface ExecArgs {
  nodeId: string;
  def: NodeDef<any>;
  visit: number;
  attemptId: string;
  /** the run's working directory, when it has one */
  cwd?: string;
  /** the run id (the run directory's name) */
  runId: string;
  /** the run's event log — executors append chunk/allowance events as they stream */
  log: EventLog;
  /** declared reads, resolved */
  reads: Record<string, unknown>;
  /**
   * agent nodes: the COMPLETE prompt to send, byte-for-byte what rendered_hash covers
   * (already logged as prompt-rendered). Send it unchanged — never append (system-map 0.1).
   */
  renderedPrompt?: string;
  /**
   * agent nodes (HOW-102): each typed write's kind and choices, from the graph's field registry —
   * the same types the rendered contract stated, so the outputs check refuses what does not fit
   */
  outputTypes?: OutputTypes;
  /** agent nodes: resolved execution config (run override → node → graph default) */
  agentConfig?: AgentConfig;
  effects: EffectsHandle;
  /**
   * wait nodes with a `backoff` (HOW-57, G5): how many polls in a row the node that led here
   * reported nothing new — derived from the log by waitStreak(), so a resume backs off the same
   */
  waitStreak?: number;
  /**
   * HOW-125 (D8): the graph refuses mid-turn harness asks (GraphDef.midTurnAsks) — an agent
   * executor answers one itself with ASK_IN_OUTPUT_REFUSAL and never parks.
   */
  refuseAsks?: true;
}

export interface AttemptResult {
  /** "awaiting" (approval nodes only, system-map 1a): undecided — park without finishing */
  status: "succeeded" | "failed" | "awaiting";
  writes: Record<string, unknown>;
  /** why: the park reason for failed/awaiting, a thread note for a succeeded stale outcome */
  reason?: string;
  /**
   * the park code for a failed attempt, when the executor knows something the engine cannot
   * see — an auth failure is the harness's problem, not the attempt's, and the operator needs
   * a different verb for it. Defaults to "attempt-failed".
   */
  code?: ParkCode;
  /** engine-set (system-map 1c): the graph refused this attempt's proposal — logged on node-finished */
  refused?: string;
}

export type Executor = (args: ExecArgs) => Promise<AttemptResult>;

export type ProbeVerdict = "happened" | "not-happened" | "unknown";

export interface EngineOpts {
  /** run directory: run.jsonl + pinned prompts/ live here */
  dir: string;
  executors: Partial<Record<"agent" | "command" | "worktree" | "wait" | "approval", Executor>>;
  /** source prompt dir to pin from (defaults to repo prompts/) */
  /**
   * Where prompts are read from at pin time. An ARRAY is a search path, tried in order, so a
   * local graph's prompts (`$HOWDAH_HOME/prompts`) resolve before the repo's without the
   * engine knowing which graphs are local.
   */
  promptsDir?: string | string[];
  /**
   * HOW-133: raw prompt-file texts by id, consulted BEFORE `promptsDir` at pin time. A local
   * graph written as DOT keeps each step's instructions in its own directory, under the step
   * file's name rather than `<id>.md`, so the loader hands them over as data. Pinning, hashing
   * and reconstruction are unchanged: the run dir still gets `<id>.md`, and renders only from it.
   */
  inlinePrompts?: Readonly<Record<string, string>>;
  /**
   * HOW-138: the directory a graph written as DOT was compiled from — `graph.dot` and its step
   * files, by file name, as the loader read them. Copied into the run dir at START (`graph/`,
   * beside graph.json) so `--graph pinned` can rebuild from what was written; never read on
   * resume, and not an input to `graph_hash`.
   */
  graphFiles?: Readonly<Record<string, string>>;
  /** resolve an ambiguous side effect on resume: did it actually happen? */
  probe?: (node: string, effect: string, attemptId: string) => Promise<ProbeVerdict>;
  /** loop guard — perpetual graphs park here instead of spinning forever */
  maxSteps?: number;
  clock?: () => Date;
  /** where the run works (worktree or plain folder) — stamped on run-started */
  cwd?: string;
  folderKind?: "repo" | "plain";
  /** HOW-18: the operator's display label, already normalized — stamped on run-started */
  name?: string;
  /** HOW-23: the run that launched this one — stamped on run-started as lineage, never routed on */
  parent?: string;
  /** runs before every non-terminal node — the reconciler's seat (A6.1) */
  beforeNode?: (nodeId: string, def: NodeDef<any>) => Promise<void>;
  /** run-level agent overrides — beat node settings, which beat graph defaults */
  overrides?: AgentConfig;
  /** HOW-39: the workspace's diagnostics command for a repo path (config.json, read by the caller) */
  diagnosticsCommandFor?: (repoPath: string) => string | undefined;
  /** UI tuning overlay: per-node beats TS node; graph-level beats TS defaults */
  tuning?: { defaults?: AgentConfig; nodes?: Record<string, AgentConfig> };
  /**
   * HOW-17: the operator's harness settings from config.json, read from disk by the caller
   * (cli/main.ts) so core/ and the engine stay free of config loading. `default` is the
   * harness a node with no declared one runs on; `fallbackChain` is the order an exhausted
   * harness hands off along. Both are names, validated in core/harnesses.ts — a typo in
   * config.json is ignored rather than fatal.
   *
   * HOW-86: `independentReviewers` (config.json, default on) moves a reviewer step onto another
   * family's harness, and `ready` says which harnesses are set up (logged in) — asked lazily,
   * only when a reviewer step is resolved, and at most once per Engine. No `ready` means no
   * second harness is known to be set up, which is today's behaviour.
   */
  harnesses?: { default?: string; fallbackChain?: string[]; independentReviewers?: boolean; ready?: () => readonly HarnessName[] };
  /** operator control, read at every node boundary — pause/abort land between attempts */
  control?: () => "pause" | "abort" | null;
  /** HOW-69: how the forge-read retry waits out its backoff — injectable so tests do not sleep */
  sleep?: (ms: number) => Promise<void>;
  /**
   * runs with the loop's result while the runner lock is STILL held (system-map 1a review) —
   * where the CLI raises a park's durable attention, so a runner that starts right after
   * this one (a decision's wake) always sees, and can clear, that attention
   */
  whileHeld?: (result: RunState) => Promise<void>;
}

export type RunState =
  | { state: "finished"; outcome: "success" | "failed" | "aborted" }
  | { state: "parked"; node: string; reason: string; code: ParkCode }
  | { state: "paused"; node: string }
  /** another live runner holds this run (engine/control.ts claimRunner): nothing was done */
  | { state: "busy"; holder: RunnerHolder };

export class EngineError extends Error {}

/** a park decided but not yet logged — runStep returns one, its caller appends it (HOW-73) */
interface Park {
  node: string;
  visit: number;
  code: ParkCode;
  reason: string;
  /** what the park asks, logged on attention-raised (HOW-125: `{kind: "answer", question}`) */
  ask?: unknown;
}

/** what one attempt of a step came to (Engine.runStep) */
/**
 * HOW-89: a SUCCEEDED step's `node-finished` is returned, not appended — the caller writes it in
 * one `appendAll` with what follows it (the `edge-taken`, or the park), so replay can never see a
 * finished step with nothing after it from a run written after this change.
 */
type StepOutcome = { kind: "done"; finished: RunEvent } | { kind: "retry" } | { kind: "park"; park: Park; finished?: RunEvent };

/** a proposal a node just wrote, validated, waiting to be logged as a round */
interface ProposalRound {
  approvalId: string;
  approval: ApprovalNodeDef<any>;
  proposal: unknown;
  manifestHash: string | null;
  fingerprint: Fingerprint;
}

/**
 * THE agent-config resolution — run override → UI node tuning → TS node → UI graph tuning →
 * TS graph default — shared by the engine and the viewer's graph API (which passes no run
 * override), so the effective config the UI shows is the one a run gets. The layering itself
 * is core/graph.ts resolveAgentConfigLayers (first set value wins; the model is the first
 * one that fits the resolved harness; a harness that declares a permission mode always runs
 * in it). On top of it:
 *   - `fallbackHarness` is the engine's exhausted-allowance fallback (f8c8d96, generalised to
 *     an ordered chain by HOW-17): it outranks every layer, because the run has OBSERVED that
 *     harness's allowance is gone. It is any Harness the chain reached, no longer the literal
 *     "codex";
 *   - `readOnly` (system-map 1a, D6/5A) is a hard constraint applied LAST: no layer, and no
 *     fallback, can raise it above "plan" (codex maps plan to its read-only sandbox and
 *     cursor drops its auto-approve flag, so a readOnly node stays read-only wherever the
 *     chain lands it);
 *   - `defaultHarness` is config.json's `defaultHarness`, read from disk by the caller — the
 *     bottom of the stack, under the graph's own default;
 *   - `reviewers` (HOW-86) moves a REVIEWER step (core/graph.ts isReviewerNode) off the author's
 *     harness onto the first set-up, unspent harness of another family (independentHarness),
 *     unless the step declared a harness of its own. With one harness set up it changes nothing.
 *     It is applied after the layers and before the readOnly clamp, so the clamp still holds.
 */
/**
 * Where an operator pin takes over. Allowance hops and exhausted-allowance events before
 * the latest `harness-pinned` do not count: that event is the operator putting the run
 * back on a harness the chain had left. Events after it count as usual, so a fresh
 * limit still hops.
 */
export function eventsSinceHarnessPin(events: readonly LoggedEvent[]): readonly LoggedEvent[] {
  let at = -1;
  for (let i = 0; i < events.length; i++) if (events[i]?.type === "harness-pinned") at = i;
  return at < 0 ? events : events.slice(at + 1);
}

/** the harness the operator last pinned, if they have */
export function pinnedHarness(events: readonly LoggedEvent[]): Harness | undefined {
  for (let i = events.length - 1; i >= 0; i--) {
    const e = events[i];
    if (e?.type === "harness-pinned") return e.harness;
  }
  return undefined;
}

/**
 * HOW-86: reviewer independence as resolveAgentConfig takes it. `ready` is the harnesses set up
 * on this machine (logged in) — a function, so the probe runs only when a reviewer is resolved;
 * `spent` the ones this run has run out on; `chain` config.json's fallback order.
 */
export interface ReviewerIndependence {
  enabled: boolean;
  ready: () => readonly HarnessName[];
  spent?: ReadonlySet<HarnessName>;
  chain?: readonly string[];
}

export function resolveAgentConfig(
  graph: Graph<any>,
  def: Extract<NodeDef<any>, { kind: "agent" }>,
  nodeId: string,
  layers: { overrides?: AgentConfig; tuning?: EngineOpts["tuning"]; fallbackHarness?: Harness; defaultHarness?: string; reviewers?: ReviewerIndependence } = {},
): AgentConfig {
  const node: AgentConfig = agentConfigOf(def);
  const stack = [
    layers.fallbackHarness ? { harness: layers.fallbackHarness } : undefined,
    layers.overrides,
    layers.tuning?.nodes?.[nodeId],
    node,
    layers.tuning?.defaults,
    graph.def.defaults,
  ];
  const opts = { configuredDefaultHarness: layers.defaultHarness };
  let resolved = resolveAgentConfigLayers(stack, opts);
  // HOW-86: a reviewer runs on a different family from the author, unless the STEP itself chose
  // a harness (in the graph or in node tuning — an explicit per-step choice wins). Everything
  // else that picked `resolved.harness` — the allowance fallback, a run override, graph tuning,
  // the graph default, config's default — is the author's harness too, so it is what the
  // reviewer moves off. The layers are resolved again with the new harness on top, so model,
  // effort and permission mode are re-derived for it (a claude model never leaks onto codex).
  const reviewers = layers.reviewers;
  if (reviewers?.enabled && isReviewerNode(def) && node.harness === undefined && layers.tuning?.nodes?.[nodeId]?.harness === undefined && resolved.harness) {
    const to = independentHarness(resolved.harness, { ready: reviewers.ready(), ...(reviewers.spent ? { spent: reviewers.spent } : {}), ...(reviewers.chain ? { chain: reviewers.chain } : {}) });
    if (to) resolved = resolveAgentConfigLayers([{ harness: to }, ...stack], opts);
  }
  // system-map 1a (D6/5A): a hard constraint — no layer above the node can raise it. HOW-41: nor
  // can a tool ALLOWANCE (an allow list pre-approves tools, which would raise a plan-mode node);
  // a deny list only narrows, so it stays
  if (!def.readOnly) return resolved;
  // HOW-39: and a read-only node never gets the post-edit hook — it makes no edits to check
  const { tools, diagnostics: _diagnostics, ...rest } = resolved;
  return { ...rest, permissionMode: "plan", ...(tools?.deny?.length ? { tools: { deny: tools.deny } } : {}) };
}

/**
 * HOW-57 (G5): how many times in a row a wait node has been reached after its predecessor
 * reported EXACTLY what it reported the time before — 0 when the latest report is new. The
 * predecessor is whatever routed here last (`edge-taken`), and only its succeeded finishes
 * that were followed by a visit of this wait count as "in a row": anything else in between,
 * or a change in what it published, starts the streak again. Read from the log alone.
 */
export function waitStreak(events: readonly LoggedEvent[], waitNode: string): number {
  const entered = events.findLast((e) => e.type === "edge-taken" && e.to === waitNode);
  if (entered?.type !== "edge-taken") return 0;
  const from = entered.from;
  const finishes = events.filter((e) => e.type === "node-finished" && (e.node === from || e.node === waitNode));
  // newest first: from, wait, from, wait, … — the newest `from` is the report being waited on
  let streak = -1;
  let latest: string | undefined;
  let expectFrom = true;
  for (let i = finishes.length - 1; i >= 0; i--) {
    const e = finishes[i]!;
    if (e.type !== "node-finished") continue;
    if (expectFrom) {
      if (e.node !== from || e.status !== "succeeded") break;
      const writes = stableJson(e.writes);
      if (latest === undefined) latest = writes;
      else if (writes !== latest) break;
      streak++;
      expectFrom = false;
    } else {
      if (e.node !== waitNode) break;
      expectFrom = true;
    }
  }
  return Math.max(0, streak);
}

/** JSON with object keys sorted, so two equal reports compare equal whatever their key order. */
function stableJson(v: unknown): string {
  return JSON.stringify(v, (_k, x: unknown) =>
    x && typeof x === "object" && !Array.isArray(x)
      ? Object.fromEntries(Object.entries(x as Record<string, unknown>).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)))
      : x,
  );
}

/** did the run arrive at `node`'s current visit through an operator-jump (not graph routing)? */
function enteredByJump(events: readonly LoggedEvent[], node: string): boolean {
  for (let i = events.length - 1; i >= 0; i--) {
    const e = events[i]!;
    if (e.type === "operator-jump") return e.to === node;
    if (e.type === "edge-taken") return false;
  }
  return false;
}


/**
 * Failures that are never evidence of a spent allowance, whatever the transcript says, so
 * they never hop harnesses and never mark a harness spent (HOW-14, HOW-38).
 */
const NO_HOP_CODES: ReadonlySet<string> = new Set(["context-exhausted", "stuck", "turn-timeout", "paused-by-operator"]);

/**
 * HOW-43: automatic continuations of `node` in the current streak — the context-continued
 * events since its last SUCCEEDED visit or the operator's last jump. Derived from the log, so
 * a resume in a fresh process reaches the same budget state.
 */
export function contextRetriesUsed(events: readonly LoggedEvent[], node: string): number {
  let used = 0;
  for (const e of events) {
    if (e.type === "context-continued" && e.node === node) used++;
    else if (e.type === "node-finished" && e.node === node && e.status === "succeeded") used = 0;
    else if (e.type === "operator-jump") used = 0;
  }
  return used;
}

/**
 * HOW-69: the command built-ins that only READ the forge, and so may be retried when it cannot
 * be reached. `runs:await` is not here because it never throws for that — it already treats an
 * unreachable forge as "not yet" and waits (engine/executors/await.ts).
 */
const FORGE_READ_BUILTINS: ReadonlySet<string> = new Set([
  "probe:pr",
  // HOW-82: it writes, but only after every read succeeded, and a re-run finds the forge's own
  // auto-merge request and does nothing — so retrying an unreachable read is as safe as probe:pr's
  "pr:auto-merge",
]);
/** HOW-69: the waits before each automatic forge-read retry — 30s, 2m, 5m, then park */
export const FORGE_RETRY_BACKOFF_MS: readonly number[] = [30_000, 120_000, 300_000];

/**
 * HOW-69: automatic forge-read retries of `node` in the current streak — `forge-retried`
 * events since its last SUCCEEDED visit, the operator's last jump, or its last park (a park
 * the operator resumed starts a fresh budget). Derived from the log, like contextRetriesUsed.
 */
export function forgeRetriesUsed(events: readonly LoggedEvent[], node: string): number {
  let used = 0;
  for (const e of events) {
    if (e.type === "forge-retried" && e.node === node) used++;
    else if (e.type === "node-finished" && e.node === node && e.status === "succeeded") used = 0;
    else if (e.type === "attention-raised" && e.node === node) used = 0;
    else if (e.type === "operator-jump") used = 0;
  }
  return used;
}

/** "30s", "2m" — the forge-retry note's wording */
function formatDelay(ms: number): string {
  return ms % 60_000 === 0 ? `${ms / 60_000}m` : `${Math.round(ms / 1000)}s`;
}

/** A prompt file's front-matter version (1 when absent — the pre-versioning default). */
function promptVersion(raw: string): number {
  const vm = raw.match(/^version:\s*(\d+)\s*$/m);
  return vm && vm[1] !== undefined ? Number(vm[1]) : 1;
}

export class Engine {
  readonly log: EventLog;
  private readonly graph: Graph<any>;
  private readonly opts: EngineOpts;
  private ctx!: ContextStore<any>;
  private inputs: Record<string, unknown> = {};
  private visits: Record<string, number> = {};
  /**
   * system-map 0.3: per-node maxVisits floor from the latest reset_budgets operator-jump.
   * resume() sets it from replay — jumps are refused while a runner is live, so a jump always
   * reaches the engine through replay. HOW-108: runStep also moves it when it logs a visit of
   * the graph's cycleStart, by the same rule replay applies to that event.
   */
  private floors: Record<string, number> = {};
  private completedEffects = new Set<string>();
  /** rendered_hash per agent node's latest render — outcome attribution joins here */
  private lastRender = new Map<string, string>();
  /** operator-jump instruction awaiting the target node's next attempt */
  private jumpNote: { node: string; message: string } | null = null;
  /**
   * HOW-17: harnesses this run has HOPPED OFF because their allowance ran out. It holds what
   * the log cannot always say: a hop triggered by an attempt that merely READ as rate-limited
   * leaves no allowance event behind. The chain never hands work back to one of these.
   */
  private hoppedAwayFrom = new Set<Harness>();
  /** nodes granted one extra visit for the immediate fallback retry (not charged to maxVisits) */
  private pendingFallbackNodes = new Set<string>();
  /** system-map 0.2: operator reply awaiting the parked node's next attempt */
  private replyNote: { node: string; message: string } | null = null;
  /** system-map 1c review: per pinned includer, the version of each prompt it included */
  private pinnedIncludes: Record<string, Record<string, number>> = {};
  /** system-map 1c: why the node's last proposal was refused, for its next attempt (suffix v3) */
  private refusalNote: { node: string; message: string } | null = null;
  /** HOW-125: the operator's answer awaiting the asking step's next visit (suffix v12) */
  private answerNote: AnswerNote | null = null;

  constructor(graph: Graph<any>, opts: EngineOpts) {
    graph.validateOrThrow();
    this.graph = graph;
    this.opts = opts;
    this.log = new EventLog(join(opts.dir, "run.jsonl"), opts.clock);
  }

  // ---- lifecycle -------------------------------------------------------------

  async start(inputs: Record<string, unknown>): Promise<RunState> {
    return this.asRunner(() => this.startOwned(inputs));
  }

  /** Rebuild state from the log, probe ambiguous side effects, continue. */
  async resume(): Promise<RunState> {
    return this.asRunner(() => this.resumeOwned());
  }

  /** hold the run's runner lock for the whole loop; a live holder elsewhere → busy */
  private async asRunner(body: () => Promise<RunState>): Promise<RunState> {
    const busy = claimRunner(this.opts.dir);
    if (busy) return { state: "busy", holder: busy };
    try {
      const result = await body();
      // still holding the lock: a park's attention lands before any other runner can start
      // (and before a decision's wake can clear it), so it never outlives a decided round
      await this.opts.whileHeld?.(result);
      return result;
    } finally {
      releaseRunner(this.opts.dir);
    }
  }

  private async startOwned(inputs: Record<string, unknown>): Promise<RunState> {
    // HOW-115: a deterministic run id (a feature's plan, a slice's child) may be started twice —
    // a retry racing a slow first start. Decided here, UNDER the runner lock, so the second start
    // can never append a second run-started onto a log the first one began.
    if (this.log.read().some((e) => e.type === "run-started"))
      throw new EngineError(`run ${basename(this.opts.dir)} has already started — resume it instead of starting it again`);
    // an approval binds to a git fingerprint: refuse before anything is logged
    if (this.graph.approvalNodes().length > 0 && (await fingerprint(this.workCwd())) === null)
      throw new EngineError(
        `graph "${this.graph.def.name}" has an approval step, which binds the design to a git fingerprint — ` +
          `${this.opts.cwd ?? "(no folder)"} is not a git work tree`,
      );
    this.inputs = inputs;
    const { pinned, includes } = this.pinPrompts();
    this.pinnedIncludes = includes;
    // HOW-90: the graph is pinned beside the prompts, and its hash goes on the record
    pinGraph(this.opts.dir, this.graph, this.opts.graphFiles);
    this.log.append({
      type: "run-started",
      graph: this.graph.def.name,
      ...(this.opts.name ? { name: this.opts.name } : {}),
      ...(this.opts.parent ? { parent: this.opts.parent } : {}),
      inputs,
      pinned_prompts: pinned,
      ...(Object.keys(includes).length ? { pinned_includes: includes } : {}),
      graph_hash: graphHash(this.graph, GRAPH_HASH_VERSION),
      graph_hash_version: GRAPH_HASH_VERSION, // HOW-139: resume compares at this version
      cwd: this.opts.cwd,
      folder_kind: this.opts.folderKind,
      overrides: this.opts.overrides,
    });
    this.freshContext();
    this.seedInputs(inputs);
    return this.loop(this.graph.def.entry);
  }

  private async resumeOwned(): Promise<RunState> {
    const replayed = replayState(this.log.read());
    if (!replayed.started) throw new EngineError("resume() before start(): empty log");
    if (replayed.finished) return { state: "finished", outcome: replayed.finished.outcome };

    // HOW-90: a graph that is not the one this run started on (or last chose) parks here, before
    // a single logged write is pushed through its declarations — a renamed step or key would
    // otherwise throw. A pre-HOW-90 log has no hash and is never checked.
    const changed = this.graphChanged(replayed);
    if (changed) return changed;

    this.inputs = replayed.started.inputs;
    this.pinnedIncludes = { ...(replayed.started.pinned_includes ?? {}) };
    for (const e of this.log.read()) if (e.type === "prompts-pinned") Object.assign(this.pinnedIncludes, e.pinned_includes ?? {});
    // HOW-78: a step the graph gained after this run started has no pinned prompt yet — pin
    // only those, and say so in the log (a prompt already pinned is never re-read)
    const late = this.pinPrompts({ onlyUnpinned: true });
    if (Object.keys(late.pinned).length) {
      Object.assign(this.pinnedIncludes, late.includes);
      this.log.append({
        type: "prompts-pinned",
        pinned_prompts: late.pinned,
        ...(Object.keys(late.includes).length ? { pinned_includes: late.includes } : {}),
      });
    }
    this.visits = { ...replayed.visits };
    this.floors = { ...replayed.floors };
    this.completedEffects = new Set(replayed.completedEffects);
    this.freshContext();
    this.seedInputs(this.inputs);
    // re-apply every published write in log order — scope semantics replay exactly
    for (const f of replayed.finishes) {
      this.ctx.beginAttempt(f.node, f.visit);
      for (const [k, v] of Object.entries(f.writes)) this.ctx.set(k, v);
      this.ctx.endAttempt(f.status);
    }

    // OV-1: ambiguous executions are probed BEFORE any retry (not-happened: the retry claims it again)
    const ambiguous = await this.probeIntents(replayed.pendingIntents);
    if (ambiguous) return ambiguous;

    // resume() IS the operator action: a standing park is resolved by resuming. Parks whose
    // cause still holds (maxVisits, exhausted conditions) simply re-park deterministically.
    this.jumpNote = replayed.jumpNote;
    if (replayed.paused) this.log.append({ type: "run-resumed", by: "operator" });
    // system-map 0.2: an operator reply may have landed since the replay above (the probes
    // are async). Re-read under the log lock: if it did, the park is already answered and
    // its replyNote is adopted; if not, resume's own resolution goes in atomically — source
    // "resume", bookkeeping that never renders into a prompt.
    let replyNote = replayed.replyNote;
    // HOW-125 (D2): a resume carries no answer, so an unanswered `awaiting-answer` park is not
    // resolved by it — nothing is appended, no turn runs and nothing routes; the same park
    // stands on the same visit (and whileHeld re-raises its attention record)
    let unanswered: ReplayedState["parked"] = null;
    // system-map 1a (D17) / HOW-3: a park an operator action already answered — a decided
    // approval round, or an ambiguous effect the operator resolved — is closed here too, in
    // case the route that answered it died before resolving it: the log then reads as answered
    this.log.appendIf((events) => {
      const now = replayState(events);
      replyNote = now.replyNote;
      const open = now.parked ?? now.answeredPark;
      if (open && open === now.parked && open.code === "awaiting-answer") {
        unanswered = open;
        return null;
      }
      return open ? { type: "attention-resolved", node: open.node, visit: open.visit, reply: "resume", source: "resume" } : null;
    });
    if (unanswered !== null) {
      const ask: NonNullable<ReplayedState["parked"]> = unanswered;
      return { state: "parked", node: ask.node, reason: ask.reason, code: "awaiting-answer" };
    }
    this.replyNote = replyNote;
    this.refusalNote = replayed.refusalNote;
    // re-read: an answer may have landed during the probes, like a reply
    this.answerNote = replayState(this.log.read()).answerNote;

    const position = replayed.position ?? { node: this.graph.def.entry, midFlight: false };
    // a mid-flight node re-attempts on the SAME visit number (the attempt never finished)
    if (position.midFlight) this.visits[position.node] = (this.visits[position.node] ?? 1) - 1;
    // HOW-89: a visit that SUCCEEDED with nothing after it (a log cut between node-finished and
    // its edge — written before the two became one append) is LEFT, not re-entered: routing is a
    // pure function of the replayed context, so re-running the step would only repeat its work
    else if (position.finishedVisit !== undefined) return this.continueAfterFinish(position.node, position.finishedVisit);
    return this.loop(position.node);
  }

  /** HOW-90: the graph-changed park, or null when the graph is the one the run expects */
  private graphChanged(replayed: ReturnType<typeof replayState>): RunState | null {
    const events = this.log.read();
    const expected = expectedGraphHash(events);
    // HOW-139: at the hash version the run started on, never the newest one
    const version = graphHashVersion(events);
    const actual = graphHash(this.graph, version);
    if (expected === null || expected === actual) return null;
    const run = basename(this.opts.dir);
    const pinnedShape = readPinnedShape(this.opts.dir);
    // the itemised diff is against the START's shape; after a migration it is only a hash change
    const diff = expected === startedGraphHash(events)
      ? describeShapeChange(pinnedShape, graphShape(this.graph, version))
      : [`graph ${expected.slice(0, 12)} → ${actual.slice(0, 12)} since the last --graph choice`];
    // no jump here: a jump resumes on the same unanswered graph and would park this again, so
    // jumpRefusal refuses one until a --graph choice is on record
    const remedies = [
      ...(pinnedGraph(this.opts.dir, events) ? [`\`resume ${run} --graph pinned\` to continue on the graph this run started on`] : []),
      `\`resume ${run} --graph current\` to migrate to the graph as it is now (refused if the run's state does not fit it)`,
      `\`abort ${run}\``,
    ];
    const reason =
      `graph "${this.graph.def.name}" changed since this run started:\n` +
      diff.map((d) => `  - ${d}`).join("\n") +
      `\nTo go on: ${remedies.join("; or ")}.`;
    const node = replayed.position?.node ?? this.graph.def.entry;
    return this.park(node, replayed.visits[node] ?? 0, "graph-changed", reason);
  }

  /**
   * HOW-89: resume from a step whose visit finished successfully but whose edge was never
   * written. Takes no visit and no step: the context route() reads is exactly what the original
   * runner saw. A parallel step always continues at its join. A progress-checked step re-asks
   * the no-progress question first, because the park that answered it may be what was cut off.
   */
  private async continueAfterFinish(node: string, visit: number): Promise<RunState> {
    const def = this.graph.def.nodes[node];
    if (!def) throw new EngineError(`unknown node: ${node}`);
    if (def.kind === "parallel") {
      this.log.append({ type: "edge-taken", from: node, to: def.join });
      return this.loop(def.join);
    }
    // HOW-125 (R6a): an asking step routes on only once an OPERATOR answered its question. With
    // no answer pending — a log cut between the finish and its park, or a park some other
    // resolution closed — it asks the same question again rather than routing unanswered
    if (def.kind === "agent" && def.awaitsAnswer && this.answerNote?.node !== node) {
      const finish = this.log.read().findLast((e) => e.type === "node-finished" && e.node === node && e.visit === visit);
      const question = finish?.type === "node-finished" ? String(finish.writes[questionKey(def) ?? ""] ?? "") : "";
      return this.park(node, visit, "awaiting-answer", question, [], { kind: "answer", question });
    }
    if (this.progressChecked.has(node)) {
      const finish = this.log.read().findLast((e) => e.type === "node-finished" && e.node === node && e.visit === visit);
      if (finish?.type === "node-finished" && finish.tree !== undefined) {
        const stalled = this.noProgress(node, visit, finish.tree, finish.head_tree);
        if (stalled) return this.park(node, visit, "no-progress", stalled);
      }
    }
    const moved = this.advance(node, visit);
    return typeof moved === "string" ? this.loop(moved) : moved;
  }

  // ---- the loop --------------------------------------------------------------

  /** HOW-54: the steps whose visits must change the worktree (Graph.progressChecked), computed once */
  private get progressChecked(): Set<string> {
    return (this._progressChecked ??= this.graph.progressChecked());
  }
  private _progressChecked: Set<string> | undefined;

  /** HOW-48: a moot soft stop — pause at the next node boundary (set after the step, read at the loop top) */
  private pauseAtBoundary = false;

  /** steps taken by this loop — every non-wait node, and every branch attempt of a parallel step (HOW-73) */
  private steps = 0;

  private async loop(startAt: string): Promise<RunState> {
    let current = startAt;
    const maxSteps = this.opts.maxSteps ?? 1000;
    // HOW-57 (G5): a WAIT is time passing, not work — counting it would park a stack that waits
    // days on a reviewer (1000 steps at 5m is ~41h). Every other node still counts, so a
    // loop of real work (or a poll, whose command step is real) still stops at maxSteps.
    this.steps = 0;
    for (;;) {
      const def = this.graph.def.nodes[current];
      if (!def) throw new EngineError(`unknown node: ${current}`);
      if (def.kind !== "wait") {
        if (this.steps >= maxSteps) break;
        this.steps++;
      }

      const command = this.opts.control?.() ?? null;
      if (command === "abort") return this.finishAborted();
      // HOW-48: a soft stop the step finished before reaching is not dropped — the run holds at
      // this boundary exactly as a pause would, so "stop" still means stop. Not before a terminal:
      // the run is done, and holding it one step short of finishing would only cost a resume.
      if (command === "pause" || (this.pauseAtBoundary && def.kind !== "terminal")) {
        this.pauseAtBoundary = false;
        this.log.append({ type: "run-paused", by: "operator" });
        return { state: "paused", node: current };
      }

      if (def.kind === "terminal") {
        this.log.append({ type: "run-finished", outcome: def.outcome });
        this.attributeTerminal(def.outcome);
        return { state: "finished", outcome: def.outcome };
      }

      // HOW-73: a fork/join — every branch runs (concurrently), then the run continues at the join
      if (def.kind === "parallel") {
        const stopped = await this.runParallel(current, def, maxSteps);
        if (stopped) return stopped;
        current = def.join;
        continue;
      }

      const outcome = await this.runStep(current, def);
      if (outcome.kind === "retry") continue;
      if (outcome.kind === "park") return this.parkOn(outcome.park, outcome.finished);

      const moved = this.advance(current, this.visits[current] ?? 1, outcome.finished);
      if (typeof moved !== "string") return moved;
      current = moved;
    }
    return this.park(current, this.visits[current] ?? 0, "max-steps", `maxSteps reached (${maxSteps})`);
  }

  /**
   * HOW-89: leave a step whose visit succeeded — route (a pure function of the context), then
   * write its `node-finished` (when the caller still holds it), the `edge-taken` and the verdict
   * attribution as ONE append; or, with no edge, the finish and the `no-edge` park together.
   * Returns the next node, or the state the run stops in. resume() calls it with no `finished`
   * for a log whose finish is already written but whose edge is not (one written before HOW-89).
   */
  private advance(current: string, visit: number, finished?: RunEvent): string | RunState {
    const before = finished ? [finished] : [];
    const next = this.route(current, visit);
    if (!next) return this.park(current, visit, "no-edge", "no edge matched (conditions exhausted)", before);
    const verdict = this.verdictEvent(current, next);
    this.log.appendAll([
      ...before,
      { type: "edge-taken", from: current, to: next.to, label: next.condition?.label },
      ...(verdict ? [verdict] : []),
    ]);
    return next.to;
  }

  /**
   * HOW-121: idempotent. abortRun (engine/control.ts) seals the log itself, and a runner it could
   * not PROVE — and so did not signal — still reads control.json at its next boundary and lands
   * here; it must not append a second run-finished. Decided under the log lock.
   */
  private finishAborted(): RunState {
    let existing: RunOutcome | undefined;
    const appended = this.log.appendIf((events) => {
      existing = events.find((e) => e.type === "run-finished")?.outcome;
      return existing ? null : { type: "run-finished", outcome: "aborted" };
    });
    if (!appended) return { state: "finished", outcome: existing ?? "aborted" };
    this.attributeTerminal("aborted");
    return { state: "finished", outcome: "aborted" };
  }

  /**
   * ONE attempt of one step — visit, budget, gates, node-started, execute, publish, node-finished
   * and the failure handling — shared by the sequential loop and every branch of a parallel step
   * (HOW-73). It never routes and never APPENDS a park, nor a SUCCEEDED node-finished (HOW-89): it
   * returns them, and the caller logs them — the finish in the same write as its edge or park —
   * at once for a sequential step (so its log is byte-identical to before), and once for the whole
   * parallel step after the siblings have finished their attempts. `retry` is an automatic re-run
   * of the same step (an allowance hop, a context continuation, a forge-read retry).
   */
  private async runStep(current: string, def: Exclude<NodeDef<any>, { kind: "terminal" | "parallel" }>, parallel?: { node: string; visit: number }): Promise<StepOutcome> {
    const park = (node: string, visit: number, code: ParkCode, reason: string): StepOutcome => ({ kind: "park", park: { node, visit, code, reason } });
    // visit numbers only climb (they are attempt identity); the BUDGET is counted above the
    // floor an operator jump set (system-map 0.3), so a jump buys exactly maxVisits more
    const visit = (this.visits[current] = (this.visits[current] ?? 0) + 1);
    const fallbackVisit = this.pendingFallbackNodes.delete(current);
    const maxVisits = "maxVisits" in def ? def.maxVisits : undefined;
    const floor = this.floors[current] ?? 0;
    // the fallback retry (f8c8d96) is the same attempt on another harness: not charged
    if (maxVisits !== undefined && visit - floor > maxVisits && !fallbackVisit)
      return park(
        current,
        visit,
        "max-visits",
        floor > 0
          ? `maxVisits exceeded (${visit - floor} > ${maxVisits} since the budget reset (operator jump or cycle start) at visit ${floor})`
          : `maxVisits exceeded (${visit} > ${maxVisits})`,
      );

    // system-map 1a: pre-start, like maxVisits — a refusal logs no node-started, consumes no visit
    const gate = await this.requiresGate(current, def, visit);
    if (gate) return park(current, visit, gate.code, gate.reason);
    // HOW-41: a tool restriction the resolved harness cannot honour refuses the node — this
    // also catches a fallback hop onto such a harness, because the hop re-resolves first
    const tools = this.toolsGate(current, def);
    if (tools) return park(current, visit, "tools-unsupported", tools);

    if (this.opts.beforeNode) await this.opts.beforeNode(current, def);
    const attemptId = `${current}#${visit}`;
    // HOW-108: entering the cycle start restarts every other step's budget — logged on the event
    // (replay reads it there) and applied here only once it is, so a refused start moves nothing
    const cycleStart = !parallel && current === this.graph.def.cycleStart;
    this.log.append({ type: "node-started", node: current, visit, attempt_id: attemptId, ...(parallel ? { parallel } : {}), ...(cycleStart ? { cycle_start: true as const } : {}) });
    if (cycleStart) for (const [node, v] of Object.entries(this.visits)) if (node !== current) this.floors[node] = v;
    this.ctx.beginAttempt(current, visit);

    let result: AttemptResult;
    let rounds: ProposalRound[] = [];
    try {
      result = await this.execute(current, def, visit, attemptId);
      if (result.status === "awaiting" && def.kind !== "approval")
        throw new EngineError(`a ${def.kind} executor returned "awaiting" — only approval nodes wait for a decision`);
      if (result.status === "succeeded") {
        const checked = await this.checkProposals(current, visit, result);
        result = checked.result;
        rounds = checked.rounds;
      }
      if (result.status === "succeeded") result = this.seedRedesignFeedback(current, result);
      if (result.status === "succeeded") result = this.requireQuestion(current, def, result);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      this.ctx.endAttemptOf(current, "failed");
      // the reason must be readable in the thread, not only in the (resolvable) ask
      this.log.append({ type: "chunk", node: current, visit, turn: 1, index: ENGINE_FAILURE_INDEX, kind: "text", content: `\n[attempt failed: ${message}]` });
      this.log.append({ type: "node-finished", node: current, visit, status: "failed", writes: {} });
      if (def.kind === "command" && FORGE_READ_BUILTINS.has(def.run.trim()) && err instanceof ForgeUnreachableError) {
        const decision = await this.retryForgeRead(current, visit, message);
        return decision.continue ? { kind: "retry" } : { kind: "park", park: decision.park };
      }
      return park(current, visit, "executor-threw", `executor threw: ${message}`);
    }

    if (result.status === "awaiting") {
      // D4/3A: no node-finished — replay keeps this node mid-flight and resume re-attempts
      // the SAME visit; the failed end restores any cleared keys this attempt veiled
      this.ctx.endAttemptOf(current, "failed");
      return park(current, visit, "awaiting-approval", result.reason ?? "awaiting a decision");
    }
    if (result.reason)
      this.log.append({ type: "chunk", node: current, visit, turn: 1, index: ENGINE_NOTE_INDEX, kind: "text", content: `\n[${result.status}: ${result.reason}]` });

    for (const [k, v] of Object.entries(result.writes)) this.ctx.setFor(current, k, v);
    this.ctx.endAttemptOf(current, result.status);
    for (const round of rounds) this.openRound(current, round);
    // HOW-54: what the worktree holds now, for the steps whose visits must make progress
    const tree = this.progressChecked.has(current) ? worktreeTree(this.workCwd()) ?? undefined : undefined;
    const committed = tree !== undefined ? headTree(this.workCwd()) ?? undefined : undefined;
    const finished: RunEvent = {
      type: "node-finished", node: current, visit, status: result.status, writes: result.writes,
      ...(result.refused !== undefined ? { refused: result.refused } : {}),
      ...(tree !== undefined ? { tree } : {}),
      ...(committed !== undefined ? { head_tree: committed } : {}),
    };
    // HOW-89: a failed finish is written at once — the hop, continuation and park below all
    // follow it, and a failed visit with nothing after it already resumes as a new attempt.
    // A succeeded one is handed back, to be written WITH its edge or park.
    if (result.status !== "succeeded") this.log.append(finished);
    if (result.status === "succeeded" && tree !== undefined) {
      // noProgress compares with EARLIER visits only, so this finish need not be logged yet
      const stalled = this.noProgress(current, visit, tree, committed);
      if (stalled) return { kind: "park", park: { node: current, visit, code: "no-progress", reason: stalled }, finished };
    }

    if (result.status === "failed") {
      // HOW-14: a full context window is not an allowance problem, whatever the attempt's
      // text happens to say — hopping would start a fresh harness from nothing and still
      // overflow. Park instead; the retry gets the re-entry briefing.
      // HOW-38: nor is a stuck call or a hung turn — another harness would not unstick it
      const hop = def.kind === "agent" && !NO_HOP_CODES.has(result.code ?? "attempt-failed") ? this.nextFallbackHarness(current, visit) : undefined;
      // HOW-76: every harness left in the chain is not set up here — say so, and park on both
      // facts rather than starting an attempt that can only fail on a login
      for (const harness of hop?.skipped ?? [])
        this.log.append({ type: "fallback-skipped", node: current, visit, from: hop!.from, harness, reason: "not-ready" });
      if (hop && hop.to === undefined)
        return park(current, visit, "harness-unauthenticated", noUsableFallbackReason(hop.from, hop.evidence, hop.skipped));
      if (hop) {
        this.hoppedAwayFrom.add(hop.from);
        this.pendingFallbackNodes.add(current);
        this.log.append({
          type: "chunk",
          node: current,
          visit,
          turn: 1,
          index: 10000,
          kind: "text",
          content: `\n[${hop.from} allowance exhausted: retrying this node with ${hop.to}]`,
        });
        return { kind: "retry" };
      }
      if (def.kind === "agent" && result.code === "context-exhausted") {
        const decision = await this.continueAfterExhaustion(current, def, visit, result.reason ?? "attempt failed");
        return decision.continue ? { kind: "retry" } : { kind: "park", park: decision.park };
      }
      return park(current, visit, result.code ?? "attempt-failed", result.reason ?? "attempt failed");
    }

    // HOW-125 (D1): an asking step parks on its question AFTER its finish and BEFORE routing —
    // the finish and the park are one write (HOW-89), and no edge is taken until it is answered
    if (def.kind === "agent" && def.awaitsAnswer) {
      const question = String(result.writes[questionKey(def) ?? ""]);
      return { kind: "park", park: { node: current, visit, code: "awaiting-answer", reason: question, ask: { kind: "answer", question } }, finished };
    }
    if (def.kind === "agent" && softStopState(this.log.read(), current, visit)) this.pauseAtBoundary = true;
    return { kind: "done", finished };
  }

  /**
   * HOW-125: an asking step's visit succeeds only with a question to ask — a blank or missing
   * one would park the run on nothing. It fails as an ordinary (ringing) attempt instead.
   */
  private requireQuestion(node: string, def: NodeDef<any>, result: AttemptResult): AttemptResult {
    if (def.kind !== "agent" || !def.awaitsAnswer) return result;
    const key = questionKey(def);
    const value = key === null ? undefined : result.writes[key];
    if (typeof value === "string" && value.trim() !== "") return result;
    return {
      status: "failed",
      writes: {},
      code: "attempt-failed",
      reason: `"${node}" waits for an answer, but its "${key ?? "question"}" output is ${typeof value === "string" ? "blank" : "not a string"} — it must ask one question`,
    };
  }

  /**
   * HOW-73: one visit of a parallel step. Every branch that has not already SUCCEEDED in this
   * visit runs — up to `concurrency` at once, in this one process — each through runStep, with
   * its own automatic retries. Derived from the log (parallelProgress), so a resume in a fresh
   * process re-enters the same visit, skips the finished branches and re-attempts an in-flight
   * one on the SAME visit number, exactly as a sequential step that died mid-flight.
   *
   * A branch that parks stops any further branch from STARTING; the ones already running finish
   * their attempt and keep what they published. Then the run parks once, on the first branch that
   * parked. Pause and abort are read before every branch start (and a live turn is interrupted by
   * the runner's process group being signalled, engine/control.ts interruptRunner). Only when
   * every branch has succeeded does the step finish and route to its join. Returns null to
   * continue at the join, or the state the run stops in.
   */
  private async runParallel(id: string, def: ParallelNodeDef, maxSteps: number): Promise<RunState | null> {
    const visit = (this.visits[id] = (this.visits[id] ?? 0) + 1);
    if (this.opts.beforeNode) await this.opts.beforeNode(id, def);
    this.log.append({ type: "node-started", node: id, visit, attempt_id: `${id}#${visit}` });
    const progress = parallelProgress(this.log.read(), id, visit);
    // an attempt that never finished (the runner died inside it) is re-attempted on its own visit
    for (const [b, v] of progress.inFlight) this.visits[b] = v - 1;
    const queue = def.branches.filter((b) => !progress.succeeded.has(b));
    const parks: Park[] = [];
    let halted: "pause" | "abort" | null = null;
    let thrown: unknown = undefined;

    const worker = async (): Promise<void> => {
      while (parks.length === 0 && halted === null && thrown === undefined) {
        const branch = queue.shift();
        if (branch === undefined) return;
        const bdef = this.graph.def.nodes[branch];
        if (!bdef || bdef.kind === "terminal" || bdef.kind === "parallel") throw new EngineError(`parallel step "${id}" has an unrunnable branch "${branch}"`);
        for (;;) {
          const command = this.opts.control?.() ?? null;
          if (command) { halted ??= command; return; }
          if (this.steps >= maxSteps) {
            parks.push({ node: branch, visit: this.visits[branch] ?? 0, code: "max-steps", reason: `maxSteps reached (${maxSteps})` });
            return;
          }
          this.steps++;
          const outcome = await this.runStep(branch, bdef, { node: id, visit });
          if (outcome.kind === "retry") continue;
          // a branch has no edge: its own finish is what parallelProgress counts, so it is
          // written the moment the branch ends (HOW-89 leaves a branch's log unchanged)
          if (outcome.finished) this.log.append(outcome.finished);
          if (outcome.kind === "park") parks.push(outcome.park);
          break;
        }
      }
    };
    const width = Math.max(1, Math.min(def.concurrency ?? def.branches.length, queue.length));
    await Promise.all(Array.from({ length: width }, () => worker().catch((err) => { thrown ??= err; })));
    if (thrown !== undefined) throw thrown;

    const [first, ...others] = parks;
    if (first) {
      const also = others.length ? ` — also parked: ${others.map((p) => `${p.node} (${p.code}: ${p.reason})`).join("; ")}` : "";
      return this.park(first.node, first.visit, first.code, `${first.reason}${also}`);
    }
    if (halted === "abort") return this.finishAborted();
    if (halted === "pause") {
      this.log.append({ type: "run-paused", by: "operator" });
      return { state: "paused", node: id };
    }
    // HOW-89: one transition — a death between these two re-ran every branch on resume
    this.log.appendAll([
      { type: "node-finished", node: id, visit, status: "succeeded", writes: {} },
      { type: "edge-taken", from: id, to: def.join },
    ]);
    return null;
  }

  private async execute(nodeId: string, def: NodeDef<any>, visit: number, attemptId: string): Promise<AttemptResult> {
    const executor = this.opts.executors[def.kind as keyof EngineOpts["executors"]];
    if (!executor) throw new EngineError(`no executor for kind "${def.kind}"`);

    const reads: Record<string, unknown> = {};
    for (const k of nodeReads(def)) reads[k] = this.ctx.get(k, { node: nodeId, visit });

    let renderedPrompt: string | undefined;
    let agentConfig: AgentConfig | undefined;
    let outputTypes: OutputTypes | undefined;
    if (def.kind === "agent") {
      agentConfig = this.resolveAgentConfig(def, nodeId);
      // HOW-102: the writes' types come from the spec's field registry, never from NodeDef.writes
      // (shapeOf hashes those for the HOW-90 pin); a hand-written graph has none
      outputTypes = outputTypesFor(this.graph.def.spec?.fields, Object.keys(def.writes ?? {}));
      renderedPrompt = this.renderPrompt(nodeId, def.prompt, visit, reads, Object.keys(def.writes ?? {}), agentConfig, outputTypes);
    }

    const effects: EffectsHandle = {
      claim: (effect) => {
        const key = effectKey(nodeId, effect);
        if (this.completedEffects.has(key)) return true;
        this.log.append({ type: "side-effect-intent", node: nodeId, visit, attempt_id: attemptId, effect });
        return false;
      },
      done: (effect, result) => {
        this.log.append({ type: "side-effect-done", node: nodeId, visit, attempt_id: attemptId, effect, result });
        this.completedEffects.add(effectKey(nodeId, effect));
      },
    };

    return executor({
      nodeId, def, visit, attemptId,
      cwd: this.opts.cwd,
      runId: basename(this.opts.dir),
      log: this.log,
      reads, renderedPrompt, agentConfig, effects,
      ...(outputTypes && Object.keys(outputTypes).length ? { outputTypes } : {}),
      ...(def.kind === "wait" && def.backoff?.length ? { waitStreak: waitStreak(this.log.read(), nodeId) } : {}),
      ...(def.kind === "agent" && this.graph.def.midTurnAsks === "refuse" ? { refuseAsks: true as const } : {}),
    });
  }

  /** HOW-41: why this agent node cannot start on its resolved harness, or null */
  private toolsGate(nodeId: string, def: NodeDef<any>): string | null {
    if (def.kind !== "agent") return null;
    const config = this.resolveAgentConfig(def, nodeId);
    if (!hasTools(config.tools) || !config.harness || !isHarness(config.harness)) return null;
    if (harnessSpec(config.harness).toolFlags) return null;
    const asked = [
      ...(config.tools.allow?.length ? [`allow ${config.tools.allow.join(", ")}`] : []),
      ...(config.tools.deny?.length ? [`deny ${config.tools.deny.join(", ")}`] : []),
    ].join("; ");
    return `"${nodeId}" restricts its tools (${asked}) but ${config.harness} cannot restrict tools, so it would run unrestricted — ` +
      `move the node to a harness that can (claude), or remove the restriction in tuning, then resume`;
  }

  // ---- context exhaustion: continue once before parking (HOW-43) ----------------

  /**
   * A visit filled its context window. Before HOW-43 that always parked, and the human's only
   * move was to press resume — adding no information. Now the engine continues the node itself
   * when every one of these holds, in this order, and parks (saying which one failed) otherwise:
   *   (a) the operator has not asked to pause or abort — their control wins;
   *   (b) no side effect of this attempt is ambiguous — it goes through resume()'s probe, the
   *       same path, so an unknown verdict parks FOR THE EFFECT;
   *   (c) the node's `contextRetries` budget (default 1) is not spent — counted from the log, so
   *       a fresh process reaches the same answer;
   *   (d) a continuation that exhausted again made progress — a new commit or an edited file;
   *       looping on nothing is worse than asking.
   * The continuation is a NORMAL visit (charged to maxVisits — the same harness re-attempting
   * the same work, unlike a fallback hop) rendered with the HOW-36 handoff.
   */
  private async continueAfterExhaustion(
    node: string,
    def: Extract<NodeDef<any>, { kind: "agent" }>,
    visit: number,
    reason: string,
  ): Promise<{ continue: true } | { continue: false; park: Park }> {
    const park = (why = reason) => ({ continue: false as const, park: { node, visit, code: "context-exhausted" as const, reason: why } });
    const command = this.opts.control?.() ?? null;
    if (command === "pause" || command === "abort") return park();

    // (b) the same probe resume() runs, over this node's still-ambiguous intents
    const pending = replayState(this.log.read()).pendingIntents.filter((i) => i.node === node);
    const ambiguous = await this.probeIntentsPark(pending);
    if (ambiguous) return { continue: false, park: ambiguous };

    const events = this.log.read();
    const budget = this.resolveAgentConfig(def, node).contextRetries ?? 1;
    const used = contextRetriesUsed(events, node);
    if (used >= budget)
      return park(`${reason} — exhausted context ${used + 1} time${used === 0 ? "" : "s"} in a row; consider splitting this step`);

    const head = (await fingerprint(this.workCwd()).catch(() => null))?.head ?? null;
    const previous = events.findLast((e) => e.type === "context-continued" && e.node === node);
    if (previous?.type === "context-continued" && previous.visit === visit - 1) {
      const handoff = deriveHandoff(events, node, visit, []);
      if (handoff.filesEdited.length === 0 && head === previous.head)
        return park(`${reason} — the automatic continuation exhausted its context again with no new commit and no edited file, so it is not being continued again; consider splitting this step`);
    }

    this.log.append({ type: "context-continued", node, visit, retry: used + 1, budget, head });
    this.log.append({
      type: "chunk", node, visit, turn: 1, index: ENGINE_NOTE_INDEX + 2, kind: "text",
      content: `\n[context window filled — continuing automatically (${used + 1} of ${budget}) on a fresh visit, briefed with what this one had done]`,
    });
    return { continue: true };
  }

  // ---- an unreachable forge on a read-only probe: back off and retry (HOW-69) --------

  /**
   * `probe:pr` threw "forge unreachable" (a GraphQL timeout, in the run that filed HOW-69).
   * That parked, and the operator's only move was to press resume: a network blip asked a human
   * a question with one answer. The probe only READS, so re-running it is free of side effects;
   * the engine now retries it after 30s, 2m and 5m, logging `forge-retried` each time, and
   * parks (exactly as before, saying how many times it tried) once that is spent, or at once if
   * the operator has asked to pause or abort. Each retry is a new visit, like any re-entry.
   * Shaped like continueAfterExhaustion (HOW-43): the budget is counted from the log, so a
   * runner that dies mid-sleep leaves a failed, unparked visit that resume() simply re-attempts.
   */
  private async retryForgeRead(node: string, visit: number, message: string): Promise<{ continue: true } | { continue: false; park: Park }> {
    const reason = `executor threw: ${message}`;
    const park = (why = reason) => ({ continue: false as const, park: { node, visit, code: "executor-threw" as const, reason: why } });
    const command = this.opts.control?.() ?? null;
    if (command === "pause" || command === "abort") return park();
    const budget = FORGE_RETRY_BACKOFF_MS.length;
    const used = forgeRetriesUsed(this.log.read(), node);
    const delay = FORGE_RETRY_BACKOFF_MS[used];
    if (delay === undefined) return park(`${reason} — forge unreachable ${used + 1} times in a row`);
    this.log.append({ type: "forge-retried", node, visit, retry: used + 1, budget, delay_ms: delay, reason: message });
    this.log.append({
      type: "chunk", node, visit, turn: 1, index: ENGINE_NOTE_INDEX + 3, kind: "text",
      content: `\n[forge unreachable — retrying automatically in ${formatDelay(delay)} (${used + 1} of ${budget})]`,
    });
    await (this.opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms))))(delay);
    return { continue: true };
  }

  /**
   * OV-1's probe over ambiguous intents — resume()'s and the automatic continuation's one path.
   * Returns the park for the first intent the probe cannot decide, or null when every one was
   * settled (a `happened` is recorded as done; a `not-happened` is left for the retry to claim).
   */
  private async probeIntents(intents: readonly Extract<LoggedEvent, { type: "side-effect-intent" }>[]): Promise<RunState | null> {
    const park = await this.probeIntentsPark(intents);
    return park ? this.parkOn(park) : null;
  }

  /** probeIntents, returning the park instead of appending it — for a caller that logs it later */
  private async probeIntentsPark(intents: readonly Extract<LoggedEvent, { type: "side-effect-intent" }>[]): Promise<Park | null> {
    for (const intent of intents) {
      const verdict = this.opts.probe
        ? await this.opts.probe(intent.node, intent.effect, intent.attempt_id)
        : ("unknown" as const);
      if (verdict === "happened") {
        this.log.append({
          type: "side-effect-done",
          node: intent.node,
          visit: intent.visit,
          attempt_id: intent.attempt_id,
          effect: intent.effect,
          result: { probed: true },
        });
        this.completedEffects.add(effectKey(intent.node, intent.effect));
      } else if (verdict === "unknown") {
        return { node: intent.node, visit: intent.visit, code: "ambiguous-effect", reason: `ambiguous side effect "${intent.effect}" — probe could not decide` };
      }
    }
    return null;
  }

  // ---- approval (system-map 1a) -------------------------------------------------

  /** where the run works now: its worktree once one exists, else the run cwd */
  private workCwd(): string | undefined {
    return effectiveCwd(this.log.path, this.opts.cwd);
  }

  /**
   * The `requires` gate (D3/2A, D18). Passes only while the approval node's CURRENT round is
   * approved for the proposal and base now in context, and — on the first attempt of this
   * node after that approval — the live worktree still matches the fingerprint recorded for
   * the APPROVED ROUND (ghost-proposed). Later attempts after the same approval are exempt,
   * including a re-attempt of a first attempt that died mid-flight: every one of them started
   * after the approval, and the node's own changes are what the approval authorised. A
   * fingerprint that cannot be computed parks stale-base — never a pass.
   */
  private async requiresGate(nodeId: string, def: NodeDef<any>, visit: number): Promise<{ code: ParkCode; reason: string } | null> {
    if (def.kind !== "agent") return null;
    if (def.requiresAcceptance) {
      const unmet = this.acceptanceGate(nodeId, visit);
      if (unmet) return unmet;
    }
    if (!def.requires) return null;
    const approvalId = def.requires.approvalOf;
    const approval = this.graph.def.nodes[approvalId];
    if (!approval || approval.kind !== "approval") throw new EngineError(`"${nodeId}" requires unknown approval node "${approvalId}"`);
    const missing = (why: string) => ({ code: "approval-missing" as const, reason: `"${nodeId}" requires an approval from "${approvalId}": ${why}` });

    const events = this.log.read();
    const round = currentProposal(events, approvalId);
    if (!round) return missing("nothing has been proposed yet");
    const decision = findDecision(events, round.proposal_id);
    if (!decision) return missing(`proposal #${round.proposal_id} is undecided`);
    if (decision.type !== "slice-approved") return missing(`proposal #${round.proposal_id} was sent back with feedback, not approved`);

    const reader = { node: `${nodeId}(requires)`, visit };
    let proposal: unknown;
    let base: ReturnType<typeof readBase>;
    try {
      if (!this.ctx.has(approval.proposal) || !this.ctx.has(approval.base))
        return missing(`"${approval.proposal}" / "${approval.base}" are not readable in context`);
      proposal = this.ctx.get(approval.proposal, reader);
      base = readBase(this.ctx.get(approval.base, reader), approval.base);
    } catch (err) {
      return missing(err instanceof Error ? err.message : String(err));
    }
    if (!isApproved(events, proposal, base.manifest_hash, approvalId))
      return missing(`the approval of proposal #${round.proposal_id} does not match the proposal and base now in context`);

    const firstAttempt = !events.some((e) => e.type === "node-started" && e.node === nodeId && e.seq > decision.seq);
    if (firstAttempt) {
      const stale = (why: string) => ({ code: "stale-base" as const, reason: `the worktree changed since proposal #${round.proposal_id} was approved: ${why}` });
      if (!round.fingerprint) return stale("the approved round recorded no fingerprint to compare against");
      let live: Fingerprint | null;
      try {
        live = await fingerprint(this.workCwd());
      } catch (err) {
        return { code: "stale-base", reason: `cannot verify the worktree against approved proposal #${round.proposal_id}: ${err instanceof Error ? err.message : String(err)}` };
      }
      const moved = describeFingerprintChange(round.fingerprint, live);
      if (moved) return stale(moved);
    }
    return null;
  }

  /**
   * HOW-54: a step on a cycle that is expected to change files finished with the worktree exactly
   * as its previous visit left it. The review → repair loop would go round again on the same code
   * for the same verdict, spending a visit and an allowance on nothing, until maxVisits parked it
   * with a generic reason — so it parks NOW, saying why and quoting the findings it was answering.
   * Decided from the trees on the log's node-finished events, so a fresh process replaying the
   * same log decides the same way. A first visit has nothing to compare with.
   *
   * Out of scope, by construction: changes outside this worktree (another repo, a tracker, a PR
   * comment) are invisible to a tree id — a repair that only did those reads as no progress.
   */
  private noProgress(node: string, visit: number, tree: string, committed: string | undefined): string | null {
    const previous = previousTree(this.log.read(), node, visit);
    if (!previous || !sameTrees(previous, tree, committed)) return null;
    let findings = "";
    try {
      if (this.ctx.has("review_findings")) {
        const f = this.ctx.get("review_findings", { node: `${node}(no-progress)`, visit });
        const text = typeof f === "string" ? f : JSON.stringify(f);
        if (text && text !== "[]") findings = ` The findings it was answering: ${text.length > 600 ? `${text.slice(0, 597)}…` : text}`;
      }
    } catch { /* unreadable: the park still says what happened */ }
    // HOW-75: say what the operator can DO, not only what happened
    const run = basename(this.opts.dir);
    return `${node}@${visit} changed nothing in the worktree since visit ${previous.visit}, so the loop would judge the same code again.${findings} ` +
      `To go on: reply to tell the next attempt what to change (or reply empty to retry as-is), \`jump ${run} ${node} "<what to change>"\`, or \`abort ${run}\`.`;
  }

  /**
   * HOW-51: the acceptance gate — OPT-IN since HOW-72 (`requiresAcceptance`; no built-in sets
   * it, they disclose unmet rows in the PR instead). Every live criterion must pass, or have been WAIVED by an
   * operator decision event — never a flag, and never `attention-resolved`: resume() resolves
   * every standing park, so a gate that trusted it would let any resume through. A plain resume
   * therefore re-checks here and parks again until the contract is met or waived.
   */
  private acceptanceGate(nodeId: string, visit: number): { code: ParkCode; reason: string } | null {
    const unmet = (why: string) => ({ code: "acceptance-unmet" as const, reason: `"${nodeId}" requires the acceptance criteria to be met: ${why}` });
    if (!this.ctx.has(ACCEPTANCE_KEY)) return unmet("no acceptance criteria were recorded");
    let rows: AcceptanceRow[] | null;
    try {
      rows = asAcceptance(this.ctx.get(ACCEPTANCE_KEY, { node: `${nodeId}(requires)`, visit }));
    } catch (err) {
      return unmet(err instanceof Error ? err.message : String(err));
    }
    if (!rows) return unmet(`"${ACCEPTANCE_KEY}" is not a list of criteria`);
    const events = this.log.read();
    const left = unmetCriteria(rows, waivedCriteria(events));
    if (left.length === 0) return null;
    const short = (r: AcceptanceRow) => `"${r.id}" (${r.text.length > 80 ? `${r.text.slice(0, 77)}…` : r.text})`;
    // HOW-59: say which rows THIS run could never prove, and why, before the ones that are
    // merely not met yet — the first kind is settled by one waiver, not by another review
    const sources = evidenceSources(events);
    const cannot = left.flatMap((r) => { const why = unprovable(r, sources); return why ? [{ r, why }] : []; });
    const open = left.filter((r) => !cannot.some((c) => c.r === r));
    const parts: string[] = [];
    if (cannot.length)
      parts.push(
        `${cannot.length} this run cannot prove — ${cannot.map((c) => `${short(c.r)}: ${c.why}`).join("; ")}. ` +
          `Waive them together with \`howdah waive ${basename(this.opts.dir)} --unprovable "<reason>"\` (or "Waive all unprovable" on the Acceptance card), or configure the missing evidence and jump back to the review`,
      );
    if (open.length)
      parts.push(`${open.length} not met yet — ${open.map(short).join("; ")}. Jump back to the review once met, or waive one that cannot be checked`);
    return unmet(`${left.length} unmet. ${parts.join(". ")}.`);
  }

  /**
   * approval nodes whose proposal key this node just wrote, validated by the graph's hook,
   * with the base and live fingerprint the round binds to. Runs inside the attempt, so a
   * malformed base or a fingerprint failure fails the proposer attempt (parks) instead of
   * opening a round nobody can verify.
   */
  private async checkProposals(nodeId: string, visit: number, result: AttemptResult): Promise<{ result: AttemptResult; rounds: ProposalRound[] }> {
    const rounds: ProposalRound[] = [];
    for (const [approvalId, approval] of this.graph.approvalNodes()) {
      if (!(approval.proposal in result.writes)) continue;
      const proposal = result.writes[approval.proposal];
      // the base the round binds to: readable at the proposer's exit on any legal graph
      const baseValue = this.ctx.has(approval.base) ? this.ctx.get(approval.base, { node: nodeId, visit }) : undefined;
      const refusal = this.graph.def.validateProposal?.(proposal, approvalId, { dir: this.opts.dir, base: baseValue, cwd: this.workCwd() }) ?? null;
      if (refusal !== null)
        return { result: { status: "failed", writes: {}, reason: `proposal for "${approvalId}" refused: ${refusal}`, refused: refusal }, rounds: [] };
      const base = baseValue === undefined ? null : readBase(baseValue, approval.base);
      const live = await fingerprint(this.workCwd());
      if (live === null) throw new EngineError(`a proposal round binds to a git fingerprint, and ${this.workCwd() ?? "(no folder)"} is not a git work tree`);
      rounds.push({ approvalId, approval, proposal, manifestHash: base?.manifest_hash ?? null, fingerprint: live });
    }
    return { result, rounds };
  }

  /** D15: open a proposal round — proposal_id is this event's own seq, under the log lock */
  private openRound(nodeId: string, round: ProposalRound): void {
    const stamped = this.log.appendIf((events) => ({
      type: "ghost-proposed",
      node: nodeId,
      approval: round.approvalId,
      proposal_id: nextSeq(events),
      proposal_hash: proposalHash(round.proposal),
      manifest_hash: round.manifestHash,
      fingerprint: round.fingerprint,
      proposal: round.proposal,
    }));
    if (!stamped || stamped.type !== "ghost-proposed" || stamped.proposal_id !== stamped.seq)
      throw new EngineError(`ghost-proposed was stamped seq ${stamped?.seq} but carries a different proposal_id`);
  }

  /**
   * D22: the redesignTo node's success publishes the approval's feedback key (engine-owned
   * there — core/graph.ts writesOf):
   *   - the unconsumed redesign messages, when there are any;
   *   - [] when the key was never published (the proposer's first read), or when this visit
   *     was entered by an operator JUMP (a plain `jump` restarts the design conversation — the
   *     proposer must not re-read comments from a round the operator walked away from);
   *   - otherwise NOTHING, so feedback the graph routes through this node
   *     (approve → extract → propose) is not wiped.
   */
  private seedRedesignFeedback(nodeId: string, result: AttemptResult): AttemptResult {
    let writes = result.writes;
    for (const [approvalId, approval] of this.graph.approvalNodes()) {
      if (approval.redesignTo !== nodeId) continue;
      const events = this.log.read();
      const pending = pendingRedesigns(events, approvalId, nodeId, approval.feedback);
      if (pending.length > 0 || !this.ctx.has(approval.feedback) || enteredByJump(events, nodeId))
        writes = { ...writes, [approval.feedback]: pending };
    }
    return writes === result.writes ? result : { ...result, writes };
  }

  private route(from: string, visit: number): EdgeDef<any> | null {
    const outgoing = this.graph.def.edges.filter((e) => e.from === from);
    let best: EdgeDef<any> | null = null;
    let bestWeight = -Infinity;
    let fallback: EdgeDef<any> | null = null;
    for (const e of outgoing) {
      if (!e.condition) {
        fallback = e;
        continue;
      }
      const values: Record<string, unknown> = {};
      for (const k of e.condition.reads) values[k] = this.ctx.get(k, { node: `${from}(condition)`, visit });
      if (e.condition.test(values as never) && (e.weight ?? 0) > bestWeight) {
        best = e;
        bestWeight = e.weight ?? 0;
      }
    }
    return best ?? fallback;
  }

  // ---- prompts (pinning + rendering) ------------------------------------------

  private pinDir(): string {
    return join(this.opts.dir, "prompts");
  }

  /**
   * Pin every consumed prompt (OV-2). `{{> id }}` includes are expanded HERE (system-map 1c
   * review): the pinned file holds the text the run renders, so rendered_hash and
   * reconstruction never see an include; a prompt with no include is copied byte for byte.
   * EVERY prompt is read and expanded before anything is written — a broken include refuses the
   * start without leaving a half-pinned run dir behind. Returns the pinned versions and, per
   * includer, the version of every prompt it included (the include closure).
   *
   * `onlyUnpinned` serves a resume (HOW-78): a prompt whose pinned file already exists is
   * skipped before it is read, so only what the graph gained since the run started is pinned,
   * and a prompt since deleted or renamed in the repo cannot break a run that already pinned it.
   */
  private pinPrompts(opts: { onlyUnpinned?: boolean } = {}): { pinned: Partial<Record<PromptId, number>>; includes: Record<string, Record<string, number>> } {
    const dirs = this.opts.promptsDir === undefined
      ? [join(assetRoot(), "prompts")]
      : Array.isArray(this.opts.promptsDir) ? this.opts.promptsDir : [this.opts.promptsDir];
    const fromDirs = promptReader(dirs);
    const inline = this.opts.inlinePrompts ?? {};
    const rawOf = (id: string) => (Object.hasOwn(inline, id) ? inline[id]! : fromDirs(id));
    const plans: Array<{ id: PromptId; pinned: string; version: number; includes: Record<string, number> }> = [];
    for (const node of Object.values(this.graph.def.nodes)) {
      if (node.kind !== "agent" || plans.some((p) => p.id === node.prompt)) continue;
      if (opts.onlyUnpinned && existsSync(join(this.pinDir(), `${node.prompt}.md`))) continue;
      const { raw, pinned, included } = pinnableText(node.prompt, rawOf);
      plans.push({
        id: node.prompt,
        pinned,
        version: promptVersion(raw),
        includes: Object.fromEntries(included.map((id) => [id, promptVersion(rawOf(id))])),
      });
    }
    mkdirSync(this.pinDir(), { recursive: true });
    const pinned: Partial<Record<PromptId, number>> = {};
    const includes: Record<string, Record<string, number>> = {};
    for (const plan of plans) {
      const dest = join(this.pinDir(), `${plan.id}.md`);
      if (!existsSync(dest)) writeFileSync(dest, plan.pinned);
      pinned[plan.id] = promptVersion(readFileSync(dest, "utf8"));
      if (Object.keys(plan.includes).length) includes[plan.id] = plan.includes;
    }
    return { pinned, includes };
  }

  private resolveAgentConfig(def: Extract<NodeDef<any>, { kind: "agent" }>, nodeId: string): AgentConfig {
    const reviewers = isReviewerNode(def) ? this.reviewerIndependence() : undefined;
    const resolved = resolveAgentConfig(this.graph, def, nodeId, {
      ...(reviewers ? { reviewers } : {}),
      overrides: this.opts.overrides,
      tuning: this.opts.tuning,
      fallbackHarness: this.forcedFallbackHarness(),
      defaultHarness: this.opts.harnesses?.default,
    });
    // HOW-39: the diagnostics hook needs all three — a node that asked, a harness that can, and
    // a workspace command. Any one missing is no hook and no error.
    if (!resolved.diagnostics || resolved.permissionMode === "plan" || !resolved.harness || !isHarness(resolved.harness)) return resolved;
    if (!harnessSpec(resolved.harness).editHooks || !this.opts.cwd) return resolved;
    const command = this.opts.diagnosticsCommandFor?.(this.opts.cwd);
    return command ? { ...resolved, diagnosticsCommand: command } : resolved;
  }

  private readyCache?: { at: number; value: readonly HarnessName[] };

  /**
   * HOW-86/HOW-76: the harnesses set up on this machine, asked through the injected probe at
   * most once a minute — a runner lives for hours, and a harness logged in meanwhile should
   * become usable without a restart. Undefined when nothing was injected (HOWDAH_STUB, tests).
   */
  private readyNow(): readonly HarnessName[] | undefined {
    const ready = this.opts.harnesses?.ready;
    if (!ready) return undefined;
    const now = Date.now();
    if (!this.readyCache || now - this.readyCache.at > READY_TTL_MS) this.readyCache = { at: now, value: ready() };
    return this.readyCache.value;
  }

  /** HOW-86: the reviewer-independence layer, or undefined when it is off or nothing is set up */
  private reviewerIndependence(): ReviewerIndependence | undefined {
    const h = this.opts.harnesses;
    if (!h?.ready || h.independentReviewers === false) return undefined;
    return {
      enabled: true,
      ready: () => this.readyNow() ?? [],
      spent: this.spentHarnesses(this.log.read()),
      ...(h.fallbackChain ? { chain: h.fallbackChain } : {}),
    };
  }

  /**
   * HOW-17: the harness EVERY subsequent node is forced onto once this run has run out of
   * allowance somewhere (it replaces shouldForceCodexFallback, which could only answer
   * whether — a boolean cannot express a three-harness chain). Returns which harness, so the
   * layer handed to resolveAgentConfig is no longer codex-shaped.
   */
  private forcedFallbackHarness(): Harness | undefined {
    const spent = this.spentHarnesses(this.log.read());
    // WHICH spent harness we hand off from does not change the answer — the chain skips every
    // one of them — so any member will do as the `from` the chain is asked about
    const [anySpent] = spent;
    return anySpent === undefined ? undefined : this.hopFrom(anySpent, spent);
  }

  /** the first harness in the chain that this run has not already spent */
  private hopFrom(from: Harness, spent: ReadonlySet<Harness>): Harness | undefined {
    return this.walkFrom(from, spent).to;
  }

  /**
   * HOW-76: the chain walk, skipping every harness not set up on this machine (and saying
   * which). With no readiness probe injected every harness counts as usable, as before.
   */
  private walkFrom(from: Harness, spent: ReadonlySet<Harness>): { to?: Harness; unusable: Harness[] } {
    const ready = this.readyNow();
    return fallbackWalk({
      from,
      tried: [...spent],
      exhausted: (h) => spent.has(h),
      configured: this.opts.harnesses?.fallbackChain,
      ...(ready ? { usable: (h: Harness) => ready.includes(h) } : {}),
    });
  }

  /**
   * HOW-17: the next harness to retry THIS failed attempt on, with the one it ran on — or
   * undefined when the attempt did not fail for allowance, or the chain has nowhere left to
   * go. It replaces shouldFallbackToCodex, and it is keyed off the attempt's OWN
   * prompt-rendered harness (not a guess at what the node declares), so the chain never
   * re-tries a harness it has already spent. The retry stays a fresh visit that is NOT
   * charged to maxVisits, exactly as the codex fallback always was.
   */
  private nextFallbackHarness(
    node: string,
    visit: number,
  ): { from: Harness; to?: Harness; skipped: Harness[]; evidence: { resetsAt?: string; said?: string } } | undefined {
    const events = this.log.read();
    const from = this.renderedHarness(events, node, visit);
    if (!from) return undefined;
    // HOW-76: the harness's own allowance signal, or the CLI's own failure text — never the
    // agent's words (see rateLimitEvidence)
    const failure = attemptFailureReason(events, node, visit);
    const limited = this.allowanceSpent(events, from) || rateLimitEvidence(failure);
    if (!limited) return undefined;
    const spent = this.spentHarnesses(events);
    spent.add(from);
    const { to, unusable } = this.walkFrom(from, spent);
    if (to) return { from, to, skipped: unusable, evidence: {} };
    // the chain is genuinely empty (e.g. fallbackChain: ["claude"]): park as the attempt said
    if (unusable.length === 0) return undefined;
    const allowance = this.latestAllowance(events, from);
    const resetsAt = allowance?.state === "exhausted" ? allowance.resets_at : undefined;
    return { from, skipped: unusable, evidence: resetsAt ? { resetsAt } : failure ? { said: failure } : {} };
  }

  /** the harness an attempt actually ran on, per its own prompt-rendered */
  private renderedHarness(events: readonly LoggedEvent[], node: string, visit: number): Harness | undefined {
    const rendered = events.filter((e) => e.type === "prompt-rendered" && e.node === node && e.visit === visit).at(-1);
    if (!rendered || rendered.type !== "prompt-rendered") return undefined;
    return rendered.harness ?? defaultHarness(this.opts.harnesses?.default);
  }

  /**
   * Every harness this run has run out on: one it already hopped off, one the log says is
   * exhausted, and one whose failed attempt's REASON was the CLI saying it is rate-limited
   * (the harness may die before it emits an allowance event, which is why its own words are
   * evidence too — HOW-76: its words, never the agent's). Derived from the log, so it
   * survives a resume in another process.
   *
   * HOW-96: spent only until the harness's own `resets_at`, when it said one. Once that has
   * passed, neither the in-process hop memo nor an older failed attempt's text keeps it spent,
   * so later nodes go back to it. With no reset time it stays spent for the rest of the run.
   */
  private spentHarnesses(events: readonly LoggedEvent[]): Set<Harness> {
    // a harness-pinned event is a line: the operator took the run back, so only spend
    // after that line can force it off again. Hops this process already made are the
    // same evidence, and the pin cancels them too.
    const sincePin = eventsSinceHarnessPin(events);
    const spent = new Set<Harness>();
    if (sincePin === events) for (const h of this.hoppedAwayFrom) spent.add(h);
    events = sincePin;
    for (const h of harnessNames()) if (this.allowanceSpent(events, h)) spent.add(h);
    for (const h of this.priorLimitFailureHarnesses(events)) spent.add(h);
    for (const h of [...spent]) if (this.allowanceReopened(events, h)) spent.delete(h);
    return spent;
  }

  /** the harness's latest allowance report, or undefined when it never sent one */
  private latestAllowance(events: readonly LoggedEvent[], harness: Harness): Extract<LoggedEvent, { type: "allowance" }> | undefined {
    const event = events.filter((e) => e.type === "allowance" && e.harness === harness).at(-1);
    return event?.type === "allowance" ? event : undefined;
  }

  /**
   * HOW-96: the latest report says exhausted, and its reset is still ahead — or unknown (no
   * `resets_at`, or one that does not parse), which keeps the old whole-run behaviour.
   */
  private allowanceSpent(events: readonly LoggedEvent[], harness: Harness): boolean {
    const a = this.latestAllowance(events, harness);
    if (a?.state !== "exhausted") return false;
    const reset = a.resets_at === undefined ? Number.NaN : Date.parse(a.resets_at);
    return Number.isNaN(reset) || reset > Date.now();
  }

  /** HOW-96: the latest report said exhausted with a known reset time, and that time has passed */
  private allowanceReopened(events: readonly LoggedEvent[], harness: Harness): boolean {
    const a = this.latestAllowance(events, harness);
    if (a?.state !== "exhausted" || a.resets_at === undefined) return false;
    const reset = Date.parse(a.resets_at);
    return !Number.isNaN(reset) && reset <= Date.now();
  }

  /**
   * HOW-14: the `node\0visit` of every attempt that parked `context-exhausted`. Such an
   * attempt is never evidence of a spent harness, whatever its transcript says — the agent's
   * own text may well mention a "rate limit" it was writing code about.
   */
  private contextExhaustedAttempts(events: readonly LoggedEvent[]): Set<string> {
    // HOW-43: an exhaustion the engine continued itself raised no park, but it is one all the same
    const out = this.parkedAttempts(events, new Set(["context-exhausted"]));
    for (const e of events) if (e.type === "context-continued") out.add(`${e.node}\0${e.visit}`);
    return out;
  }

  /** the `node\0visit` of every attempt that parked with one of `codes` */
  private parkedAttempts(events: readonly LoggedEvent[], codes: ReadonlySet<string>): Set<string> {
    return new Set(events
      .filter((e) => e.type === "attention-raised" && e.code !== undefined && codes.has(e.code))
      .map((e) => e.type === "attention-raised" ? `${e.node}\0${e.visit}` : ""));
  }

  /**
   * HOW-14: the visit whose context window filled, when THIS render of the node is its
   * re-entry — i.e. the node's most recent FINISHED visit before this one failed and parked
   * `context-exhausted`. Read from the log rather than remembered, so a resume in a fresh
   * process briefs the retry exactly as this one would have; a visit that succeeded since
   * (or failed for any other reason) ends the briefing.
   */
  private reentryAfterVisit(events: readonly LoggedEvent[], node: string, visit: number): number | undefined {
    const last = events
      .filter((e): e is Extract<LoggedEvent, { type: "node-finished" }> => e.type === "node-finished" && e.node === node && e.visit < visit)
      .at(-1);
    if (!last || last.status !== "failed") return undefined;
    return this.contextExhaustedAttempts(events).has(`${node}\0${last.visit}`) ? last.visit : undefined;
  }

  /**
   * The harnesses a FAILED attempt of this run was rate-limited on, by the CLI's own failure
   * text (HOW-76: `rateLimitEvidence` over the attempt's reason note). This is what carries
   * a hop across a resume: the hop itself is in-memory, but the attempt that caused it is in
   * the log, and a fresh process must reach the same conclusion. (HOW-17 generalised it from
   * hasPriorClaudeLimitFailure — the same read, over every harness rather than claude.)
   */
  private priorLimitFailureHarnesses(events: readonly LoggedEvent[]): Harness[] {
    const failed = new Set(events
      .filter((e) => e.type === "node-finished" && e.status === "failed")
      .map((e) => e.type === "node-finished" ? `${e.node}\0${e.visit}` : ""));
    // HOW-14/HOW-38: an exhausted, stuck or timed-out attempt is never a rate-limit witness
    for (const k of this.parkedAttempts(events, NO_HOP_CODES)) failed.delete(k);
    for (const k of this.contextExhaustedAttempts(events)) failed.delete(k);
    const out = new Set<Harness>();
    for (const e of events) {
      if (e.type !== "prompt-rendered") continue;
      const harness = e.harness ?? defaultHarness(this.opts.harnesses?.default);
      if (out.has(harness) || !failed.has(`${e.node}\0${e.visit}`)) continue;
      if (rateLimitEvidence(attemptFailureReason(events, e.node, e.visit))) out.add(harness);
    }
    return [...out];
  }

  private renderPrompt(
    nodeId: string,
    prompt: PromptId,
    visit: number,
    reads: Record<string, unknown>,
    outputKeys: string[],
    config?: AgentConfig,
    outputTypes?: OutputTypes,
  ): string {
    const raw = readFileSync(join(this.pinDir(), `${prompt}.md`), "utf8");
    const { frontmatter, body } = splitFrontMatter(raw);
    const version = Number(frontmatter?.match(/^version:\s*(\d+)\s*$/m)?.[1] ?? 1);

    let jumpMessage: string | undefined;
    if (this.jumpNote && this.jumpNote.node === nodeId) {
      jumpMessage = this.jumpNote.message;
      this.jumpNote = null; // consumed by this attempt
    }
    let replyMessage: string | undefined;
    if (this.replyNote && this.replyNote.node === nodeId) {
      replyMessage = this.replyNote.message;
      this.replyNote = null; // consumed by this attempt (replay: at node-started)
    }
    let answered: AnswerNote | undefined;
    if (this.answerNote && this.answerNote.node === nodeId) {
      answered = this.answerNote;
      this.answerNote = null; // consumed by this attempt (replay: at node-started)
    }
    let refusalMessage: string | undefined;
    if (this.refusalNote && this.refusalNote.node === nodeId) {
      refusalMessage = this.refusalNote.message;
      this.refusalNote = null; // consumed by this attempt (replay: at node-started)
    }
    const logged = this.log.read();
    const reentryAfterVisit = this.reentryAfterVisit(logged, nodeId, visit);
    // HOW-47: a steer whose turn ended before another tool call never reached it. The executor
    // that could have delivered it has returned by now, so it is carried into THIS render —
    // the run's next agent prompt — and its seq is logged so reconstruction reads the same text
    // HOW-73: but never a steer to a SIBLING branch whose turn is still live — that one can still
    // be delivered; only a steer whose turn has finished (or this step's own) is carried
    const carried = undeliveredSteers(logged).filter((st) =>
      st.node === nodeId || logged.some((e) => e.type === "node-finished" && e.node === st.node && e.visit === st.visit));
    // HOW-48: the previous visit stopped where the operator asked — brief this one from its words
    const stopResume = stopResumeFor(logged, nodeId, visit);
    // HOW-36: what that visit had done, derived from the log — reconstruction re-derives it
    const handoff = reentryAfterVisit === undefined ? undefined : deriveHandoff(logged, nodeId, reentryAfterVisit, outputKeys);
    // HOW-37: render rules v2 — an oversized value is elided around a stub naming where the
    // whole of it lives; the run's own inputs (the operator's words) are never elided
    const contextCap = config?.contextCap ?? DEFAULT_CONTEXT_CAP;
    const priorEvents = logged;
    const { text: rendered, read: contextRead, elided } = renderTemplate(
      body,
      (key) => (key in reads ? reads[key] : this.ctx.get(key, { node: nodeId, visit })),
      { version: RENDER_VERSION, cap: contextCap, exempt: new Set(inputKeys(this.graph.def)), sourceOf: (key) => this.valueSource(priorEvents, key) },
    );
    // HOW-57 (G8): a stacked run's every agent step judges only its own range
    const stackedOn = this.stackedOn(nodeId, visit);
    // a review of repairs judges only the repairs' range (core/graph.ts reviewsWorkOf)
    const def = this.graph.def.nodes[nodeId];
    const reviewed = def?.kind === "agent" ? def.reviewsWorkOf : undefined;
    const scope = reviewed && reviewed.length > 0 ? scopeForReview(logged, nodeId, reviewed, { cwd: this.workCwd(), logPath: this.log.path }) : undefined;
    // HOW-72: a publish step is told which criteria this run did not prove, to disclose them
    const unproven = this.notProvenFor(nodeId, visit, logged);
    // system-map 0.1: every suffix goes in BEFORE hashing, so the hash covers what is sent
    const skills = skillsForHarness(config?.harness, config?.skills);
    const finalRendered = assemblePrompt({
      body: rendered,
      ...(stackedOn ? { stackedOn } : {}),
      ...(scope ? { repairScope: scope } : {}),
      ...(unproven.length ? { notProven: unproven } : {}),
      jumpMessage,
      replyMessage,
      ...(answered ? { answer: answered.answer } : {}),
      refusalMessage,
      reentryAfterVisit,
      ...(handoff ? { handoff } : {}),
      steerMessages: carried.map((c) => c.text),
      stopResumeMessage: stopResume?.last_message,
      skills,
      outputKeys,
      ...(outputTypes ? { outputTypes } : {}),
      suffixVersion: SUFFIX_VERSION,
    });
    const hash = renderedHash(finalRendered);
    this.lastRender.set(nodeId, hash);
    this.log.append({
      type: "prompt-rendered",
      node: nodeId,
      visit,
      prompt,
      prompt_version: version,
      rendered_hash: hash,
      context_read: contextRead,
      harness: config?.harness,
      model: config?.model,
      effort: config?.effort,
      ...(config?.effortInert !== undefined ? { effort_inert: config.effortInert } : {}),
      ...(hasTools(config?.tools) ? { tools: config!.tools } : {}),
      ...(config?.diagnosticsCommand !== undefined ? { diagnostics_command: config.diagnosticsCommand } : {}),
      skills,
      output_keys: outputKeys,
      suffix_version: SUFFIX_VERSION,
      ...(this.pinnedIncludes[prompt] ? { includes: this.pinnedIncludes[prompt] } : {}),
      ...(reentryAfterVisit !== undefined ? { reentry_after_visit: reentryAfterVisit } : {}),
      render_version: RENDER_VERSION,
      context_cap: contextCap,
      ...(Object.keys(elided).length ? { context_sources: elided } : {}),
      ...(carried.length ? { steers_carried: carried.map((c) => c.seq) } : {}),
      ...(stopResume ? { resumed_after_stop: stopResume.seq } : {}),
      ...(answered ? { answered: answered.seq } : {}),
      ...(stackedOn ? { stacked_on: stackedOn } : {}),
      ...(scope ? { repair_scope: scope } : {}),
      ...(unproven.length ? { not_proven: unproven } : {}),
      ...(outputTypes && Object.keys(outputTypes).length ? { output_types: outputTypes } : {}),
    });
    return finalRendered;
  }

  /**
   * HOW-72: the live criteria this run did not prove, for a step that discloses them
   * (core/acceptance.ts disclosesAcceptance) — [] for any other step, and when every row passed
   * or was waived. Derived here once and logged as `not_proven`, so reconstruction and the
   * viewer read the very list the step was given. Unreadable criteria disclose nothing rather
   * than failing the render: there is then no contract to disclose.
   */
  private notProvenFor(nodeId: string, visit: number, events: readonly LoggedEvent[]): Array<{ id: string; text: string; reason: string }> {
    const def = this.graph.def.nodes[nodeId];
    if (!def || !disclosesAcceptance(def.kind, nodeReads(def), Object.keys(this.graph.writesOf(nodeId)))) return [];
    let rows: AcceptanceRow[] | null = null;
    try {
      if (this.ctx.has(ACCEPTANCE_KEY)) rows = asAcceptance(this.ctx.get(ACCEPTANCE_KEY, { node: `${nodeId}(not-proven)`, visit }));
    } catch {
      return [];
    }
    return rows ? notProven(rows, waivedCriteria(events), evidenceSources(events)) : [];
  }

  /**
   * HOW-57 (G8): what this run's branch is stacked on — `deps.base` @ `deps.base_tip`, when the
   * graph publishes them and both are non-empty. A graph that never writes them (every graph but
   * implement-stacked) is never stacked; neither is a run whose base merged and was replayed
   * onto the default branch (`git:restack` publishes "" then).
   */
  private stackedOn(nodeId: string, visit: number): { branch: string; sha: string } | undefined {
    const reader = { node: `${nodeId}(stacked)`, visit };
    try {
      if (!this.ctx.has("deps.base") || !this.ctx.has("deps.base_tip")) return undefined;
      const branch = this.ctx.get("deps.base", reader);
      const sha = this.ctx.get("deps.base_tip", reader);
      return typeof branch === "string" && branch !== "" && typeof sha === "string" && sha !== "" ? { branch, sha } : undefined;
    } catch {
      return undefined; // unreadable here (veiled mid-attempt): not stacked, rather than a crash
    }
  }

  /**
   * HOW-37: where the whole value of `key` is, for an elision stub — the latest SUCCEEDED
   * attempt that published it, and the log it is recorded in. Derived from the log, so it is
   * the same sentence however often the node is rendered, and it is logged with the render.
   */
  private valueSource(events: readonly LoggedEvent[], key: string): string {
    const writer = events.findLast((e) => e.type === "node-finished" && e.status === "succeeded" && key in e.writes);
    const where = writer?.type === "node-finished" ? `the output of ${writer.node}@${writer.visit}` : `the value of ${key}`;
    return `${where}, recorded in full in ${this.log.path}`;
  }

  // ---- attribution (A5.3) ------------------------------------------------------

  /** the routing verdict's attribution, built (not appended) so it joins the edge's write (HOW-89) */
  private verdictEvent(node: string, edge: EdgeDef<any>): RunEvent | null {
    const hash = this.lastRender.get(node);
    if (!hash || !edge.condition) return null;
    const visit = this.visits[node] ?? 1;
    return { type: "prompt-outcome", rendered_hash: hash, node, visit, verdict_downstream: edge.condition.label };
  }

  private attributeTerminal(outcome: "success" | "failed" | "aborted"): void {
    // HOW-100: a rescued run is never scored as the prompt's — say so on the outcome itself
    const interventions = this.lastRender.size ? runInterventions(this.log.read()) : [];
    for (const [node, hash] of this.lastRender)
      this.log.append({ type: "prompt-outcome", rendered_hash: hash, node, visit: this.visits[node] ?? 1, terminal_outcome: outcome, interventions });
  }

  // ---- plumbing ----------------------------------------------------------------

  private freshContext(): void {
    this.ctx = new ContextStore(contextDeclarations(this.graph));
  }

  private seedInputs(inputs: Record<string, unknown>): void {
    this.ctx.beginAttempt(INPUTS_NODE, 0);
    for (const k of this.graph.def.inputs) if (!(k in inputs)) throw new EngineError(`missing run input: ${k}`);
    // HOW-115: an optional input the run was not given takes its default — on resume too, so a
    // log from before the input existed is seeded exactly like a new run without it
    for (const [k, v] of Object.entries(seededInputs(this.graph.def, inputs))) this.ctx.set(k, v);
    this.ctx.endAttempt("succeeded");
  }

  private parkOn(p: Park, finished?: RunEvent): RunState {
    return this.park(p.node, p.visit, p.code, p.reason, finished ? [finished] : [], p.ask);
  }

  /**
   * `before` (HOW-89): events that must land in the same write as the park — a step's finish.
   * HOW-125 (D4): a code the graph declares page-scoped is stamped `page_scoped` here, the one
   * place an engine park is raised, so the attention record copies it at raise.
   */
  private park(node: string, visit: number, code: ParkCode, reason: string, before: RunEvent[] = [], ask?: unknown): RunState {
    const quiet = (this.graph.def.pageScopedParks as readonly ParkCode[] | undefined)?.includes(code) === true;
    const raised: RunEvent = {
      type: "attention-raised", node, visit, reason, code,
      ...(ask !== undefined ? { ask } : {}),
      ...(quiet ? { page_scoped: true as const } : {}),
    };
    if (before.length) this.log.appendAll([...before, raised]);
    else this.log.append(raised);
    return { state: "parked", node, reason, code };
  }
}
