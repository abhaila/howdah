#!/usr/bin/env bun
/**
 * howdah — thin scripting verbs (design A9.2: the CLI is not a designed surface, the web
 * view is; these exist for scripts, launchd, and the start-run API).
 *
 *   howdah run <graph> [-i key=value]... [--workspace <name>] [--dir <path>] [--id <run-id>] [--name <text>] [--parent <run-id>]
 *     --name is a display label only (HOW-18); the run id stays identity
 *     --parent records which run launched this one (HOW-23) — lineage only, nothing routes on it
 *   howdah runs --json
 *   howdah reply <run-id> <text> [--kind skip|show-me|look-again]   (--kind: HOW-125, answers an asking step without words)
 *   howdah reply <run-id>                       (HOW-28: no text, on a terminal: pick an AskUserQuestion's answer interactively)
 *   howdah resolve-effect <run-id> <effect> happened|not-happened [--node <node>]
 *   howdah graphs --json
 *   howdah graph export <name>                  (HOW-137: a local .ts spec graph, written again as a graph directory; the .ts stays)
 *
 * Approval verbs (system-map 1a) — the same engine/control.ts functions the web routes call:
 *   howdah approve <run-id> [--proposal <id>]                        approve the current proposal round
 *   howdah comment <run-id> [--proposal <id>] <entity-id> <text...>  pin a comment to the current round
 *   howdah send-feedback <run-id> [--proposal <id>]                  send the round's comments back to the proposer
 * `--proposal` binds the action to the round you looked at: refused if it was superseded.
 *   howdah redesign <run-id> <msg...>                re-extract and redraw with an instruction
 * A refusal prints the reason and exits 1.
 *
 * System map (system-map 1b/1c):
 *   howdah map <repo-dir> [--json] [--commit <sha>] [--store <dir>] [--workers N] [--manifest-out <dir>]
 *                                                    extract + assemble a snapshot (map/cli.ts)
 *   howdah metrics [--json]                          implement-slice runs vs the implement-ticket baseline (cli/metrics.ts)
 */
import { assetRoot, internalCommand, isInstalled, selfCommand, versionLine } from "../install/assets";
import { userHookReport } from "../engine/executors/agent-env";
import { softStop, steer } from "../engine/steer";
import { waiveCriterion, waiveUnprovable } from "../engine/acceptance-decision";
import { closeSync, existsSync, openSync, readdirSync, writeFileSync } from "node:fs";
import { loadRunReport } from "../web/report";
import { join } from "node:path";
import { Engine, pinnedHarness } from "../engine/run";
import { chooseGraph, resumeGraph, type GraphChoice } from "../engine/graph-pin";
import { liveExecutors, stubExecutors } from "../engine/executors";
import { CorruptLogError, EventLog, readLog } from "../log/write";
import { crashBackoffUntil, guardRunner } from "../engine/runner-crash";
import { installWatchdogTimer, watchdogStatus } from "../watchdog/systemd";
import { AttentionCenter, notifierStatus, osNotifier, writeHeartbeat, type NotifierStatus } from "../engine/attention";
import { replayState } from "../engine/replay";
import { Reconciler, readsForgeFacts } from "../engine/reconcile";
import { effectiveCwd, readWorktreeRecord } from "../engine/executors/worktree";
import { readyHarnesses } from "../engine/executors/harness-failure";
import { harnessStatuses } from "../engine/harness-status";
import { describeFallbackChain, harnessNames, harnessSpec, isHarness, resolveFallbackChain } from "../core/harnesses";
import { graphCatalog } from "../graphs/index";
import { loadRegistry, catalogOf, type Registry } from "../graphs/registry";
import { specOf } from "../core/graph-spec";
import { materialiseBodies } from "../graphs/builder";
import { promptSearchPath } from "../graphs/local";
import { howdahHome, loadConfig, saveConfig, resolveWorkspace, repoNameFor, workspaceNameFor, verifyCommandFor, defaultBranchFor, packageCheckFor, setPackageCheck, setVerifyCommand, setupCommandFor, setSetupCommand, trackerFor, setTracker, isTracker, TRACKERS, type Tracker, stuckThresholds, diagnosticsCommandFor, setDiagnosticsCommand, diagnosticsCommandProblem, previewFor, setPreview, inheritsUserSettings, setInheritUserSettings, agentEnvFor, codexSandboxFor, ensureHowdahHome } from "../config/config";
import { loadTuning } from "../config/tuning";
import { normalizeRunName } from "../core/run-name";
import { newRunId } from "../core/run-id";
import { isPageScoped } from "../core/page-scope";
import {
  readControl, writeControl, clearControl, interruptRunner, markPaused, abortRun, resolveReply, runnerAlive, supervisorShouldResume, jumpMissingReads, jumpRefusal, forceReleaseRunner,
  runnerHolder, raiseRunnerLock, raiseCorruptLog,
  approve, sendFeedback, pinComment, redesign, afterDecision, clearAsks, type DecisionResult,
  resolveEffect, EFFECT_VERDICTS, type EffectVerdict, type ReplyResult,
} from "../engine/control";

const base = howdahHome();
// HOW-141: the checkout in dev, the unpacked assets in the installed binary
const ROOT = assetRoot();
const runsDir = join(base, "runs");

function executors(registry?: Registry) {
  // HOWDAH_STUB short-circuits real agent spawns — tests and dry runs
  return process.env.HOWDAH_STUB
    ? stubExecutors()
    : liveExecutors({
        attentionDir: join(base, "attention"),
        reposDir: join(base, "repos"),
        repoName: (repoPath) => repoNameFor(loadConfig(base), repoPath),
        // HOW-23: the config is read HERE, as it is for repoName — the engine and its
        // executors stay free of config loading, and `runs:launch` gets the registry it needs
        // to refuse a slice nobody could build before it spawns anything
        runsDir,
        workspaces: {
          repoNames: () => Object.keys(loadConfig(base).repos),
          nameFor: (path) => workspaceNameFor(loadConfig(base), path),
        },
        // HOW-12: read lazily for the same reason — an edited verify command applies to the
        // next verify:run, not the next runner
        verifyCommandFor: (repoPath) => verifyCommandFor(loadConfig(base), repoPath),
        // HOW-57: the branch a new worktree starts from (after a fetch) when the workspace names one
        defaultBranchFor: (repoPath) => defaultBranchFor(loadConfig(base), repoPath),
        // HOW-57 (G10): read per poll, so registering a package check unblocks a waiting slice
        packageCheckFor: (repoPath) => packageCheckFor(loadConfig(base), repoPath),
        // HOW-38: read once per runner — thresholds are not something a run changes mid-flight
        stuck: stuckThresholds(loadConfig(base)),
        // HOW-52: likewise the preview `evidence:screenshot` starts
        previewFor: (repoPath) => previewFor(loadConfig(base), repoPath),
        // HOW-15: the setup command the build steps are told, read lazily like verify
        setupCommandFor: (repoPath) => setupCommandFor(loadConfig(base), repoPath),
        // HOW-143: the workspace's issue tracker, published by create_worktree as `tracker.*`
        trackerFor: (repoPath) => trackerFor(loadConfig(base), repoPath),
        // HOW-55: read per attempt, so an opt-in applies to the next agent, not the next runner
        inheritsUserSettings: (path) => inheritsUserSettings(loadConfig(base), path),
        // HOW-80: read per attempt, like HOW-55's opt-in
        agentEnvFor: (path) => agentEnvFor(loadConfig(base), path),
        codexSandboxFor: (path) => codexSandboxFor(loadConfig(base), path),
        // HOW-56 T4/T5: `graphs:catalog` lists the live registry, and a `graph.draft` is judged
        // on the text Save would write — both read $HOWDAH_HOME, so both are wired HERE
        catalog: { registry: () => loadRegistry(base, ROOT) },
        materialise: (bodies) => materialiseBodies(base, ROOT, bodies),
        // a draft may start from a graph `graphs:catalog` omitted to fit its cap: the check reads
        // that graph's spec from the registry this run already loaded
        omittedSpecOf: (name) => { const g = registry?.graphs[name]; return g ? specOf(g) ?? undefined : undefined; },
      });
}

/** git before every node, forge before declared readers; observations land in the log */
function reconcilerHook(runDir: string, engineRef: () => import("../engine/run").Engine) {
  return async (nodeId: string, def: import("../core/graph").NodeDef<any>) => {
    if (process.env.HOWDAH_STUB) return;
    const started = replayState(readLog(join(runDir, "run.jsonl"))).started;
    const cwd = effectiveCwd(join(runDir, "run.jsonl"), started?.cwd);
    if (!cwd || started?.folder_kind !== "repo") return; // Plain runs never touch git
    const record = readWorktreeRecord(runDir);
    const rec = new Reconciler(cwd);
    if (record) rec.claim({ branch: record.branch });
    const r = await rec.reconcile(def);
    engineRef().log.append({
      type: "reconciled", node: nodeId, git: r.git,
      forge: readsForgeFacts(def) ? r.forge : undefined,
      intended: record ? { branch: record.branch } : undefined,
      disagreements: r.disagreements,
    });
  };
}

/**
 * HOW-17: the operator's harness settings, read from disk ONCE here and handed to the
 * engine. core/harnesses.ts stays pure (no fs), and a run's default harness and fallback
 * chain come from the same place whether it was launched, resumed or supervised.
 */
/**
 * HOW-86: which harnesses are logged in, asked only when a reviewer step is resolved or a
 * fallback is chosen (HOW-76) — each probe is a local `auth status`. HOW-76: trusted for a
 * minute, not for the process, because a runner lives for hours and a harness logged in
 * meanwhile should become usable. Under HOWDAH_STUB nothing is probed — a dry run or a test
 * never spawns a real CLI — so every harness counts as usable for a fallback and reviewers
 * stay on the author's, exactly as before.
 */
let readyMemo: { at: number; value: readonly import("../core/harnesses").HarnessName[] } | undefined;
const readyOnThisMachine = () => {
  if (!readyMemo || Date.now() - readyMemo.at > 60_000) readyMemo = { at: Date.now(), value: readyHarnesses() };
  return readyMemo.value;
};

function harnessSettings(): NonNullable<import("../engine/run").EngineOpts["harnesses"]> {
  const config = loadConfig(base);
  return {
    default: config.defaultHarness,
    fallbackChain: config.fallbackChain,
    independentReviewers: config.independentReviewers !== false,
    ...(process.env.HOWDAH_STUB === "1" ? {} : { ready: readyOnThisMachine }),
  };
}

/**
 * Start a detached `resume <run>`. HOW-91: its stderr goes to `runs/<id>/resume.stderr.log`
 * (appended) — a runner that crashes used to leave its message nowhere at all.
 */
function spawnResume(runId: string): void {
  const runDir = join(runsDir, runId);
  let fd: number | "ignore" = "ignore";
  try { if (existsSync(runDir)) fd = openSync(join(runDir, "resume.stderr.log"), "a"); } catch { /* still spawn */ }
  try {
    Bun.spawn(selfCommand(["resume", runId]), { env: { ...process.env }, stdout: "ignore", stderr: fd }).unref();
  } finally {
    if (typeof fd === "number") closeSync(fd);
  }
}

/** HOW-12: lift `--verify <cmd>` out of a `workspace` argv; a flag with no value is an error. */
export function splitVerifyFlag(argv: string[]): { rest: string[]; verify?: string } {
  const i = argv.indexOf("--verify");
  if (i < 0) return { rest: argv };
  const value = argv[i + 1]?.trim();
  if (!value) throw new Error("--verify needs a command (quote it if it has spaces)");
  return { rest: [...argv.slice(0, i), ...argv.slice(i + 2)], verify: value };
}

/** HOW-143: lift `--tracker <linear|github|none>` out of a `workspace` argv; anything else is an error naming the three. */
export function splitTrackerFlag(argv: string[]): { rest: string[]; tracker?: Tracker } {
  const i = argv.indexOf("--tracker");
  if (i < 0) return { rest: argv };
  const value = argv[i + 1]?.trim();
  if (!isTracker(value)) throw new Error(`--tracker takes one of ${TRACKERS.join(", ")}${value ? ` (got "${value}")` : ""}`);
  return { rest: [...argv.slice(0, i), ...argv.slice(i + 2)], tracker: value };
}

/**
 * HOW-143: doctor's row for one repo workspace's issue tracker — [name, pass, detail]. `stored`
 * is config.json's own value, so an absent one can be told from `linear`. Only `github` is
 * something Howdah can check: its agents use `gh`, which must be installed and logged in. Linear
 * is reached through each agent's own Linear tools, which no local command can ask about, and
 * the row says so rather than passing in silence.
 */
export function trackerCheck(name: string, stored: unknown, gh: { installed: boolean; loggedIn: boolean }): [string, boolean, string] {
  const row = `repo ${name} tracker`;
  const change = `change it with \`howdah workspace tracker ${name} ${TRACKERS.join("|")}\``;
  if (stored === undefined)
    return [row, true, `linear (not set — the default for a workspace registered before the setting existed; ${change})`];
  if (!isTracker(stored)) return [row, false, `unknown tracker ${JSON.stringify(stored)} — it is one of ${TRACKERS.join(", ")}; ${change}`];
  if (stored === "none") return [row, true, "none — the goal is the ticket; nothing is filed"];
  if (stored === "linear") return [row, true, "linear — agents reach it through their own Linear tools; Howdah cannot check that connection"];
  if (!gh.installed) return [row, false, "github — but `gh` is not on PATH; agents read and file issues through it"];
  if (!gh.loggedIn) return [row, false, "github — but `gh` is not logged in; run `gh auth login`"];
  return [row, true, "github — issues are read and filed through `gh`"];
}

export function parseRunArgs(argv: string[]) {
  const inputs: Record<string, string> = {};
  const overrides: import("../core/graph").AgentConfig = {};
  let workspace: string | undefined, dir: string | undefined, id: string | undefined, name: string | undefined, parent: string | undefined;
  const [graphName, ...rest] = argv;
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i]!;
    if (a === "-i" || a === "--input") {
      const kv = rest[++i] ?? "";
      const eq = kv.indexOf("=");
      if (eq < 1) throw new Error(`bad input: "${kv}" (want key=value)`);
      inputs[kv.slice(0, eq)] = kv.slice(eq + 1);
    } else if (a === "--workspace") workspace = rest[++i];
    else if (a === "--dir") dir = rest[++i];
    else if (a === "--id") id = rest[++i];
    // HOW-23: set by `runs:launch` on every child of a plan-feature fan-out — lineage only
    else if (a === "--parent") parent = rest[++i];
    else if (a === "--name") {
      if (i + 1 >= rest.length) throw new Error("--name needs a value");
      const r = normalizeRunName(rest[++i]);
      if (!r.ok) throw new Error(r.error);
      name = r.name;
    }
    else if (a === "--model") overrides.model = rest[++i];
    else if (a === "--harness") {
      const name = rest[++i];
      // a leaked harness name reaches a spawn, so it is checked here rather than at the CLI
      if (!isHarness(name)) throw new Error(`unknown harness "${name ?? ""}" — have: ${harnessNames().join(", ")}`);
      overrides.harness = name;
    }
    else if (a === "--effort") overrides.effort = rest[++i] as any;
    else if (a === "--permission-mode") overrides.permissionMode = rest[++i] as any;
    else if (a === "--max-turns") overrides.maxTurns = Number(rest[++i]);
    else if (a === "--skills") overrides.skills = (rest[++i] ?? "").split(",").map((x) => x.trim()).filter(Boolean);
    else throw new Error(`unknown flag: ${a}`);
  }
  return { graphName, inputs, workspace, dir, id, name, parent, overrides };
}

export async function runCommand(argv: string[]): Promise<string> {
  const { graphName, inputs, workspace, dir, id, name, parent, overrides } = parseRunArgs(argv);
  // HOWDAH_MODEL is a run-level default so the RECORD shows what actually ran
  if (!overrides.model && process.env.HOWDAH_MODEL) overrides.model = process.env.HOWDAH_MODEL;
  // built-ins plus the operator's own from $HOWDAH_HOME; a local graph that does not load is
  // named with its reason rather than just missing from the list
  const registry = await loadRegistry(base, ROOT);
  const graph = graphName ? registry.graphs[graphName] : undefined;
  if (!graph) {
    const broken = registry.problems.find((p) => p.name === graphName);
    if (broken) throw new Error(`graph "${graphName}" does not load: ${broken.error}`);
    throw new Error(`unknown graph "${graphName}" — have: ${Object.keys(registry.graphs).join(", ")}`);
  }

  let cwd: string | undefined = dir;
  let folderKind: "repo" | "plain" | undefined = dir ? "plain" : undefined;
  if (workspace) {
    const ws = resolveWorkspace(loadConfig(base), workspace);
    if (!ws) throw new Error(`unknown workspace "${workspace}" — register it in ${base}/config.json`);
    cwd = ws.path;
    folderKind = ws.kind;
  }

  const runId = id ?? newRunId(graphName!) // graph resolved above, so graphName is set;
  const runDir = join(runsDir, runId);
  const engine: Engine = new Engine(graph, {
    dir: runDir, executors: executors(registry), cwd, folderKind, name, parent, overrides,
    diagnosticsCommandFor: (repoPath) => diagnosticsCommandFor(loadConfig(base), repoPath), // HOW-39
    promptsDir: promptSearchPath(base, ROOT),
    inlinePrompts: registry.prompts?.[graphName!], // HOW-133: a DOT graph's own step files
    graphFiles: registry.dotFiles?.[graphName!], // HOW-138: its directory, pinned at start
    tuning: loadTuning(base)[graphName!],
    harnesses: harnessSettings(),
    control: () => readControl(runDir),
    beforeNode: reconcilerHook(runDir, () => engine),
    whileHeld: raiseParkAttention(runId),
  });
  console.log(`run ${runId}${name ? ` "${name}"` : ""} starting (${cwd ?? "no folder"})`);
  // the engine takes runner.pid as the run's runner lock (engine/control.ts claimRunner)
  const result = await engine.start(inputs);
  console.log(`run ${runId}: ${JSON.stringify(result)}`);
  return runId;
}

/**
 * A park's durable attention, raised while the engine still holds the runner lock (system-
 * map 1a review): a decision's wake cannot start the next runner — or clear this record —
 * until it has landed, so the watchdog never re-rings for a round already decided.
 */
function raiseParkAttention(runId: string) {
  return async (result: import("../engine/run").RunState) => {
    if (result.state !== "parked") return;
    const ask = readLog(join(runsDir, runId, "run.jsonl")).findLast((e) => e.type === "attention-raised");
    const visit = ask?.type === "attention-raised" && ask.node === result.node ? ask.visit : 1;
    // the deep link's base is resolved by AttentionCenter (HOWDAH_PORT, else where a viewer
    // last said it was) — it used to be :4711 whatever port the viewer was on (HOW-68 D18).
    // HOWDAH_STUB / HOWDAH_NOTIFY=off silence this ring inside osNotifier (HOW-106): a stub run that parks is a test, not news
    const center = new AttentionCenter(join(base, "attention"), [osNotifier]);
    // HOW-125 (D4): a park the graph declared page-scoped is stamped so on the logged event;
    // the record copies it, and stays quiet
    const quiet = ask?.type === "attention-raised" && ask.node === result.node && isPageScoped(ask);
    await center.raise({ run: runId, node: result.node, visit, reason: result.reason, ...(quiet ? { page_scoped: true } : {}) }).catch(() => {});
  };
}

/** the body of a resume that can CRASH the runner — guarded by resumeCommand (HOW-91) */
async function runResume(
  runId: string,
  runDir: string,
  started: NonNullable<ReturnType<typeof replayState>["started"]>,
  choice: GraphChoice | undefined,
): Promise<{ result: import("../engine/run").RunState } | { refused: string }> {
  const path = join(runDir, "run.jsonl");
  const registry = await loadRegistry(base, ROOT);
  const graph = registry.graphs[started.graph];
  if (!graph) {
    const broken = registry.problems.find((p) => p.name === started.graph);
    throw new Error(
      broken
        ? `run ${runId} uses local graph "${broken.name}", which no longer loads: ${broken.error}`
        : `run ${runId} uses unknown graph "${started.graph}"`,
    );
  }
  // HOW-90: the operator's answer to a graph-changed park goes on the record first, and every
  // resume after it — this one, `up`, a reply route, a jump — runs on the graph it chose
  if (choice) {
    const chosen = chooseGraph(runDir, choice, graph);
    if (!chosen.ok) return { refused: chosen.message };
  }
  const runGraph = resumeGraph(runDir, readLog(path), graph);
  const pinned = pinnedHarness(readLog(path));
  const engine: Engine = new Engine(runGraph, {
    dir: runDir,
    executors: executors(registry),
    promptsDir: promptSearchPath(base, ROOT),
    inlinePrompts: registry.prompts?.[started.graph], // HOW-133; a resume pins only what is not pinned yet
    cwd: started.cwd,
    folderKind: started.folder_kind,
    diagnosticsCommandFor: (repoPath) => diagnosticsCommandFor(loadConfig(base), repoPath), // HOW-39
    // the launch overrides survive resume; a later harness-pinned event replaces the harness
    overrides: { ...(started.overrides ?? {}), ...(pinned ? { harness: pinned } : {}) } as import("../core/graph").AgentConfig,
    tuning: loadTuning(base)[started.graph],
    harnesses: harnessSettings(),
    control: () => readControl(runDir),
    beforeNode: reconcilerHook(runDir, () => engine),
    probe: async () => "unknown", // ambiguous side effects park for `howdah resolve-effect`
    whileHeld: raiseParkAttention(runId),
  });
  return { result: await engine.resume() };
}

/**
 * `resume <run> [--force] [--graph pinned|current]`. When another runner holds the run: a genuine live runner owns it
 * (exit 0, nothing to do); a holder that is NOT this run's runner (a legacy lock naming some
 * other process) raises attention and exits 1 naming `--force`, which breaks such a lock but
 * never a genuine runner's (engine/control.ts forceReleaseRunner).
 * `--graph pinned|current` (HOW-90) answers a `graph-changed` park: it is recorded as
 * `graph-chosen` (engine/graph-pin.ts chooseGraph) and every later resume honours it.
 */
export async function resumeCommand(runId: string, opts: { force?: boolean; graph?: GraphChoice } = {}): Promise<void> {
  const runDir = join(runsDir, runId);
  if (opts.force) {
    const refused = forceReleaseRunner(runDir);
    if (refused) throw new Error(`cannot force: ${refused.refused}`);
  }
  const path = join(runDir, "run.jsonl");
  if (!existsSync(path)) throw new Error(`unknown run: ${runId}`);
  const replayed = replayState(readLog(path));
  if (!replayed.started) throw new Error(`${runId}: empty log`);
  if (replayed.finished) return void console.log(`run ${runId} already finished: ${replayed.finished.outcome}`);
  // HOW-91: from here on a throw is the RUNNER crashing (a graph that no longer loads, a lock
  // timeout, a reconcile hook): it goes on the record, and the third in a row parks the run.
  // An operator's refused `--graph` choice is input, not a crash, and stays outside the count.
  const started = replayed.started;
  const outcome = await guardRunner(runDir, { runId, attentionDir: join(base, "attention"), notifiers: [osNotifier] }, () =>
    runResume(runId, runDir, started, opts.graph),
  );
  if ("refused" in outcome) throw new Error(outcome.refused);
  const result = outcome.result;
  if (result.state === "busy") {
    // another live runner holds this run (`up`, a decision route and a resume can race): it owns it
    if (result.holder.genuine)
      return void console.log(`run ${runId} already has a live runner (pid ${result.holder.pid ?? "?"}) — nothing to do`);
    // HOWDAH_STUB / HOWDAH_NOTIFY=off silence this ring inside osNotifier (HOW-106)
    throw new Error(await raiseRunnerLock(join(base, "attention"), [osNotifier], runId, result.holder));
  }
  console.log(`run ${runId}: ${JSON.stringify(result)}`);
}

/**
 * howdah up — the supervisor (A7.2's heartbeat + R7's resume-on-boot). Every tick:
 * write the heartbeat; resume any unfinished run whose runner process is dead and whose
 * park (if any) has been answered. Parked-and-unanswered runs stay parked — the human is
 * the unblock, not the supervisor.
 */
export async function jumpCommand(runId: string, node: string, message?: string): Promise<void> {
  const runDir = join(runsDir, runId);
  const path = join(runDir, "run.jsonl");
  // the precheck (live runner, finished, unknown node, missing reads) is shared with the
  // viewer's jump route — engine/control.ts jumpRefusal
  const check = jumpRefusal(runDir, node, (await loadRegistry(base, ROOT)).graphs, message);
  if (!check.ok) throw new Error(check.message);
  const { replayed } = check;

  // system-map 0.3: a jump resets every node's maxVisits budget (not its visit numbers),
  // otherwise jumping to a node parked on maxVisits re-parks it immediately
  new EventLog(path).append({ type: "operator-jump", to: node, message, reset_budgets: true });
  new AttentionCenter(join(base, "attention"), []).resolve(`${runId}:${replayed.parked?.node}:${replayed.parked?.visit}`);
  clearControl(runDir);
  console.log(`jumped ${runId} to ${node}${message ? " with instruction" : ""}; resuming`);
  await resumeCommand(runId);
}

/**
 * HOW-47: say something to a RUNNING agent without pausing it. The precheck and the append are
 * engine/steer.ts `steer` — the same function the viewer's route calls — so the CLI and the
 * composer refuse the same runs in the same words. Delivery is the runner's job: this only
 * records the steer, and the claude executor writes it to the agent at its next tool call.
 */
export function steerCommand(runId: string, text: string, node?: string): void {
  const sent = steer(join(runsDir, runId), text, node);
  if (!sent.ok) throw new Error(sent.message);
  console.log(`steer #${sent.seq} sent to ${sent.node}@${sent.visit} — it reaches the agent at its next tool call`);
}

/** HOW-73: pull `--node <step>` out of a verb's arguments */
export function takeNodeFlag(rest: readonly string[]): { node?: string; args: string[] } {
  const args = [...rest];
  const at = args.indexOf("--node");
  if (at < 0) return { args };
  const node = args[at + 1];
  if (node === undefined || node.startsWith("--")) throw new Error("--node needs a step id");
  args.splice(at, 2);
  return { node, args };
}

/**
 * HOW-48: `howdah stop <run>` — ask the running agent to stop at its next tool call, leave the
 * work consistent and say where it is. The soft pause; `pause` is still the hard one.
 */
export function softStopCommand(runId: string, node?: string): void {
  const sent = softStop(join(runsDir, runId), node);
  if (!sent.ok) throw new Error(sent.message);
  console.log(sent.already
    ? `a stop is already on its way to ${sent.node}@${sent.visit}`
    : `stop sent to ${sent.node}@${sent.visit} — the agent stops at its next tool call; \`pause ${runId}\` stops it now`);
}

/**
 * HOW-51: `howdah waive <run> <criterion-id>|--unprovable <reason>` — accept an unmet criterion without
 * evidence, on the record. The same decision the Acceptance card makes; when it was the last
 * unmet one and the run is parked on the delivery gate, the run is resumed.
 */
export async function waiveCommand(runId: string, criterionId: string, reason: string): Promise<void> {
  const runDir = join(runsDir, runId);
  // HOW-59: `--unprovable` waives every row this run could never prove, with one reason
  let remaining: number;
  if (criterionId === "--unprovable") {
    const r = waiveUnprovable(runDir, reason);
    if (!r.ok) throw new Error(r.message);
    console.log(`waived ${r.waived.map((id) => `"${id}"`).join(", ")}`);
    remaining = r.remaining;
  } else {
    const r = waiveCriterion(runDir, criterionId, reason);
    if (!r.ok) throw new Error(r.message);
    console.log(r.appended ? `waived "${criterionId}"` : `"${criterionId}" was already waived`);
    remaining = r.remaining;
  }
  if (remaining > 0) return console.log(`${remaining} criteria still unmet — delivery stays held`);
  const parked = replayState(readLog(join(runDir, "run.jsonl"))).parked;
  if (parked?.code === "acceptance-unmet") {
    console.log("every criterion is met or waived; resuming");
    await resumeCommand(runId);
  }
}

/**
 * HOW-115 (FC-4, R6): `feature launch <id> [--retry]` — the CLI half of the ONE launcher. It
 * claims the feature's latest approved revision and starts its plan, or reports the launch
 * already claimed; `--retry` spawns again only while the plan run still has no log ("Launch did
 * not start"). Refusals (nothing approved, closed, no repo workspace) throw with the reason.
 */
export async function featureLaunchCommand(argv: string[], opts: { home?: string; spawnRun?: (argv: string[]) => void } = {}): Promise<string> {
  const home = opts.home ?? base;
  const id = argv.find((a) => !a.startsWith("--"));
  if (!id) throw new Error("usage: howdah feature launch <id> [--retry]");
  const { claimAndLaunchPlan, featureExists, featuresDirOf } = await import("../web/feature");
  const featuresDir = featuresDirOf(home);
  if (!featureExists(featuresDir, id)) throw new Error(`no feature "${id}" in ${featuresDir}`);
  const r = claimAndLaunchPlan(
    { featuresDir, runsDir: join(home, "runs"), repoNames: () => Object.keys(loadConfig(home).repos), ...(opts.spawnRun ? { spawnRun: opts.spawnRun } : {}) },
    id,
    { retry: argv.includes("--retry") },
  );
  const body = r.body as { error?: string; spawned?: boolean; launch?: { run_id: string; state: string } | null };
  if (r.status !== 200) throw new Error(body.error ?? `could not launch feature ${id}'s plan`);
  const launch = body.launch;
  if (!launch) throw new Error(`feature ${id}'s plan was not claimed`);
  if (body.spawned) return `started plan ${launch.run_id}`;
  if (launch.state === "unknown")
    return `plan ${launch.run_id} was claimed but has not started — run \`bun cli/main.ts feature launch ${id} --retry\` to start it`;
  return `plan ${launch.run_id} already launched (${launch.state}) — nothing started`;
}

export async function upCommand(opts: { intervalMs?: number; once?: boolean } = {}): Promise<void> {
  const interval = opts.intervalMs ?? 5000;
  console.log(`howdah up: supervising ${runsDir}`);
  for (;;) {
    writeHeartbeat(join(base, "heartbeat.json"));
    const ids = existsSync(runsDir) ? readdirSync(runsDir).filter((d) => existsSync(join(runsDir, d, "run.jsonl"))) : [];
    for (const id of ids) {
      const runDir = join(runsDir, id);
      try {
        const events = readLog(join(runDir, "run.jsonl"));
        const replayed = replayState(events);
        if (runnerAlive(runDir)) {
          // a lock held by something that is not this run's runner never resolves by itself:
          // say so (once) instead of skipping the run silently every tick. HOWDAH_STUB / HOWDAH_NOTIFY=off silence this ring inside osNotifier (HOW-106)
          const holder = runnerHolder(runDir);
          if (holder && !holder.genuine) await raiseRunnerLock(join(base, "attention"), [osNotifier], id, holder);
          continue;
        }
        // parked = awaiting the human (the reply/decision flow resumes it); paused or a control
        // command = the operator holds it. A DECIDED awaiting-approval park is not parked (D17).
        if (!supervisorShouldResume(replayed, readControl(runDir))) continue;
        // HOW-91: a runner that just crashed is retried with backoff, not every tick; the
        // crash that exhausts the budget has already parked it (engine/runner-crash.ts)
        const until = crashBackoffUntil(events);
        if (until !== null && Date.now() < until) continue;
        console.log(`resuming dead run ${id}`);
        spawnResume(id);
      } catch (err) {
        // readLog tolerates a torn tail, so a throw here is real: a log corrupt in its middle
        // rings once (HOW-91); anything else is said, never swallowed
        if (err instanceof CorruptLogError) await raiseCorruptLog(join(base, "attention"), [osNotifier], id, err);
        else console.error(`howdah up: ${id}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    if (opts.once) return;
    await Bun.sleep(interval);
  }
}

/**
 * HOW-68 D18: doctor's row for the OS banner. Optional — Howdah still rings without
 * `terminal-notifier`, but through `osascript`, which arrives as "Script Editor" and cannot be
 * clicked. The row says which the operator has and the one line that fixes it; Settings shows
 * the same sentence (GET /api/settings `notifier`).
 */
export function notifierCheck(status: NotifierStatus = notifierStatus()): [string, boolean, string, boolean] {
  const detail = status.fix ? `${status.detail} — run \`${status.fix}\`` : status.detail;
  // HOW-142: off macOS the question is whether there is a system notification at all, not
  // whether it can be clicked. Still optional: a missing notifier is reported, never silent,
  // and an open viewer's browser notification still rings.
  return status.os === "macos" ? ["clickable notifications", status.clickable, detail, true] : ["notifications", status.available, detail, true];
}

export async function doctorCommand(): Promise<boolean> {
  // [name, pass, detail, optional?] — an optional check that fails is reported, in its own
  // glyph, without making `doctor` say the install is broken
  const checks: Array<[string, boolean, string, boolean?]> = [];
  const probe = (cmd: string[]): string | null => {
    try {
      const r = Bun.spawnSync(cmd, { stdout: "pipe", stderr: "pipe" });
      return r.exitCode === 0 ? new TextDecoder().decode(r.stdout).trim().split("\n")[0] ?? "" : null;
    } catch {
      return null;
    }
  };
  /**
   * HOW-17: a loop over the harness table, not a hand-written claude/codex pair — the third
   * harness must not need an edit here to be reported on. An `optional` harness (cursor) is
   * reported honestly when it is missing without failing the whole check: not having it
   * installed is a choice, not a broken install. An `internal` one (opencode) has no CLI of
   * its own and is skipped rather than double-reported under claude's binary.
   *
   * Being on PATH is not being logged in, and a logged-out CLI fails every agent node while
   * `--version` still answers happily — so each installed harness is also asked its own
   * local, token-free status subcommand.
   */
  // HOW-76: which harnesses can actually run here, for the fallback-chain row below
  // HOW-77: the verdict is harnessStatuses() — the one the Settings screen is served — so doctor
  // and the page cannot disagree; only the wording below is doctor's
  const usable = new Set<string>();
  for (const row of await harnessStatuses()) {
    const spec = harnessSpec(row.name);
    if (row.tier === "internal") continue;
    const optional = row.tier === "optional";
    const version = row.installed ? (row.version ?? null) : null;
    checks.push([
      `${row.name} CLI`,
      version !== null,
      version ?? `not on PATH — install ${spec.binary}${optional ? " to use it as a harness or fallback" : " (subscription auth)"}`,
      optional,
    ]);
    if (version === null) continue;
    const auth = row.auth;
    if (row.usable) usable.add(row.name);
    checks.push([
      `${row.name} logged in`,
      auth !== "out",
      auth === "in"
        ? "authenticated"
        : auth === "out"
          ? `NOT logged in — run \`${spec.binary} ${spec.loginVerb}\``
          : `could not tell (no ${spec.binary} status subcommand?)`,
      optional,
    ]);
  }
  // HOW-76: a chain member that is not set up is skipped at hop time; say which ones up front.
  // Optional: an unusable member is a configuration fact, not a broken install.
  const chainConfig = loadConfig(base).fallbackChain;
  const chainOk = resolveFallbackChain(chainConfig).every((h) => usable.has(h));
  checks.push(["fallback chain", chainOk, describeFallbackChain(chainConfig, (h) => usable.has(h)), true]);
  const gh = probe(["gh", "--version"]);
  checks.push(["gh CLI", gh !== null, gh ?? "not on PATH — needed for PR probes (T18)"]);
  const git = probe(["git", "--version"]);
  checks.push(["git", git !== null, git ?? "not on PATH"]);
  const config = loadConfig(base);
  checks.push(["HOWDAH_HOME", true, base]);
  checks.push(["config", existsSync(join(base, "config.json")), join(base, "config.json")]);
  checks.push(["runs dir", existsSync(runsDir), runsDir]);
  // HOW-143: asked once, and only when some workspace's tracker is GitHub Issues
  let ghAuth: boolean | undefined;
  const ghLoggedIn = () => (ghAuth ??= gh !== null && probe(["gh", "auth", "status"]) !== null);
  for (const [name, r] of Object.entries(config.repos)) {
    checks.push([`repo ${name}`, existsSync(r.path), r.path]);
    checks.push(trackerCheck(name, (r as { tracker?: unknown }).tracker, { installed: gh !== null, loggedIn: r.tracker === "github" && ghLoggedIn() }));
    // HOW-39: a diagnostics command whose binary is missing fails after every opted-in edit
    if (r.diagnosticsCommand) {
      const problem = diagnosticsCommandProblem(r.diagnosticsCommand, (bin) => Bun.which(bin), existsSync);
      checks.push([`repo ${name} diagnostics`, problem === null, problem ?? r.diagnosticsCommand]);
    }
  }
  for (const [name, f] of Object.entries(config.folders))
    checks.push([`folder ${name}`, existsSync(f.path), f.path]);
  // HOW-55: which of YOUR hooks an agent would run — none unless a workspace opted in
  for (const r of userHookReport([
    ...Object.entries(config.repos).map(([name, w]) => ({ name, inherits: w.inheritUserSettings === true })),
    ...Object.entries(config.folders).map(([name, w]) => ({ name, inherits: w.inheritUserSettings === true })),
  ])) checks.push([r.name, true, r.detail]);
  checks.push(notifierCheck());
  // HOW-142: on Linux, whether the watchdog's systemd user timer is running
  const watchdog = watchdogStatus();
  if (watchdog) checks.push(watchdog);
  const hb = existsSync(join(base, "heartbeat.json"));
  checks.push(["howdah up heartbeat", hb, hb ? join(base, "heartbeat.json") : "not running — start `howdah up`"]);

  let ok = true;
  for (const [name, pass, detail, optional] of checks) {
    if (!pass && !optional) ok = false;
    console.log(`${pass ? "✓" : optional ? "—" : "✗"} ${name.padEnd(24)} ${detail}`);
  }
  return ok;
}

export function setupCommand(): void {
  ensureHowdahHome(base);
  console.log("Howdah setup complete");
  console.log(`home: ${base}`);
  console.log(`config: ${join(base, "config.json")}`);
  console.log(`runs: ${runsDir}`);
  console.log(`repos: ${join(base, "repos")}`);
  // HOW-142: on Linux the watchdog's schedule is a systemd user timer; nothing is printed elsewhere
  const timer = installWatchdogTimer({ home: base });
  if (timer.detail) console.log(timer.detail);
  console.log("");
  console.log("Next:");
  console.log("  howdah doctor");
  console.log('  howdah workspace add <name> <path> [--verify "<test command>"] [--tracker linear|github|none]');
  console.log("  howdah up        # the supervisor: heartbeat, and resume runs whose runner died");
  console.log("  howdah web       # the viewer, on http://localhost:4711");
}

/**
 * system-map 0.2: the reply rules live in engine/control.ts resolveReply (shared with the
 * web route). A refusal names the verb that can move the run and exits non-zero.
 */
export async function replyCommand(runId: string, text: string, kind?: string): Promise<void> {
  const runDir = join(runsDir, runId);
  // HOW-125: `--kind` makes the reply a structured answer; the text (possibly empty) is its typed part
  const input = kind === undefined ? text : { text, answer: { kind, typed: text, drawn: "" } };
  afterReply(runId, runDir, resolveReply(runDir, input, { graphs: (await loadRegistry(base, ROOT)).graphs }));
}

/** what follows an accepted reply, whichever way it was typed: clear the ring, wake the run */
function afterReply(runId: string, runDir: string, result: ReplyResult): void {
  if (!result.ok) throw new Error(result.message);
  new AttentionCenter(join(base, "attention"), []).resolve(`${runId}:${result.node}:${result.visit}`);
  // if the runner died while parked, kick a resume so the answer takes effect
  if (!runnerAlive(runDir)) spawnResume(runId);
  console.log(result.rendered ? "replied — the retry will carry your reply" : "replied");
}

/**
 * HOW-28: `reply <run>` with no text, on a terminal, while the run is asking an
 * AskUserQuestion — pick the answer interactively (cli/ask-tui.ts). Returns false when the
 * interactive path does not apply, so the caller takes the unchanged text path. Exits 130
 * on a cancel, with nothing appended.
 */
export async function interactiveReplyCommand(runId: string): Promise<boolean> {
  if (!process.stdin.isTTY || !process.stdout.isTTY) return false;
  const runDir = join(runsDir, runId);
  const { interactiveReply, standingQuestions } = await import("./ask-tui");
  if (!standingQuestions(runDir)) return false;
  const r = await interactiveReply(runDir, (await loadRegistry(base, ROOT)).graphs, {
    input: process.stdin,
    write: (s) => process.stdout.write(s),
    columns: process.stdout.columns || 80, // a pty with no size reports 0
  });
  if (r.kind === "not-a-question") return false;
  if (r.kind === "cancelled") {
    console.log("cancelled — nothing sent");
    process.exit(130);
  }
  if (r.result.ok) console.log(r.summary);
  afterReply(runId, runDir, r.result);
  return true;
}

/**
 * HOW-3: `resolve-effect <run> <effect> happened|not-happened [--node <n>]` — the only exit
 * from an `ambiguous-effect` park besides hand-editing run.jsonl. The rules and the append
 * live in engine/control.ts resolveEffect, shared with the web route; a refusal exits
 * non-zero and appends nothing. The resolution must MOVE the run, so a dead runner is kicked.
 */
export function resolveEffectCommand(runId: string, effect: string, verdict: string, node?: string): void {
  if (!EFFECT_VERDICTS.includes(verdict as EffectVerdict))
    throw new Error(`usage: howdah resolve-effect <run-id> <effect> ${EFFECT_VERDICTS.join("|")} [--node <node>]`);
  const runDir = join(runsDir, runId);
  const result = resolveEffect(runDir, effect, verdict as EffectVerdict, { node });
  if (!result.ok) throw new Error(`${result.message} [${result.code}]`);
  clearAsks(join(base, "attention"), runDir, result.asks);
  console.log(result.idempotent ? `"${effect}" was already resolved as ${verdict}` : `recorded: "${effect}" ${verdict}`);
  if (!runnerAlive(runDir)) spawnResume(runId);
}

// ---- the installed binary's verbs (HOW-141) ---------------------------------------------

/**
 * `web`: serve the viewer. From a checkout it bundles the app first, as `bun run web` does; the
 * installed binary carries the built app in its assets and has no bundler input to build from.
 */
async function webCommand(): Promise<void> {
  const { buildApp, createHowdahServer } = await import("../web/server");
  if (!isInstalled()) await buildApp();
  const port = process.env.HOWDAH_PORT ? Number(process.env.HOWDAH_PORT) : undefined;
  const server = createHowdahServer({ runsDir, attentionDir: join(base, "attention"), port });
  console.log(`howdah viewer: http://localhost:${server.port}`);
}

/** `watchdog`: one tick of watchdog/check.ts, so launchd has something to call without a checkout */
async function watchdogCommand(): Promise<void> {
  await (await import("../watchdog/check")).main();
}

// ---- system map (system-map 1b/1c) -------------------------------------------------------

/** `map <dir> [...]`: a thin wrapper — map/cli.ts owns the arguments and the output. */
export function mapCommand(args: string[]): number {
  const r = Bun.spawnSync(internalCommand("map-cli", args), { stdout: "inherit", stderr: "inherit", env: { ...process.env } });
  return r.exitCode ?? 1;
}

/** `metrics [--json]` (T16): reads every runs/<id>/run.jsonl under HOWDAH_HOME. */
export async function metricsCommand(args: string[]): Promise<void> {
  const { formatMetrics, metricsReport, readRunMetrics } = await import("./metrics");
  const report = metricsReport(readRunMetrics(runsDir));
  console.log(args.includes("--json") ? JSON.stringify(report, null, 2) : formatMetrics(report));
}

// ---- approval verbs (system-map 1a) ------------------------------------------------------

function decided(result: DecisionResult): Extract<DecisionResult, { ok: true }> {
  if (!result.ok) throw new Error(`${result.message} [${result.code}]`);
  return result;
}

async function wake(runId: string, result: Extract<DecisionResult, { ok: true }>): Promise<void> {
  await afterDecision(join(runsDir, runId), result, { attentionDir: join(base, "attention"), spawn: () => spawnResume(runId) });
}

/**
 * `--proposal <id>` binds a decision to that round (refused as superseded if it is no longer
 * current). It is a flag only among the LEADING arguments: before a `--` separator, and —
 * for `comment` — before the free text starts (after `<run> <entity-id>`), so a comment
 * whose text happens to contain "--proposal" is kept verbatim:
 *   comment r1 --proposal 7 e1 some text      flag
 *   comment r1 e1 the --proposal flag is odd  text
 *   comment r1 e1 -- --proposal as text       text (after `--`)
 * `textFrom` = how many positionals come before free text (Infinity: no free text).
 */
/** pull `--name <value>` out of an argument list wherever it sits; the rest keeps its order */
export function takeFlag(args: string[], name: string): { value: string | undefined; rest: string[] } {
  const rest: string[] = [];
  let value: string | undefined;
  for (let i = 0; i < args.length; i++) {
    if (args[i] === name && i + 1 < args.length) {
      value = args[++i];
      continue;
    }
    rest.push(args[i]!);
  }
  return { value, rest };
}

export function splitProposalFlag(args: string[], textFrom = Infinity): { proposalId: number | undefined; rest: string[] } {
  let proposalId: number | undefined;
  const rest: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    const inText = rest.length >= textFrom;
    // `--` separates while no text has been taken yet (it may sit exactly where the text starts)
    if (a === "--" && rest.length <= textFrom) {
      rest.push(...args.slice(i + 1));
      break;
    }
    if (a === "--proposal" && !inText) {
      const raw = args[++i] ?? "";
      if (!/^\d+$/.test(raw)) throw new Error(`--proposal needs a proposal id (a number), got "${raw}"`);
      proposalId = Number(raw);
      continue;
    }
    rest.push(a);
  }
  return { proposalId, rest };
}

export async function approveCommand(runId: string, proposalId?: number): Promise<void> {
  const r = decided(approve(join(runsDir, runId), { proposalId }));
  await wake(runId, r);
  console.log(r.idempotent ? `proposal #${r.proposal_id} was already approved` : `approved proposal #${r.proposal_id}`);
}

export async function sendFeedbackCommand(runId: string, proposalId?: number): Promise<void> {
  const r = decided(sendFeedback(join(runsDir, runId), { proposalId }));
  await wake(runId, r);
  console.log(r.idempotent ? `feedback on proposal #${r.proposal_id} was already sent` : `sent feedback on proposal #${r.proposal_id}`);
}

export function commentCommand(runId: string, entityId: string, text: string, proposalId?: number): void {
  const r = decided(pinComment(join(runsDir, runId), entityId, text, { proposalId }));
  console.log(`pinned ${r.comment_id} to ${entityId} on proposal #${r.proposal_id}`);
}

/** like jump: refused while a runner is live; resumes in-process once the jump is logged */
export async function redesignCommand(runId: string, message: string): Promise<void> {
  const runDir = join(runsDir, runId);
  const r = decided(redesign(runDir, message, { graphs: (await loadRegistry(base, ROOT)).graphs }));
  clearAsks(join(base, "attention"), runDir, r.asks);
  clearControl(runDir);
  console.log(`redesign requested — re-running from ${r.jumped_to}`);
  await resumeCommand(runId);
}

/** The CLI, as a function: `bun cli/main.ts` calls it below, and so does the installed binary (install/entry.ts). */
export async function main(argv: string[]): Promise<void> {
  const [verb, ...rest] = argv;
  try {
    if (verb === "--version" || verb === "-v" || verb === "version") console.log(versionLine());
    else if (verb === "web") await webCommand();
    else if (verb === "watchdog") await watchdogCommand();
    else if (verb === "run") await runCommand(rest);
    else if (verb === "runs") {
      const ids = existsSync(runsDir) ? readdirSync(runsDir).filter((d) => existsSync(join(runsDir, d, "run.jsonl"))) : [];
      console.log(JSON.stringify(ids));
    } else if (verb === "reply") {
      // HOW-125: --kind answers an asking step's question without words (skip, show-me, look-again)
      const { value: kind, rest: args } = takeFlag(rest, "--kind");
      // HOW-28: no text and no --kind on a terminal answers a question park interactively;
      // text, --kind, a pipe or any other park is the unchanged text path
      const interactive = args.length === 1 && kind === undefined && (await interactiveReplyCommand(args[0]!));
      if (!interactive) await replyCommand(args[0] ?? "", args.slice(1).join(" "), kind);
    }
    else if (verb === "resolve-effect") {
      const { value: node, rest: args } = takeFlag(rest, "--node");
      resolveEffectCommand(args[0] ?? "", args[1] ?? "", args[2] ?? "", node);
    }
    else if (verb === "resume") {
      const { value: graphFlag, rest: restNoGraph } = takeFlag(rest, "--graph");
      if (graphFlag !== undefined && graphFlag !== "pinned" && graphFlag !== "current")
        throw new Error(`--graph takes pinned or current, not "${graphFlag}"`);
      const id = restNoGraph.find((a) => a !== "--force" && a !== "--harness" && restNoGraph[restNoGraph.indexOf(a) - 1] !== "--harness") ?? "";
      // HOW-121: a pending abort is honoured, not cleared — the run finishes aborted and nothing
      // re-runs (this also finishes a run the pre-HOW-121 `abort` left half-aborted)
      if (readControl(join(runsDir, id)) === "abort") {
        const r = await abortRun(join(runsDir, id));
        if (!r.ok) throw new Error(`unknown run: ${id}`);
        console.log(r.appended ? `run ${id} had a pending abort — aborted, not resumed` : `run ${id} already finished: ${r.outcome}`);
      } else {
        const harnessFlag = rest.indexOf("--harness");
        const harness = harnessFlag >= 0 ? rest[harnessFlag + 1] : undefined;
        if (harness !== undefined) {
          if (!isHarness(harness)) throw new Error(`unknown harness "${harness}" — have: ${harnessNames().join(", ")}`);
          const runDir = join(runsDir, id);
          if (!existsSync(join(runDir, "run.jsonl"))) throw new Error(`unknown run: ${id}`);
          new EventLog(join(runDir, "run.jsonl")).append({ type: "harness-pinned", harness, by: "operator" });
        }
        clearControl(join(runsDir, id));
        await resumeCommand(id, { force: rest.includes("--force"), ...(graphFlag ? { graph: graphFlag } : {}) });
      }
    }
    else if (verb === "pause") {
      const runDir = join(runsDir, rest[0] ?? "");
      if (!existsSync(join(runDir, "run.jsonl")))
        throw new Error(`unknown run: ${rest[0] ?? ""} (checked ${runsDir}; set HOWDAH_HOME to the home used by the web server)`);
      writeControl(runDir, "pause");
      markPaused(runDir);
      const interrupted = await interruptRunner(runDir);
      console.log(interrupted ? "pause requested — interrupted live runner" : "pause requested");
    }
    else if (verb === "abort") {
      // HOW-121: the same abortRun the viewer's abort calls
      const r = await abortRun(join(runsDir, rest[0] ?? ""));
      if (!r.ok) throw new Error(`unknown run: ${rest[0] ?? ""} (checked ${runsDir}; set HOWDAH_HOME to the home used by the web server)`);
      if (!r.appended) console.log(`run ${rest[0]} already finished: ${r.outcome}`);
      else console.log(r.interrupted ? "aborted — interrupted live runner" : "aborted");
    }
    else if (verb === "jump") await jumpCommand(rest[0] ?? "", rest[1] ?? "", rest.slice(2).join(" ") || undefined);
    // HOW-73: `--node <step>` names the branch when several steps are running at once
    else if (verb === "steer") { const { node, args } = takeNodeFlag(rest); steerCommand(args[0] ?? "", args.slice(1).join(" "), node); }
    else if (verb === "stop") { const { node, args } = takeNodeFlag(rest); softStopCommand(args[0] ?? "", node); }
    else if (verb === "waive") await waiveCommand(rest[0] ?? "", rest[1] ?? "", rest.slice(2).join(" "));
    else if (verb === "approve" || verb === "send-feedback" || verb === "comment") {
      const { proposalId, rest: args } = splitProposalFlag(rest, verb === "comment" ? 2 : Infinity);
      if (verb === "approve") await approveCommand(args[0] ?? "", proposalId);
      else if (verb === "send-feedback") await sendFeedbackCommand(args[0] ?? "", proposalId);
      else commentCommand(args[0] ?? "", args[1] ?? "", args.slice(2).join(" "), proposalId);
    }
    // HOW-78: the run report — the same page the viewer's Report tab shows, as a file to share
    else if (verb === "report") {
      const { value: out, rest: args } = takeFlag(rest, "--out");
      const id = args[0] ?? "";
      const html = loadRunReport(runsDir, id, (await loadRegistry(base, ROOT)).graphs);
      if (html === null) throw new Error(`unknown run: ${id} (checked ${runsDir}; set HOWDAH_HOME to the home used by the web server)`);
      if (out) { writeFileSync(out, html); console.log(`wrote ${out}`); }
      else process.stdout.write(html);
    }
    else if (verb === "redesign") await redesignCommand(rest[0] ?? "", rest.slice(1).join(" "));
    else if (verb === "up") await upCommand({ once: rest.includes("--once") });
    else if (verb === "setup") setupCommand();
    else if (verb === "map") process.exit(mapCommand(rest));
    else if (verb === "metrics") await metricsCommand(rest);
    else if (verb === "doctor") process.exit((await doctorCommand()) ? 0 : 1);
    else if (verb === "graphs") {
      const reg = await loadRegistry(base, ROOT);
      console.log(JSON.stringify(catalogOf(reg), null, 2));
      // a local graph that does not load is NOT silently absent from the list
      for (const p of reg.problems) console.error(`! ${p.name}: ${p.error}`);
    }
    else if (verb === "workspace") {
      // HOW-12: `--verify <cmd>` may sit anywhere after the action; it is lifted out first
      // HOW-143: and so is `--tracker <linear|github|none>`
      const { rest: afterVerify, verify } = splitVerifyFlag(rest);
      const { rest: positional, tracker } = splitTrackerFlag(afterVerify);
      const [action, name, rawPath] = positional;
      const config = loadConfig(base);
      if (action === "add" && name && rawPath) {
        const p = rawPath.replace(/^~(?=\/|$)/, process.env.HOME ?? "~");
        if (!existsSync(p)) throw new Error(`path does not exist: ${p}`);
        if (config.repos[name] || config.folders[name]) throw new Error(`workspace "${name}" already exists`);
        const probe = Bun.spawnSync(["git", "-C", p, "rev-parse", "--is-inside-work-tree"], { stdout: "pipe", stderr: "pipe" });
        if (probe.exitCode === 0 && new TextDecoder().decode(probe.stdout).trim() === "true") {
          // HOW-143: a new workspace says which tracker it has — none unless told otherwise
          config.repos[name] = { path: p, ...(verify ? { verifyCommand: verify } : {}), tracker: tracker ?? "none" };
          console.log(`registered repo "${name}" → ${p}${verify ? ` (verify: ${verify})` : ""} (tracker: ${tracker ?? "none"})`);
        } else {
          // a Plain folder gets no worktree, so verify:run could never run there — say so
          // rather than store a command nothing will read
          if (verify) throw new Error(`--verify needs a git repo, and ${p} is not one (it would register as a Plain folder)`);
          if (tracker) throw new Error(`--tracker needs a git repo, and ${p} is not one (it would register as a Plain folder)`);
          config.folders[name] = { path: p };
          console.log(`registered folder "${name}" → ${p} (not a git repo — Plain workspace)`);
        }
        saveConfig(config, base);
      } else if (action === "add-github" && name) {
        const { registerGithubRepo } = await import("../config/github");
        const r = registerGithubRepo(config, name);
        if (tracker) setTracker(config, r.name, tracker);
        saveConfig(config, base);
        console.log(`registered repo "${r.name}" → ${r.path} (${r.cloned ? "cloned" : "existing clone"}, default ${r.defaultBranch}, tracker: ${tracker ?? "none"})`);
      } else if (action === "tracker" && name) {
        // HOW-143: set an existing repo's issue tracker; with no value, print the one in effect
        const value = positional[2] ?? tracker;
        if (value !== undefined) {
          setTracker(config, name, value);
          saveConfig(config, base);
        } else if (!config.repos[name]) setTracker(config, name, "linear"); // throws the unknown / Plain folder refusal
        const repo = config.repos[name]!;
        console.log(repo.tracker === undefined
          ? `tracker for "${name}": linear (not set — the default for a workspace registered before the setting existed)`
          : `tracker for "${name}": ${trackerFor(config, repo.path)}`);
      } else if (action === "verify" && name) {
        // HOW-12: set (or, with no command, clear) an existing repo's verify command
        setVerifyCommand(config, name, positional.slice(2).join(" ") || verify);
        saveConfig(config, base);
        const now = config.repos[name]?.verifyCommand;
        console.log(now ? `verify command for "${name}": ${now}` : `cleared the verify command for "${name}" — verify:run will report not-checked`);
      } else if (action === "setup" && name) {
        // HOW-15: set (or, with no command, clear) the command that sets a fresh worktree up
        // (install deps) — the build steps are told it; Howdah does not run it
        setSetupCommand(config, name, positional.slice(2).join(" "));
        saveConfig(config, base);
        const now = config.repos[name]?.setupCommand;
        console.log(now ? `setup command for "${name}": ${now}` : `cleared the setup command for "${name}" — build steps will not be told one`);
      } else if (action === "package-check" && name) {
        // HOW-57 (G10): set (or, with no command, clear) what `until: "package"` waits on
        setPackageCheck(config, name, positional.slice(2).join(" "));
        saveConfig(config, base);
        const now = config.repos[name]?.packageCheck;
        console.log(now ? `package check for "${name}": ${now}` : `cleared the package check for "${name}" — a merge will count as the package being published`);
      } else if (action === "diagnostics" && name) {
        // HOW-39: set (or, with no command, clear) an existing repo's post-edit diagnostics command
        setDiagnosticsCommand(config, name, positional.slice(2).join(" "));
        saveConfig(config, base);
        const now = config.repos[name]?.diagnosticsCommand;
        console.log(now ? `diagnostics command for "${name}": ${now}` : `cleared the diagnostics command for "${name}" — no post-edit hook will run`);
      } else if (action === "preview" && name) {
        // HOW-52: `workspace preview <name> <command…> --paths "/,/runs"` — blank command clears it
        let words = positional.slice(2);
        const flag = (f: string): string | undefined => {
          const at = words.indexOf(f);
          if (at < 0) return undefined;
          const v = words[at + 1];
          words = [...words.slice(0, at), ...words.slice(at + 2)];
          return v;
        };
        const paths = (flag("--paths") ?? "/").split(",");
        const readyWhen = flag("--ready-when");
        // HOW-117: how long a QA visit waits for this preview (default 60s)
        const qaReady = flag("--qa-ready-timeout");
        const qaReadyMs = qaReady === undefined ? undefined : Number(qaReady);
        if (qaReadyMs !== undefined && !(Number.isInteger(qaReadyMs) && qaReadyMs > 0)) throw new Error(`--qa-ready-timeout takes a whole number of milliseconds (got "${qaReady}")`);
        setPreview(config, name, words.join(" "), paths);
        if (readyWhen && config.repos[name]?.preview) config.repos[name]!.preview!.readyWhen = readyWhen;
        if (qaReadyMs !== undefined && config.repos[name]?.preview) config.repos[name]!.preview!.qaReadyTimeoutMs = qaReadyMs;
        saveConfig(config, base);
        const now = config.repos[name]?.preview;
        console.log(now ? `preview for "${name}": ${now.command} → ${now.paths.join(", ")}` : `cleared the preview for "${name}" — evidence:screenshot will report not-checked`);
      } else if (action === "user-settings" && name) {
        // HOW-55: `workspace user-settings <name> on|off` — whether its agents load YOUR hooks,
        // plugins and CLAUDE.md as well as the project's (recorded on every attempt either way)
        const v = positional[2];
        if (v !== "on" && v !== "off") throw new Error("usage: howdah workspace user-settings <name> on|off");
        setInheritUserSettings(config, name, v === "on");
        saveConfig(config, base);
        console.log(v === "on"
          ? `agents in "${name}" now load your user-level settings (hooks, plugins, CLAUDE.md) too`
          : `agents in "${name}" load the project's settings only`);
      } else if (action === "remove" && name) {
        delete config.repos[name];
        delete config.folders[name];
        saveConfig(config, base);
        console.log(`removed "${name}"`);
      } else if (action === "list" || action === undefined) {
        console.log(JSON.stringify({ repos: config.repos, folders: config.folders }, null, 2));
      } else throw new Error('usage: howdah workspace add <name> <path> [--verify "<cmd>"] [--tracker linear|github|none] | tracker <name> [linear|github|none] | verify <name> [<cmd>] | setup <name> [<cmd>] | diagnostics <name> [<cmd>] | package-check <name> [<cmd>] | preview <name> [<cmd> --paths /,/x --ready-when "<js>" --qa-ready-timeout <ms>] | user-settings <name> on|off | add-github <owner/name> | remove <name> | list');
    }
    else if (verb === "feature") {
      // HOW-114 (FC-1, R16): a Feature is born here or from the viewer's New feature, through
      // the same createFeature(). HOW-115: `feature launch` starts its plan through the same
      // claimAndLaunchPlan() the viewer's Approve calls.
      const [sub, ...args] = rest;
      if (sub === "launch") console.log(await featureLaunchCommand(args));
      else {
        if (sub !== "new") throw new Error("usage: howdah feature new <name> --workspace <w> [--workspace <w2>] --goal <text> | feature launch <id> [--retry]");
        const { createFeature, featuresDirOf } = await import("../web/feature");
        const { resolveViewerBase } = await import("../engine/attention");
        const workspaces: string[] = [];
        let goal: string | undefined;
        const words: string[] = [];
        for (let i = 0; i < args.length; i++) {
          const a = args[i]!;
          if (a === "--workspace") { const w = args[++i]; if (w === undefined) throw new Error("--workspace needs a name"); workspaces.push(w); }
          else if (a === "--goal") { goal = args[++i]; if (goal === undefined) throw new Error("--goal needs text"); }
          else words.push(a);
        }
        const config = loadConfig(base);
        const r = createFeature(featuresDirOf(base), { name: words.join(" "), goal, workspaces }, [...Object.keys(config.repos), ...Object.keys(config.folders)]);
        if (!r.ok) throw new Error(r.error);
        console.log(r.id);
        console.log(`${resolveViewerBase(base)}/features/${r.id}`);
      }
    }
    else if (verb === "new-graph") {
      const { newGraph } = await import("./new-graph");
      const kind = (rest[rest.indexOf("--kind") + 1] ?? "custom") as import("./new-graph").GraphKind;
      const path = await newGraph(rest[0] ?? "", kind, base);
      console.log(`scaffolded ${path} — edit it, then: howdah run ${rest[0]}`);
    }
    else if (verb === "graph") {
      // HOW-137: `graph export <name>` — a local .ts spec graph, written again as a graph directory
      const name = rest[1] ?? "";
      if (rest[0] !== "export" || !name || rest.length > 2) throw new Error("usage: howdah graph export <name>");
      const { exportLocalGraph } = await import("../graphs/export");
      const r = await exportLocalGraph({ home: base, repoRoot: ROOT, name });
      if (!r.ok) throw new Error(r.error);
      console.log(`exported ${name} to ${r.dir}`);
      for (const f of Object.keys(r.files)) console.log(`  ${f}`);
      console.log(`graphs/${name}.ts is still the graph that runs: "${name}" is now both a file and a directory, and Howdah reports the directory until you remove one of the two.`);
      console.log(`  to switch to the directory, delete:`);
      for (const p of [r.tsPath, ...r.promptPaths]) console.log(`    ${p}`);
      console.log(`  to stay on the .ts, delete:`);
      console.log(`    ${r.dir}`);
    }
    else {
      console.error("usage: howdah --version|setup|web|watchdog|run|resume|pause|stop|abort|jump|steer|waive|reply|resolve-effect|approve|comment|send-feedback|redesign|map|metrics|runs|graphs|new-graph|graph|workspace|feature|up|doctor");
      process.exit(1);
    }
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  }
}

if (import.meta.main) await main(process.argv.slice(2));
