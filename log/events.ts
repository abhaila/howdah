/**
 * Howdah event log types (shaping A5, eng review D4 + D10, design T6 gains).
 *
 * Append-only JSONL, one file per run. Two principles:
 *
 *   1. DURABLE CHUNKS (D10): agent output is written as it streams — `chunk` events —
 *      and stitched back together at view time (log/coalesce.ts). A crash preserves
 *      everything up to the moment of death; nothing waits for a turn to finish before
 *      touching disk. `turn-finalized` is an explicit event, so "the turn ended" and
 *      "the process died mid-turn" are distinguishable in the record.
 *
 *   2. ATTRIBUTION (D4/A5.3): every rendered prompt gets a `rendered_hash`;
 *      `prompt-outcome` events join on it — including LATE outcomes (a PR merged days
 *      after the turn) written as follow-up events, never edits.
 *
 * Events are never mutated or deleted. Sequence numbers are per-run and assigned by the
 * writer; wall-clock ts is informational.
 */
import type { AskAnswer } from "../core/ask";
import type { OperatorAnswer } from "../core/answer";
import type { PromptId } from "../core/prompt-ids";
import type { Harness } from "../core/graph";
import type { TurnUsage } from "../adapter/events";
import type { DriftItem, DriftOutcome } from "../map/drift";
import type { InterventionKind } from "./intervention";

/** fields the writer stamps on every event */
export interface Stamped {
  seq: number;
  ts: string; // ISO-8601
}

export type RunOutcome = "success" | "failed" | "aborted";

export type ChunkKind = "text" | "thinking" | "tool_call" | "tool_result";

export type AllowanceState = "ok" | "exhausted" | "unreachable" | "unavailable";

/**
 * system-map 0.2 — why a run parked. Each code has exactly one reply rule
 * (engine/control.ts REPLY_RULES). The last three are raised by slice 1's approval flow;
 * they are defined now so their refusal text exists before the first event carries them.
 */
export type ParkCode =
  | "attempt-failed"
  /** the harness CLI is not logged in: outside the graph's control, fixed by a human, then resume */
  | "harness-unauthenticated"
  /**
   * HOW-14: the agent's turn died because its context window filled. Not the model breaking
   * its contract and not an allowance problem — so it never hops harnesses; a reply is carried
   * into the retry, and the retry is rendered with a re-entry briefing (core/template.ts v4).
   */
  | "context-exhausted"
  /**
   * HOW-38: the agent reissued one call with identical arguments and it kept failing
   * (engine/executors/stuck.ts). The turn was interrupted; the reason quotes the call and the
   * error. Never hops harnesses — another harness would not unstick the same call.
   */
  | "stuck"
  /** HOW-38: an agent turn ran past its `turnTimeoutMs` ceiling and its process group was killed */
  | "turn-timeout"
  /**
   * HOW-41: the node restricts its tools and its resolved harness cannot (core/harnesses.ts
   * toolFlags) — refused before it starts, because running unrestricted is the dangerous failure
   */
  | "tools-unsupported"
  | "executor-threw"
  | "max-visits"
  | "no-edge"
  | "max-steps"
  | "ambiguous-effect"
  | "awaiting-approval"
  | "approval-missing"
  | "stale-base"
  /**
   * HOW-48: the operator asked the agent to stop at its next tool call, and it did — it ended
   * its turn where it was. Not a failure and never a contract violation: the agent obeyed. A
   * reply or resume retries the step, briefed with the agent's own last words (suffix v7).
   */
  | "paused-by-operator"
  /**
   * HOW-51: a node gated on the acceptance contract (`requiresAcceptance`) found a live
   * criterion that neither passes nor was waived. Opt-in since HOW-72 — no built-in graph sets
   * it; they disclose unmet rows in the PR instead (suffix v11), so only a hand-built graph and
   * a run parked before HOW-72 ever carry this code. A reply cannot fix it: waive the criterion
   * (`howdah waive`, the Acceptance card) or jump back to the review once it is met.
   */
  | "acceptance-unmet"
  /**
   * HOW-54: a step on a review → repair cycle finished with the worktree exactly as its previous
   * visit left it — the loop would go round again on the same code for the same verdict. A reply
   * is carried into the step's next attempt; jump or steer are the other ways on.
   */
  | "no-progress"
  /**
   * HOW-75: probe:pr asked again for the delivery repair that just changed nothing, and nothing
   * new has arrived on the PR since (core/repair-stall.ts). Raised by a command step, so a reply
   * has no prompt to reach: the reason names what is outstanding and the remedies — act on the
   * PR, then retry the probe (a plain resume), jump to the repair with an instruction, or abort.
   */
  | "repair-stalled"
  /**
   * HOW-90: the graph this run would resume on is not the one it started on (or last chose) —
   * its `graph_hash` differs (engine/graph-pin.ts). Raised by resume BEFORE any logged write is
   * replayed, so a renamed step or key parks instead of throwing. A reply cannot fix it: the
   * operator chooses `resume <run> --graph pinned` (continue on the pinned graph) or
   * `--graph current` (migrate), recorded as `graph-chosen`; or jumps / aborts.
   */
  | "graph-changed"
  /**
   * HOW-91: the RUNNER PROCESS itself threw — a broken graph, a lock timeout, a reconcile hook
   * — `MAX_RUNNER_CRASHES` times in a row (engine/runner-crash.ts), so the supervisor stopped
   * restarting it. Not a step's failure: nothing the agent did. A reply cannot fix it — a human
   * fixes the cause the reason quotes, then resumes (a fresh crash budget) or aborts.
   */
  | "engine-error"
  /**
   * HOW-115 (R18): a plan-feature run was given a `feature` but the feature's log holds no
   * `plan-launch-claimed` naming this run — it was started by hand instead of through the one
   * launcher (`feature launch <id>`, or Approve). Raised by `feature:check-claim` before anything
   * is planned. A reply cannot fix it and a resume parks again: launch the feature's plan the
   * supported way, and abort this run.
   */
  | "feature-unclaimed"
  /**
   * HOW-125 (CP-5, D1): an `awaitsAnswer` agent step SUCCEEDED and asked the operator a
   * question (its `ask` is `{kind: "answer", question}`). Raised after the step's finish and
   * BEFORE routing, in the same write as the finish. An operator's answer routes on from the
   * finished step and reaches its next visit (suffix v12); a resume with no answer re-raises
   * the same park (D2). Quiet when the graph declares it page-scoped (`page_scoped`).
   */
  | "awaiting-answer";

export type ResolutionSource = "operator" | "resume";

/**
 * system-map 1a (D18): the worktree identity a proposal was drawn against. Computed by
 * engine/reconcile.ts fingerprint(); defined here because events carry it.
 *   head       HEAD commit (null: no commit yet)
 *   tracked    hash of `git status --porcelain` (tracked only) + worktree diff + staged diff
 *   untracked  hash of the untracked, non-ignored files' NAMES AND CONTENTS
 */
export interface Fingerprint {
  head: string | null;
  tracked: string;
  untracked: string;
}

/** Who resolved an ask. Legacy events carry no source: resume() always wrote reply "resume". */
export function resolutionSource(e: { reply?: string; source?: ResolutionSource }): ResolutionSource {
  return e.source ?? (e.reply === "resume" ? "resume" : "operator");
}

/** everything the engine and adapters may append — the closed union the viewer renders */
export type RunEvent =
  | {
      type: "run-started";
      graph: string;
      inputs: Record<string, unknown>;
      /**
       * HOW-18: the operator's label for the run (core/run-name.ts normalizes it). Display
       * only — the run id stays identity for the run dir, worktree and branch. Absent when no
       * name was given, so a log written before this field reads exactly as it did.
       */
      name?: string;
      /**
       * HOW-23: the run that launched this one (`plan-feature`'s `runs:launch`). Lineage and
       * display only — exactly like `name`, the run id stays identity, and nothing in the
       * engine routes on it: a child is an ordinary independent run whose parent does not
       * supervise it. Absent for a run an operator started, so an older log reads unchanged.
       */
      parent?: string;
      /** where the run works — recorded once; the reconciler probes it, the IDE button opens it */
      cwd?: string;
      folder_kind?: "repo" | "plain";
      /** run-level agent overrides — persisted so RESUME keeps them (they beat everything) */
      overrides?: { harness?: Harness; model?: string; effort?: string; permissionMode?: string; maxTurns?: number; skills?: string[] };
      /** prompt versions pinned at start (OV-2) — revisions apply to new runs only */
      pinned_prompts: Partial<Record<PromptId, number>>;
      /**
       * system-map 1c review: per pinned prompt that `{{> id }}`-includes others, the version of
       * every prompt it included (transitively) — the pinned text is the expansion of all of them
       */
      pinned_includes?: Record<string, Record<string, number>>;
      /**
       * HOW-90: `proposalHash` of the graph's engine-observable shape at start
       * (engine/graph-pin.ts graphHash); the shape and, for a spec graph, the spec itself are
       * pinned in the run dir (HOW-138: and, for a graph written as DOT, its directory, under
       * `graph/`). Absent = a log written before HOW-90 — never checked on resume.
       */
      graph_hash?: string;
      /**
       * HOW-139: which hash algorithm `graph_hash` is. Absent = v1 (each step's `reads` hashed in
       * declared order); 2 sorts them first. Resume, a jump and `--graph` always compare at THIS
       * version (engine/graph-pin.ts graphHashVersion), so a run is never told its graph changed
       * because the algorithm did.
       */
      graph_hash_version?: 2;
    }
  | {
      /**
       * HOW-90: the operator's answer to a `graph-changed` park. `pinned` = continue on the graph
       * the run started on (rebuilt from the run dir's graph.json); `current` = migrate to the
       * graph as it is now. `hash` is what every later resume expects; `from_hash` what it
       * expected before. The latest one wins.
       */
      type: "graph-chosen";
      use: "pinned" | "current";
      hash: string;
      from_hash: string;
    }
  | {
      /**
       * HOW-78: prompts pinned AFTER start. A built-in graph can gain an agent step while a run
       * of it is still going (implementation.report arrived under runs that were waiting on
       * their PR), and a resume or a jump into that step found no pinned file — ENOENT, parked.
       * `resume()` pins exactly the prompts the run never pinned, never re-pins one it has (OV-2
       * still holds for every prompt the run already rendered), and records them here, so the
       * versions are on the record and the pinned file reconstructs like any other.
       */
      type: "prompts-pinned";
      pinned_prompts: Partial<Record<PromptId, number>>;
      pinned_includes?: Record<string, Record<string, number>>;
    }
  | {
      type: "node-started"; node: string; visit: number; attempt_id: string;
      /**
       * HOW-73: set on a BRANCH's start — the parallel step and ITS visit this attempt belongs
       * to. Replay keeps the run's position on the parallel step and derives each branch's
       * progress from these (engine/replay.ts parallelProgress), so no sidecar is needed.
       */
      parallel?: { node: string; visit: number };
      /**
       * HOW-108: this is a visit of the graph's `cycleStart` step, so every OTHER step's maxVisits
       * floor moves to its visit count at this moment — a per-cycle `reset_budgets`. Recorded on
       * the event so replay stays graph-free; absent on every other start and on older logs.
       */
      cycle_start?: true;
    }
  | {
      type: "prompt-rendered";
      node: string;
      visit: number;
      prompt: PromptId;
      prompt_version: number;
      /** hash of the full prompt as sent (suffixes included since system-map 0.1) — the join key for prompt-outcome */
      rendered_hash: string;
      /** exactly the context the template read, at render time (A5.1) */
      context_read: Record<string, unknown>;
      /** resolved execution config — run override → node → graph default */
      harness?: Harness;
      model?: string;
      /** the effort the harness was SENT (already mapped for it by core/harnesses.ts effortFor) */
      effort?: string;
      /**
       * HOW-33: why an effort some layer set did NOT reach this harness ("effort high: not
       * supported by cursor"). Absent: no effort was set, or it was sent as `effort` says.
       */
      effort_inert?: string;
      /** HOW-41: the tool restriction the agent ran under, as resolved (readOnly applied) */
      tools?: { allow?: string[]; deny?: string[] };
      /**
       * HOW-39: the command the post-edit hook ran after every edit, when the node had one. The
       * rendered hash covers the prompt, not claude's --settings, so this is what says what
       * in-turn feedback the agent had. Absent: no hook.
       */
      diagnostics_command?: string;
      /**
       * system-map 0.1 — the suffix inputs, so reconstruction can rebuild the prompt AS SENT.
       * Absent on pre-0.1 events, whose hash covered the template (+ jump suffix) only.
       * `skills` is what the hint actually named (codex: always []).
       */
      skills?: string[];
      /** the node's declared write keys, in order — the outputs contract's input */
      output_keys?: string[];
      /** which core/template.ts suffix builders produced the skill hint + outputs contract */
      suffix_version?: number;
      /**
       * system-map 1c review: the prompts this one `{{> id }}`-included, with their pinned
       * versions — prompt_version alone does not identify the text when an included prompt moved
       */
      includes?: Record<string, number>;
      /**
       * HOW-14: the visit of this node whose context window filled, when this render carries the
       * re-entry briefing (suffix v4+). A suffix INPUT like `skills`, so reconstruction rebuilds
       * the briefing from the log rather than guessing. Absent: no briefing was rendered.
       */
      reentry_after_visit?: number;
      /**
       * HOW-37: which core/template.ts substitution rules rendered the body. Absent: v1 (every
       * pre-HOW-37 render). Reconstruction picks the same rules, so old runs stay VERIFIED.
       */
      render_version?: number;
      /** HOW-37 (v2): the cap in force — a render input like `skills` */
      context_cap?: number;
      /**
       * HOW-37 (v2): the keys whose value was ELIDED in this render, each with the source its
       * stub named. Only elided keys appear; `context_read` still holds every value in full.
       */
      context_sources?: Record<string, string>;
      /**
       * HOW-47: the `operator-steered` events (by seq) this render carries because they never
       * reached the turn they were sent to (suffix v6+). A suffix INPUT, logged so
       * reconstruction reads the same texts rather than guessing which steers were pending.
       */
      steers_carried?: number[];
      /**
       * HOW-48: the seq of the `soft-stop-honored` this render briefs the step to resume from
       * (suffix v7+) — logged so reconstruction reads the same last message.
       */
      resumed_after_stop?: number;
      /**
       * HOW-125: the seq of the `attention-resolved` whose answer this render carries (suffix
       * v12's answer builder) — logged so reconstruction reads the same answer.
       */
      answered?: number;
      /**
       * HOW-57: what this run's branch was stacked on when it rendered (`deps.base` @
       * `deps.base_tip`, suffix v8+) — the STACKED briefing's input, logged so reconstruction
       * words the same range even after a restack moved the base.
       */
      stacked_on?: { branch: string; sha: string };
      /**
       * Suffix v9: where the repairs this step reviews began (`reviewsWorkOf`) — the REPAIR
       * SCOPE briefing's input, derived from the log (engine/repair-scope.ts) and logged so
       * reconstruction words the same range. HOW-87 (suffix v13): `rebase` when the repair
       * rebased, so the start is no longer an ancestor of HEAD — the target and the two
       * merge-bases, observed in git at render and logged so reconstruction never re-asks git.
       */
      repair_scope?: { node: string; visit: number; sha: string; branch?: string; rebase?: { target: string; oldBase: string; newBase: string } };
      /**
       * HOW-72 (suffix v11): the acceptance criteria this publish step was told to disclose as
       * "Not proven by this run" — derived once by the engine (core/acceptance.ts notProven) and
       * logged so reconstruction words the same list and the viewer shows what the PR was given.
       * Absent when every live criterion passed or was waived, or the step does not disclose.
       */
      not_proven?: Array<{ id: string; text: string; reason: string }>;
      /**
       * HOW-102 (suffix v14): the kind and allowed values of each typed write this render's
       * outputs contract listed (core/output-types.ts outputTypesFor over the graph's field
       * registry) — a suffix input like `output_keys`, logged so reconstruction words the same
       * types. Absent when no write was typed (a hand-written graph, json-only writes).
       */
      output_types?: Record<string, { kind: "text" | "choice" | "number" | "boolean" | "json"; choices?: string[] }>;
    }
  | {
      type: "chunk";
      node: string;
      visit: number;
      /** turn counter within the visit — chunks of one turn share it */
      turn: number;
      /** ordering within the turn, assigned by the adapter as bytes arrive */
      index: number;
      kind: ChunkKind;
      /** text/thinking: the delta; tool_call/tool_result: rendered summary */
      content: string;
      /** tool_call/tool_result correlation */
      tool_id?: string;
      tool_name?: string;
      /**
       * HOW-38 — tool_call only: adapter/tools.ts argumentsHash over the FULL arguments, taken
       * before `content` was clipped to 400 chars. Absent on older chunks.
       */
      input_hash?: string;
      /** HOW-38 — tool_result only: the harness said the call failed. Absent: not reported. */
      is_error?: boolean;
    }
  | {
      /**
       * HOW-39: the post-edit diagnostics hook ran after `tool_name` (tool_use_id) — appended by
       * the hook process itself (engine/hooks/diagnostics.ts), under the log lock. `output` is
       * the tail the agent was shown, capped; `timed_out` means nothing was checked.
       */
      type: "diagnostics-ran";
      node: string;
      visit: number;
      tool_use_id?: string;
      tool_name: string;
      file?: string;
      command: string;
      exit_code: number | null;
      timed_out: boolean;
      duration_ms: number;
      output: string;
    }
  | {
      /**
       * HOW-43: a visit filled its context window and the ENGINE continued the node itself — a
       * fresh visit on the same harness, briefed with the handoff (suffix v5) — instead of
       * parking. The decision is a fact in the log so a human reading it sees that an automatic
       * continuation happened and why; `retry` of `budget` is how much of the node's
       * `contextRetries` this used, and `head` the worktree HEAD at that moment (the no-progress
       * check compares the next exhaustion against it).
       */
      type: "context-continued";
      node: string;
      visit: number;
      retry: number;
      budget: number;
      head: string | null;
    }
  | {
      /**
       * HOW-91: a runner process (`resume`, spawned by `up`, a route or the CLI) threw outside
       * the engine's own error handling and exited — appended by engine/runner-crash.ts before
       * the process dies, so the crash is on the record instead of only on a stderr nobody
       * reads. Consecutive ones (no `node-finished` between) are the supervisor's crash budget:
       * it backs off between them and parks `engine-error` after the last. `node` is where the
       * run stood, when replay knew.
       */
      type: "runner-crashed";
      error: string;
      stack?: string;
      node?: string;
    }
  | {
      /**
       * HOW-69: a read-only forge probe (`probe:pr`) could not reach the forge, and the ENGINE
       * retried the node itself after `delay_ms` instead of parking — a network blip is not a
       * question for a human. `retry` of `budget` is how far into the bounded backoff this is;
       * `reason` is the failure verbatim. Once the budget is spent the node parks as before.
       */
      type: "forge-retried";
      node: string;
      visit: number;
      retry: number;
      budget: number;
      delay_ms: number;
      reason: string;
    }
  | {
      /**
       * HOW-76: the allowance fallback passed over `harness` while retrying `node@visit` off
       * `from`, because it is not set up on this machine (`not-ready`: its own auth probe did
       * not say logged in — readyHarnesses). A fact for the operator; nothing routes on it.
       */
      type: "fallback-skipped";
      node: string;
      visit: number;
      from: string;
      harness: string;
      reason: "not-ready";
    }
  | {
      /**
       * HOW-117 (R14): a QA visit (an agent step with `browser: true`, engine/executors/qa.ts)
       * STARTED waiting for its workspace's QA lock, because another visit holds it. Logged once
       * per wait, at its start; the wait is over at the next event of the same node@visit.
       * `holder_run` is the run the lock's holder record names (engine/executors/qa-lock.ts),
       * absent when the holder wrote none; `holder_pid` is the lock file's own pid.
       */
      type: "qa-lock-waiting";
      node: string;
      visit: number;
      workspace: string;
      holder_run?: string;
      holder_pid?: number;
    }
  | {
      /**
       * HOW-38: the agent has called one tool with identical arguments `count` times in a row
       * (`failing` of them failed, consecutively) — logged once per streak at the warn
       * threshold. A fact, not a park: the turn carries on, and `reminded` says whether the
       * harness was also sent a mid-turn reminder (claude only, see stuck.ts).
       */
      type: "stuck-warning";
      node: string;
      visit: number;
      tool_name: string;
      /** the call's arguments as logged, clipped */
      input_summary: string;
      count: number;
      failing: number;
      reminded: boolean;
    }
  | {
      type: "turn-finalized";
      node: string;
      visit: number;
      /** HOW-34: 1 for the attempt's turn, 2 for the outputs-repair follow-up on the same session */
      turn: number;
      /** HOW-34: absent fields are UNKNOWN (pre-HOW-34 events have no cache figures) — log/usage.ts */
      usage?: TurnUsage;
    }
  | {
      type: "prompt-outcome";
      rendered_hash: string;
      node: string;
      visit: number;
      /** what the next reviewer/condition concluded about this prompt's output */
      verdict_downstream?: string;
      /** set when the run itself ended — may arrive days later as a follow-up write */
      terminal_outcome?: RunOutcome;
      error?: string;
      /**
       * HOW-100: on a TERMINAL outcome, every way the run was rescued (log/intervention.ts
       * runInterventions) — `[]` is a clean run. Absent on verdict-only outcomes and on every
       * log written before HOW-100, which read as UNKNOWN, never as clean.
       */
      interventions?: InterventionKind[];
    }
  | {
      type: "node-finished";
      node: string;
      visit: number;
      status: "succeeded" | "failed";
      /** the values written, keyed by context key — replay rebuilds context from these */
      writes: Record<string, unknown>;
      /**
       * system-map 1c: a failed attempt whose proposal the graph's validateProposal refused —
       * the refusal text. Replay carries it to the node's next attempt, which renders it
       * (core/template.ts refusalInstruction, suffix v3); reconstruction rebuilds it from here.
       */
      refused?: string;
      /**
       * HOW-54: the worktree's CONTENT identity (a git tree id, engine/reconcile.ts
       * worktreeTree) when the attempt ended — recorded for agent nodes that are
       * progress-checked (on a cycle, expected to change files). Compared with the same node's
       * previous visit to tell a repair that changed nothing; replay reads it, so a fresh process
       * reaches the same decision. Absent: not checked, or not a git work tree.
       */
      tree?: string;
      /**
       * HOW-54: the tree HEAD commits (engine/reconcile.ts headTree), recorded beside `tree`. A
       * visit that only commits work already on disk leaves `tree` alone and moves this, and
       * that is progress. Absent on logs written before it existed, or with no commit yet.
       */
      head_tree?: string;
    }
  | {
      /** written BEFORE a side-effecting step (OV-1) — intent without a matching done
       *  marks an AMBIGUOUS execution that must be probed before any retry */
      type: "side-effect-intent";
      node: string;
      visit: number;
      attempt_id: string;
      effect: string;
    }
  | { type: "side-effect-done"; node: string; visit: number; attempt_id: string; effect: string; result?: unknown }
  | {
      /**
       * HOW-3: a human attested to an AMBIGUOUS effect (an intent with no done, which the
       * resume probe could not decide). Additive — the intent is never edited. `happened`
       * replays exactly like side-effect-done; `not-happened` clears the intent so the
       * retry claims and runs the effect again. `node`/`visit`/`attempt_id` are copied
       * verbatim from the intent, so the identity matches it and the viewer row lands on
       * the right node@visit.
       */
      type: "side-effect-resolved";
      node: string;
      visit: number;
      attempt_id: string;
      effect: string;
      verdict: "happened" | "not-happened";
      by: "operator";
    }
  | {
      /** reconciler observation before a node (A6): git always, forge only for declared
       *  readers. Disagreements between intended and observed identity are FACTS here —
       *  surfaced, never auto-resolved. */
      type: "reconciled";
      node: string;
      git: {
        repo: boolean;
        branch: string | null;
        head: string | null;
        uncommitted: number;
        unpushed: number | null;
      };
      forge?: { kind: "pr"; state: string; url: string } | { kind: "no-pr" } | { kind: "unreachable"; error: string } | null;
      intended?: { branch?: string; prUrl?: string };
      disagreements: string[];
    }
  | { type: "edge-taken"; from: string; to: string; label?: string }
  | { type: "run-paused"; by: string }
  | { type: "run-resumed"; by: string }
  | {
      /**
       * The operator moved this run onto a harness. Spend before this event — a rate-limit
       * hop, an exhausted allowance — no longer forces the fallback: the window may have
       * reset, and the choice is the operator's. A limit hit AFTER the pin still hops.
       */
      type: "harness-pinned";
      harness: Harness;
      by: "operator";
    }
  | {
      /** operator moved the run to a node; the message is injected into that node's next
       *  prompt as an operator instruction */
      type: "operator-jump";
      to: string;
      message?: string;
      /**
       * system-map 0.3: the operator took responsibility for the run, so every node's
       * maxVisits budget restarts from its visit count at this event (a floor — visit
       * NUMBERS never reset, they are attempt identity). Absent on legacy events, which
       * replay with no floors.
       */
      reset_budgets?: boolean;
    }
  | {
      type: "attention-raised";
      node: string;
      visit: number;
      /** human-readable; kept as free text so the thread reads the same as before 0.2 */
      reason: string;
      /**
       * system-map 0.2: WHY the run parked, machine-readable — it decides what a reply may
       * do (engine/control.ts resolveReply). Absent on legacy events and on mid-node
       * harness permission asks, which keep their live reply path (executors/reply.ts).
       */
      code?: ParkCode;
      ask?: unknown;
      /**
       * HOW-125 (D4): the raising graph declared this park code page-scoped
       * (GraphDef.pageScopedParks), so it is durable but quiet. Copied onto the attention record
       * at raise; read ONLY through core/page-scope.ts isPageScoped. Absent = rings as ever.
       */
      page_scoped?: true;
    }
  | {
      type: "attention-resolved";
      node: string;
      visit: number;
      reply?: string;
      /**
       * system-map 0.2: who resolved it. Only an `operator` reply can reach a prompt;
       * resume()'s own resolution is bookkeeping. Absent on legacy events — read those
       * through resolutionSource(), which treats `reply: "resume"` as resume.
       */
      source?: ResolutionSource;
      /**
       * HOW-25: the STRUCTURED answer to a `user-question` ask — which options were picked,
       * per question. Additive, exactly like `code` and `source` before it: `reply` still
       * carries the same answer as prose (core/ask.ts answersToReplyText), so every existing
       * reader of `reply` — the thread, the digest, deriveLogRows, `howdah reply` — is
       * untouched. Absent on every other kind of resolution.
       */
      answers?: AskAnswer[];
      /**
       * HOW-125 (R6b): the STRUCTURED answer to an `awaiting-answer` park — its kind and its
       * typed and drawn parts, kept apart so a marker typed inside the text cannot pose as the
       * drawn part. Additive like `answers`: `reply` still carries it as prose
       * (core/answer.ts answerReplyText). Absent on every other kind of resolution.
       */
      answer?: OperatorAnswer;
    }
  | {
      type: "allowance";
      harness: Harness;
      state: AllowanceState;
      /** remaining fraction 0..1 when the harness reports one — never an invented estimate */
      remaining?: number;
      resets_at?: string;
      /** HOW-96: which window the figure is for (claude `rateLimitType`, e.g. "five_hour") */
      limit_type?: string;
      /** raw payload (claude rate_limit_event / codex account/rateLimits/updated) */
      raw?: unknown;
    }
  /*
   * system-map 1a — proposal rounds and the decisions on them (engine/slice-decision.ts is
   * the only reader that answers "what is the current proposal, and what was decided?").
   */
  | {
      /**
       * A proposal ROUND opened: `node` wrote `approval`'s proposal key and the graph's
       * validateProposal accepted it. `proposal_id` is this event's own seq, so an identical
       * redraw is a new, decidable round. Named for 1c's ghosts; 1a treats `proposal` as opaque.
       */
      type: "ghost-proposed";
      node: string;
      /** the approval node that decides this round */
      approval: string;
      proposal_id: number;
      proposal_hash: string;
      /** the base snapshot's manifest_hash when the round opened — decisions bind to it */
      manifest_hash: string | null;
      /** the live worktree fingerprint when the round opened: tells "changed during the proposer" from "changed since" */
      fingerprint: Fingerprint | null;
      proposal: unknown;
    }
  | {
      /** an operator comment pinned to an entity of the CURRENT round; sent with its feedback */
      type: "comment-pinned";
      id: string;
      entity_id: string;
      proposal_id: number;
      text: string;
    }
  | {
      type: "slice-feedback-sent";
      proposal_id: number;
      proposal_hash: string;
      manifest_hash: string | null;
      /** the round's comment-pinned ids, in pin order */
      comment_ids: string[];
    }
  | { type: "slice-approved"; proposal_id: number; proposal_hash: string; manifest_hash: string | null }
  | {
      /**
       * `redesign <run> <msg>`: written in ONE append with its operator-jump (reset_budgets)
       * to `approval`'s redesignTo. Consumed when that redesignTo node next succeeds (it
       * seeds the approval's feedback key), which is how the message reaches the proposer once.
       */
      type: "slice-redesign-requested";
      /** the approval node whose proposer this message is for */
      approval: string;
      message: string;
    }
  /*
   * system-map 1c — the map built-ins (engine/executors/map.ts). The manifests themselves live
   * in runs/<id>/maps/<manifest_hash>.json and the objects in the content-addressed store;
   * these events carry only bounded summaries, so the log stays small.
   */
  | {
      /** a snapshot was extracted (map:extract / map:reextract) and its manifest written */
      type: "map-extracted";
      node: string;
      visit: number;
      manifest_hash: string;
      /** the commit the snapshot's tracked files came from (HEAD; the worktree diff is on top) */
      commit: string | null;
      /** the worktree had uncommitted or untracked source changes: the snapshot is commit + those changes */
      dirty: boolean;
      /** the object store the snapshot's objects were written to — loaders assemble from it */
      store: string;
      /** the worktree fingerprint the snapshot was extracted at (D18) */
      fingerprint: Fingerprint;
      /** which extraction layers ran (SM-D4) — slice 1 runs tree-sitter only: ["syntactic"] */
      tiers_run: string[];
      /** counts, not lists: the manifest names each file and region */
      unparsed: number;
      skipped: number;
      not_checked: number;
      files: number;
    }
  | {
      /** extraction progress, throttled — the viewer shows movement on a cold parse */
      type: "map-progress";
      node: string;
      visit: number;
      done: number;
      total: number;
      skipped: number;
    }
  | {
      /**
       * map:drift compared the approved ghosts with base vs after (D19). `commit` is the after
       * snapshot's commit — what every `verified` refers to (D21). Items are capped (worst
       * outcome first); `counts` covers every item.
       */
      type: "drift-detected";
      node: string;
      visit: number;
      commit: string | null;
      /** "<sha>" or "<sha> + uncommitted changes" — a dirty after snapshot reports nothing verified */
      stamp: string;
      dirty: boolean;
      base_commit: string | null;
      manifest_hash: string;
      base_manifest_hash: string;
      counts: Record<DriftOutcome, number>;
      items: DriftItem[];
      truncated: number;
      /** the recorded base came from another extractor version and was re-extracted at its commit (base_manifest_hash is the new one) */
      base_reextracted?: boolean;
      /** base and after still come from different extractors (re-extraction impossible): every ghost item is not-checked */
      extractor_mismatch?: { base: string; after: string };
    }
  | {
      /**
       * HOW-23: this run launched a child run — one `implement-ticket` per approved slice of a
       * `plan-feature` decomposition (`runs:launch`, engine/executors/launch.ts).
       *
       * It is a FACT about the fan-out, recorded once per child, beside the
       * `side-effect-intent` / `side-effect-done` pair that makes the spawn exactly-once. The
       * child's own log is the authority on what the child did — this event only says that it
       * exists, and which slice and ticket it came from, so the viewer can link the two without
       * a sidecar record of a relationship the logs already imply.
       */
      type: "run-spawned";
      node: string;
      visit: number;
      /** the child's run id (`<parent>--<slice id>`, deterministic so a retry cannot double-launch) */
      child: string;
      /** the graph the child runs — `implement-ticket`, or `implement-stacked` for a slice with dependencies (HOW-57) */
      graph: string;
      slice_id: string;
      /** the tracker identifier the slice was raised as, when there is one */
      ticket?: string;
      workspace?: string;
    }
  | {
      /**
       * HOW-57: `git:restack` replayed this run's branch from one base onto another — the
       * stack base MOVED (an unapproved PR follows it) or MERGED (the branch is replayed onto
       * the default branch, so a squash merge leaves only this run's commits). Appended after
       * the force-with-lease push succeeded, inside the step's exactly-once effect.
       *
       * `from.sha` is the tip the branch was stacked on before; `to.sha` the one it is stacked
       * on now — the next restack's "recorded tip" (`git rebase --onto <to> <from.sha>`), which
       * is why this is an event and not a value an agent could write.
       */
      type: "base-restacked";
      node: string;
      visit: number;
      from: { branch: string; sha: string };
      to: { branch: string; sha: string };
      /** the branch's new head after the replay */
      head: string;
      /** this run's PR, when it was retargeted onto `to.branch` */
      pr?: string;
    }
  | {
      /**
       * HOW-47: the operator said something to a RUNNING agent turn, without pausing it.
       * Appended by the server or CLI under the log lock, only while that node@visit is the
       * live turn of a proven runner on a harness with a steer channel (engine/control.ts
       * steerRefusal). The executor delivers it at the next tool boundary; until then it is
       * pending. It is outside `rendered_hash`, which is why it must be in the log: a reader
       * has to be able to see why the agent changed course.
       */
      type: "operator-steered";
      node: string;
      visit: number;
      text: string;
      by: "operator";
    }
  | {
      /**
       * HOW-47: the harness consumed the steer `steer_seq` — proven by its own echo of the
       * message (`--replay-user-messages`), which arrives at the tool boundary it landed at.
       * `after_tool_id` is the tool call whose result it rode in after, so the transcript can
       * draw it exactly where the agent read it.
       */
      type: "steer-delivered";
      node: string;
      visit: number;
      steer_seq: number;
      after_tool_id?: string;
    }
  | {
      /**
       * HOW-48: "stop at the next tool call" — a soft pause. Appended by the server or CLI
       * under the log lock for the live agent turn (engine/steer.ts softStop). The executor
       * delivers the stop over the steer channel; it does not interrupt anything itself.
       */
      type: "soft-stop-requested";
      node: string;
      visit: number;
      by: "operator";
    }
  | {
      /** HOW-48: the harness echoed the stop message — the agent has read it (cf. steer-delivered) */
      type: "soft-stop-delivered";
      node: string;
      visit: number;
      after_tool_id?: string;
    }
  | {
      /**
       * HOW-48: the turn ENDED after the stop reached it. `last_message` is the agent's own final
       * words about where it is — the park quotes them, and the step's next visit is rendered
       * with them (suffix v7 stopResumeInstruction), which is why they are logged here rather
       * than re-read from chunks: reconstruction needs one exact source.
       */
      type: "soft-stop-honored";
      node: string;
      visit: number;
      last_message: string;
      /** the agent kept calling tools after the stop and was stopped hard (killed) instead */
      forced?: boolean;
    }
  | {
      /**
       * HOW-48: the turn finished on its own before the stop could be delivered (no tool call
       * came). The step's work stands; the run pauses at the next node boundary instead.
       */
      type: "soft-stop-moot";
      node: string;
      visit: number;
    }
  | {
      /**
       * HOW-51: an operator WAIVED an acceptance criterion — a human decision, recorded as its
       * own event so the delivery gate reads decisions, never flags or `attention-resolved`.
       * One per criterion (engine/acceptance-decision.ts waive): a repeat is idempotent.
       */
      type: "acceptance-waived";
      criterion_id: string;
      reason: string;
      by: "operator";
    }
  | {
      /**
       * HOW-66 (HOW-56 D-10A): an operator DISCARDED a draft-graph run's draft — a decision,
       * so the card reads it from the log rather than from a flag. Appended under the log lock
       * (web/draft.ts discardRunDraft): one per run, a repeat is idempotent, and it is refused
       * once the draft is saved as a graph. A discarded draft can no longer be saved or redrafted.
       */
      type: "draft-discarded";
      by: "operator";
    }
  | {
      /**
       * HOW-55: what an agent's ENVIRONMENT was, beyond the prompt `rendered_hash` proves — so
       * two runs of the same pinned prompt that behaved differently can be told apart, and an
       * A/B comparison (HOW-42) can see what the operator's setup was that day. Recorded once
       * per agent attempt, from the harness's own init where it reports one.
       */
      type: "agent-environment";
      node: string;
      visit: number;
      harness: Harness;
      /** the `--setting-sources` passed (claude), or null when the harness has no such switch */
      setting_sources: string | null;
      /** the workspace opted in to the operator's user-level settings */
      inherits_user: boolean;
      version?: string;
      model?: string;
      permission_mode?: string;
      tools?: string[];
      skills?: string[];
      plugins?: Array<{ name: string; source: string }>;
      mcp_servers?: Array<{ name: string; source: string }>;
      memory_paths?: string[];
      /** hooks that ran before the session started, and the context each one injected (hashed, and its text bounded) */
      hooks?: Array<{ name: string; exit_code?: number; injected?: { sha256: string; chars: number; text: string } }>;
      /** codex: the thread's `developerInstructions` (engine/executors/codex.ts CODEX_SKILL_INSTRUCTIONS) */
      developer_instructions?: string;
      /**
       * HOW-80: the NAMES of the environment variables the agent process was given (sorted, never
       * the values) — the allowlist in engine/executors/agent-env.ts plus what the executor set on
       * purpose. Absent on logs from before HOW-80, when the agent got the runner's whole env.
       */
      env_names?: string[];
      /** settings and instruction files the harness reads, hashed; `sha256: null` = absent */
      files: Array<{ path: string; scope: "project" | "user"; sha256: string | null }>;
    }
  | { type: "run-finished"; outcome: RunOutcome };

export type LoggedEvent = RunEvent & Stamped;
