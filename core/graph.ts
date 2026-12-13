/**
 * Howdah graph schema — TypeScript-native workflow graphs (shaping A0.1/A0.2, eng review D2).
 *
 * The type-checker is the validator for NAMES AND TYPES: context keys are `keyof C`,
 * condition tests receive typed values, prompt refs are strings today and become the
 * generated `PromptId` union at T4. STRUCTURE (paths, fallbacks, terminals) is proven by
 * `validate()` before any run — a graph that loads is a graph that cannot fail a context
 * read at runtime (HOW-101: including a read of a key the node itself writes `cleared` or
 * `per-visit`, which its own attempt hides before it reads).
 *
 * Node kinds (Orbital's shapes, made discriminated):
 *
 *   agent      runs a prompt through a harness; declares typed outputs
 *   command    runs a script/probe; declares the facts it emits
 *   worktree   create/remove an isolated checkout; emits facts (e.g. worktree.clean)
 *   wait       parks the run for a duration; writes nothing
 *   approval   a human decision on a proposal (system-map 1a) — see ApprovalNodeDef
 *   parallel   HOW-73: runs 2–8 read-only branch steps at once, then continues at `join`
 *   terminal   ends the run with an outcome
 *
 * Routing: edges carry an optional typed condition + weight. Highest-weight passing
 * condition wins; an unconditional edge is the weight-0 fallback. A node whose conditional
 * edges all fail AND has no fallback does not dead-end: the run PARKS as needs-attention
 * (Orbital semantics: stages without a matching edge await the operator). Exhaustive
 * conditional sets over closed choice types are therefore legal and common.
 */
import { ACCEPTANCE_KEY } from "./acceptance";
import { cycleNodes } from "./validate";
import { validateGraph, formatViolations, type GraphShape, type HiddenScope, type Violation } from "./validate";
import { defaultHarness, effortFor, harnessNames, harnessSpec, isHarness, resolveFallbackChain, type HarnessName } from "./harnesses";
import type { Scope } from "./context";
import type { GraphSpec } from "./graph-spec";
import type { PromptId } from "./prompt-ids";

/** The generated union from prompts/codegen.ts — an unknown id is a compile error. */
export type PromptRef = PromptId;

/** HOW-17: the names, and every per-harness fact, live in core/harnesses.ts. */
export type Harness = HarnessName;

/** HOW-33: `max` is claude's; core/harnesses.ts says what each harness does with each level */
export type Effort = "low" | "medium" | "high" | "xhigh" | "max";
export type PermissionMode = "manual" | "acceptEdits" | "auto" | "bypassPermissions" | "dontAsk" | "plan";

/** per-agent execution config — resolution order: run override → node → graph default */
export interface AgentConfig {
  harness?: Harness;
  model?: string;
  effort?: Effort;
  /**
   * HOW-33 — RESOLVED configs only: why the effort some layer set does not reach the harness
   * ("effort high: not supported by cursor"). Set by resolveAgentConfigLayers, never by a
   * layer; when it is set `effort` is undefined, so nothing downstream sends a value the
   * harness would refuse or silently ignore.
   */
  effortInert?: string;
  permissionMode?: PermissionMode;
  maxTurns?: number;
  /** skills the node expects available; surfaced to the agent and asserted by doctor */
  skills?: string[];
  /**
   * HOW-38: a wall-clock ceiling for one agent turn. When it passes, the harness's whole
   * process group is killed and the run parks `turn-timeout`. Unset: no ceiling for claude and
   * cursor; HOW-97: a codex turn falls back to DEFAULT_TURN_TIMEOUT_MS (2h) and also has an idle
   * watchdog (15 min with no app-server event, tool calls in flight and operator asks excepted),
   * both parking `turn-timeout` (engine/executors/stuck.ts). A default maxTurns is deliberately
   * NOT set either, because stuck detection plus this ceiling cover the burn case without
   * truncating legitimately long builds.
   */
  turnTimeoutMs?: number;
  /**
   * HOW-38: `false` opts a node out of stuck detection (engine/executors/stuck.ts) — for a step
   * whose whole job is polling the same command. Default on.
   */
  stuckDetection?: boolean;
  /**
   * HOW-37: the most characters one context value's RENDERED text may take in this node's
   * prompt before it is elided around a stub (core/template.ts). Default DEFAULT_CONTEXT_CAP.
   * The stored value is never touched — edge conditions and the log keep the whole thing.
   */
  contextCap?: number;
  /**
   * HOW-43: how many times in a row a visit that filled its context window is continued
   * AUTOMATICALLY — a fresh visit, same harness, briefed with the HOW-36 handoff — before the
   * run parks for a human. Default 1. 0 restores HOW-14's park-every-time.
   */
  contextRetries?: number;
  /**
   * HOW-41: the node's action space — tool names (or claude patterns like `Bash(git *)`) the
   * agent may use without asking (`allow`) and may never use (`deny`). Translated per harness
   * by core/harnesses.ts `toolFlags`; a harness that cannot honour a restriction REFUSES TO
   * START the node (park `tools-unsupported`), because silently running unrestricted is the
   * dangerous failure. `readOnly` beats it: a plan-mode node keeps `deny` and loses `allow`.
   */
  tools?: AgentTools;
  /**
   * HOW-39: run the workspace's `diagnosticsCommand` after every edit, inside the turn (a
   * claude PostToolUse hook). Opt-in, default off until an A/B result says otherwise;
   * `readOnly` forces it off. A harness without edit hooks ignores it, and says so.
   */
  diagnostics?: boolean;
  /**
   * HOW-39 — RESOLVED configs only: the command the hook will actually run, set by the engine
   * when the node opted in, the harness can, and the workspace has one. Never a setting.
   */
  diagnosticsCommand?: string;
  /**
   * HOW-117 — RESOLVED configs only: the `mcp.json` a `browser: true` QA visit attaches to claude
   * (engine/executors/qa.ts writes it per visit and hands it in). With it, claude runs with that
   * server and nothing else (`--mcp-config <file> --strict-mcp-config --tools ""`, its tools
   * allowed). Never a setting, never a layer.
   */
  mcpConfig?: string;
}

export interface AgentTools {
  allow?: string[];
  deny?: string[];
}

/** a tools setting that says nothing (no names on either side) is no setting at all */
export function hasTools(t: AgentTools | undefined): t is AgentTools {
  return !!t && ((t.allow?.length ?? 0) > 0 || (t.deny?.length ?? 0) > 0);
}

/**
 * Every AgentConfig key a node or layer may set, in one list — what the engine and the
 * viewer's graph API copy off a node, so a new knob cannot be resolved in one and dropped by
 * the other. `effortInert` and `diagnosticsCommand` are absent on purpose: they are RESOLUTION
 * results, never settings.
 */
export const AGENT_CONFIG_KEYS = [
  "harness", "model", "effort", "permissionMode", "maxTurns", "skills", "turnTimeoutMs", "stuckDetection", "contextCap", "contextRetries", "tools", "diagnostics",
] as const satisfies ReadonlyArray<Exclude<keyof AgentConfig, "effortInert" | "diagnosticsCommand" | "mcpConfig">>;

/** the AgentConfig a node declares, copied key by key (undefined keys omitted) */
export function agentConfigOf(def: AgentConfig): AgentConfig {
  const out: Record<string, unknown> = {};
  for (const k of AGENT_CONFIG_KEYS) if (def[k] !== undefined) out[k] = def[k];
  return out as AgentConfig;
}

/**
 * Would this model name reach this harness intact? A model name is harness-specific and a
 * leaked one is an API 400, so a name that plainly belongs to ANOTHER harness is refused
 * here rather than at the API. A name no harness claims is still allowed through — that is
 * how a brand-new model works on the day it ships, before this table hears about it.
 *
 * HOW-17: the families are declared in core/harnesses.ts, not owned by a pair of regexes
 * here, so a third harness is one table entry rather than a third branch. A name the table
 * does not know (tuning.json is hand-editable and blind-cast on load) has no family to
 * check against, so the model is allowed through rather than dereferenced into a throw —
 * this function decides what to REFUSE, and it can only refuse on evidence.
 */
export function modelFitsHarness(harness: Harness, model: string): boolean {
  const spec = isHarness(harness) ? harnessSpec(harness) : undefined;
  if (!spec) return true;
  if (spec.modelFamily.test(model)) return true;
  if (spec.acceptsForeignModels) return true; // cursor serves sonnet and gpt alike
  return !harnessNames().some((other) => other !== harness && harnessSpec(other).modelFamily.test(model));
}

/**
 * First set value wins, layer by layer. Two rules are not "first wins":
 *   - the MODEL is the first one that fits the resolved harness, so a claude model in a lower
 *     layer does not follow a node onto codex;
 *   - the PERMISSION MODE is the harness's own when it declares one (claude always runs in
 *     `auto`), and otherwise the first layer that set one — HOW-17: read off harnessSpec, so
 *     cursor does not silently inherit claude's `auto`.
 *
 * `configuredDefaultHarness` is config.json's `defaultHarness` (the caller read it from
 * disk); with none set the default is still claude.
 */
export function resolveAgentConfigLayers(
  layers: Array<AgentConfig | undefined>,
  opts: { configuredDefaultHarness?: string } = {},
): AgentConfig {
  const pick = <K extends keyof AgentConfig>(k: K): AgentConfig[K] => {
    for (const layer of layers) {
      const value = layer?.[k];
      if (value !== undefined) return value;
    }
    return undefined;
  };
  // tuning.json is hand-editable and `loadTuning` blind-casts it, so `pick` can hand back a
  // string no harness table entry answers to. That degrades to the configured default the
  // way it did before the table existed: a typo must not make every graph unrunnable, and a
  // run parked as `executor-threw` would say nothing about which key to fix.
  const picked = pick("harness");
  const harness = isHarness(picked) ? picked : defaultHarness(opts.configuredDefaultHarness);
  let model: string | undefined;
  for (const layer of layers) {
    if (layer?.model && modelFitsHarness(harness, layer.model)) {
      model = layer.model;
      break;
    }
  }
  // HOW-33: effort is re-mapped for the harness that RESOLVED — which is what keeps a claude
  // level from leaking onto the fallback harness — and an effort it cannot take is said to be
  // inert rather than dropped
  const effort = effortFor(harness, pick("effort"));
  return {
    harness,
    model,
    effort: effort.effort,
    ...(effort.inert !== undefined ? { effortInert: effort.inert } : {}),
    permissionMode: harnessSpec(harness).forcedPermissionMode ?? pick("permissionMode"),
    maxTurns: pick("maxTurns"),
    skills: pick("skills"),
    turnTimeoutMs: pick("turnTimeoutMs"),
    stuckDetection: pick("stuckDetection"),
    contextCap: pick("contextCap"),
    contextRetries: pick("contextRetries"),
    tools: pick("tools"),
    diagnostics: pick("diagnostics"),
  };
}

/**
 * HOW-86: is this step a REVIEWER of the author's work? A read-only agent step that writes a
 * `review_verdict` — implementation.local_review (implement-ticket, improve-codebase,
 * implement-slice) and delivery.review_repairs. Not the criteria step or the report (they write
 * no verdict), and not review-teammate-pr's reviewer (its author is not ours: it writes a
 * different key). A rule over the declaration, so a graph opts in by what it already says.
 */
export function isReviewerNode(def: NodeDef<any>): boolean {
  return def.kind === "agent" && def.readOnly === true && "review_verdict" in nodeWrites(def);
}

/**
 * HOW-86: the harness a reviewer should run on so it does not share the author's blind spots —
 * the first harness in the fallback-chain ORDER (config.json `fallbackChain`, HOW-77) that is not
 * the author's, is set up (`ready`: logged in), has not run out in this run (`spent`), and is not
 * an `internal` harness (opencode runs claude, so it is the author's family again). Undefined
 * when there is none — one harness set up keeps today's behaviour; nothing ever falls back to a
 * harness that is not set up.
 */
export function independentHarness(
  author: Harness,
  opts: { ready: readonly HarnessName[]; spent?: ReadonlySet<HarnessName>; chain?: readonly string[] },
): HarnessName | undefined {
  return resolveFallbackChain(opts.chain).find(
    (h) => h !== author && opts.ready.includes(h) && !opts.spent?.has(h) && harnessSpec(h).status !== "internal",
  );
}

export interface OutputSpec {
  scope: Scope;
  /** doc string surfaced in the UI and to the reviser */
  description?: string;
}

type Keys<C> = keyof C & string;

/**
 * system-map 1a (D3/2A, D6/5A, D15, D22) — a human gate on an agent's proposal.
 *
 *   proposal    the context key a proposer node writes; every successful write of it opens a
 *               new proposal ROUND (`ghost-proposed`, engine/run.ts) that a decision binds to
 *   base        the context key holding the snapshot the proposal was drawn against:
 *               { manifest_hash, fingerprint, commit } (engine/slice-decision.ts BaseSnapshot)
 *   decision    written every time the node finishes, scope `per-visit`:
 *               { outcome: "approved" | "feedback" | "stale", proposal_id, proposal_hash, manifest_hash }
 *   feedback    written every time the node finishes, scope `sticky`: the comments sent
 *               ([] on approve and on stale) — what the proposer reads for its redraw
 *   redesignTo  where `redesign <run> <msg>` jumps (budgets reset). On that node the
 *               `feedback` key is ENGINE-OWNED: the graph adds the write (Graph.writesOf) and
 *               the engine seeds it when the node succeeds (engine/run.ts
 *               seedRedesignFeedback). The node must NOT declare it itself — its executor
 *               never sees the key, so no outputs contract asks an agent for it and no
 *               command's facts check demands it.
 *
 * The node never finishes while it waits: its executor returns `awaiting` and the run parks
 * (`awaiting-approval`) until a decision event lands, so waiting never consumes a visit.
 * Scopes are fixed by the kind — nodeWrites() derives them — so a graph cannot declare a
 * decision that survives re-entry.
 */
export interface ApprovalNodeDef<C extends object> {
  kind: "approval";
  proposal: Keys<C>;
  base: Keys<C>;
  decision: Keys<C>;
  feedback: Keys<C>;
  redesignTo: string;
  class?: string;
}

/**
 * HOW-73: a fork/join. The engine runs every branch — each ONE existing agent or command step —
 * in the same process, up to `concurrency` at once (default: all of them), and continues at
 * `join` once EVERY branch has succeeded. A branch that parks parks the run naming it; the
 * finished siblings are kept and a resume re-runs only what has not succeeded.
 *
 * v1 is deliberately narrow, and `Graph.validate()` refuses everything outside it with a reason:
 * branches share the run's one worktree, so none may write files (a `readOnly` agent, or a
 * command declaring `changesFiles: false`); branches write DISJOINT keys and may not read a
 * sibling's; a branch is reached only through its parallel step and has no edges of its own;
 * and a parallel step has no edges either — its one successor is `join`, and routing after the
 * join is the join step's own edges, over the merged context.
 */
export interface ParallelNodeDef {
  kind: "parallel";
  branches: readonly string[];
  join: string;
  /** how many branches run at once; 1..branches.length, default all */
  concurrency?: number;
  class?: string;
}

/** HOW-73: the fewest and most branches a parallel step may name */
export const PARALLEL_MIN_BRANCHES = 2;
export const PARALLEL_MAX_BRANCHES = 8;

export type NodeDef<C extends object> =
  | ({
      kind: "agent";
      prompt: PromptRef;
      reads?: Keys<C>[];
      writes?: Partial<Record<Keys<C>, OutputSpec>>;
      maxVisits?: number;
      class?: string;
      /**
       * system-map 1a (D3/2A): a pre-start gate — the node starts only while the named
       * approval node's CURRENT proposal is approved, and (first attempt after that approval)
       * the live worktree still matches the approved base. Checked before node-started, so a
       * refusal consumes no visit. It exists because `jump` can move a stopped run straight
       * past the approval node.
       */
      requires?: { approvalOf: string };
      /**
       * system-map 1a (D6/5A): a HARD constraint, not a default — the resolved permission
       * mode is always "plan", whatever a run override, UI tuning or graph default says. A
       * proposer that wrote files would move the fingerprint and invalidate its own proposal.
       */
      readOnly?: true;
      /**
       * HOW-51: a pre-start gate like `requires` — the node starts only while every live
       * criterion in `acceptance` passes or was waived by a human decision event. The node
       * must read `acceptance` (validate() checks), which is also what proves a writer exists.
       * HOW-72: OPT-IN, off by default, and no built-in graph sets it — they publish anyway and
       * disclose the unmet rows in the PR (suffix v11). A hand-built graph may still gate on it.
       */
      requiresAcceptance?: true;
      /**
       * HOW-54: `false` declares that this agent step never changes the worktree — it plans, or
       * it publishes — so a visit of it that changes nothing is not a stalled loop. Absent: an
       * agent that is not readOnly is expected to change files, and on a cycle a visit that
       * changes none parks `no-progress` (engine/run.ts).
       *
       * HOW-75: also declared by a step that MAY rightly change nothing and whose "no change" is
       * routed on instead of parked — the delivery repairs, each followed by `repair:changed`
       * (delivery.repair_check), which sends an unchanged repair to the wait rather than the
       * review, and whose repeat the probe parks as `repair-stalled` (core/repair-stall.ts).
       */
      changesFiles?: false;
      /**
       * A review of repairs judges only what the repairs changed. Names the agent steps whose
       * work this step reviews; the engine finds in the log the commit the EARLIEST of those
       * steps started from since this step last judged (engine/repair-scope.ts) and briefs the
       * step (suffix v9) to judge `<that commit>..HEAD`. Without it a repair review re-judged
       * the whole branch against its target and found a new rule to reject on every visit —
       * three rejects on three different rules, each about code an earlier repair wrote.
       */
      reviewsWorkOf?: readonly string[];
      /**
       * HOW-125 (CP-5, D1): this step ASKS the operator one question per visit. After a
       * successful visit the engine parks the run `awaiting-answer`, carrying the question from
       * the step's one `question` write, BEFORE routing. An operator's answer routes on from the
       * finished step (continueAfterFinish, R6a) and reaches this step's next visit through
       * suffix v12; a resume with no answer re-parks the same question (D2). validate() requires
       * exactly one write named `question` or ending in `.question`, and refuses it on a branch.
       */
      awaitsAnswer?: true;
      /**
       * HOW-117 (R14, FC-8): a QA step that drives the workspace's running app in a browser.
       * engine/executors/qa.ts wraps the agent executor for it: it takes the workspace's QA lock
       * for the whole visit, starts ONE preview inside it (stopped in the visit's `finally`),
       * and attaches the hand-written browser server (qa-browser-mcp.ts) as claude's only tools.
       * Claude only for now — on any other harness the step publishes `qa.result` not-checked
       * without spawning. validate() requires `changesFiles: false`, refuses `readOnly` (plan mode
       * would refuse the browser's tool calls), a declared `tools` (toolsGate would park codex
       * before the not-checked could be said) and a parallel branch (one preview per visit).
       */
      browser?: true;
    } & AgentConfig)
  | {
      kind: "command";
      /** shell script or named probe (e.g. "probe:pr") */
      run: string;
      reads?: Keys<C>[];
      writes?: Partial<Record<Keys<C>, OutputSpec>>;
      timeoutMs?: number;
      maxVisits?: number;
      class?: string;
      /**
       * HOW-73: `false` declares the command never changes the worktree, which is what lets it
       * be a branch of a parallel step (branches share the run's one worktree). Not enforced at
       * run time — a declaration, like an agent's `changesFiles`.
       */
      changesFiles?: false;
    }
  | {
      kind: "worktree";
      action: "create" | "remove";
      /**
       * HOW-57: a `create` may read `deps.base` / `deps.base_tip` (implement-stacked) — the
       * branch and commit it starts from instead of origin's default. Proven like any read.
       */
      reads?: Keys<C>[];
      writes?: Partial<Record<Keys<C>, OutputSpec>>;
      class?: string;
    }
  | {
      kind: "wait";
      duration: string;
      /**
       * HOW-57 (G5): longer waits while nothing changes — the sleep is `[duration, ...backoff]`
       * indexed by how many polls in a row the predecessor reported the same thing (capped at
       * the last). Absent: every wait is `duration`, exactly as before.
       */
      backoff?: string[];
      class?: string;
    }
  | ApprovalNodeDef<C>
  | ParallelNodeDef
  | { kind: "terminal"; outcome: "success" | "failed" | "aborted"; label?: string };

/** The context keys a node reads — the one answer the validator, engine and jump precheck share. */
export function nodeReads(node: NodeDef<any>): string[] {
  if (node.kind === "approval") return [node.proposal, node.base];
  return "reads" in node && node.reads ? [...node.reads] : [];
}

/** The context keys a node writes, with scopes. Approval scopes are fixed by the kind. */
export function nodeWrites(node: NodeDef<any>): Record<string, OutputSpec> {
  if (node.kind === "approval")
    return {
      [node.decision]: { scope: "per-visit", description: "the operator's decision on the current proposal round" },
      [node.feedback]: { scope: "sticky", description: "comments sent with the decision ([] on approve / stale)" },
    };
  return "writes" in node && node.writes ? ({ ...node.writes } as Record<string, OutputSpec>) : {};
}

export interface Condition<C extends object, K extends Keys<C> = Keys<C>> {
  /** the keys the test consumes — validated against out(from), and all the test may see */
  reads: K[];
  test: (values: Pick<C, K>) => boolean;
  /** human-readable form for the UI and the event log */
  label: string;
}

export interface EdgeDef<C extends object> {
  from: string;
  to: string;
  condition?: Condition<C>;
  /** higher wins among passing conditions; unconditional edges are the weight-0 fallback */
  weight?: number;
}

export interface GraphDef<C extends object> {
  name: string;
  description?: string;
  /** graph-wide agent defaults; node settings override these, run overrides beat both */
  defaults?: AgentConfig;
  entry: string;
  /** required run inputs — available in context at entry */
  inputs: Keys<C>[];
  /**
   * HOW-115 (FC-5): OPTIONAL run inputs, each with the default a run that was not given it is
   * seeded with — at start AND on resume, so a log from before the key existed resumes with the
   * default. Available at entry exactly like a required input (the path validator sees them in
   * in(entry)). A run input is argv text, so a default is a string; `""` is the one value both
   * `{{#if}}` and the is-empty predicate read as absent, which is what keeps a run without the
   * input rendering and routing as it did before the input existed (R10). OMITTED, never `{}`,
   * when a graph has none: `shapeOf` adds the key only when present, so every other graph's
   * shape and `graph_hash` are untouched.
   */
  optionalInputs?: Partial<Record<Keys<C>, string>>;
  nodes: Record<string, NodeDef<C>>;
  edges: EdgeDef<C>[];
  /**
   * HOW-125 (D4): the park codes this graph declares PAGE-SCOPED — durable (an attention
   * record is still written) but quiet: no OS banner, browser notification, chime, re-ring,
   * Slack escalation, inbox row or amber status (core/page-scope.ts isPageScoped). Typed so
   * that ONLY `awaiting-answer` can be declared: every other park of the graph still rings.
   * OMITTED when a graph has none, so `shapeOf` and every other graph's `graph_hash` stay put.
   */
  pageScopedParks?: readonly PageScopableParkCode[];
  /**
   * HOW-108: the step a looping graph's CYCLE starts at (improve-codebase: `discover`). Every
   * time a visit of it starts, every OTHER step's maxVisits floor moves to its current visit
   * count — exactly what a `reset_budgets` operator-jump does (system-map 0.3) — so a cap means
   * "per cycle" and a healthy run can loop forever while a runaway loop inside one cycle parks.
   * The cycle-start step keeps its own floor, so its own maxVisits (if any) caps CYCLES. The
   * reset is recorded on that `node-started` as `cycle_start: true` and replay reads it from the
   * event, never from the graph. Visit numbers still only climb. validate() refuses a step that
   * does not exist, is not on a cycle, is a terminal, or is (a branch of) a parallel step.
   * OMITTED when unset, so `shapeOf` and every other graph's `graph_hash` stay put.
   */
  cycleStart?: string;
  /**
   * HOW-125 (D8): `"refuse"` — a mid-turn harness ask (claude's AskUserQuestion, codex's
   * request_user_input) is answered by the executor itself with a refusal telling the turn to
   * put its question in its output; it never parks. Absent: a mid-turn ask parks as before.
   */
  midTurnAsks?: "refuse";
  /**
   * system-map 1a (hook for 1c's GhostSet validator): checks a proposal before it becomes a
   * round. Called with the value a node wrote to an approval node's `proposal` key; a
   * non-null result is the reason the write is refused — the proposer's attempt fails and
   * the run parks `attempt-failed` with that message, so the agent can be told what to fix.
   *
   * system-map 1c: `run` says WHICH run the proposal belongs to, because a real validator
   * (graphs/implement-slice.ts: GhostSet ids against the base snapshot) must load that run's
   * base — `dir` is the run directory (manifests live in <dir>/maps/), `base` is the value of
   * the approval node's `base` key at the proposer's exit (undefined if unreadable) and `cwd`
   * is where the run works (its worktree once one exists).
   */
  validateProposal?: (proposal: unknown, approvalNode: string, run: ProposalRun) => string | null;
  /**
   * HOW-22: the declarative spec this graph was COMPILED from, when it was built in the
   * viewer's graph builder rather than written by hand (core/graph-spec.ts buildGraph).
   *
   * It is carried here so the builder can re-open exactly what it wrote instead of
   * reverse-engineering a spec out of TypeScript. Nothing in the engine reads it — a graph
   * with a spec and the same graph written by hand behave identically — and a hand-written
   * graph simply has none, which is how the viewer knows to offer the source editor instead.
   * The import is type-only, so core/graph-spec.ts may import this module at runtime.
   */
  spec?: GraphSpec;
}

/** Which run a proposal is validated for (GraphDef.validateProposal). */
export interface ProposalRun {
  dir: string;
  base: unknown;
  cwd: string | undefined;
}

export class GraphError extends Error {}

/** HOW-125 (D4): the only park code a graph may declare page-scoped (GraphDef.pageScopedParks) */
export type PageScopableParkCode = "awaiting-answer";

/** HOW-125: the one key an `awaitsAnswer` step's question is published under, or null */
export function questionKey(node: { writes?: object }): string | null {
  const keys = Object.keys(node.writes ?? {}).filter((k) => k === "question" || k.endsWith(".question"));
  return keys.length === 1 ? keys[0]! : null;
}

/** HOW-115: every run input a graph takes — the required ones, then the optional ones */
export function inputKeys(def: Pick<GraphDef<any>, "inputs" | "optionalInputs">): string[] {
  return [...def.inputs, ...Object.keys(def.optionalInputs ?? {})];
}

/** HOW-115: the optional inputs and their defaults ({} for a graph with none) */
export function inputDefaults(def: Pick<GraphDef<any>, "optionalInputs">): Record<string, string> {
  return { ...(def.optionalInputs ?? {}) } as Record<string, string>;
}

/**
 * HOW-115: the value of each run input a graph takes, from what the run was given: a required
 * one as given (undefined when missing — the caller refuses), an optional one as given, else its
 * default. The one rule start, resume, the jump precheck and the migration dry run share.
 */
export function seededInputs(def: Pick<GraphDef<any>, "inputs" | "optionalInputs">, given: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const k of def.inputs) out[k] = given[k];
  for (const [k, d] of Object.entries(inputDefaults(def))) out[k] = k in given ? given[k] : d;
  return out;
}

export class Graph<C extends object> {
  constructor(readonly def: GraphDef<C>) {}

  /**
   * Everything a node publishes: its own declared writes (nodeWrites) plus the ENGINE-OWNED
   * writes the graph adds — an approval node's feedback key on its redesignTo node. The
   * executor-facing declaration (`def.writes`) stays the node's own.
   */
  writesOf(nodeId: string): Record<string, OutputSpec> {
    const node = this.def.nodes[nodeId];
    const out = node ? nodeWrites(node) : {};
    for (const [, approval] of this.approvalNodes())
      if (approval.redesignTo === nodeId)
        out[approval.feedback] = { scope: "sticky", description: "engine-owned: unconsumed redesign messages (system-map D22)" };
    return out;
  }

  /** writers per key, derived from node declarations — feeds ContextStore's constructor. */
  declarations(): Record<string, { scope: Scope; writer: string[] }> {
    const out: Record<string, { scope: Scope; writer: string[] }> = {};
    for (const id of Object.keys(this.def.nodes)) {
      for (const [key, spec] of Object.entries(this.writesOf(id))) {
        const existing = out[key];
        if (existing) {
          // multi-writer is legal; conflicting scopes are not
          const prior = existing;
          if (prior.scope !== spec.scope)
            throw new GraphError(
              `context key "${key}" declared with scope "${spec.scope}" by ${id} but "${prior.scope}" by ${prior.writer.join(",")}`,
            );
          prior.writer.push(id);
        } else {
          out[key] = { scope: spec.scope, writer: [id] };
        }
      }
    }
    return out;
  }

  /** Project to the shape the path validator consumes. */
  toShape(): GraphShape {
    const nodes: GraphShape["nodes"] = {};
    for (const [id, n] of Object.entries(this.def.nodes)) {
      if (n.kind === "parallel") { nodes[id] = { reads: [], writes: [], branches: [...n.branches] }; continue; }
      const writes = this.writesOf(id);
      // HOW-101: ContextStore.beginAttempt veils/invalidates the node's OWN non-sticky writes
      // before it reads, so the validator must not count them as available to the node itself
      const hides: Record<string, HiddenScope> = {};
      for (const [key, spec] of Object.entries(writes)) if (spec.scope !== "sticky") hides[key] = spec.scope;
      nodes[id] = { reads: nodeReads(n), writes: Object.keys(writes), ...(Object.keys(hides).length ? { hides } : {}) };
    }
    return {
      entry: this.def.entry,
      inputs: inputKeys(this.def),
      nodes,
      edges: [
        ...this.def.edges.map((e) => ({ from: e.from, to: e.to, reads: e.condition ? [...e.condition.reads] : undefined })),
        // HOW-73: a parallel step reaches each branch and its join; core/validate.ts makes the
        // join wait for every branch's writes (see GraphShape.nodes[].branches)
        ...this.parallelEdges().map((e) => ({ from: e.from, to: e.to })),
      ],
    };
  }

  /** HOW-73: the parallel steps of this graph, by id */
  parallelNodes(): Array<[string, ParallelNodeDef]> {
    return Object.entries(this.def.nodes).filter((e): e is [string, ParallelNodeDef] => e[1].kind === "parallel");
  }

  /** HOW-73: the parallel step a branch belongs to, or undefined when `nodeId` is not a branch */
  parallelOf(nodeId: string): string | undefined {
    return this.parallelNodes().find(([, p]) => p.branches.includes(nodeId))?.[0];
  }

  /**
   * HOW-73: the edges a parallel step implies but `def.edges` does not hold — parallel → each
   * branch, and parallel → join (the validator's view: the join is reached from the parallel
   * step once every branch has written). Only edges whose endpoints exist, so a half-typed
   * spec never hands validateGraph a dangling edge.
   */
  private parallelEdges(): Array<{ from: string; to: string }> {
    const out: Array<{ from: string; to: string }> = [];
    for (const [id, p] of this.parallelNodes()) {
      for (const b of p.branches) if (this.def.nodes[b] && b !== id) out.push({ from: id, to: b });
      if (this.def.nodes[p.join]) out.push({ from: id, to: p.join });
    }
    return out;
  }

  /**
   * HOW-73: every edge a PICTURE draws — `def.edges`, plus a `fork` edge from a parallel step to
   * each branch and a `join` edge from each branch to the join. The engine never routes on
   * these; the run view's DAG and the builder do, so the layered placement puts the branches in
   * one layer and the join after them.
   */
  flowEdges(): Array<{ from: string; to: string; edge: EdgeDef<C> | null; kind?: "fork" | "join" }> {
    const out: Array<{ from: string; to: string; edge: EdgeDef<C> | null; kind?: "fork" | "join" }> =
      this.def.edges.map((e) => ({ from: e.from, to: e.to, edge: e }));
    for (const [id, p] of this.parallelNodes())
      for (const b of p.branches) {
        if (!this.def.nodes[b]) continue;
        out.push({ from: id, to: b, edge: null, kind: "fork" });
        if (this.def.nodes[p.join]) out.push({ from: b, to: p.join, edge: null, kind: "join" });
      }
    return out;
  }

  /**
   * All structural checks. Returns [] for a legal graph; validateOrThrow() for load-time use.
   *   1. duplicate/unknown ids and entry (validateGraph throws on those)
   *   2. terminal nodes have no outgoing edges, and the ENTRY is not one
   *   3. non-terminal nodes have at least one outgoing edge (no silent dead-ends)
   *   4. at most one unconditional fallback edge per node (ambiguity)
   *   5. conflicting scope declarations (declarations() throws)
   *   6. every read has a writer on every path — incl. edge-condition reads (validateGraph)
   *   7. approval wiring (system-map 1a): distinct decision/feedback keys, a real
   *      redesignTo that does not itself declare the (engine-owned) feedback key, one
   *      approval per proposal key, and every `requires.approvalOf` names an approval node
   *   8. the acceptance contract (HOW-51): only read-only agents write `acceptance`, and an
   *      (opt-in, HOW-72) `requiresAcceptance` node reads it
   *   9. parallel steps (HOW-73): see parallelProblems()
   */
  validate(): { structural: string[]; paths: Violation[] } {
    const structural: string[] = [];
    const d = this.def;

    // a run that STARTS at a terminal ends before it does anything: vacuously consistent (every
    // read has a writer on the zero paths that reach anything) and completely useless. The
    // approval half of this rule was already here — `redesignTo` a terminal is refused below —
    // and the entry was the asymmetry (HOW-22 review, finding 1).
    if (d.nodes[d.entry]?.kind === "terminal") structural.push(`entry node "${d.entry}" is a terminal`);

    // HOW-115: an input is required or optional, never both, and a default is argv text
    for (const [k, v] of Object.entries(d.optionalInputs ?? {})) {
      if ((d.inputs as string[]).includes(k)) structural.push(`input "${k}" is both required and optional`);
      if (typeof v !== "string") structural.push(`optional input "${k}" needs a string default (run inputs are argv text)`);
    }

    const outgoing = new Map<string, EdgeDef<C>[]>(Object.keys(d.nodes).map((id) => [id, []]));
    for (const e of d.edges) outgoing.get(e.from)?.push(e);
    // HOW-73: a branch's successor is its join and a parallel step's is its join — neither has
    // (or may have) edges of its own; parallelProblems() says so when one does
    const branchOf = new Set(this.parallelNodes().flatMap(([, p]) => p.branches));

    for (const [id, node] of Object.entries(d.nodes)) {
      const outs = outgoing.get(id) ?? [];
      if (node.kind === "parallel" || branchOf.has(id)) continue;
      if (node.kind === "terminal") {
        if (outs.length > 0) structural.push(`terminal node "${id}" has outgoing edges`);
        continue;
      }
      if (outs.length === 0) structural.push(`non-terminal node "${id}" has no outgoing edge (dead end)`);
      if (node.kind === "agent" && node.reviewsWorkOf)
        for (const r of node.reviewsWorkOf)
          if (d.nodes[r]?.kind !== "agent") structural.push(`node "${id}" reviews the work of "${r}", which is not an agent node`);
      // HOW-57: a back-off entry the wait executor cannot parse would throw mid-run, days in
      if (node.kind === "wait")
        for (const d of node.backoff ?? [])
          if (!/^\d+\s*(ms|s|m|h)$/.test(d)) structural.push(`wait node "${id}" has a back-off entry "${d}" that is not a duration (e.g. "15m")`);
      // no-fallback is legal: all-conditions-fail parks the run as needs-attention
      const fallback = outs.filter((e) => !e.condition);
      if (fallback.length > 1) structural.push(`node "${id}" has ${fallback.length} unconditional edges (ambiguous fallback)`);
    }

    structural.push(...this.approvalProblems());
    structural.push(...this.acceptanceProblems());
    structural.push(...this.awaitsAnswerProblems());
    structural.push(...this.cycleStartProblems());
    structural.push(...this.browserProblems());
    const parallel = this.parallelProblems();
    structural.push(...parallel);

    this.declarations(); // throws GraphError on scope conflicts

    // a parallel step whose branches or join do not exist cannot be projected meaningfully —
    // the structural problem already says what is wrong, and the path check would only repeat it
    const paths = parallel.length ? [] : validateGraph(this.toShape());
    return { structural, paths };
  }

  /**
   * HOW-73: the parallel step's v1 rules, each with its own sentence (graph-spec.ts rewrites
   * them in the operator's words, so keep the quoted ids first and the wording stable):
   *   - 2..8 distinct branches, each an existing agent or command step (a nested parallel and
   *     every other kind are refused by name);
   *   - a branch does not write files: a `readOnly` agent, or a command with `changesFiles: false`;
   *   - a branch is not the entry, has no edges in or out, belongs to one parallel step, is not
   *     the join, and carries no `requires` / `requiresAcceptance` gate;
   *   - the join exists, is not a branch and is not the parallel step itself;
   *   - the parallel step has no edges of its own (its successor is the join);
   *   - branches write disjoint keys, and no branch reads a key a sibling writes;
   *   - `concurrency`, when set, is an integer in 1..branches.
   */
  private parallelProblems(): string[] {
    const problems: string[] = [];
    const d = this.def;
    const owner = new Map<string, string>();
    for (const [id, p] of this.parallelNodes()) {
      const n = p.branches.length;
      if (n < PARALLEL_MIN_BRANCHES || n > PARALLEL_MAX_BRANCHES)
        problems.push(`parallel node "${id}" names ${n} branch${n === 1 ? "" : "es"} — it needs ${PARALLEL_MIN_BRANCHES} to ${PARALLEL_MAX_BRANCHES}`);
      if (new Set(p.branches).size !== n) problems.push(`parallel node "${id}" names the same branch twice`);
      if (p.concurrency !== undefined && (!Number.isInteger(p.concurrency) || p.concurrency < 1 || p.concurrency > Math.max(1, n)))
        problems.push(`parallel node "${id}" has concurrency ${p.concurrency} — it must be a whole number from 1 to ${n}`);
      if (d.edges.some((e) => e.from === id))
        problems.push(`parallel node "${id}" has outgoing edges — its only successor is its join "${p.join}"`);
      if (p.join === id) problems.push(`parallel node "${id}" joins to itself`);
      else if (!d.nodes[p.join]) problems.push(`parallel node "${id}" joins to unknown node "${p.join}"`);
      else if (p.branches.includes(p.join)) problems.push(`parallel node "${id}" joins to "${p.join}", which is one of its own branches`);

      const writers = new Map<string, string>();
      for (const b of p.branches) {
        const node = d.nodes[b];
        if (!node) { problems.push(`parallel node "${id}" has unknown branch "${b}"`); continue; }
        if (b === id) { problems.push(`parallel node "${id}" names itself as a branch`); continue; }
        const prior = owner.get(b);
        if (prior && prior !== id) problems.push(`branch "${b}" belongs to both parallel nodes "${prior}" and "${id}"`);
        owner.set(b, id);
        if (node.kind === "parallel") { problems.push(`branch "${b}" of parallel node "${id}" is itself a parallel step — nested parallel steps are not supported`); continue; }
        if (node.kind !== "agent" && node.kind !== "command") {
          problems.push(`branch "${b}" of parallel node "${id}" is a ${node.kind} step — a branch must be one agent or command step`);
          continue;
        }
        if (node.kind === "agent" && !node.readOnly)
          problems.push(`branch "${b}" of parallel node "${id}" may write files — an agent branch must be readOnly, because branches share one worktree`);
        if (node.kind === "command" && node.changesFiles !== false)
          problems.push(`branch "${b}" of parallel node "${id}" may write files — a command branch must declare changesFiles: false, because branches share one worktree`);
        if (node.kind === "agent" && (node.requires || node.requiresAcceptance))
          problems.push(`branch "${b}" of parallel node "${id}" has a start gate (requires) — gates are not supported on branches`);
        if (b === d.entry) problems.push(`branch "${b}" of parallel node "${id}" is the entry — a branch is reached only through its parallel step`);
        if (d.edges.some((e) => e.from === b)) problems.push(`branch "${b}" of parallel node "${id}" has outgoing edges — a branch continues at the join "${p.join}"`);
        if (d.edges.some((e) => e.to === b)) problems.push(`branch "${b}" of parallel node "${id}" has incoming edges — a branch is reached only through its parallel step`);
        for (const key of Object.keys(this.writesOf(b))) {
          const other = writers.get(key);
          if (other) problems.push(`branches "${other}" and "${b}" of parallel node "${id}" both write "${key}" — branches must write different keys`);
          else writers.set(key, b);
        }
      }
      for (const b of p.branches) {
        const node = d.nodes[b];
        if (!node) continue;
        for (const key of nodeReads(node)) {
          const w = writers.get(key);
          if (w && w !== b) problems.push(`branch "${b}" of parallel node "${id}" reads "${key}", which its sibling "${w}" writes — branches run at once, so one cannot see another's output`);
        }
      }
    }
    return problems;
  }

  private approvalProblems(): string[] {
    const problems: string[] = [];
    const nodes = this.def.nodes;
    const byProposal = new Map<string, string>();
    for (const [id, node] of Object.entries(nodes)) {
      if (node.kind === "approval") {
        if (node.decision === node.feedback)
          problems.push(`approval node "${id}" uses "${node.decision}" as both its decision and feedback key`);
        const other = byProposal.get(node.proposal);
        if (other) problems.push(`approval nodes "${other}" and "${id}" both decide proposal key "${node.proposal}"`);
        byProposal.set(node.proposal, id);
        const target = nodes[node.redesignTo];
        if (!target) problems.push(`approval node "${id}" redesigns to unknown node "${node.redesignTo}"`);
        else if (target.kind === "terminal") problems.push(`approval node "${id}" redesigns to terminal node "${node.redesignTo}"`);
        else if (node.feedback in nodeWrites(target))
          problems.push(
            `node "${node.redesignTo}" declares "${node.feedback}", which is engine-owned there (approval "${id}" redesigns to it) — remove it from its writes`,
          );
      }
      if (node.kind === "agent" && node.requires) {
        const gate = nodes[node.requires.approvalOf];
        if (!gate || gate.kind !== "approval")
          problems.push(`node "${id}" requires approval of "${node.requires.approvalOf}", which is not an approval node`);
      }
    }
    return problems;
  }

  /**
   * HOW-51: the acceptance contract's two structural rules. Only a READ-ONLY agent may write
   * `acceptance` — the step that can flip a criterion must not be able to change the code it
   * judges — and a node gated on the contract must read it.
   */
  private acceptanceProblems(): string[] {
    const problems: string[] = [];
    for (const [id, node] of Object.entries(this.def.nodes)) {
      if (node.kind === "terminal") continue;
      if (ACCEPTANCE_KEY in nodeWrites(node) && !(node.kind === "agent" && node.readOnly))
        problems.push(`node "${id}" writes "${ACCEPTANCE_KEY}" but is not a read-only agent — only a read-only evaluator may set or flip acceptance criteria`);
      if (node.kind === "agent" && node.requiresAcceptance && !((node.reads ?? []) as string[]).includes(ACCEPTANCE_KEY))
        problems.push(`node "${id}" requires acceptance but does not read "${ACCEPTANCE_KEY}"`);
    }
    return problems;
  }

  /**
   * HOW-125: an `awaitsAnswer` step publishes exactly one question key, and is not a parallel
   * branch — a branch's park would stop its siblings mid-visit, and its finish has no edge for
   * an answer to route along. Only `awaiting-answer` may be declared page-scoped (the type says
   * so; this catches a hand-written graph that cast past it).
   */
  private awaitsAnswerProblems(): string[] {
    const problems: string[] = [];
    const branches = new Set(this.parallelNodes().flatMap(([, p]) => p.branches));
    for (const [id, node] of Object.entries(this.def.nodes)) {
      if (node.kind !== "agent" || !node.awaitsAnswer) continue;
      const keys = Object.keys(node.writes ?? {}).filter((k) => k === "question" || k.endsWith(".question"));
      if (keys.length !== 1)
        problems.push(`node "${id}" awaits an answer but declares ${keys.length === 0 ? "no" : keys.length} question write${keys.length === 1 ? "" : "s"} — it needs exactly one write named "question" or ending in ".question"`);
      if (branches.has(id)) problems.push(`node "${id}" awaits an answer but is a branch of a parallel step — a branch cannot park between its finish and its join`);
    }
    for (const code of (this.def.pageScopedParks ?? []) as readonly string[])
      if (code !== "awaiting-answer") problems.push(`park code "${code}" cannot be page-scoped — only "awaiting-answer" may be quiet`);
    return problems;
  }

  /** HOW-117: a browser step changes no files, is not read-only, declares no tools and is not a branch */
  private browserProblems(): string[] {
    const problems: string[] = [];
    const branches = new Set(this.parallelNodes().flatMap(([, p]) => p.branches));
    for (const [id, node] of Object.entries(this.def.nodes)) {
      if (node.kind !== "agent" || !node.browser) continue;
      if (node.changesFiles !== false) problems.push(`browser node "${id}" must declare changesFiles: false — a QA visit looks at the app, it does not edit it`);
      if (node.readOnly) problems.push(`browser node "${id}" cannot be readOnly — plan mode refuses the browser's tool calls; its only tools are the browser`);
      if (hasTools(node.tools)) problems.push(`browser node "${id}" cannot declare tools — its only tools are the browser, and a declared set would park a non-claude harness before QA could say it did not run`);
      if (branches.has(id)) problems.push(`browser node "${id}" cannot be a branch of a parallel step — a QA visit owns one preview and the workspace's QA lock`);
    }
    return problems;
  }

  /**
   * HOW-108: a cycle start must be a step the run can enter again — one that exists, is not a
   * terminal, sits on a cycle, and is not (a branch of) a parallel step, whose visits are not
   * the sequential loop's. Phrased `node "<id>" …` so graph-spec attributes it to the step.
   */
  private cycleStartProblems(): string[] {
    const id = this.def.cycleStart;
    if (id === undefined) return [];
    const node = this.def.nodes[id];
    if (!node) return [`node "${id}" is named as the cycle start but does not exist`];
    if (node.kind === "terminal") return [`node "${id}" is named as the cycle start but is a terminal`];
    if (node.kind === "parallel") return [`node "${id}" is named as the cycle start but is a parallel step`];
    if (this.parallelNodes().some(([, p]) => p.branches.includes(id)))
      return [`node "${id}" is named as the cycle start but is a branch of a parallel step`];
    if (!cycleNodes(this.toShape()).has(id)) return [`node "${id}" is named as the cycle start but is not on a cycle — nothing ever returns to it`];
    return [];
  }

  /**
   * HOW-54: the agent nodes whose visits are checked for progress — on a cycle, expected to
   * change files (not readOnly, not `changesFiles: false`). A reviewer changes nothing by design
   * and a straight-line node is never revisited, so neither is ever a stalled loop.
   */
  progressChecked(): Set<string> {
    const onCycle = cycleNodes(this.toShape());
    return new Set(
      [...onCycle].filter((id) => {
        const n = this.def.nodes[id];
        // HOW-125: a question loop changes no files by design
        return n?.kind === "agent" && !n.readOnly && n.changesFiles !== false && !n.awaitsAnswer;
      }),
    );
  }

  /** The approval nodes of this graph, by id. */
  approvalNodes(): Array<[string, ApprovalNodeDef<any>]> {
    return Object.entries(this.def.nodes).filter((e): e is [string, ApprovalNodeDef<any>] => e[1].kind === "approval");
  }

  validateOrThrow(): void {
    const { structural, paths } = this.validate();
    const problems = [...structural, ...(paths.length ? [formatViolations(paths)] : [])];
    if (problems.length) throw new GraphError(`graph "${this.def.name}" is invalid:\n` + problems.join("\n"));
  }
}

/** Entry point: `defineGraph<Ctx>({ ... })` — C fixes every key and value type in the def. */
export function defineGraph<C extends object>(def: GraphDef<C>): Graph<C> {
  return new Graph(def);
}
