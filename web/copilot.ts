/**
 * The Feature co-pilot's server half (HOW-126, B1b-2; docs/designs/feature-copilot.md CP-1, CP-5,
 * "How a session works"; eng review D3, D5, D7, R6b).
 *
 * ONE WAY IN. `pressCopilot` is the only thing that starts a co-pilot run or answers one from the
 * Feature page — `POST /api/features/:id/copilot {answer?}` — shaped like `claimAndLaunchPlan`:
 *
 *   - no generation yet, or the current one is STALE (finished, aborted, parked `graph-changed` or
 *     `engine-error`, or pinned to a graph whose hash is not the current built-in's): spawn
 *     `question-feature` on `copilot--<id>--g<n+1>` with NO workspace (CP-2), through the same
 *     `launchArgs` every launch uses. An answer sent to a stale generation travels as the new
 *     generation's `opening_answer` (D7): it reaches the next turn, and nothing rings.
 *   - the current generation is asking (`awaiting-answer`): the answer — a press is a look-again —
 *     is a reply through `resolveReply`, the reply route's own rule set, and the run is woken by
 *     the server's `wake` (FeatureCtx.answered). So the reply route and this one cannot disagree.
 *   - it is starting or running: nothing is done; the page keeps showing the spinner.
 *   - it is parked on anything else: 409 — the panel shows that park's remedy instead (CP-5).
 *
 * A double press or a second tab lands on the same deterministic id: the generation is CLAIMED by
 * creating its run directory (an atomic mkdir) before the spawn, so the second press finds it
 * "starting" and joins. A claim whose run never wrote a line in STARTING_MS is spawned again on the
 * next press, on the same id; and a spawn racing another is refused by the engine's start guard
 * (HOW-115), so a feature has one live co-pilot run.
 *
 * `copilotView` is what the page draws: the generation, its state, the standing question with the
 * elements it is about, any other park in parkSummary's words, and `history` — the SAME
 * `foldCopilotHistory` feature:scene publishes to the turn (D5).
 */
import { existsSync, mkdirSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { parseOperatorAnswer, type OperatorAnswer } from "../core/answer";
import {
  asCopilotTurn, COPILOT_GRAPH, COPILOT_TURN_KEY, COPILOT_TURN_NODE, copilotRunId, foldCopilotHistory, parseCopilotRunId,
  type CopilotHistory,
} from "../core/copilot";
import { featureInput, foldFeature } from "../core/feature";
import { launchArgs, type LaunchRequest } from "../core/launch-args";
import { normalizeRunName } from "../core/run-name";
import { parkSummary } from "../core/park-summary";
import { resolveReply } from "../engine/control";
import { copilotGenerations } from "../engine/executors/feature-scene";
import { expectedGraphHash, graphHash, graphHashVersion } from "../engine/graph-pin";
import { questionFeature } from "../graphs/question-feature";
import { GRAPHS } from "../graphs/index";
import { readLog } from "../log/write";
import type { LoggedEvent } from "../log/events";
import { deriveStatus } from "./derive";
import { readFeatureEvents, STARTING_MS, type FeatureCtx, type RouteResult } from "./feature";

export type CopilotState = "starting" | "running" | "asking" | "parked" | "stopped" | "ended";

export interface CopilotAsk {
  question: string;
  about: string[];
  kind: string;
  complete: boolean;
  /** the copilot.turn visit that asked it, and the park's seq — a newer seq is a newer question */
  visit: number;
  seq: number;
  /** the scene it was asked about */
  scene_hash: string | null;
}

export interface CopilotPark {
  code: string | null;
  label: string;
  title: string;
  hint: string | null;
  /** "Retry this step" (a resume) is the remedy; false when the fix is outside Howdah (log in) */
  retry: boolean;
}

export interface CopilotView {
  run_id: string;
  generation: number;
  state: CopilotState;
  /** a press starts the next generation instead of answering this one (D7) */
  stale: boolean;
  ask: CopilotAsk | null;
  park: CopilotPark | null;
  history: CopilotHistory;
  /** "starting": when the generation was claimed (its run directory made), ms since the epoch */
  claimed_at?: number;
}

/** the parks after which a generation cannot go on, and a press starts the next (D7) */
const DEAD_PARKS = new Set(["graph-changed", "engine-error"]);
/** the parks whose remedy is outside the run — Retry would only park the same way again */
const NO_RETRY = new Set(["harness-unauthenticated", "tools-unsupported", "graph-changed", "engine-error"]);

/** the highest generation of this feature's co-pilot with a run directory, or 0 */
export function latestGeneration(runsDir: string, featureId: string): number {
  if (!existsSync(runsDir)) return 0;
  let n = 0;
  for (const name of readdirSync(runsDir)) {
    const p = parseCopilotRunId(name);
    if (p && p.feature === featureId && p.generation > n) n = p.generation;
  }
  return n;
}

function askOf(events: readonly LoggedEvent[], history: CopilotHistory, generation: number, raised: Extract<LoggedEvent, { type: "attention-raised" }>): CopilotAsk {
  const finished = events.findLast((e) => e.type === "node-finished" && e.node === COPILOT_TURN_NODE && e.visit === raised.visit && e.status === "succeeded");
  const turn = finished?.type === "node-finished" ? asCopilotTurn(finished.writes?.[COPILOT_TURN_KEY]) : null;
  const q = (raised.ask as { question?: unknown } | undefined)?.question;
  const x = history.exchanges.find((e) => e.generation === generation && e.visit === raised.visit);
  return {
    question: turn?.question ?? (typeof q === "string" ? q : raised.reason),
    about: turn?.about ?? [],
    kind: turn?.kind ?? "follow-up",
    complete: turn?.complete === true,
    visit: raised.visit,
    seq: raised.seq,
    scene_hash: x?.scene_hash ?? null,
  };
}

/** The co-pilot as the Feature page draws it; null before the first press. */
export function copilotView(ctx: Pick<FeatureCtx, "runsDir" | "runInfo">, featureId: string): CopilotView | null {
  const n = latestGeneration(ctx.runsDir, featureId);
  if (n === 0) return null;
  const runId = copilotRunId(featureId, n);
  const history = foldCopilotHistory(copilotGenerations(ctx.runsDir, featureId));
  const path = join(ctx.runsDir, runId, "run.jsonl");
  const base = { run_id: runId, generation: n, history, ask: null, park: null };
  const claimed_at = (() => { try { return statSync(join(ctx.runsDir, runId)).mtimeMs; } catch { return Date.now(); } })();
  if (!existsSync(path)) return { ...base, state: "starting", stale: false, claimed_at };
  const events = readLog(path);
  if (!events.some((e) => e.type === "run-started")) return { ...base, state: "starting", stale: false, claimed_at };
  const pinned = expectedGraphHash(events);
  const oldGraph = pinned !== null && pinned !== graphHash(questionFeature, graphHashVersion(events));
  const { status, ask, paused } = deriveStatus(events);
  if (status === "done" || status === "failed-terminal") return { ...base, state: "ended", stale: true };
  if (ask && ask.code === "awaiting-answer") return { ...base, state: "asking", stale: oldGraph, ask: askOf(events, history, n, ask) };
  if (ask) {
    const s = parkSummary({ code: ask.code ?? null, node: ask.node, ask: ask.ask ?? null });
    const code = ask.code ?? null;
    return { ...base, state: "parked", stale: oldGraph || (code !== null && DEAD_PARKS.has(code)), park: { code, ...s, retry: code === null || !NO_RETRY.has(code) } };
  }
  if (paused) return { ...base, state: "parked", stale: oldGraph, park: { code: null, label: "Paused", title: "The co-pilot's run is paused.", hint: "Retry this step to carry on.", retry: true } };
  // a run that should be running but whose runner is gone (the server's liveness probe)
  if (ctx.runInfo(runId)?.status === "harness-dead") return { ...base, state: "stopped", stale: oldGraph };
  return { ...base, state: "running", stale: oldGraph };
}

/** the launch request for a new generation: question-feature, the feature, no workspace (CP-2) */
export function copilotLaunchRequest(featureId: string, featureName: string, opening: OperatorAnswer | null): LaunchRequest {
  const named = normalizeRunName(`Co-pilot · ${featureName || featureId}`);
  return {
    graph: COPILOT_GRAPH,
    inputs: { feature: featureInput(featureId, []), ...(opening ? { opening_answer: JSON.stringify(opening) } : {}) },
    ...(named.ok && named.name ? { name: named.name } : {}),
  };
}

const defaultSpawn = (argv: string[]) =>
  void Bun.spawn(["bun", join(import.meta.dir, "..", "cli", "main.ts"), ...argv], { stdout: "ignore", stderr: "ignore", env: { ...process.env } }).unref();

/**
 * Question my drawing, Send and Skip (D3, D7). `body.answer` absent is a press: a look-again.
 *
 *   200 { ok, copilot, spawned, run_id }   started, joined, or answered
 *   400 { error }                          not an answer (core/answer.ts)
 *   409 { error }                          closed, or the co-pilot is parked on something else
 */
export function pressCopilot(ctx: FeatureCtx, featureId: string, body: { answer?: unknown }, now_ms = Date.now()): RouteResult {
  const state = foldFeature(readFeatureEvents(ctx.featuresDir, featureId));
  if (state.closed) return { status: 409, body: { error: "This feature is closed. Reopen it to question the drawing." } };
  let answer: OperatorAnswer | null = null;
  if (body.answer !== undefined && body.answer !== null) {
    answer = parseOperatorAnswer(body.answer);
    if (!answer) return { status: 400, body: { error: "That is not an answer: kind must be answer, skip, show-me or look-again, and an answer must say something." } };
  }
  const press = answer ?? { kind: "look-again" as const, typed: "", drawn: "" };
  const now = copilotView(ctx, featureId);
  const done = (spawned: boolean): RouteResult => {
    const copilot = copilotView(ctx, featureId);
    return { status: 200, body: { ok: true, copilot, spawned, run_id: copilot?.run_id ?? null } };
  };

  const spawn = (n: number, opening: OperatorAnswer | null) =>
    (ctx.spawnRun ?? defaultSpawn)(launchArgs(copilotLaunchRequest(featureId, state.name, opening), copilotRunId(featureId, n)));
  if (!now || now.stale) {
    const n = (now?.generation ?? 0) + 1;
    // the claim: whoever makes the directory spawns; anyone else joins what it started
    mkdirSync(ctx.runsDir, { recursive: true });
    try { mkdirSync(join(ctx.runsDir, copilotRunId(featureId, n))); } catch { return done(false); }
    // D7: an answer to the old generation's question carries into the new one; a press does not
    spawn(n, now && press.kind !== "look-again" ? press : null);
    return done(true);
  }
  // a claim whose run never started: spawn it again, on the same id (its opening answer, if it
  // had one, is lost with the failed spawn — the operator's answer now opens it instead)
  if (now.state === "starting" && now_ms - (now.claimed_at ?? now_ms) > STARTING_MS) {
    spawn(now.generation, now.generation > 1 && press.kind !== "look-again" ? press : null);
    return done(true);
  }
  if (now.state === "asking") {
    const result = resolveReply(join(ctx.runsDir, now.run_id), { text: press.typed, answer: press }, { graphs: GRAPHS });
    // a reply refused as "nothing awaiting" lost a race with another tab's answer: the run is moving
    if (!result.ok) return done(false);
    ctx.answered?.(now.run_id, { node: result.node, visit: result.visit });
    return done(false);
  }
  if (now.state === "parked" || now.state === "stopped") {
    const why = now.park ? `${now.park.title}${now.park.hint ? ` ${now.park.hint}` : ""}` : "Its runner stopped.";
    return { status: 409, body: { error: `The co-pilot cannot take a question right now: ${why}`, copilot: now } };
  }
  return done(false); // starting or running: join it
}
