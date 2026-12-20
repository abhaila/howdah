/**
 * Executor registry (T15): the engine's node-kind implementations, resolved in one place.
 * T15 lands `wait` for real and honest stubs for the rest; T16 fills `agent`, T18 fills
 * `command` and `worktree`. A stubbed node PARKS the run with a reason naming the gap —
 * never a silent no-op.
 *
 * `approval` (system-map 1a) is the same real executor in both registries: it spawns no
 * agent and spends no tokens, it only reads the log and probes the worktree.
 *
 * Read-only agent nodes (system-map 1a, D6/5A) resolve to permissionMode "plan"
 * (Engine.resolveAgentConfig). Claude honours that flag directly; codex ignores permission
 * modes, so a plan-mode codex turn runs in codex's read-only sandbox instead, and cursor
 * (HOW-17) drops its auto-approve flag.
 *
 * HOW-17: the agent dispatch is a LOOKUP over every harness, not `!== "codex"`. That old
 * test read "claude or anything else", which is why opencode already ran through the claude
 * executor by accident of phrasing rather than by decision — and why a third harness would
 * have silently spawned `claude` instead of failing loudly.
 */
import type { PreviewContract } from "../../core/evidence";
import type { Executor, EngineOpts } from "../run";
import { claudeExecutor } from "./claude";
import { codexExecutor } from "./codex";
import { cursorExecutor } from "./cursor";
import { defaultHarness, type HarnessName } from "../../core/harnesses";
import { commandExecutor, worktreeExecutor } from "./worktree";
import type { WorkspaceLookup } from "./launch";
import { approvalExecutor } from "./approval";
import { qaRunExecutor } from "./qa";
import type { Notifier } from "../attention";
import type { StuckThresholds } from "./stuck";
import type { GraphsCatalogBuiltinOpts } from "./catalog";
import type { GraphSpec, MaterialiseBodies } from "../../core/graph-spec";
import type { Tracker } from "../../core/tracker";
import { join } from "node:path";

export function parseDuration(spec: string): number {
  const m = spec.match(/^(\d+)\s*(ms|s|m|h)$/);
  if (!m || m[1] === undefined || m[2] === undefined) throw new Error(`bad duration: "${spec}"`);
  const n = Number(m[1]);
  return { ms: n, s: n * 1000, m: n * 60_000, h: n * 3_600_000 }[m[2] as "ms" | "s" | "m" | "h"]!;
}

/**
 * HOW-57 (G5): the duration a wait sleeps — `[duration, ...backoff]` at the streak of polls
 * that changed nothing (engine/run.ts waitStreak), capped at the last entry.
 */
export function waitDuration(def: { duration: string; backoff?: string[] }, streak = 0): string {
  const seq = [def.duration, ...(def.backoff ?? [])];
  return seq[Math.min(Math.max(0, streak), seq.length - 1)]!;
}

export const waitExecutor: Executor = async ({ def, nodeId, visit, log, waitStreak }) => {
  if (def.kind !== "wait") throw new Error("waitExecutor on non-wait node");
  const chosen = waitDuration(def, waitStreak);
  if (def.backoff?.length)
    log.append({
      type: "chunk", node: nodeId, visit, turn: 1, index: 0, kind: "text",
      content: `waiting ${chosen}${waitStreak ? ` (nothing changed for ${waitStreak} poll${waitStreak === 1 ? "" : "s"} in a row)` : ""}\n`,
    });
  await new Promise((r) => setTimeout(r, parseDuration(chosen)));
  return { status: "succeeded", writes: {} };
};

const notYet = (what: string, task: string): Executor => async () => {
  throw new Error(`${what} executor not built yet (${task})`);
};

/** stub-only registry — tests and dry runs */
export function stubExecutors(): EngineOpts["executors"] {
  return {
    wait: waitExecutor,
    agent: notYet("agent", "stub registry"),
    command: notYet("command", "T18"),
    worktree: notYet("worktree", "T18"),
    approval: approvalExecutor,
  };
}

export interface LiveExecutorDeps {
  attentionDir: string;
  /** where repos keep their worktrees — $HOWDAH_HOME/repos/<name>/worktrees */
  reposDir?: string;
  /** repo path → the folder name its worktrees live under (default: the directory name) */
  repoName?: (repoPath: string) => string;
  /** HOW-23: $HOWDAH_HOME/runs — where `runs:launch` checks whether a child already exists */
  runsDir?: string;
  /** HOW-23: the workspace registry `runs:launch` resolves a slice's workspace through */
  workspaces?: WorkspaceLookup;
  /** HOW-12: the workspace's verify command for a repo path — what `verify:run` runs */
  verifyCommandFor?: (repoPath: string) => string | undefined;
  /** HOW-57: the workspace's default branch for a repo path — what a new worktree starts from */
  defaultBranchFor?: (repoPath: string) => string | undefined;
  /** HOW-57 (G10): the workspace's package check for a repo path — what `until: package` waits on */
  packageCheckFor?: (repoPath: string) => string | undefined;
  /** HOW-15: the workspace's setup command for a repo path — what the build steps are told to run first */
  setupCommandFor?: (repoPath: string) => string | undefined;
  /** HOW-143: the workspace's issue tracker for a repo path — what create_worktree publishes as `tracker.*` */
  trackerFor?: (repoPath: string) => Tracker;
  /** HOW-52: the workspace's preview contract for a repo path — what `evidence:screenshot` starts */
  previewFor?: (repoPath: string) => PreviewContract | undefined;
  /** HOW-55: does the workspace at this path load the operator's user-level settings? */
  inheritsUserSettings?: (path: string) => boolean;
  /** HOW-80: extra environment variable names the workspace at this path passes to its agents */
  agentEnvFor?: (path: string) => string[];
  /** HOW-80: the workspace's codex sandbox opt-in (`danger-full-access`), else codex runs in workspace-write */
  codexSandboxFor?: (path: string) => string | undefined;
  viewerBase?: string;
  notifiers?: Notifier[];
  claudeBinary?: string;
  codexBinary?: string;
  cursorBinary?: string;
  /** HOW-38: config.json `stuck` — the warn/stop streak lengths every agent executor uses */
  stuck?: StuckThresholds;
  /** HOW-56 T4: how `graphs:catalog` reads the registry (built-ins + local) */
  catalog?: GraphsCatalogBuiltinOpts;
  /** HOW-56 T5: copies → text, so every agent executor's outputs check can judge a `graph.draft` */
  materialise?: MaterialiseBodies;
  /** the spec of a graph the draft catalog omitted (core/graph-spec.ts checkGraphDraft) */
  omittedSpecOf?: (name: string) => GraphSpec | undefined;
}

/** the real registry: agent nodes dispatch on their declared harness (default claude) */
export function liveExecutors(deps: LiveExecutorDeps): EngineOpts["executors"] {
  const { stuck, materialise, agentEnvFor, omittedSpecOf } = deps;
  const claude = claudeExecutor({ attentionDir: deps.attentionDir, viewerBase: deps.viewerBase, notifiers: deps.notifiers, binary: deps.claudeBinary, stuck, inheritsUserSettings: deps.inheritsUserSettings, agentEnvFor, materialise, omittedSpecOf });
  const codexDeps = { attentionDir: deps.attentionDir, viewerBase: deps.viewerBase, notifiers: deps.notifiers, binary: deps.codexBinary, stuck, agentEnvFor, materialise, omittedSpecOf };
  const codex = codexExecutor({ ...codexDeps, sandboxFor: deps.codexSandboxFor });
  const codexReadOnly = codexExecutor({ ...codexDeps, sandbox: "read-only" });
  const cursor = cursorExecutor({ binary: deps.cursorBinary, stuck, agentEnvFor, materialise, omittedSpecOf });
  const cursorReadOnly = cursorExecutor({ binary: deps.cursorBinary, readOnly: true, stuck, agentEnvFor, materialise, omittedSpecOf });
  // opencode has no CLI of its own yet: it runs through the claude executor, as it always
  // has (core/harnesses.ts marks it `internal` and points its binary at claude's)
  const byHarness: Record<HarnessName, Executor> = { claude, opencode: claude, codex, cursor };
  const readOnlyByHarness: Record<HarnessName, Executor> = { claude, opencode: claude, codex: codexReadOnly, cursor: cursorReadOnly };
  const dispatch: Executor = async (args) => {
    const harness = args.agentConfig?.harness ?? defaultHarness();
    const table = args.agentConfig?.permissionMode === "plan" ? readOnlyByHarness : byHarness;
    return (table[harness] ?? claude)(args);
  };
  return {
    wait: waitExecutor,
    approval: approvalExecutor,
    // HOW-117: a `browser: true` step (qa.run) owns the workspace's QA lock and one preview for
    // its visit, and runs on claude with the browser server as its only tools (qa.ts)
    agent: qaRunExecutor(dispatch, {
      home: join(deps.attentionDir, ".."),
      ...(deps.previewFor ? { previewFor: deps.previewFor } : {}),
      ...(deps.repoName ? { workspaceFor: deps.repoName } : {}),
    }),
    command: commandExecutor({
      launch: {
        runsDir: deps.runsDir ?? join(deps.attentionDir, "..", "runs"),
        ...(deps.workspaces ? { workspaces: deps.workspaces } : {}),
        // the same registry graphs:catalog reads: a parent's `child_graph` is checked against it
        ...(deps.catalog?.registry ? { registry: deps.catalog.registry } : {}),
      },
      ...(deps.verifyCommandFor ? { verify: { commandFor: deps.verifyCommandFor } } : {}),
      ...(deps.previewFor ? { evidence: { previewFor: deps.previewFor } } : {}),
      await: {
        runsDir: deps.runsDir ?? join(deps.attentionDir, "..", "runs"),
        ...(deps.packageCheckFor ? { packageCheckFor: deps.packageCheckFor } : {}),
      },
      ...(deps.defaultBranchFor ? { restack: { defaultBranchFor: deps.defaultBranchFor } } : {}),
      ...(deps.catalog ? { catalog: deps.catalog } : {}),
      // HOW-115: a feature's log lives beside runs/ and attention/ under $HOWDAH_HOME
      featureClaim: { featuresDir: join(deps.attentionDir, "..", "features") },
      featureScene: { featuresDir: join(deps.attentionDir, "..", "features") },
    }),
    worktree: worktreeExecutor({
      reposDir: deps.reposDir ?? join(deps.attentionDir, "..", "repos"),
      repoName: deps.repoName,
      ...(deps.verifyCommandFor ? { verifyCommandFor: deps.verifyCommandFor } : {}),
      // HOW-59: a preview counts only when it has a command AND paths — what evidence:screenshot needs
      ...(deps.previewFor ? { previewPathsFor: (repo: string) => { const p = deps.previewFor!(repo); return p?.command?.trim() ? p.paths : undefined; } } : {}),
      ...(deps.defaultBranchFor ? { defaultBranchFor: deps.defaultBranchFor } : {}),
      // HOW-15: the environment contract the build steps are told — the preview command under
      // the same command-AND-paths rule as its paths, so the two can never disagree
      ...(deps.setupCommandFor ? { setupCommandFor: deps.setupCommandFor } : {}),
      ...(deps.trackerFor ? { trackerFor: deps.trackerFor } : {}),
      ...(deps.previewFor ? { previewCommandFor: (repo: string) => { const p = deps.previewFor!(repo); return p?.command?.trim() && p.paths?.length ? p.command.trim() : undefined; } } : {}),
    }),
  };
}
