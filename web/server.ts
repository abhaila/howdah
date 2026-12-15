#!/usr/bin/env bun
/**
 * Howdah viewer server (T11, shaping A9.1): a Bun server over the SAME on-disk run logs
 * the engine writes — storage unchanged, the server is a read model plus one write: the
 * reply. SSE streams new events by tailing the log file.
 *
 *   GET  /panel                    HOW-148: the menu-bar panel's page (public/panel.html + its own bundle), with the write token
 *   GET  /api/runs                 run summaries, needs-input first
 *   GET  /api/runs/:id             full detail (thread, timeline, usage, allowance, ask)
 *   GET  /api/runs/:id/shell       the same detail without the transcript or the log — what the page loads
 *   GET  /api/runs/:id/transcript  a window of coalesced turns (?limit & ?before index, or ?node & ?visit)
 *   GET  /api/runs/:id/logs        a page of log rows, without the stored event (?limit & ?before seq)
 *   GET  /api/runs/:id/event/:seq  one stored event, for the log row's Raw pane
 *   POST /api/runs                 {graph, inputs, workspace?, name?, overrides?} → launch detached; a bad name is 400 before the spawn (HOW-18)
 *   GET  /api/runs/:id/events?since=N   SSE of events with seq > N, each framed `id: <seq>`;
 *                                       a Last-Event-ID header (reconnect) beyond N wins (HOW-95)
 *   POST /api/runs/:id/reply       {text?, answers?, answer?} → resolveReply (system-map 0.2): 200 + record cleared, or 409 naming
 *                                  the next step. `answers` is the HOW-25 question card's structured pick.
 *   POST /api/runs/:id/comments    {entity_id, text, proposal_id?} → pin a comment to the current proposal round
 *   POST /api/runs/:id/approval    {approved, proposal_id} → approve, or send the round's comments as feedback
 *   POST /api/runs/:id/redesign    {message} → re-extract and redraw (refused while a runner is live)
 *   POST /api/runs/:id/effects     {effect, verdict, node?} → HOW-3: attest to an ambiguous side effect
 *   PUT  /api/graphs/:name/builder {spec, prompts, intent, fromRun?} → HOW-22: save a graph built in the viewer (201 new / 200 updated / 409 a built-in owns the name / 422 the gate refused).
 *                                  HOW-65: `drafted` is never taken from the client — derived from `fromRun`, kept on an update, else stripped (web/draft.ts)
 *   GET  /api/runs/:id/draft       HOW-65: a draft-graph run's draft, diff, advice and saved state (404 unknown / 409 drafting or refused, with a reason)
 *   POST /api/runs/:id/draft/save  {name} → HOW-65: save the draft as a local graph with provenance (201 / 409 name taken, already saved or discarded / 422 the gate refused)
 *   POST /api/runs/:id/draft/redraft {change} → HOW-66: launch a draft-graph run with --parent this one and this draft as its base (202 {id} / 400 no change / 409 not ready or discarded / 422 too large)
 *   POST /api/runs/:id/draft/discard → HOW-66: append `draft-discarded` (200 {ok, appended}; idempotent / 409 not ready or saved)
 *   GET  /api/runs/:id/report      HOW-78: the run report, one self-contained HTML page derived from the log (?download=1 → attachment)
 *   GET  /api/local-prompts/:id    HOW-22: the body of a prompt a builder graph owns
 *   GET  /api/attention            HOW-20: the needs-you inbox — every pending ask with its run, reason and wait
 *   POST /api/attention/ack        {ids} → HOW-94: the viewer showed these asks; stamps acknowledged_at (an unknown id is ignored)
 *   GET  /api/ready                HOW-67: the quiet "Ready for you" tier — finished drafts neither saved nor discarded
 *   (system-map 1a: the same engine/control.ts functions as the CLI verbs; 400 on a malformed
 *   body, 409 {error, code} on a refusal)
 *
 * Run layout: <runsDir>/<run-id>/run.jsonl (the engine's dir option).
 *
 * Local-only surface (system-map 0.4 / eng review issue 1). The reads expose run logs full
 * of proprietary code and the writes can launch an autonomous agent run in any folder, so:
 *   - the server binds 127.0.0.1 only — unbound, Bun listened on every interface (LAN);
 *   - guardRequest() runs before EVERY route. Any request whose Host is not
 *     localhost:<port> / 127.0.0.1:<port> is refused (DNS rebinding: a page on a hostname
 *     that re-resolves to 127.0.0.1 is same-origin to itself, but still sends its own Host);
 *   - a write carrying a foreign Origin is refused (CSRF); a write with NO Origin is a
 *     non-browser client (the CLI, curl, tests) and passes THAT check;
 *   - HOW-81: every write must carry the capability token as `x-howdah-token` (401
 *     otherwise), or a supervised agent could curl the routes the way the CLI does and
 *     approve its own ask. The token is `$HOWDAH_HOME/api-token` (web/api-token.ts, 0600,
 *     reused across restarts); a non-browser client reads that file, and the viewer reads it
 *     from the `<meta name="howdah-token">` injected into the shell this server serves;
 *   - a write carrying a body must be application/json (415 otherwise). A cross-origin page
 *     can POST text/plain or a form without a CORS preflight; it cannot send JSON without
 *     one, and we answer no preflight — so this closes the no-preflight path even for
 *     browsers that omit Origin.
 * The port compared against is the BOUND one (server.port), so port 0 works and a port
 * change cannot lock the UI out of its own writes.
 *
 * Two liveness files in $HOWDAH_HOME are this server's — liveness like heartbeat.json, not run
 * state, so neither is an event and no run log is involved:
 *   - viewer.json (HOW-68, engine/viewer-presence.ts): an open viewer tab's presence beat,
 *     written by POST /api/viewer/presence;
 *   - server.json (HOW-147, web/server-record.ts): `{base, pid, started_at}`, written once
 *     when the server starts listening. `base` is the address BOUND (so port 0 records the
 *     real port); a reader ignores the file when its pid is dead.
 */
import { assetRoot, buildInfo, isInstalled, notInstalledReason, selfCommand, sourceRoot } from "../install/assets";
import { closeSync, cpSync, existsSync, mkdirSync, openSync, readFileSync, readdirSync, realpathSync, rmSync, statSync } from "node:fs";
import { dirname, join, resolve, sep } from "node:path";
import { homedir, tmpdir } from "node:os";
import { timingSafeEqual } from "node:crypto";
import { LogTail, readLog, type RunLogEvents } from "../log/write";
import { API_TOKEN_HEADER, ensureApiToken } from "./api-token";
import { writeServerRecord } from "./server-record";
import { loadRunReport } from "./report";
import { featureName, featuresDirOf, firstLine, handleFeatureRoute, type FeatureCtx } from "./feature";
import { endingOf, parseReplayWindow, replayFold } from "./swarm";
import { swarmTokens } from "./tokens";
import { deriveDetail, deriveSummary, deriveTimeline, runDigest, snapshotIndex, sortRuns, type RunSummary, type SnapshotIndex } from "./derive";
import { LiveGitHub, liveTargetOf, type LiveTarget } from "./live-git";
import { softStop, steer } from "../engine/steer";
import { SOFT_STOP_ESCALATE_MS } from "../core/steer";
import { isEvidencePath } from "../core/evidence";
import { serveQaLive } from "./qa-live";
import { waiveCriterion, waiveUnprovable } from "../engine/acceptance-decision";
import { replayState } from "../engine/replay";
import { BoardCache, boardRow } from "./board";
import { RunViewCache } from "./run-view-cache";
import { currentProposal } from "../engine/slice-decision";
import { loadSnapshot } from "../engine/slice-map";
import { MapStore, defaultStoreDir } from "../map/store";
import type { AssembledMap } from "../map/types";
import { AttentionCenter, notifierStatus } from "../engine/attention";
import { folderOpener, openFolderArgv, terminalArgv } from "./open";
import { writePresence } from "../engine/viewer-presence";
import { inboxItems } from "../engine/attention-inbox";
import { graphCatalog, GRAPHS } from "../graphs/index";
import { builderCanOpen, catalogOf, loadRegistry, type Registry } from "../graphs/registry";
import { deleteLocalGraph, deleteStandardDotGraph, isLocalDotGraph, LOCAL_NAME, loadDotGraph, loadLocalGraph, loadLocalGraphs, localDotDir, localGraphPath, readLocalSource, saveLocalSource } from "../graphs/local";
import { DOT_GRAPH_FILE } from "../core/graph-dot";
import { builderProvenance, builtinTaken, discardRunDraft, DRAFT_STATUS, readRunDraft, readyDrafts, redraftRunDraft, saveRunDraft } from "./draft";
import { typecheckLocalGraph } from "../graphs/typecheck";
import { newGraph, type GraphKind } from "../cli/new-graph";
import { readLocalPrompt, saveBuilderGraph } from "../graphs/builder";
import { parseGraphSpec, specOf, SPEC_PROMPT_ID, type DraftBody } from "../core/graph-spec";
import { ensureHowdahHome, howdahHome, isTracker, loadConfig, saveConfig, TRACKERS, type Tracker, typesafeKeyState, workspaceNameFor } from "../config/config";
import { listGithubRepos, registerGithubRepo } from "../config/github";
import { loadTuning, saveTuning, pruneTuning } from "../config/tuning";
import { harnessStatuses, latestAllowance, type HarnessStatusRow } from "../engine/harness-status";
import { applyHarnessSettings, clearOverride, harnessesView, overridesInForce } from "./harnesses";
import {
  writeControl, readControl, clearControl, interruptRunner, abortRun, jumpRefusal, markPaused, resolveReply, runnerAlive, approve, sendFeedback, pinComment, redesign, afterDecision, wakeRunner,
  clearAsks, runnerHolder, resolveEffect, EFFECT_VERDICTS, type DecisionResult, type EffectVerdict,
} from "../engine/control";
import { resolveAgentConfig } from "../engine/run";
import { defaultHarness, harnessNames, harnessSpec, isHarness, type HarnessName } from "../core/harnesses";
import { readyHarnesses } from "../engine/executors/harness-failure";
import { agentConfigOf, type Graph } from "../core/graph";
import { effectiveCwd, readWorktreeRecord } from "../engine/executors/worktree";
import { PromptStore } from "../prompts/store";
import {
  acceptedVersions, appendFeedback, promptDetail, promptSummaries, reconstructRender, renderVersionKey, repoRoot, scanRuns, versionOutcomes,
  type LibraryPaths,
} from "../prompts/library";
import { acceptProposal, EvalGateError, listProposals, proposalsDir, rejectProposal, viewProposal } from "../prompts/proposals";
import { evidenceSource, loadFeedback } from "../reviser/revise";
import { isPartialId, splitFrontMatter } from "../core/template";
import { normalizeRunName } from "../core/run-name";
import { newRunId } from "../core/run-id";
import { launchArgs, type LaunchRequest } from "../core/launch-args";

/** POST /api/runs body — what the Start-a-run form sends */
export interface LaunchBody {
  graph?: string; inputs?: Record<string, string>; workspace?: string; dir?: string;
  /** HOW-18: optional display label; validated by core/run-name.ts before the spawn */
  name?: unknown;
  overrides?: { model?: string; effort?: string; permissionMode?: string; harness?: string; maxTurns?: number; skills?: string[] };
}

/**
 * The `cli/main.ts run` argv for a launch. HOW-23 moved the builder to core/launch-args.ts,
 * because the `runs:launch` built-in starts runs too and the two must not drift apart; it is
 * re-exported here so this route and everything importing it read exactly as before.
 */
export { launchArgs } from "../core/launch-args";

export interface ServerOpts {
  runsDir: string;
  attentionDir: string;
  port?: number;
  /** SSE poll interval; small in tests */
  pollMs?: number;
  /** where prompts/, feedback/ and reviser/proposals/ live — overridable so tests that
   *  accept proposals and write feedback cannot mutate the real repo */
  repoRoot?: string;
  /** HOW-149: the stylesheet /api/tokens is read from (default web/public/tokens.css under
   *  assetRoot()) — a test passes a copy */
  tokensCss?: string;
  /** the graph registry (default graphs/index.ts GRAPHS) — tests pass graphs of their own */
  graphs?: Record<string, Graph<any>>;
  /**
   * starts a detached runner for a run (default: `bun cli/main.ts resume <id>`). Tests inject
   * a recorder: the real one spawns an engine that may spend tokens.
   */
  resumeRun?: (id: string) => void;
  /**
   * starts the reviser detached with this argv (default: Bun.spawn, unref'd). Tests inject a
   * recorder: the real reviser is an agent call that spends tokens.
   */
  spawnReviser?: (argv: string[]) => void;
  /**
   * opens a real terminal with this argv (default: Bun.spawn, unref'd). Tests inject a
   * recorder: the real one puts a Terminal window on the operator's screen and starts an
   * interactive `claude auth login`, which a test run must never do to the machine running it.
   */
  openTerminal?: (argv: string[]) => void;
  /**
   * HOW-66: starts a run detached with this `cli/main.ts` argv (default: `bun cli/main.ts …`,
   * unref'd). Tests inject a recorder: the real one starts an engine that may spend tokens.
   */
  spawnRun?: (argv: string[]) => void;
  /** HOW-68 D18: resolves a binary on PATH (default Bun.which) — tests decide what is installed */
  which?: (bin: string) => string | null;
  /**
   * HOW-142: the platform and environment the open actions and the notifier row are decided
   * for (default `process.platform` / `process.env`), so one test file covers macOS and Linux.
   */
  platform?: string;
  env?: Record<string, string | undefined>;
  /**
   * HOW-142: opens a folder in the file manager with this argv (default: Bun.spawn, unref'd).
   * Tests inject a recorder, as for `openTerminal`.
   */
  openPath?: (argv: string[]) => void;
  /** HOW-49: how often a watched live step's worktree is probed; small in tests */
  liveGitIntervalMs?: number;
  /**
   * HOW-86: which harnesses are logged in, so the graph API resolves a reviewer step the way a
   * run will (default readyHarnesses(), cached for a minute; nothing under HOWDAH_STUB)
   */
  readyHarnesses?: () => readonly HarnessName[];
  /** HOW-114: where features live (default `$HOWDAH_HOME/features`, beside runs/) */
  featuresDir?: string;
  /**
   * HOW-77: the environment the Harnesses section's status probe runs in (default process.env).
   * Tests point PATH at fake harness binaries, so no test asks this machine's real CLIs.
   */
  probeEnv?: Record<string, string | undefined>;
  /** HOW-77: each status probe's deadline (default 5s); small in tests */
  probeTimeoutMs?: number;
}

/** A prompt id as the library names files (`prompts/<id>.md`) — no separators, no traversal. */
const PROMPT_ID = /^[A-Za-z0-9_][A-Za-z0-9_-]*(\.[A-Za-z0-9_][A-Za-z0-9_-]*)*$/;

type EngineTuning = NonNullable<Parameters<typeof resolveAgentConfig>[3]>["tuning"];

const logPath = (runsDir: string, id: string) => join(runsDir, id, "run.jsonl");

function queryLimit(url: URL, fallback: number, max: number): number {
  const n = Number(url.searchParams.get("limit") ?? fallback);
  if (!Number.isFinite(n) || n < 1) return fallback;
  return Math.min(max, Math.floor(n));
}

function queryNum(url: URL, key: string): number | undefined {
  const raw = url.searchParams.get(key);
  if (raw === null || raw === "") return undefined;
  const n = Number(raw);
  return Number.isFinite(n) ? n : undefined;
}

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", "cache-control": "no-store" } });

/**
 * How long a run's derived view is reused while its log has not grown. The run page refetches
 * the view on every streamed event and on a 5s timer, several tabs may be open, and a live step
 * streams many events a second: deriving a 55k-event log took 1.3s of the one thread each time,
 * so the server never left 100% CPU. A size-keyed cache with a short ceiling collapses a burst
 * into one derive; the ceiling bounds how stale a fact that is NOT in the log (a runner dying
 * without writing) can read.
 */
const DETAIL_CACHE_MS = 2000;

/** a builder body that is a copy (HOW-63): an object whose ONLY key is a string `copyOf` */
const isCopyBody = (v: unknown): v is { copyOf: string } =>
  typeof v === "object" && v !== null && !Array.isArray(v) && Object.keys(v).length === 1 && typeof (v as { copyOf?: unknown }).copyOf === "string";

/** loopback only: see the header — this is the LAN half of system-map 0.4 */
const LOOPBACK = "127.0.0.1";
const WRITE_METHODS = new Set(["POST", "PUT", "PATCH", "DELETE"]);

/**
 * The single request guard (system-map 0.4). Returns a response to short-circuit with, or
 * null to let the request through. Order matters only for the error message: Host first
 * (applies to reads too), then Origin, then the write capability token (HOW-81), then the
 * body's media type.
 */
export function guardRequest(req: Request, port: number, token: string): Response | null {
  const ownHosts = [`localhost:${port}`, `${LOOPBACK}:${port}`];
  const host = (req.headers.get("host") ?? "").toLowerCase();
  if (!ownHosts.includes(host))
    return json({ error: `foreign Host ${host || "(none)"} refused — the viewer only answers to ${ownHosts.join(" or ")}` }, 403);

  if (!WRITE_METHODS.has(req.method)) return null;

  const origin = req.headers.get("origin");
  if (origin !== null && !ownHosts.some((h) => origin === `http://${h}`))
    return json({ error: `foreign Origin ${origin} refused — writes are accepted only from the viewer itself` }, 403);

  if (!tokenMatches(req.headers.get(API_TOKEN_HEADER), token))
    return json({ error: `a write must carry the ${API_TOKEN_HEADER} header — the token is in $HOWDAH_HOME/api-token` }, 401);

  const length = Number(req.headers.get("content-length") ?? 0);
  const hasBody = length > 0 || req.headers.has("transfer-encoding");
  if (hasBody) {
    const contentType = req.headers.get("content-type");
    const mediaType = ((contentType ?? "").split(";")[0] ?? "").trim().toLowerCase();
    if (mediaType !== "application/json")
      return json({ error: `content-type ${contentType ?? "(none)"} refused — a write body must be application/json` }, 415);
  }
  return null;
}

/** constant-time, and a wrong LENGTH is a plain mismatch rather than timingSafeEqual's throw */
function tokenMatches(sent: string | null, token: string): boolean {
  if (sent === null || token === "") return false;
  const a = Buffer.from(sent);
  const b = Buffer.from(token);
  return a.length === b.length && timingSafeEqual(a, b);
}

/**
 * A page's shell, carrying the write token for the same-origin page that loads it (HOW-81).
 * HOW-148: it takes the file, so /panel's own shell (`panel.html`) gets the token injected the
 * same way as the viewer's — a second copy of the injection is a second place to forget it.
 */
function shellWithToken(token: string, file: "index.html" | "panel.html" = "index.html"): Response {
  const html = readFileSync(join(assetRoot(), "web", "public", file), "utf8")
    .replace("<head>", `<head>\n  <meta name="howdah-token" content="${token}" />`);
  return new Response(html, { headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-cache" } });
}

/** prompts/, feedback/ and reviser/proposals/ come from the repo; runs come from the server's dir */
const libraryPaths = (opts: ServerOpts): LibraryPaths => {
  const feedbackDir = installedFeedbackDir(opts);
  return { root: opts.repoRoot ?? repoRoot(), runsDir: opts.runsDir, ...(feedbackDir ? { feedbackDir } : {}) };
};

/**
 * HOW-141: an installed binary's root is its unpacked assets, a cache that the next upgrade
 * replaces, so feedback is kept in `$HOWDAH_HOME/feedback` there. A checkout (and a test's
 * `repoRoot`) keeps `<root>/feedback`, where the reviser reads it.
 */
const installedFeedbackDir = (opts: ServerOpts): string | undefined =>
  opts.repoRoot === undefined && isInstalled() ? join(dirname(opts.runsDir), "feedback") : undefined;

function listRunIds(runsDir: string): string[] {
  if (!existsSync(runsDir)) return [];
  return readdirSync(runsDir).filter((d) => existsSync(logPath(runsDir, d)));
}

function withRunnerLiveness<T extends { status: RunSummary["status"] }>(summary: T, events: RunLogEvents, runDir: string): T {
  if (summary.status !== "running") return summary;
  const hasOpenNode = deriveTimeline(events).some((row) => row.status === "running");
  if (!hasOpenNode || runnerAlive(runDir)) return summary;
  // HOW-146: a summary's ending follows the status this probe corrects (web/swarm.ts endingOf)
  const ending = "ending" in summary ? { ending: endingOf({ status: "harness-dead", outcome: null, prState: null }) } : {};
  return { ...summary, status: "harness-dead", ...ending };
}

export function createHowdahServer(opts: ServerOpts) {
  const pollMs = opts.pollMs ?? 500;
  // HOW-86: the harnesses set up here, cached a minute — each probe is a local `auth status`
  let readyCache: { at: number; value: readonly HarnessName[] } | undefined;
  const readyHarnessesNow = (): readonly HarnessName[] => {
    if (opts.readyHarnesses) return opts.readyHarnesses();
    if (process.env.HOWDAH_STUB === "1") return [];
    if (!readyCache || Date.now() - readyCache.at > 60_000) readyCache = { at: Date.now(), value: readyHarnesses() };
    return readyCache.value;
  };
  // HOW-77: the Harnesses section's probe, on demand and cached briefly — each row spawns a CLI,
  // so it never runs per render or per SSE tick; `?recheck=1` (the Re-check button) bypasses it
  let statusCache: { at: number; checkedAt: string; rows: Promise<HarnessStatusRow[]> } | undefined;
  const harnessStatusNow = (recheck: boolean) => {
    if (recheck || !statusCache || Date.now() - statusCache.at > 30_000) {
      const rows = harnessStatuses({ env: opts.probeEnv ?? process.env, ...(opts.probeTimeoutMs !== undefined ? { timeoutMs: opts.probeTimeoutMs } : {}) });
      statusCache = { at: Date.now(), checkedAt: new Date().toISOString(), rows };
      rows.catch(() => (statusCache = undefined));
    }
    return statusCache;
  };
  const root = opts.repoRoot ?? repoRoot();
  const home = dirname(opts.runsDir);
  ensureHowdahHome(home);
  const apiToken = ensureApiToken(home);
  /**
   * HOW-149: read ONCE, at start. A stylesheet that lost one of the five must not take the
   * viewer down for a menu-bar colour, so start never throws: the route answers 500 with the
   * sentence instead (web/tokens.test.ts holds the real file to all five).
   */
  const swarmColours = ((): { tokens: ReturnType<typeof swarmTokens> } | { error: string } => {
    try {
      return { tokens: swarmTokens(readFileSync(opts.tokensCss ?? join(assetRoot(), "web", "public", "tokens.css"), "utf8")) };
    } catch (e) {
      return { error: e instanceof Error ? e.message : String(e) };
    }
  })();
  const promptStore = new PromptStore(join(root, "prompts"));
  /**
   * Built-ins plus the operator's own from `$HOWDAH_HOME`, re-read per request: local graphs
   * are created and edited while the viewer is open, so a cached registry would show a stale
   * shape and refuse a graph that exists. `opts.graphs` (tests) wins and stays static.
   */
  const registry = async (): Promise<Registry> =>
    opts.graphs
      ? { graphs: opts.graphs, source: Object.fromEntries(Object.keys(opts.graphs).map((n) => [n, "builtin" as const])), problems: [] }
      : loadRegistry(home, root);
  const launchResume =
    opts.resumeRun ??
    ((id: string) => {
      // HOW-91: the runner's stderr lands in the run dir (cli/main.ts spawnResume does the
      // same; web does not import the CLI), so a crash says why somewhere a human can read
      let fd: number | "ignore" = "ignore";
      try { if (existsSync(join(opts.runsDir, id))) fd = openSync(join(opts.runsDir, id, "resume.stderr.log"), "a"); } catch { /* still spawn */ }
      try {
        Bun.spawn(selfCommand(["resume", id]), {
          stdout: "ignore", stderr: fd, env: { ...process.env },
        }).unref();
      } finally {
        if (typeof fd === "number") closeSync(fd);
      }
    });
  /**
   * HOW-49: the live worktree probe. Only a run with a step in flight AND a proven runner is a
   * target — a dead run's worktree is not "live", and the rail's reconciler reading already
   * covers it. Subscribers are the run's SSE streams, so nobody watching means no git spawns.
   */
  const liveTargets = new Map<string, { size: number; target: LiveTarget | null }>();
  /** the derived run view by run id, reused while the log is the same size and the entry is young (DETAIL_CACHE_MS) */
  const detailCache = new Map<string, { size: number; at: number; body: string }>();
  /** a cache hit is a copy of the serialised view, never a re-stringify of 14 MB */
  const detailResponse = (body: string) => new Response(body, { headers: { "content-type": "application/json", "cache-control": "no-store" } });
  const liveGit = new LiveGitHub({
    intervalMs: opts.liveGitIntervalMs,
    target: (rid) => {
      const p = logPath(opts.runsDir, rid);
      if (!existsSync(p) || !runnerAlive(join(opts.runsDir, rid))) return null;
      // the log is re-read only when it grew: a 15s probe on a 13 MB log is otherwise a full
      // parse each time, for a target that cannot have changed without a new event
      const size = statSync(p).size;
      const cached = liveTargets.get(rid);
      if (cached && cached.size === size) return cached.target;
      const events = readLog(p);
      const started = events.find((e) => e.type === "run-started");
      const target = liveTargetOf(events, effectiveCwd(p, started?.type === "run-started" ? started.cwd : undefined));
      liveTargets.set(rid, { size, target });
      return target;
    },
  });
  /** HOW-66/HOW-115: the ONE spawn of `cli/main.ts run …` the viewer makes (the test seam is opts.spawnRun) */
  const spawnCli = (args: string[]) => {
    if (opts.spawnRun) opts.spawnRun(args);
    else Bun.spawn(selfCommand(args), {
      stdout: "ignore", stderr: "ignore", env: { ...process.env },
    }).unref();
  };
  const board = new BoardCache();
  /**
   * HOW-114: the Feature routes. A feature's runs are found by their first line (web/feature.ts);
   * their status comes from the board's incremental fold, so a Feature page costs no extra
   * parse of a run log the Runs list has already folded.
   */
  const featureCtx: FeatureCtx = {
    featuresDir: opts.featuresDir ?? featuresDirOf(home),
    runsDir: opts.runsDir,
    workspaceNames: () => { const c = loadConfig(home); return [...Object.keys(c.repos), ...Object.keys(c.folders)]; },
    runInfo: (rid) => {
      const p = logPath(opts.runsDir, rid);
      if (!existsSync(p)) return null;
      const events = board.fold(p).events;
      const summary = withRunnerLiveness(deriveSummary(rid, events), events, join(opts.runsDir, rid));
      return { status: summary.status, graph: summary.graph, name: summary.name, goal: summary.goal };
    },
    // HOW-115: the plan's launch (claimAndLaunchPlan) goes through the same spawn as every run
    repoNames: () => Object.keys(loadConfig(home).repos),
    spawnRun: (argv) => spawnCli(argv),
    // HOW-116 (R16): which workspace a child worked in, so its map proof is grouped per repo
    workspacePaths: () => { const c = loadConfig(home); return Object.fromEntries([...Object.entries(c.repos), ...Object.entries(c.folders)].map(([n, w]) => [n, w.path])); },
    // HOW-131 (D7): a co-pilot generation pinned to another version of its prompt is stale
    promptVersion: (pid) => { try { return promptStore.load(pid).version; } catch { return null; } },
    // HOW-126: a co-pilot answer from the Feature page — what the reply route does after resolveReply
    answered: (rid, ask) => {
      new AttentionCenter(opts.attentionDir, []).resolve(`${rid}:${ask.node}:${ask.visit}`);
      wake(rid);
    },
  };
  /**
   * HOW-122: a run's feature NAME, filled in from the feature's own log. The run's feature itself
   * comes from run-started (derive.ts, `featureRunTag`); nothing is stored on the run.
   */
  const withFeatureName = <T extends Pick<RunSummary, "feature">>(summary: T): T =>
    summary.feature ? { ...summary, feature: { ...summary.feature, name: featureName(featureCtx.featuresDir, summary.feature.id) } } : summary;
  /** one incremental fold per run log: shell, transcript and log pages all read it */
  const runViews = new RunViewCache();
  /**
   * The shell document, reused while the non-streaming events and the runner's liveness are
   * unchanged. A text chunk does not rebuild it — the page applies those itself — but the seq
   * and the last timestamps are patched on the way out so a new tab does not replay them.
   */
  const shellCache = new Map<string, { shellCount: number; shellSeq: number; alive: boolean; lastSeq: number; lastAt: string | null; body: string; detail: Record<string, unknown> }>();
  const launchTerminal =
    opts.openTerminal ??
    ((argv: string[]) => Bun.spawn(argv, { stdout: "ignore", stderr: "ignore" }).unref());
  // HOW-142: what the open actions are decided over (web/open.ts)
  const openEnv = {
    platform: opts.platform ?? process.platform,
    env: opts.env ?? process.env,
    which: opts.which ?? ((bin: string) => Bun.which(bin)),
  };
  const launchPath =
    opts.openPath ??
    ((argv: string[]) => Bun.spawn(argv, { stdout: "ignore", stderr: "ignore" }).unref());
  /**
   * HOW-66: the ONE way the viewer starts a run — New run and a draft's Ask for changes both
   * come through here, so the argv is launchArgs' in both and the spawn is the same.
   */
  const startRun = (request: LaunchRequest, runId: string) => spawnCli(launchArgs(request, runId));
  /** explicit operator resume: start a runner unless one is live */
  const spawnResume = (id: string) => {
    if (!runnerAlive(join(opts.runsDir, id))) launchResume(id);
  };
  /**
   * after an answer (reply or decision): make a runner pick it up. Not a blind PID check — a
   * runner exiting within the grace window without consuming the answer is resumed
   * (engine/control.ts wakeRunner). Runs in the background so the response is not held.
   */
  const wake = (id: string) => void wakeRunner(join(opts.runsDir, id), () => launchResume(id)).catch(() => {});
  const decisionResponse = (id: string, result: DecisionResult, status = 200) => {
    if (!result.ok) return json({ error: result.message, code: result.code }, 409);
    // background: wake the runner, then clear the answered asks' attention records
    void afterDecision(join(opts.runsDir, id), result, { attentionDir: opts.attentionDir, spawn: () => launchResume(id) }).catch(() => {});
    return json({ ok: true, proposal_id: result.proposal_id, idempotent: result.idempotent, comment_id: result.comment_id }, status);
  };
  /** a JSON object body, or null (the caller answers 400) */
  const objectBody = async (req: Request): Promise<Record<string, unknown> | null> => {
    const body: unknown = await req.json().catch(() => undefined);
    return typeof body === "object" && body !== null && !Array.isArray(body) ? (body as Record<string, unknown>) : null;
  };
  /**
   * HOW-65: a run's draft against today's registry and the operator's own graphs. With a test
   * registry (`opts.graphs`) the locals are loaded on their own, since that registry has none.
   */
  const runDraft = async (rid: string) => {
    const reg = await registry();
    return readRunDraft({ runsDir: opts.runsDir, runId: rid, home, root, graphs: reg.graphs, locals: await localGraphs(reg) });
  };
  /** the operator's own graphs — who saved which draft (`savedAs`), for the card and HOW-67's tier alike */
  const localGraphs = async (reg?: Registry) => {
    if (opts.graphs) return (await loadLocalGraphs(home, root)).graphs;
    const r = reg ?? (await registry());
    return Object.fromEntries(Object.entries(r.graphs).filter(([n]) => r.source[n] === "local"));
  };
  const server = Bun.serve({
    port: opts.port ?? 4711,
    hostname: LOOPBACK,
    idleTimeout: 0,
    async fetch(req, server) {
      // server.port is typed optional only for unix sockets; we always listen on TCP
      const refused = guardRequest(req, server.port ?? opts.port ?? 4711, apiToken);
      if (refused) return refused;
      const url = new URL(req.url);

      if (url.pathname === "/api/app") {
        return json({
          home,
          runsDir: opts.runsDir,
          attentionDir: opts.attentionDir,
          repoRoot: root,
          configPath: join(home, "config.json"),
          // HOW-141: an installed binary has no checkout; its root is the unpacked assets
          source: root !== repoRoot() ? "custom repo root" : isInstalled() ? "installed binary" : "repo checkout",
          ...buildInfo(),
          supervisorHeartbeat: existsSync(join(home, "heartbeat.json")) ? join(home, "heartbeat.json") : null,
        });
      }

      /**
       * HOW-68 D18: an open viewer says it is here and whether its browser may notify
       * (engine/viewer-presence.ts). Liveness beside heartbeat.json, not run state — the
       * engine's OS notifier reads it and leaves the banner to the browser while it is fresh.
       * `notify` must be the literal `true`: anything else is "this viewer cannot announce".
       */
      if (url.pathname === "/api/viewer/presence" && req.method === "POST") {
        const body = (await req.json().catch(() => ({}))) as { notify?: unknown } | null;
        const p = writePresence(home, { notify: body?.notify === true, base: `http://localhost:${server.port ?? opts.port ?? 4711}` });
        return json({ ok: true, ...p });
      }

      if (url.pathname === "/api/graphs" && req.method === "GET") {
        const reg = await registry();
        // a local graph that does not load is REPORTED beside the catalog, never just absent
        return json({ graphs: catalogOf(reg), problems: reg.problems });
      }
      if (url.pathname === "/api/graphs" && req.method === "POST") {
        const body = (await req.json().catch(() => ({}))) as { name?: unknown; kind?: unknown };
        const name = typeof body.name === "string" ? body.name : "";
        const kind = typeof body.kind === "string" ? body.kind : "custom";
        if (!LOCAL_NAME.test(name)) return json({ error: `graph name must be kebab-case: "${name}"` }, 400);
        if (!["doc", "research", "code", "custom"].includes(kind)) return json({ error: `unknown kind "${kind}"` }, 400);
        try {
          const path = await newGraph(name, kind as GraphKind, home, root);
          return json({ ok: true, name, path }, 201);
        } catch (err) {
          return json({ error: err instanceof Error ? err.message : String(err) }, 422);
        }
      }

      /**
       * HOW-22: save a graph the builder made. Separate from the source route because that
       * one 404s on a graph that does not exist yet, and this is also how one is CREATED.
       *
       * The spec arrives from the network and is written into a module, so nothing is
       * trusted: parseGraphSpec() rebuilds it field by field and drops everything it did not
       * put there, and the built-in collision is refused BEFORE any write — the registry
       * only reports that shadowing after the fact, which is too late to be useful while you
       * are still naming the thing. The body also declares `intent`, because a create and an
       * update are different writes and only the caller knows which one it meant.
       */
      const bm = url.pathname.match(/^\/api\/graphs\/([^/]+)\/builder$/);
      if (bm) {
        const name = bm[1]!;
        if (req.method !== "PUT") return json({ error: "method not allowed" }, 405);
        if (!LOCAL_NAME.test(name)) return json({ error: `graph name must be kebab-case: "${name}"` }, 400);
        if (name in GRAPHS) return json({ error: builtinTaken(name) }, 409);
        const body = await objectBody(req);
        if (!body) return json({ error: "expected a JSON object" }, 400);
        const parsed = parseGraphSpec(body.spec);
        if (!parsed.ok) return json({ error: parsed.error }, 400);
        if (parsed.spec.name !== name) return json({ error: `the spec is named "${parsed.spec.name}" but the path says "${name}"` }, 400);
        const prompts: Record<string, DraftBody> = {};
        const rawPrompts = body.prompts;
        if (rawPrompts !== undefined) {
          if (typeof rawPrompts !== "object" || rawPrompts === null || Array.isArray(rawPrompts))
            return json({ error: "prompts must be an object of id → body" }, 400);
          for (const [id, value] of Object.entries(rawPrompts as Record<string, unknown>)) {
            // HOW-63: text, or `{ "copyOf": "<prompt id>" }` — saveBuilderGraph writes a copy out,
            // and refuses (422) one naming a prompt Howdah does not have
            if (typeof value === "string") prompts[id] = value;
            else if (isCopyBody(value)) prompts[id] = { copyOf: value.copyOf };
            else return json({ error: `the body of "${id}" must be text or { "copyOf": "<prompt id>" }` }, 400);
          }
        }
        // the intent is REQUIRED, not inferred from a stat: a brand-new draft that happened to
        // reuse a name used to REPLACE that graph's module and its prompts (HOW-22 review), and
        // the only thing that can tell the two apart is the caller saying which it meant
        const intent = body.intent;
        if (intent !== "create" && intent !== "update")
          return json({ error: `say whether this is a new graph ("create") or an edit ("update")` }, 400);
        // HOW-65 decision 2: provenance is the SERVER's — a client-sent `drafted` is dropped here
        const fromRun = body.fromRun;
        if (fromRun !== undefined && (typeof fromRun !== "string" || !fromRun || fromRun.includes("/")))
          return json({ error: "fromRun must be a run id" }, 400);
        const provenance = builderProvenance({
          name,
          fromRun: typeof fromRun === "string" ? await runDraft(fromRun) : null,
          // HOW-135: the graph being updated may be a `.ts` module or a graph directory
          existing: intent !== "update" ? null
            : existsSync(localGraphPath(home, name)) ? await loadLocalGraph(home, name, root).then(specOf).catch(() => null)
            : isLocalDotGraph(home, name) ? (() => { try { return specOf(loadDotGraph(home, name, root).graph); } catch { return null; } })()
            : null,
        });
        if (!provenance.ok) return json({ error: provenance.error }, provenance.status);
        const { drafted: _client, ...clientSpec } = parsed.spec;
        const spec = provenance.drafted ? { ...clientSpec, drafted: provenance.drafted } : clientSpec;
        const saved = await saveBuilderGraph({ home, repoRoot: root, spec, prompts, intent });
        if (saved.ok) return json({ ok: true, name }, intent === "create" ? 201 : 200);
        return json({ error: saved.error }, saved.code === "exists" ? 409 : saved.code === "missing" ? 404 : 422);
      }

      /**
       * HOW-22: the instructions a builder step owns. Only $HOWDAH_HOME/prompts is read —
       * the id is a file name, so it must look like one and can carry no path.
       * HOW-135: a graph directory's instructions are its own step files, not in that
       * directory, so they are answered first, from what the loader read (`<graph>.<step>`: a
       * graph name has no dot in it). Front matter and trailing whitespace are stripped, as
       * readLocalPrompt strips them.
       */
      const lpm = url.pathname.match(/^\/api\/local-prompts\/([^/]+)$/);
      if (lpm) {
        const id = decodeURIComponent(lpm[1]!);
        if (!SPEC_PROMPT_ID.test(id)) return json({ error: `"${id}" is not a prompt id` }, 400);
        const stepFile = (await registry()).prompts?.[id.split(".")[0]!]?.[id];
        const promptBody = stepFile !== undefined ? splitFrontMatter(stepFile).body.replace(/\s*$/, "") : readLocalPrompt(home, id);
        return promptBody === null ? json({ error: "no such local prompt", id }, 404) : json({ id, body: promptBody });
      }

      const sm = url.pathname.match(/^\/api\/graphs\/([^/]+)\/(source|typecheck)$/);
      if (sm) {
        const name = sm[1]!;
        if (!LOCAL_NAME.test(name)) return json({ error: "not a local graph" }, 400);
        const path = localGraphPath(home, name);
        // HOW-133: a graph written as DOT is read here and edited in its own directory — the
        // source editor's save gate and the tsc pass are both about a TypeScript module
        if (!existsSync(path) && isLocalDotGraph(home, name)) {
          const dotPath = join(localDotDir(home, name), DOT_GRAPH_FILE);
          if (sm[2] === "source" && req.method === "GET") return json({ name, path: dotPath, source: readFileSync(dotPath, "utf8") });
          return json({ error: `a DOT graph is edited in its directory: ${localDotDir(home, name)}` }, 400);
        }
        if (!existsSync(path)) return json({ error: `no local graph "${name}" — built-in graphs are edited in the repo` }, 404);

        if (sm[2] === "source" && req.method === "GET") return json({ name, path, source: readLocalSource(home, name) });
        if (sm[2] === "source" && req.method === "PUT") {
          const body = (await req.json().catch(() => ({}))) as { source?: unknown };
          if (typeof body.source !== "string") return json({ error: "source must be a string" }, 400);
          // the gate: it must load, validate, and name prompt files that exist, or the bytes
          // on disk are restored — a saved graph is always one the launcher will accept
          const saved = await saveLocalSource(home, name, body.source, root);
          return saved.ok ? json({ ok: true }) : json({ error: saved.error }, 422);
        }
        if (sm[2] === "typecheck" && req.method === "POST") {
          // HOW-141: tsc and Howdah's own types are files of a checkout
          if (opts.repoRoot === undefined && isInstalled()) return json({ error: notInstalledReason("Typechecking a .ts graph") }, 409);
          return json(await typecheckLocalGraph(home, name, root));
        }
        return json({ error: "method not allowed" }, 405);
      }

      const gm = url.pathname.match(/^\/api\/graphs\/([^/]+)(\/tuning)?$/);
      if (gm) {
        const name = gm[1]!;
        if (!gm[2] && req.method === "DELETE") {
          // HOW-133: Howdah does not delete an operator's directory of files
          // HOW-135: except the files Howdah itself wrote — a directory in the builder's layout
          if (LOCAL_NAME.test(name) && !existsSync(localGraphPath(home, name)) && isLocalDotGraph(home, name)) {
            if (deleteStandardDotGraph(home, name, root)) return json({ ok: true });
            return json({ error: `"${name}" is a DOT graph — remove its directory yourself: ${localDotDir(home, name)}` }, 400);
          }
          if (!LOCAL_NAME.test(name) || !existsSync(localGraphPath(home, name)))
            return json({ error: "only a local graph can be deleted" }, 400);
          deleteLocalGraph(home, name);
          return json({ ok: true });
        }
        const g = (await registry()).graphs[name];
        if (!g) return json({ error: "unknown graph" }, 404);

        if (gm[2] === "/tuning" && req.method === "PUT") {
          const body = pruneTuning((await req.json()) as any);
          // only real node ids may be tuned — a typo must not silently no-op
          for (const id of Object.keys(body.nodes ?? {}))
            if (!g.def.nodes[id]) return json({ error: `unknown node "${id}"` }, 400);
          // HOW-17: and only a harness the table knows. core/ degrades an unknown name to the
          // configured default rather than throwing, so this is not a crash guard — it is so
          // the operator learns their typo here instead of watching every run quietly ignore it.
          for (const cfg of [body.defaults, ...Object.values(body.nodes ?? {})])
            if (cfg?.harness !== undefined && !isHarness(cfg.harness))
              return json({ error: `unknown harness "${cfg.harness}" — have: ${harnessNames().join(", ")}` }, 400);
          const all = loadTuning();
          if (Object.keys(body).length === 0) delete all[g.def.name];
          else all[g.def.name] = body;
          saveTuning(all);
          return json({ ok: true, tuning: body });
        }

        const tuning = loadTuning()[g.def.name] ?? {};
        const tsDefaults = g.def.defaults ?? {};
        // the engine's own resolution (no run override): what a run would get, readOnly included
        // HOW-17: the configured default harness is part of the resolution, so the effective
        // config the UI shows is still the one a run gets
        const config = loadConfig();
        const configuredDefaultHarness = config.defaultHarness;
        // HOW-86: and so is reviewer independence — no run has spent a harness here
        const reviewers = config.independentReviewers !== false ? { enabled: true, ready: readyHarnessesNow, ...(config.fallbackChain ? { chain: config.fallbackChain } : {}) } : undefined;
        const effectiveOf = (id: string, n: (typeof g.def.nodes)[string]) =>
          n.kind === "agent" ? resolveAgentConfig(g, n, id, { tuning: tuning as EngineTuning, defaultHarness: configuredDefaultHarness, ...(reviewers ? { reviewers } : {}) }) : undefined;
        // HOW-22/HOW-26: read the spec ONCE — specOf() re-parses every call — and index the
        // step TITLES out of it. A built graph carries an editable title beside its frozen id,
        // and without this the builder's own preview read "Implement the changes required"
        // while the tuner and every run's DAG read `ask-an-agent-8`. The title is absent for a
        // hand-written graph, where the id IS the name and GraphDag falls back to it.
        const built = specOf(g);
        const titles = new Map((built?.nodes ?? []).map((n) => [n.id, n.title?.trim() || undefined]));
        return json({
          name: g.def.name,
          description: g.def.description ?? "",
          entry: g.def.entry,
          inputs: g.def.inputs,
          defaults: tsDefaults,
          // HOW-22: the spec the builder can re-open, and whether it can. `specOf` re-parses
          // rather than trusting `def.spec`, so a hand-edited file that no longer holds a
          // readable spec reads as `builder: false` instead of opening half-understood.
          spec: built,
          builder: built !== null && builderCanOpen(await registry(), name),
          // HOW-135: present for a graph written as a graph directory — the builder's panel
          // says which files a save writes
          ...((await registry()).format?.[name] === "dot" ? { format: "dot" as const } : {}),
          // what "inherit" means in the tuner, so it names the operator's default rather than
          // a hard-coded "claude"
          default_harness: defaultHarness(configuredDefaultHarness),
          tuning,
          nodes: Object.entries(g.def.nodes).map(([id, n]) => ({
            id,
            title: titles.get(id),
            kind: n.kind,
            class: "class" in n ? n.class : undefined,
            prompt: n.kind === "agent" ? n.prompt : undefined,
            run: n.kind === "command" ? n.run : undefined,
            baseline: n.kind === "agent"
              ? agentConfigOf(n)
              : undefined,
            node_tuning: tuning.nodes?.[id],
            effective: effectiveOf(id, n),
            // effective values drive the DAG subtitles
            harness: effectiveOf(id, n)?.harness,
            model: effectiveOf(id, n)?.model,
            effort: effectiveOf(id, n)?.effort,
            maxVisits: "maxVisits" in n ? n.maxVisits : undefined,
            outcome: n.kind === "terminal" ? n.outcome : undefined,
            duration: n.kind === "wait" ? n.duration : undefined,
            // HOW-73: a parallel step's branches, join and width, for its subtitle
            ...(n.kind === "parallel" ? { branches: [...n.branches], join: n.join, concurrency: n.concurrency ?? n.branches.length } : {}),
          })),
          // HOW-73: the fork and join edges a parallel step implies are drawn too (kind fork|join)
          edges: g.flowEdges().map((e) => ({ from: e.from, to: e.to, label: e.edge?.condition?.label, weight: e.edge?.weight, ...(e.kind ? { kind: e.kind } : {}) })),
        });
      }
      // ---- prompt library + proposal review (T21) --------------------------------
      // The prompt is the addressable object (R1) and the proposal is the gate nothing
      // passes without you (R2), so these are read models over prompts/, feedback/,
      // reviser/proposals/ and the run logs — plus three writes: feedback, accept, reject.

      if (url.pathname === "/api/prompts") {
        return json(promptSummaries(libraryPaths(opts), Object.values(GRAPHS), promptStore));
      }
      const pm = url.pathname.match(/^\/api\/prompts\/([^/]+)(\/feedback|\/by-version)?$/);
      if (pm) {
        const id = decodeURIComponent(pm[1]!);
        // the id indexes a file path: only ids the store actually lists may be used
        if (!promptStore.list().includes(id)) return json({ error: "unknown prompt" }, 404);
        /**
         * HOW-100: the "since accept" panel — outcomes per version of this prompt, clean runs
         * only, with n and intervals. Its own read-only route because it scans every run log,
         * which listing the proposal queue must not do.
         */
        if (pm[2] === "/by-version") {
          const lp = libraryPaths(opts);
          return json(versionOutcomes(scanRuns(lp.runsDir), id, acceptedVersions(proposalsDir(root), id)));
        }
        if (pm[2] === "/feedback" && req.method === "POST") {
          const body = (await req.json()) as Partial<import("../prompts/library").FeedbackInput>;
          try {
            const run = String(body.run ?? "");
            const rendered_hash = String(body.rendered_hash ?? "");
            // HOW-100: the entry is tied to the version of the text it judged, read from the run
            const version_key = renderVersionKey(opts.runsDir, run, rendered_hash);
            const entry = appendFeedback(installedFeedbackDir(opts) ?? join(root, "feedback"), id, {
              run,
              node: String(body.node ?? ""),
              visit: Number(body.visit),
              note: String(body.note ?? ""),
              verdict: body.verdict as "accept" | "reject",
              rendered_hash,
              ...(version_key ? { version_key } : {}),
            });
            return json({ ok: true, entry }, 201);
          } catch (err) {
            return json({ error: err instanceof Error ? err.message : String(err) }, 400);
          }
        }
        return json(promptDetail(libraryPaths(opts), Object.values(GRAPHS), id, promptStore));
      }

      /**
       * HOW-20's other half: the notification says a run needs you, this says WHICH and WHY.
       * Read-only — a record leaves disk through the reply, approval and effect routes, never
       * by being looked at — and it filters through the same `stillNeedsHuman` the watchdog
       * rings by, so the screen's count and the banner's count cannot drift apart.
       */
      if (url.pathname.startsWith("/api/features")) {
        const r = await handleFeatureRoute(req, url, featureCtx);
        if (r) return r;
      }

      if (url.pathname === "/api/attention" && req.method === "GET")
        return json(inboxItems({ runsDir: opts.runsDir, attentionDir: opts.attentionDir, readRunEvents: board.eventsWithoutChunks }));
      /**
       * HOW-94: the viewer says it SHOWED these attention records. A record whose first ring was
       * left to the viewer and is not acknowledged within VIEWER_ACK_MS is re-rung through the OS
       * by the watchdog, and an unacknowledged one is escalated to Slack. A POST, so
       * guardRequest has already demanded the token, a same-origin Origin and a JSON body — an
       * acknowledgement silences a ring, which is exactly what a supervised agent must not be
       * able to do unasked. An id with no record (answered meanwhile) is skipped, not a 404.
       */
      if (url.pathname === "/api/attention/ack" && req.method === "POST") {
        const body = (await req.json().catch(() => null)) as { ids?: unknown } | null;
        const ids = body?.ids;
        if (!Array.isArray(ids) || ids.length > 100 || !ids.every((x): x is string => typeof x === "string" && x.length > 0 && x.length <= 512))
          return json({ error: "ids must be an array of at most 100 attention record ids" }, 400);
        const center = new AttentionCenter(opts.attentionDir, []);
        return json({ ok: true, acknowledged: ids.filter((id) => center.acknowledge(id)) });
      }
      /**
       * HOW-67: the QUIET tier — finished drafts nobody has saved or discarded. A separate route
       * on purpose: /api/attention is the list the watchdog rings by, and keeping this out of it
       * is what proves a draft waiting to be looked at can never ring, raise the favicon or go
       * amber. Derived per request, so a Save in another tab clears it on the next poll.
       */
      if (url.pathname === "/api/ready" && req.method === "GET")
        return json(readyDrafts({ runsDir: opts.runsDir, locals: await localGraphs() }));

      if (url.pathname === "/api/proposals") return json(listProposals(proposalsDir(root), promptStore, root));
      const prm = url.pathname.match(/^\/api\/proposals\/([^/]+)\/(accept|reject|redraft)$/);
      if (prm && req.method === "POST") {
        // HOW-141: all three rewrite files of a checkout (the prompt, its proposal, the reviser's output)
        if (opts.repoRoot === undefined && isInstalled()) return json({ error: notInstalledReason("The prompt revision loop") }, 409);
        const file = decodeURIComponent(prm[1]!);
        const dir = proposalsDir(root);
        // basename-only, and it must already exist in the proposals dir — no traversal
        if (file.includes("/") || !file.endsWith(".proposal.md") || !existsSync(join(dir, file)))
          return json({ error: "unknown proposal" }, 404);
        const path = join(dir, file);
        try {
          if (prm[2] === "accept") {
            // HOW-99: accepting over the eval gate is an explicit, reasoned act — the same
            // acceptProposal guard the CLI's --override-eval goes through
            const body = (await req.json().catch(() => ({}))) as { override_eval?: unknown } | null;
            const override = body?.override_eval;
            if (override !== undefined && (typeof override !== "string" || !override.trim()))
              return json({ error: "an eval override needs a reason" }, 400);
            try {
              const version = acceptProposal(path, Object.values(GRAPHS), promptStore, override === undefined ? {} : { overrideEval: override });
              return json({ ok: true, version });
            } catch (err) {
              if (err instanceof EvalGateError) return json({ error: err.message, code: "eval-gate" }, 409);
              throw err;
            }
          }
          if (prm[2] === "reject") {
            const body = (await req.json().catch(() => ({}))) as { reason?: string };
            const reason = (body.reason ?? "").trim();
            // the reason IS reviser input (it feeds the next reflection), so it is required
            if (!reason) return json({ error: "a rejection reason is required — the reviser reads it" }, 400);
            rejectProposal(path, reason);
            return json({ ok: true });
          }
          // redraft: the reviser is a real agent call that spends tokens, so it is spawned
          // detached exactly like a run launch and the screen polls for the new proposal
          const view = viewProposal(dir, file, promptStore, root);
          // A partial has no feedback of its own: revise.ts refuses it without --evidence-from
          // <includer>. That refusal would happen in a detached child (exit 1, unseen) while the
          // screen polls forever — so the rule is applied HERE, with revise.ts's own check.
          const body = (await req.json().catch(() => ({}))) as { evidence_from?: unknown };
          const evidenceFrom = body?.evidence_from;
          if (evidenceFrom !== undefined && (typeof evidenceFrom !== "string" || !PROMPT_ID.test(evidenceFrom)))
            return json({ error: "evidence_from must be a prompt id" }, 400);
          if (isPartialId(view.id) && evidenceFrom === undefined)
            return json({
              error: `${view.id} is a partial; re-draft it from an includer: bun reviser/revise.ts ${view.id} --evidence-from <includer> (or POST {"evidence_from": "<includer>"})`,
            }, 409);
          const source = evidenceSource(view.id, evidenceFrom, root); // throws (→ 409) when the includer does not include it
          // revise.ts exits 1 with nothing to revise from — in a detached child that is a screen
          // saying "the reviser is running" forever. Same rule, applied where it can be seen.
          if (loadFeedback(source, root).length === 0)
            return json({ error: `no feedback recorded for ${source}, so there is nothing to re-draft from — reject this proposal instead, or add feedback first` }, 409);
          const argv = [process.execPath, join(sourceRoot("Re-drafting a prompt"), "reviser", "revise.ts"), view.id, ...(evidenceFrom ? ["--evidence-from", evidenceFrom] : [])];
          if (opts.spawnReviser) opts.spawnReviser(argv);
          else if (process.env.HOWDAH_STUB) return json({ ok: true, drafting: view.id, stubbed: true }, 202);
          else Bun.spawn(argv, { stdout: "ignore", stderr: "ignore", env: { ...process.env } }).unref();
          return json({ ok: true, drafting: view.id, ...(evidenceFrom ? { evidence_from: evidenceFrom } : {}) }, 202);
        } catch (err) {
          // stale base and undeclared reads are refusals, not bugs: 409 with the message
          return json({ error: err instanceof Error ? err.message : String(err) }, 409);
        }
      }

      if (url.pathname === "/api/harnesses" && req.method === "GET") {
        const cached = harnessStatusNow(url.searchParams.get("recheck") === "1");
        const reg = await registry();
        return json(
          harnessesView({
            checkedAt: cached.checkedAt,
            statuses: await cached.rows,
            allowance: latestAllowance(opts.runsDir),
            config: loadConfig(home),
            env: (opts.probeEnv ?? process.env).HOWDAH_HARNESS,
            overrides: overridesInForce(loadTuning(home), (g) => g in reg.graphs),
          }),
        );
      }
      if (url.pathname === "/api/harnesses/overrides" && req.method === "DELETE") {
        const body = (await req.json()) as { graph?: unknown; node?: unknown };
        if (typeof body.graph !== "string" || (body.node !== undefined && body.node !== null && typeof body.node !== "string"))
          return json({ error: "send { graph, node? }" }, 400);
        const node = typeof body.node === "string" ? body.node : null;
        if (!clearOverride(home, body.graph, node)) return json({ error: `no harness override on ${body.graph}${node ? ` · ${node}` : ""}` }, 404);
        return json({ ok: true });
      }
      if (url.pathname === "/api/settings") {
        if (req.method === "PUT") {
          const body = (await req.json()) as Record<string, unknown>;
          const c = loadConfig();
          // HOW-77: the harness fields are validated before anything is applied or written
          const harnessRefusal = applyHarnessSettings(body, c);
          if (harnessRefusal) return json({ error: harnessRefusal }, 400);
          for (const k of ["editorCommand", "slackWebhook", "theme", "chime"] as const)
            if (k in body) (c as any)[k] = body[k];
          // The key is write-only and the form PUTs the whole object on every save, so an
          // absent or blank field means "leave it alone" — otherwise saving the chime
          // checkbox would silently clear a key the screen is not allowed to show back.
          // `null` is the explicit clear, which is why there is a Clear button.
          if ("typesafeApiKey" in body) {
            const v = body.typesafeApiKey;
            if (v === null) delete c.typesafeApiKey;
            else if (typeof v === "string" && v.trim()) c.typesafeApiKey = v.trim();
          }
          saveConfig(c);
          return json({ ok: true });
        }
        // A credential is never served back into the bundle — only whether one is in force
        // and where it came from. 127.0.0.1 with the Host/Origin guards makes echoing it
        // low-stakes, not harmless, and the screen has no use for the value.
        const { repos, folders, typesafeApiKey, ...settings } = loadConfig();
        // `notifier` is a fact about this machine, not a setting: whether the OS banner (the
        // one that rings with no viewer open) is clickable, and the line that makes it so
        return json({ ...settings, typesafeApiKeyState: typesafeKeyState({ ...settings, typesafeApiKey, repos, folders }), notifier: notifierStatus(openEnv.which, openEnv.platform) });
      }
      if (url.pathname === "/api/github/repos") {
        try {
          return json(listGithubRepos(loadConfig(), { query: url.searchParams.get("q") ?? undefined }));
        } catch (err) {
          return json({ error: err instanceof Error ? err.message : String(err) }, 502);
        }
      }
      if (url.pathname === "/api/workspaces/github" && req.method === "POST") {
        const body = (await req.json()) as { nameWithOwner?: string };
        if (!body.nameWithOwner) return json({ error: "nameWithOwner required" }, 400);
        try {
          const c = loadConfig();
          const result = registerGithubRepo(c, body.nameWithOwner);
          saveConfig(c);
          return json({ ok: true, kind: "repo", ...result }, 201);
        } catch (err) {
          return json({ error: err instanceof Error ? err.message : String(err) }, 400);
        }
      }
      if (url.pathname === "/api/workspaces") {
        if (req.method === "POST") {
          const body = (await req.json()) as { name?: string; path?: string; tracker?: unknown };
          const name = (body.name ?? "").trim();
          // HOW-143: a new repo workspace has no issue tracker unless the request names one
          if (body.tracker !== undefined && !isTracker(body.tracker)) return json({ error: `tracker must be one of ${TRACKERS.join(", ")}` }, 400);
          const tracker: Tracker = body.tracker ?? "none";
          let p = (body.path ?? "").trim().replace(/^~(?=\/|$)/, process.env.HOME ?? "~");
          if (!/^[\w][\w.-]*$/.test(name)) return json({ error: "name must be alphanumeric/dash/dot" }, 400);
          if (!existsSync(p)) return json({ error: `path does not exist: ${p}` }, 400);
          const c = loadConfig();
          if (c.repos[name] || c.folders[name]) return json({ error: `workspace "${name}" already exists` }, 409);
          // the path decides the kind: a git repo gets worktrees + forge probes, else Plain
          const probe = Bun.spawnSync(["git", "-C", p, "rev-parse", "--is-inside-work-tree"], { stdout: "pipe", stderr: "pipe" });
          if (probe.exitCode === 0 && new TextDecoder().decode(probe.stdout).trim() === "true") {
            const head = Bun.spawnSync(["git", "-C", p, "symbolic-ref", "--short", "refs/remotes/origin/HEAD"], { stdout: "pipe", stderr: "pipe" });
            const fallback = Bun.spawnSync(["git", "-C", p, "symbolic-ref", "--short", "HEAD"], { stdout: "pipe", stderr: "pipe" });
            const raw = head.exitCode === 0
              ? new TextDecoder().decode(head.stdout).trim().replace(/^origin\//, "")
              : new TextDecoder().decode(fallback.stdout).trim();
            const defaultBranch = raw && raw !== "HEAD" ? raw : "main";
            c.repos[name] = { path: p, defaultBranch, tracker };
            saveConfig(c);
            return json({ ok: true, kind: "repo", name, path: p, defaultBranch, tracker }, 201);
          }
          c.folders[name] = { path: p };
          saveConfig(c);
          return json({ ok: true, kind: "plain", name, path: p }, 201);
        }
        if (req.method === "DELETE") {
          const body = (await req.json()) as { name?: string };
          const c = loadConfig();
          if (body.name && (c.repos[body.name] || c.folders[body.name])) {
            delete c.repos[body.name];
            delete c.folders[body.name];
            saveConfig(c);
            return json({ ok: true });
          }
          return json({ error: "unknown workspace" }, 404);
        }
        const c = loadConfig();
        return json({
          repos: Object.entries(c.repos).map(([name, r]) => ({ name, ...r })),
          folders: Object.entries(c.folders).map(([name, f]) => ({ name, ...f })),
        });
      }
      /**
       * HOW-50: ONE stream for the whole board, not a poll per row. It watches each run log's
       * SIZE (a stat, no read) and says which runs changed; the client refetches the board,
       * whose incremental fold then reads only the appended bytes. A runner dying writes
       * nothing, so liveness is not visible here — the client keeps a slow safety refresh.
       */
      if (url.pathname === "/api/board/events") {
        let timer: ReturnType<typeof setInterval>;
        const sizes = new Map<string, number>();
        const scan = (): string[] => {
          const changed: string[] = [];
          const seen = new Set<string>();
          for (const rid of listRunIds(opts.runsDir)) {
            seen.add(rid);
            let size = -1;
            try { size = statSync(logPath(opts.runsDir, rid)).size; } catch { /* removed mid-scan */ }
            if (sizes.get(rid) !== size) { sizes.set(rid, size); changed.push(rid); }
          }
          for (const rid of [...sizes.keys()]) if (!seen.has(rid)) { sizes.delete(rid); changed.push(rid); }
          return changed;
        };
        const stream = new ReadableStream({
          start(controller) {
            controller.enqueue(": connected\n\n");
            scan(); // the baseline: the client already has the board it just fetched
            timer = setInterval(() => {
              try {
                const changed = scan();
                if (changed.length) controller.enqueue(`data: ${JSON.stringify({ changed })}\n\n`);
              } catch { /* the runs dir is mid-change: the next tick sees it */ }
            }, pollMs * 2);
          },
          cancel() { clearInterval(timer); },
        });
        return new Response(stream, { headers: { "content-type": "text/event-stream", "cache-control": "no-cache", connection: "keep-alive" } });
      }

      /**
       * HOW-146: a window's history for the swarm to replay — each run's timestamped changes of
       * { stage, status, ending }, derived from the logs (web/swarm.ts). Read-only. A run
       * outside the window is skipped on a stat and its first line; the rest fold through the
       * board's cache, so only appended bytes are read.
       */
      if (url.pathname === "/api/swarm/replay" && req.method === "GET") {
        const window = parseReplayWindow(url.searchParams, new Date());
        if ("error" in window) return json({ error: window.error }, 400);
        const runs = listRunIds(opts.runsDir).map((rid) => ({ id: rid, path: logPath(opts.runsDir, rid) }));
        return json(replayFold(runs, window, {
          mtimeMs: (path) => { try { return statSync(path).mtimeMs; } catch { return null; } },
          firstTs: (path) => {
            try { const ts = (JSON.parse(firstLine(path) ?? "null") as { ts?: unknown } | null)?.ts; return typeof ts === "string" ? ts : null; } catch { return null; }
          },
          events: board.eventsWithoutChunks,
        }));
      }

      /**
       * HOW-149: the five status colours the native menu-bar swarm draws, each as the light
       * and dark half of its tokens.css pair (web/tokens.ts) — both, because the menu bar
       * picks by its own appearance, not the viewer's theme. A read: no write token, and the
       * Host rule above applies as to every route.
       */
      if (url.pathname === "/api/tokens" && req.method === "GET")
        return "error" in swarmColours ? json({ error: swarmColours.error }, 500) : json(swarmColours);

      if (url.pathname === "/api/runs" && req.method === "POST") {
        // launch: hand off to the CLI, detached — the viewer never owns an engine loop
        const body = (await req.json()) as LaunchBody;
        if (!body.graph) return json({ error: "graph required" }, 400);
        // HOW-18: refuse a bad name HERE — past the spawn, the CLI's refusal is invisible
        const named = normalizeRunName(body.name);
        if (!named.ok) return json({ error: named.error }, 400);
        const runId = newRunId(body.graph);
        // validated against the table, not passed through: --harness reaches a spawn
        const harness = body.overrides?.harness;
        if (harness !== undefined && !isHarness(harness))
          return json({ error: `unknown harness "${harness}" — have: ${harnessNames().join(", ")}` }, 400);
        startRun({ ...body, graph: body.graph, name: named.name }, runId);
        return json({ id: runId }, 202);
      }

      /**
       * HOW-51: waive an acceptance criterion — a human decision, appended under the log lock
       * (engine/acceptance-decision.ts). When it was the last one holding delivery and the run
       * is parked on the gate, the runner is resumed, as a slice decision resumes it: the waiver
       * alone answers that park. 409 with the refusal's own words otherwise.
       */
      const aw = url.pathname.match(/^\/api\/runs\/([^/]+)\/acceptance\/waive$/);
      if (aw && req.method === "POST") {
        const runId = aw[1]!;
        const runDir = join(opts.runsDir, runId);
        const body = (await req.json().catch(() => ({}))) as { criterion?: unknown; reason?: unknown; unprovable?: unknown };
        // HOW-59: `unprovable: true` waives every row this run could never prove, in one decision
        const r = body.unprovable === true
          ? waiveUnprovable(runDir, String(body.reason ?? ""))
          : waiveCriterion(runDir, String(body.criterion ?? ""), String(body.reason ?? ""));
        if (!r.ok) return json({ error: r.message }, 409);
        const parked = replayState(readLog(join(runDir, "run.jsonl"))).parked;
        const resumed = r.remaining === 0 && parked?.code === "acceptance-unmet" && !runnerAlive(runDir);
        if (resumed) launchResume(runId);
        return json({ ok: true, ...("waived" in r ? { waived: r.waived } : { appended: r.appended }), remaining: r.remaining, resumed }, 202);
      }

      /**
       * HOW-52: a run's evidence files (screenshots, console.txt, preview.log). Only paths that
       * core/evidence.ts isEvidencePath accepts — under evidence/, no `..`, an allowed extension —
       * and only once the resolved file is still inside that run's evidence folder, so a crafted
       * path or a symlink cannot read anything else off the disk.
       */
      const ef = url.pathname.match(/^\/api\/runs\/([^/]+)\/file\/(evidence\/.+)$/);
      if (ef && req.method === "GET") {
        const rel = decodeURIComponent(ef[2]!);
        if (!isEvidencePath(rel)) return json({ error: "not an evidence file" }, 400);
        const root = join(opts.runsDir, ef[1]!, "evidence");
        const target = join(opts.runsDir, ef[1]!, rel);
        let real: string;
        try { real = realpathSync(target); } catch { return json({ error: "no such evidence file" }, 404); }
        if (!real.startsWith(realpathSync(root) + sep)) return json({ error: "not an evidence file" }, 400);
        const type = rel.endsWith(".png") ? "image/png" : "text/plain; charset=utf-8";
        return new Response(Bun.file(real), { headers: { "content-type": type, "cache-control": "no-cache" } });
      }

      /**
       * HOW-118 (FC-10): the live QA frame — a dedicated route, never the evidence one (the frame
       * is liveness under qa-live/, outside evidence/). `?once=1` is one JPEG; otherwise MJPEG.
       */
      const qlm = url.pathname.match(/^\/api\/runs\/([^/]+)\/qa-live$/);
      if (qlm && req.method === "GET") return serveQaLive(req, opts.runsDir, decodeURIComponent(qlm[1]!));

      /**
       * HOW-78: the run report — one self-contained HTML page derived from the log
       * (web/report.ts). `?download=1` serves it as an attachment, which is how it is shared.
       * Its own CSP: the page carries one inline script and inline styles and loads nothing.
       */
      const rpm = url.pathname.match(/^\/api\/runs\/([^/]+)\/report$/);
      if (rpm && req.method === "GET") {
        const id = rpm[1]!;
        if (!/^[A-Za-z0-9._-]+$/.test(id) || id.startsWith(".")) return json({ error: "bad run id" }, 400);
        const html = loadRunReport(opts.runsDir, id, (await registry()).graphs);
        if (html === null) return json({ error: `no run ${id}` }, 404);
        const headers: Record<string, string> = {
          "content-type": "text/html; charset=utf-8",
          "cache-control": "no-cache",
          "content-security-policy": "default-src 'none'; img-src data:; style-src 'unsafe-inline'; script-src 'unsafe-inline'",
        };
        if (url.searchParams.get("download") === "1") headers["content-disposition"] = `attachment; filename="${id}-report.html"`;
        return new Response(html, { headers });
      }

      // the rendered prompt for one turn, rebuilt from the pinned template and proven by
      // re-hashing (T21) — the log stores the hash, never the text, so this is the only
      // honest way to show what the agent actually read (R3.1)
      const rm = url.pathname.match(/^\/api\/runs\/([^/]+)\/render\/([0-9a-f]{4,64})$/);
      if (rm) {
        const runDir = join(opts.runsDir, rm[1]!);
        const render = reconstructRender(runDir, rm[2]!);
        return render ? json(render) : json({ error: "no such render, or its pinned prompt is gone" }, 404);
      }

      const evm = url.pathname.match(/^\/api\/runs\/([^/]+)\/event\/(\d+)$/);
      if (evm) {
        if (req.method !== "GET") return json({ error: "method not allowed" }, 405);
        const runId = evm[1]!;
        const seq = Number(evm[2]);
        const logFile = logPath(opts.runsDir, runId);
        if (!existsSync(logFile)) return json({ error: "unknown run" }, 404);
        const event = runViews.event(logFile, seq);
        return event ? json(event) : json({ error: "no such event" }, 404);
      }

      /**
       * HOW-65: a draft-graph run's draft (web/draft.ts) and the card's Save. The state decides
       * the status — 404 for no such draft, 409 while drafting or after a refusal — and every
       * non-ready answer carries the reason the page shows.
       */
      const dm = url.pathname.match(/^\/api\/runs\/([^/]+)\/draft(?:\/(save|redraft|discard))?$/);
      if (dm) {
        const rid = decodeURIComponent(dm[1]!);
        if (rid.includes("/") || rid.startsWith(".")) return json({ state: "unknown", reason: "not a run id" }, 400);
        if (!dm[2]) {
          if (req.method !== "GET") return json({ error: "method not allowed" }, 405);
          const draft = await runDraft(rid);
          return json(draft, DRAFT_STATUS[draft.state]);
        }
        if (req.method !== "POST") return json({ error: "method not allowed" }, 405);
        if (dm[2] === "discard") {
          const r = discardRunDraft({ runsDir: opts.runsDir, runId: rid, draft: await runDraft(rid) });
          return r.ok ? json({ ok: true, appended: r.appended }) : json({ error: r.error }, r.status);
        }
        const body = await objectBody(req);
        if (!body) return json({ error: "expected a JSON object" }, 400);
        if (dm[2] === "redraft") {
          const config = loadConfig(home);
          const r = redraftRunDraft({
            runsDir: opts.runsDir, runId: rid, draft: await runDraft(rid), change: body.change,
            workspaceFor: (cwd) => workspaceNameFor(config, cwd),
          });
          if (!r.ok) return json({ error: r.error }, r.status);
          const childId = newRunId(r.request.graph);
          startRun(r.request, childId);
          return json({ id: childId }, 202);
        }
        const saved = await saveRunDraft({ home, root, draft: await runDraft(rid), name: body.name, builtins: Object.keys(GRAPHS) });
        return saved.ok ? json({ ok: true, name: saved.name }, 201) : json({ error: saved.error }, saved.status);
      }

      const m = url.pathname.match(/^\/api\/runs(?:\/([^/]+)(?:\/(events|reply|open-ide|open-run-folder|harness-login|resume|pause|abort|jump|steer|soft-stop|ask|comments|approval|redesign|effects|shell|transcript|logs))?)?$/);
      if (!m) {
        // static: /public assets by name, everything else → the app shell.
        // no-cache: this is a local app whose bundle changes constantly — the browser must
        // revalidate every load (a cached stale /app.css once served a whole old UI)
        const noCache = { "cache-control": "no-cache" };
        const asset = url.pathname.replace(/^\//, "");
        if (asset === "index.html") return shellWithToken(apiToken);
        // HOW-148: the menu-bar panel's page. Named before the by-name lookup because
        // public/panel/ is a DIRECTORY (its bundle), and panel.html by name must carry the token.
        if (asset === "panel" || asset === "panel/" || asset === "panel.html") return shellWithToken(apiToken, "panel.html");
        const file = Bun.file(join(assetRoot(), "web", "public", asset));
        if (asset && (await file.exists())) return new Response(file, { headers: noCache });
        return shellWithToken(apiToken);
      }
      const [, id, sub] = m;

      if (!id) {
        // HOW-50: the board. Each run's log is folded incrementally (web/board.ts) — a tick
        // re-reads only what was appended — so hundreds of runs stay cheap on every refresh.
        const ids = listRunIds(opts.runsDir);
        board.retain(ids.map((rid) => logPath(opts.runsDir, rid)));
        const runs = ids.map((rid) => {
          const p = logPath(opts.runsDir, rid);
          const fold = board.fold(p);
          const started = fold.events.find((e) => e.type === "run-started");
          return withFeatureName(boardRow(rid, fold, {
            // the run's own repo: a removed worktree's commits still live in its object store
            cwd: started?.type === "run-started" ? started.cwd : undefined,
            commits: (cwd, base, head) => board.commitsBetween(cwd, base, head),
            liveness: (summary, events) => withRunnerLiveness(summary, events, join(opts.runsDir, rid)),
          }));
        });
        return json(sortRuns(runs));
      }
      const path = logPath(opts.runsDir, id);
      if (!existsSync(path)) return json({ error: "unknown run" }, 404);

      if (sub === "open-ide" && req.method === "POST") {
        const editor = loadConfig().editorCommand;
        if (!editor) return json({ error: "no editor configured — set one in Settings" }, 409);
        const events = readLog(path);
        const started = events.find((e) => e.type === "run-started");
        const target = effectiveCwd(path, started?.type === "run-started" ? started.cwd : undefined);
        if (!target) return json({ error: "run has no folder" }, 404);
        if (!existsSync(target)) return json({ error: "folder is gone (worktree cleaned)" }, 410);
        Bun.spawn([editor, target], { stdout: "ignore", stderr: "ignore" }).unref();
        return json({ ok: true, opened: target });
      }

      if (sub === "open-run-folder" && req.method === "POST") {
        const runDir = join(opts.runsDir, id);
        if (!existsSync(runDir)) return json({ error: "run folder is gone" }, 410);
        // HOW-142: a missing opener (a Linux box with no xdg-utils) is an answer naming the
        // path, never a throw out of the route
        const argv = openFolderArgv({ ...openEnv, path: runDir });
        if (!argv)
          return json({ ok: false, path: runDir, error: `${folderOpener(openEnv.platform)} is not installed — the run folder is ${runDir}` }, 501);
        launchPath(argv);
        return json({ ok: true, opened: runDir });
      }

      /**
       * The one thing the operator cannot do from inside Howdah: log the harness in. Agent
       * nodes run `claude -p` / `codex app-server` / `cursor-agent -p`, which have no TTY, so
       * when a run parks on `harness-unauthenticated` there is nowhere to type the login into.
       * This opens a real terminal sitting in the run's own folder with the login command ready.
       *
       * The harness name is matched against the harness TABLE (HOW-17: it used to be a
       * two-entry literal here, which 400d a cursor park) rather than interpolated, so
       * nothing from the request body ever reaches a shell — the command is assembled from
       * the table's own constants. It is returned either way, so a platform we cannot open a
       * terminal on still tells the operator what to run.
       */
      if (sub === "harness-login" && req.method === "POST") {
        const body: unknown = await req.json().catch(() => undefined);
        const asked = typeof body === "object" && body !== null && !Array.isArray(body) ? (body as { harness?: unknown }).harness : undefined;
        const harness = typeof asked === "string" ? asked : "";
        const spec = isHarness(harness) ? harnessSpec(harness) : undefined;
        const command = spec ? `${spec.binary} ${spec.loginVerb}` : undefined;
        if (!command) return json({ error: `unknown harness "${harness}"` }, 400);
        const events = readLog(path);
        const started = events.find((e) => e.type === "run-started");
        const cwd = effectiveCwd(path, started?.type === "run-started" ? started.cwd : undefined);
        const dir = cwd && existsSync(cwd) ? cwd : opts.runsDir;
        // HOW-142: Terminal.app on macOS, $TERMINAL (else x-terminal-emulator) on Linux; the
        // path is the only untrusted part and web/open.ts keeps it out of any shell text
        const argv = terminalArgv({ ...openEnv, dir, command });
        if (!argv)
          return json({ ok: false, command, cwd: dir, error: "no terminal found — set $TERMINAL, or run the command yourself" }, 501);
        // through the seam, never Bun.spawn directly: this is the one route whose side effect
        // lands on the operator's screen, so the test suite has to be able to hold it back
        launchTerminal(argv);
        return json({ ok: true, command, cwd: dir });
      }

      if (sub === "reply" && req.method === "POST") {
        const body: unknown = await req.json().catch(() => undefined);
        if (typeof body !== "object" || body === null || Array.isArray(body))
          return json({ error: "body must be a JSON object {text?, answers?}" }, 400);
        // absent text is the empty reply ("let it through" on a permission ask); anything
        // other than a string is a malformed request, not a 500 from deep in the rules
        const raw = (body as { text?: unknown }).text;
        const text = raw === undefined ? "" : raw;
        if (typeof text !== "string") return json({ error: "text must be a string" }, 400);
        // HOW-25: a question card sends the options it picked. The shape is checked against
        // the questions the park is actually asking, inside decideReply — this only refuses
        // what is not even the right KIND of thing, so the 400s stay named.
        const answers = (body as { answers?: unknown }).answers;
        if (answers !== undefined && !Array.isArray(answers))
          return json({ error: "answers must be an array" }, 400);
        // system-map 0.2: one shared rule set with `howdah reply`; refusals name the next step
        // HOW-125 (R6b): an asking step's answer {kind, typed, drawn}, checked in decideReply
        const answer = (body as { answer?: unknown }).answer;
        const result = resolveReply(join(opts.runsDir, id), { text, answers, ...(answer !== undefined ? { answer } : {}) }, { graphs: (await registry()).graphs });
        // a body that does not fit the questions is the caller's error; everything else a
        // reply can be refused for is a fact about the park, which is a 409 naming the next step
        if (!result.ok) return json({ error: result.message, code: result.code }, result.malformed ? 400 : 409);
        new AttentionCenter(opts.attentionDir, []).resolve(`${id}:${result.node}:${result.visit}`);
        wake(id); // the reply must MOVE the run, not just record the answer
        return json({ ok: true, rendered: result.rendered });
      }

      // ---- approval decisions (system-map 1a) ------------------------------------------
      if (sub === "comments" && req.method === "POST") {
        const body = await objectBody(req);
        if (!body) return json({ error: "body must be a JSON object {entity_id, text, proposal_id?}" }, 400);
        const { entity_id, text, proposal_id } = body;
        if (typeof entity_id !== "string" || entity_id.trim() === "") return json({ error: "entity_id must be a non-empty string" }, 400);
        if (typeof text !== "string" || text.trim() === "") return json({ error: "text must be a non-empty string" }, 400);
        if (proposal_id !== undefined && !Number.isInteger(proposal_id)) return json({ error: "proposal_id must be an integer" }, 400);
        const result = pinComment(join(opts.runsDir, id), entity_id, text, { proposalId: proposal_id as number | undefined });
        if (!result.ok) return json({ error: result.message, code: result.code }, 409);
        return json({ ok: true, proposal_id: result.proposal_id, comment_id: result.comment_id }, 201);
      }

      if (sub === "approval" && req.method === "POST") {
        const body = await objectBody(req);
        if (!body) return json({ error: "body must be a JSON object {approved, proposal_id}" }, 400);
        const { approved, proposal_id } = body;
        if (typeof approved !== "boolean") return json({ error: "approved must be a boolean" }, 400);
        // required: the operator decides on the proposal they SAW, never whatever is current now
        if (!Number.isInteger(proposal_id)) return json({ error: "proposal_id must be an integer" }, 400);
        const runDir = join(opts.runsDir, id);
        const decide = approved ? approve : sendFeedback;
        return decisionResponse(id, decide(runDir, { proposalId: proposal_id as number }));
      }

      if (sub === "redesign" && req.method === "POST") {
        const body = await objectBody(req);
        if (!body) return json({ error: "body must be a JSON object {message}" }, 400);
        const { message } = body;
        if (typeof message !== "string" || message.trim() === "") return json({ error: "message must be a non-empty string" }, 400);
        const runDir = join(opts.runsDir, id);
        const result = redesign(runDir, message, { graphs: (await registry()).graphs });
        if (!result.ok) return json({ error: result.message, code: result.code }, 409);
        clearAsks(opts.attentionDir, runDir, result.asks);
        clearControl(runDir); // like jump: the operator now owns where the run goes
        launchResume(id);
        return json({ ok: true, jumped_to: result.jumped_to }, 202);
      }

      // HOW-3: the operator attests to an ambiguous side effect — the viewer half of
      // `howdah resolve-effect`, through the same locked engine/control.ts rules
      if (sub === "effects" && req.method === "POST") {
        const body = await objectBody(req);
        if (!body) return json({ error: "body must be a JSON object {effect, verdict, node?}" }, 400);
        const { effect, verdict, node } = body;
        if (typeof effect !== "string" || effect.trim() === "") return json({ error: "effect must be a non-empty string" }, 400);
        if (typeof verdict !== "string" || !EFFECT_VERDICTS.includes(verdict as EffectVerdict))
          return json({ error: `verdict must be ${EFFECT_VERDICTS.join(" or ")}` }, 400);
        if (node !== undefined && typeof node !== "string") return json({ error: "node must be a string" }, 400);
        const runDir = join(opts.runsDir, id);
        const result = resolveEffect(runDir, effect, verdict as EffectVerdict, { node });
        if (!result.ok) return json({ error: result.message, code: result.code }, 409);
        clearAsks(opts.attentionDir, runDir, result.asks);
        wake(id); // the resolution must MOVE the run, not just record the attestation
        return json({ ok: true, idempotent: result.idempotent, node: result.node, effect: result.effect, verdict: result.verdict });
      }

      if (sub === "resume" && req.method === "POST") {
        const runDir = join(opts.runsDir, id);
        // HOW-121: a pending abort is the operator's last word — honour it, never clear it and
        // re-run the parked step (this also finishes a run the pre-HOW-121 CLI left half-aborted)
        if (readControl(runDir) === "abort") {
          const r = await abortRun(runDir);
          if (!r.ok) return json({ error: "unknown run" }, 404);
          return json({ ok: true, aborted: true, outcome: r.outcome });
        }
        clearControl(runDir);
        spawnResume(id);
        return json({ ok: true }, 202);
      }

      if (sub === "pause" && req.method === "POST") {
        const runDir = join(opts.runsDir, id);
        writeControl(runDir, "pause");
        markPaused(runDir);
        const interrupted = await interruptRunner(runDir);
        return json({ ok: true, interrupted, note: interrupted ? "paused and interrupted the live runner" : "pause recorded" }, 202);
      }

      if (sub === "abort" && req.method === "POST") {
        // HOW-121: the same abortRun `howdah abort` calls — control file, a PROVEN runner
        // interrupted, run-finished {aborted} appended once under the log lock
        const r = await abortRun(join(opts.runsDir, id));
        if (!r.ok) return json({ error: "unknown run" }, 404);
        return json({ ok: true, interrupted: r.interrupted, outcome: r.outcome });
      }

      if (sub === "jump" && req.method === "POST") {
        const body = (await req.json()) as { node?: string; message?: string };
        if (!body.node) return json({ error: "node required" }, 400);
        // refuse in-process (the same precheck `howdah jump` runs) — the jump itself is spawned
        // detached, so a refusal from it would never reach the operator
        const check = jumpRefusal(join(opts.runsDir, id), body.node, (await registry()).graphs, body.message);
        if (!check.ok) return json({ error: check.message }, 400);
        const args = selfCommand(["jump", id, body.node, ...(body.message ? [body.message] : [])]);
        Bun.spawn(args, { stdout: "ignore", stderr: "ignore", env: { ...process.env } }).unref();
        return json({ ok: true }, 202);
      }

      /**
       * HOW-47: steer a running agent. Not spawned — appending the steer IS the whole write, and
       * the runner's executor delivers it — so the refusal (not running, parked, paused, dead
       * runner, no steer channel on this harness) comes straight back from the one precheck the
       * CLI shares. 409: the request is fine, the run is not in a state that can take it.
       */
      if (sub === "steer" && req.method === "POST") {
        const body = (await req.json().catch(() => ({}))) as { text?: unknown; node?: unknown };
        // HOW-73: `node` names the branch's own turn when several steps run at once
        const sent = steer(join(opts.runsDir, id), typeof body.text === "string" ? body.text : "", typeof body.node === "string" ? body.node : undefined);
        if (!sent.ok) return json({ error: sent.message }, 409);
        return json({ ok: true, seq: sent.seq, node: sent.node, visit: sent.visit }, 202);
      }

      /**
       * HOW-48: "stop at the next tool call" — the soft pause. Like a steer it is only a log
       * append (the runner's executor delivers it), so it is answered in-process with the shared
       * precheck's words. Asking twice for one turn is idempotent.
       */
      if (sub === "soft-stop" && req.method === "POST") {
        const body = (await req.json().catch(() => ({}))) as { node?: unknown };
        const sent = softStop(join(opts.runsDir, id), typeof body.node === "string" ? body.node : undefined);
        if (!sent.ok) return json({ error: sent.message }, 409);
        return json({ ok: true, node: sent.node, visit: sent.visit, already: sent.already }, 202);
      }

      if (sub === "ask" && req.method === "POST") {
        const body = (await req.json().catch(() => ({}))) as { question?: string };
        const question = (body.question ?? "").trim();
        if (!question) return json({ error: "a question is required" }, 400);

        const events = readLog(path);
        const started = events.find((e) => e.type === "run-started");
        const graph = started?.type === "run-started" ? (await registry()).graphs[started.graph] : undefined;
        let declarations = {};
        try { declarations = graph ? graph.declarations() : {}; } catch { /* still answerable */ }
        const digest = runDigest(id, events, declarations);

        // HOWDAH_STUB short-circuits every token-spending path in this codebase
        if (process.env.HOWDAH_STUB) return json({ answer: `[stubbed] ${question}`, stubbed: true, digest_chars: digest.length });

        const prompt = [
          "You are answering a question about ONE run of an agent harness.",
          "Answer only from the RUN DIGEST below. If the digest does not say, say so plainly.",
          "Refer to steps as node@visit so the reader can find them. Be brief: a short paragraph.",
          "",
          "RUN DIGEST:",
          digest,
          "",
          `QUESTION: ${question}`,
        ].join("\n");

        const res = Bun.spawnSync(
          // no tools, plan mode, and a temp cwd: this must not be able to touch the worktree
          ["claude", "-p", "--output-format", "json", "--permission-mode", "plan"],
          { stdin: new TextEncoder().encode(prompt), stdout: "pipe", stderr: "pipe", cwd: tmpdir(), env: { ...process.env }, timeout: 120_000 },
        );
        if (res.exitCode !== 0)
          return json({ error: `claude -p failed: ${new TextDecoder().decode(res.stderr).trim().slice(0, 300)}` }, 502);
        try {
          const parsed = JSON.parse(new TextDecoder().decode(res.stdout)) as { result?: unknown; is_error?: boolean; total_cost_usd?: number };
          if (parsed.is_error) return json({ error: String(parsed.result).slice(0, 300) }, 502);
          return json({ answer: String(parsed.result ?? ""), cost_usd: parsed.total_cost_usd, digest_chars: digest.length });
        } catch {
          return json({ error: "claude -p returned unparseable output" }, 502);
        }
      }

      if (sub === "events") {
        // HOW-95: resume from the later of the URL's `since` and the browser's Last-Event-ID.
        // The URL is fixed when the page subscribes, so on an automatic reconnect (server
        // restart, laptop wake) only the header knows how far this client got — trusting the
        // URL alone replayed every chunk since page open and the transcript doubled.
        const fromQuery = Number(url.searchParams.get("since") ?? 0);
        const fromHeader = Number(req.headers.get("last-event-id") ?? NaN);
        let since = Math.max(Number.isFinite(fromQuery) ? fromQuery : 0, Number.isFinite(fromHeader) ? fromHeader : 0);
        let timer: ReturnType<typeof setInterval>;
        let unwatch: () => void = () => {};
        // only the bytes appended since the last tick are read (log/write.ts LogTail): a full
        // re-read every tick per tab is what froze the viewer on a 13 MB log
        const tail = new LogTail(path);
        const stream = new ReadableStream({
          start(controller) {
            controller.enqueue(": connected\n\n"); // flush headers so clients resolve immediately
            // HOW-49: a NAMED event, so the client's log-event handler never mistakes it for
            // a run event — and it is never written anywhere, only sent to who is watching
            unwatch = liveGit.subscribe(id, (g) => controller.enqueue(`event: git-live\ndata: ${JSON.stringify(g)}\n\n`));
            const push = () => {
              try {
                for (const e of tail.next().filter((e) => e.seq > since)) {
                  // HOW-95: `id:` is what the browser echoes back as Last-Event-ID on reconnect.
                  // git-live frames carry none, so they never move the resume point.
                  controller.enqueue(`id: ${e.seq}\ndata: ${JSON.stringify(e)}\n\n`);
                  since = e.seq;
                }
              } catch {
                /* torn write mid-read: next tick sees it whole */
              }
            };
            push();
            timer = setInterval(push, pollMs);
          },
          cancel() {
            clearInterval(timer);
            unwatch();
          },
        });
        return new Response(stream, {
          headers: { "content-type": "text/event-stream", "cache-control": "no-cache", connection: "keep-alive" },
        });
      }

      if (sub === "shell" || sub === "transcript" || sub === "logs") {
        if (req.method !== "GET") return json({ error: "method not allowed" }, 405);
        if (sub === "transcript") {
          const node = url.searchParams.get("node");
          return json(runViews.transcript(path, {
            limit: queryLimit(url, 40, 200),
            before: queryNum(url, "before"),
            node: node ?? undefined,
            visit: queryNum(url, "visit"),
          }));
        }
        if (sub === "logs") {
          return json(runViews.logs(path, { limit: queryLimit(url, 200, 1000), before: queryNum(url, "before") }));
        }
        const view = runViews.fold(path);
        const runDir = join(opts.runsDir, id);
        const alive = runnerAlive(runDir);
        const shellSeq = view.shellEvents.at(-1)?.seq ?? 0;
        const hit = shellCache.get(id);
        const sameShell = hit !== undefined && hit.shellCount === view.shellCount && hit.shellSeq === shellSeq && hit.alive === alive;
        if (hit && sameShell && hit.lastSeq === view.lastSeq && hit.lastAt === view.lastAt) return detailResponse(hit.body);
        const base = hit && sameShell ? hit.detail : await (async () => {
          const started = view.shellEvents.find((e) => e.type === "run-started");
          const reg = await registry();
          const graph = started?.type === "run-started" ? reg.graphs[started.graph] : undefined;
          let declarations = {};
          try { declarations = graph ? graph.declarations() : {}; } catch { /* the rest of the view still renders */ }
          const derived = deriveDetail(id, view.shellEvents, declarations, {
            turns: view.turns, omitTurns: true, skipLogRows: true, snapshot: baseIndex(runDir, view.shellEvents), runnerAlive: alive,
            graphs: reg.graphs, // HOW-69: the reply route's registry, so the card and the route agree
          });
          derived.log_rows = view.notices;
          derived.summary = withFeatureName(withRunnerLiveness(derived.summary, view.shellEvents, runDir));
          const target = effectiveCwd(path, derived.identity.cwd ?? undefined);
          const wt = readWorktreeRecord(runDir);
          derived.persistence = { home, run_dir: runDir, log_path: path, worktree_path: wt?.path ?? null, runner_alive: alive };
          return {
            ...derived,
            cwd_exists: target ? existsSync(target) : false,
            editor_configured: Boolean(loadConfig().editorCommand),
            soft_stop_escalate_ms: loadConfig().softStopEscalateMs ?? SOFT_STOP_ESCALATE_MS,
          };
        })();
        const summary = base.summary as { last_event_at?: string | null };
        const agentAt = base.last_agent_event_at;
        const patched = {
          ...base,
          events_seq: view.lastSeq,
          last_agent_event_at: view.lastAgentAt ?? (typeof agentAt === "string" ? agentAt : null),
          summary: { ...summary, last_event_at: view.lastAt ?? summary.last_event_at ?? null },
        };
        const body = JSON.stringify(patched);
        shellCache.set(id, { shellCount: view.shellCount, shellSeq, alive, lastSeq: view.lastSeq, lastAt: view.lastAt, body, detail: base });
        return detailResponse(body);
      }

      let logSize = -1;
      try { logSize = statSync(path).size; } catch { /* not there yet: derive from nothing, cache nothing */ }
      const cached = detailCache.get(id);
      if (cached && cached.size === logSize && Date.now() - cached.at < DETAIL_CACHE_MS) return detailResponse(cached.body);
      const events = readLog(path);
      // scopes and declared writers come from the graph, not the log: that is what lets the
      // Context tab list a key no step has reached yet instead of hiding it (CUR5)
      const started = events.find((e) => e.type === "run-started");
      const reg = await registry();
      const graph = started?.type === "run-started" ? reg.graphs[started.graph] : undefined;
      let declarations = {};
      try {
        declarations = graph ? graph.declarations() : {};
      } catch {
        /* a graph with conflicting scopes throws; the rest of the run view still renders */
      }
      const runDir = join(opts.runsDir, id);
      // probed ONCE: the rail's "runner alive" and the turn states (HOW-46) must read the same answer
      const alive = runnerAlive(runDir);
      const detail = deriveDetail(id, events, declarations, { snapshot: baseIndex(runDir, events), runnerAlive: alive, graphs: reg.graphs });
      detail.summary = withFeatureName(withRunnerLiveness(detail.summary, events, runDir));
      const target = effectiveCwd(path, detail.identity.cwd ?? undefined);
      const wt = readWorktreeRecord(runDir);
      detail.persistence = {
        home,
        run_dir: runDir,
        log_path: path,
        worktree_path: wt?.path ?? null,
        runner_alive: alive,
      };
      const body = {
        ...detail,
        cwd_exists: target ? existsSync(target) : false,
        editor_configured: Boolean(loadConfig().editorCommand),
        // HOW-48: when the header offers to escalate a soft stop that has not taken effect
        soft_stop_escalate_ms: loadConfig().softStopEscalateMs ?? SOFT_STOP_ESCALATE_MS,
      };
      const serialised = JSON.stringify(body);
      if (logSize >= 0) detailCache.set(id, { size: logSize, at: Date.now(), body: serialised });
      return detailResponse(serialised);
    },
  });
  // HOW-147: say where this server is, now that it is listening (the BOUND port, not the asked one)
  writeServerRecord(home, LOOPBACK, server.port ?? opts.port ?? 4711);
  return server;
}

/**
 * system-map 1d: the base snapshot of the current proposal round, indexed for tier glyphs.
 *
 * Everything here comes from the run log, so it is treated as untrusted before it touches the
 * disk: the manifest hash must be a sha256 hex, and the object store (the store the round's
 * `map-extracted` event names — taken from the events already read, so a GET never re-reads
 * run.jsonl) must be the default store or inside $HOWDAH_HOME.
 *
 * Cost on the live-polling path: loadSnapshot keeps an LRU of assembled maps (manifests are
 * immutable, content-addressed), the index is memoised per assembled map, and a snapshot that
 * cannot be read is remembered as unreadable for UNREADABLE_TTL_MS (bounded), so a broken one is
 * not retried per SSE tick yet a transient failure recovers without a viewer restart.
 * Unreadable → null: the card says tiers are unknown rather than failing the run view.
 */
const MANIFEST_HASH = /^[0-9a-f]{64}$/;
const indexes = new WeakMap<AssembledMap, SnapshotIndex>();
/** key → when the "unreadable" verdict expires (ms since epoch) */
const unreadable = new Map<string, number>();
const UNREADABLE_MAX = 256;
export const UNREADABLE_TTL_MS = 60_000;

function allowedStore(dir: string): boolean {
  const home = resolve(howdahHome());
  return dir === resolve(defaultStoreDir()) || dir.startsWith(home + sep);
}

export function baseIndex(runDir: string, events: RunLogEvents, now: () => number = Date.now): SnapshotIndex | null {
  const manifest = currentProposal(events)?.manifest_hash;
  if (!manifest || !MANIFEST_HASH.test(manifest)) return null;
  const extracted = events.findLast((e) => e.type === "map-extracted" && e.manifest_hash === manifest);
  const recorded = extracted?.type === "map-extracted" && typeof extracted.store === "string" && extracted.store !== "" ? extracted.store : null;
  const storeDir = resolve(recorded ?? defaultStoreDir());
  if (!allowedStore(storeDir)) return null;
  const key = `${resolve(runDir)}\0${storeDir}\0${manifest}`;
  const until = unreadable.get(key);
  if (until !== undefined) {
    if (now() < until) return null;
    unreadable.delete(key); // expired: try again
  }
  try {
    const map = loadSnapshot(runDir, manifest, new MapStore(storeDir));
    let index = indexes.get(map);
    if (!index) indexes.set(map, (index = snapshotIndex(map)));
    return index;
  } catch {
    if (unreadable.size >= UNREADABLE_MAX) unreadable.delete(unreadable.keys().next().value!);
    unreadable.set(key, now() + UNREADABLE_TTL_MS);
    return null;
  }
}

/**
 * Bundle the React app (with Tailwind) to public/app.js + public/app.css — exactly as before
 * HOW-110, one file each and no code splitting — and, BESIDE it, the Excalidraw canvas host as
 * a second, separate bundle under public/canvas/.
 *
 * HOW-110 (FC-2: no other screen pays for the canvas). Code splitting was tried first and
 * measured (docs/designs/feature-canvas-s1.md): with `splitting: true` Bun hoists every module
 * the entry SHARES with the lazy chunk (@floating-ui, used by Base UI and by Excalidraw's Radix;
 * React interop) into a shared chunk the entry imports statically, tree-shaking keeps the UNION
 * of what both sides use, and the chunks need import/export glue — the entry grew 33 KB raw /
 * 9.6 KB gzip for one dev screen. Two builds cannot share anything INTO the entry, so the app
 * gains only the route stub (`web/bundle-split.test.ts` compares module sets against a build
 * without it).
 *
 * The host is `app/feature/excalidraw-host.tsx`, loaded by URL from `feature/canvas-loader.tsx`
 * (HOW-114: the Feature page; S1's `/dev/canvas` route is retired).
 * Its build has `splitting` on for Excalidraw's OWN on-demand chunks (locales, Mermaid) and the
 * `hostReact` plugin: `react`, `react-dom` and the JSX runtimes resolve to a shim that reads
 * the app's copies off `globalThis.__howdahHost`, which the route stub fills. Two Reacts break
 * every hook; a React specifier the app does not publish fails the BUILD rather than the page.
 *
 * Two things are deliberately NOT done through the bundler:
 *
 *   - Excalidraw's stylesheet. A CSS file imported from a lazily loaded module is MERGED into
 *     the ENTRY's css by Bun (measured: app.css grew from ~120 KB to ~266 KB), so every screen
 *     would pay for it. It is copied as a static file and linked only by the screen that
 *     mounts the canvas, outside the three sheets `css-contract.test.ts` scans (like React
 *     Flow's sheet).
 *   - Excalidraw's fonts. Its loader reads `window.EXCALIDRAW_ASSET_PATH` and, when a local
 *     font fails, falls back to a CDN (esm.sh). EVERY font directory is copied — Xiaolai (CJK,
 *     12 MB) included — so no glyph can trigger a request off 127.0.0.1.
 *
 * HOW-148: a THIRD build, `app/panel/main.tsx` → public/panel/panel.{js,css}, is the page the
 * menu-bar panel hosts (/panel, served from public/panel.html). It is a separate build for the
 * reason the host is — it cannot share anything into app.js — and so that it carries none of
 * the shell: no router, no React Flow, and none of the shell's notifier (lib/presence,
 * lib/attention-sound, lib/notify), which `web/bundle-split.test.ts` proves from its module
 * list. Same Tailwind plugin, so its utilities come from the same globals.css.
 *
 * public/canvas/ is cleared first: its chunk names are content-hashed, so without that every
 * rebuild would leave the previous ones behind. `appPlugins` exists for that test's baseline.
 */
export async function buildApp(
  outdir: string = join(import.meta.dir, "public"),
  opts: { appPlugins?: import("bun").BunPlugin[] } = {},
): Promise<void> {
  const tailwind = (await import("bun-plugin-tailwind")).default;
  // leftovers from the splitting build this replaced
  for (const d of ["chunks", "assets", "canvas", "panel"]) rmSync(join(outdir, d), { recursive: true, force: true });
  const result = await Bun.build({
    entrypoints: [join(import.meta.dir, "app", "main.tsx")],
    outdir,
    naming: "app.[ext]",
    plugins: [...(opts.appPlugins ?? []), tailwind],
    minify: false,
  });
  if (!result.success) throw new Error("app bundle failed: " + result.logs.join("\n"));
  const host = await Bun.build({
    entrypoints: [join(import.meta.dir, "app", "feature", "excalidraw-host.tsx")],
    outdir: join(outdir, "canvas"),
    splitting: true,
    naming: { entry: "[name].[ext]", chunk: "chunks/[name]-[hash].[ext]", asset: "assets/[name]-[hash].[ext]" },
    plugins: [hostReact],
    minify: false,
  });
  if (!host.success) throw new Error("canvas host bundle failed: " + host.logs.join("\n"));
  const panel = await Bun.build({
    entrypoints: [join(import.meta.dir, "app", "panel", "main.tsx")],
    outdir: join(outdir, "panel"),
    naming: "panel.[ext]",
    plugins: [tailwind],
    minify: false,
  });
  if (!panel.success) throw new Error("panel bundle failed: " + panel.logs.join("\n"));
  copyExcalidrawAssets(join(outdir, "excalidraw"));
}

/**
 * The specifiers the canvas host takes from the APP (feature/canvas-loader.tsx `publishShared`
 * publishes exactly these). Anything else the host's tree asks for of React fails the build.
 */
export const HOST_SHARED = ["react", "react-dom", "react/jsx-runtime", "react/jsx-dev-runtime"] as const;

/** HOW-110: resolve React in the canvas host to the app's own copy (see buildApp) */
const hostReact: import("bun").BunPlugin = {
  name: "howdah-host-react",
  setup(build) {
    build.onResolve({ filter: /^react(-dom)?(\/client|\/jsx-runtime|\/jsx-dev-runtime)?$/ }, (args) => {
      if (!(HOST_SHARED as readonly string[]).includes(args.path)) {
        throw new Error(`canvas host imports ${args.path}, which the app does not publish (HOST_SHARED)`);
      }
      return { path: args.path, namespace: "howdah-host" };
    });
    build.onLoad({ filter: /.*/, namespace: "howdah-host" }, (args) => {
      // CommonJS, as React itself ships: ESM consumers get `__toESM` interop (default = the
      // module, names by property), CJS consumers (use-sync-external-store) get the module. An
      // ESM shim was tried and broke: once any CJS file `require`s it, Bun wraps it in
      // `__commonJS` and drops its `export`s, so `React.memo` read undefined at run time.
      const contents = [
        `var m = globalThis.__howdahHost && globalThis.__howdahHost[${JSON.stringify(args.path)}];`,
        `if (!m) throw new Error(${JSON.stringify(`the app did not publish ${args.path} for the canvas host`)});`,
        "module.exports = m.default ?? m;",
      ].join("\n");
      return { contents, loader: "js" };
    });
  },
};

/** HOW-110: Excalidraw's stylesheet and every font it can ask for, self-hosted (see buildApp) */
export function copyExcalidrawAssets(dest: string): void {
  const prod = join(dirname(require.resolve("@excalidraw/excalidraw/package.json")), "dist", "prod");
  rmSync(dest, { recursive: true, force: true });
  mkdirSync(dest, { recursive: true });
  cpSync(join(prod, "index.css"), join(dest, "index.css"));
  cpSync(join(prod, "fonts"), join(dest, "fonts"), { recursive: true });
}

if (import.meta.main) {
  await buildApp();
  const base = process.env.HOWDAH_HOME ?? join(homedir(), ".howdah");
  const port = process.env.HOWDAH_PORT ? Number(process.env.HOWDAH_PORT) : undefined;
  const server = createHowdahServer({ runsDir: join(base, "runs"), attentionDir: join(base, "attention"), port });
  console.log(`howdah viewer: http://localhost:${server.port}`);
}
