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
 * HOW-131 (B2):
 *   - I DREW IT (`{answer, drew: true}`, CP-7). The drawn part of an answer is the SERVER's: it is
 *     `describeSceneChange` over the scene the standing question was asked about and the feature's
 *     latest saved scene. A `drawn` the client sent is dropped on every answer, so the description
 *     a turn reads is derived from two stored scenes and cannot be typed.
 *   - A GHOST'S FATE IS THE FEATURE LOG'S (`decideGhost`, CP-8). The standing ask carries the
 *     turn's sketch and whether `ghost-decided` names that turn; nothing is stored on the run.
 *   - A NEW PROMPT IS A NEW GENERATION (D7). The graph hash covers declarations, not prompt text,
 *     so a generation whose pinned `copilot.turn` is not the current version is stale too: the
 *     next press or answer opens g<n+1> on the prompt as it now reads (an accepted revision
 *     included — revisions reach new runs only).
 *
 * `copilotView` is what the page draws: the generation, its state, the standing question with the
 * elements it is about, any other park in parkSummary's words, and `history` — the SAME
 * `foldCopilotHistory` feature:scene publishes to the turn (D5).
 */
import { selfCommand } from "../install/assets";
import { existsSync, mkdirSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { parseOperatorAnswer, type OperatorAnswer } from "../core/answer";
import {
  asCopilotTurn, COPILOT_GRAPH, COPILOT_TURN_KEY, COPILOT_TURN_NODE, copilotRunId, foldCopilotHistory, parseCopilotRunId,
  type CopilotHistory,
} from "../core/copilot";
import { describeSceneChange } from "../core/copilot-drawn";
import type { Ghost } from "../core/copilot-ghost";
import { featureInput, foldFeature, type GhostDecision, type Scene } from "../core/feature";
import { launchArgs, type LaunchRequest } from "../core/launch-args";
import { normalizeRunName } from "../core/run-name";
import { parkSummary } from "../core/park-summary";
import { resolveReply } from "../engine/control";
import { copilotGenerations, readSceneFile } from "../engine/executors/feature-scene";
import { expectedGraphHash, graphHash, graphHashVersion } from "../engine/graph-pin";
import { questionFeature } from "../graphs/question-feature";
import { GRAPHS } from "../graphs/index";
import { readLog } from "../log/write";
import type { LoggedEvent } from "../log/events";
import { deriveStatus } from "./derive";
import { decide, readFeatureEvents, STARTING_MS, type FeatureCtx, type RouteResult } from "./feature";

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
  /** HOW-131 (CP-8): the sketch this turn drew in answer to Show me, or null */
  ghost: Ghost | null;
  /** what the operator did with it, read from the feature log; null when there is no sketch */
  ghost_state: "open" | GhostDecision | null;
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

function askOf(events: readonly LoggedEvent[], history: CopilotHistory, generation: number, raised: Extract<LoggedEvent, { type: "attention-raised" }>, ghosts: ReadonlyArray<{ generation: number; visit: number; decision: GhostDecision }>): CopilotAsk {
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
    ghost: turn?.ghost ?? null,
    ghost_state: turn?.ghost ? (ghosts.find((g) => g.generation === generation && g.visit === raised.visit)?.decision ?? "open") : null,
  };
}

/** the version of copilot.turn a generation pinned, or null when its log does not say */
function pinnedTurnPrompt(events: readonly LoggedEvent[]): number | null {
  for (const e of events) {
    if (e.type !== "run-started" && e.type !== "prompts-pinned") continue;
    // a log that names no pinned prompts is never judged, and never a crash
    const v = (e.pinned_prompts as Record<string, number | undefined> | undefined)?.[COPILOT_TURN_NODE];
    if (typeof v === "number") return v;
  }
  return null;
}

/** The co-pilot as the Feature page draws it; null before the first press. */
export function copilotView(ctx: Pick<FeatureCtx, "runsDir" | "runInfo" | "featuresDir" | "promptVersion">, featureId: string): CopilotView | null {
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
  // HOW-131: an older pinned prompt is as stale as an older graph. Unknown on either side = not judged.
  const pinnedPrompt = pinnedTurnPrompt(events);
  const currentPrompt = ctx.promptVersion?.(COPILOT_TURN_NODE) ?? null;
  const oldGraph = (pinned !== null && pinned !== graphHash(questionFeature, graphHashVersion(events))) || (pinnedPrompt !== null && currentPrompt !== null && pinnedPrompt !== currentPrompt);
  const { status, ask, paused } = deriveStatus(events);
  if (status === "done" || status === "failed-terminal") return { ...base, state: "ended", stale: true };
  if (ask && ask.code === "awaiting-answer") return { ...base, state: "asking", stale: oldGraph, ask: askOf(events, history, n, ask, foldFeature(readFeatureEvents(ctx.featuresDir, featureId)).ghosts) };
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
  void Bun.spawn(selfCommand(argv), { stdout: "ignore", stderr: "ignore", env: { ...process.env } }).unref();

/**
 * Question my drawing, Send, Skip, Show me and I drew it (D3, D7). `body.answer` absent is a
 * press: a look-again. `body.drew` (HOW-131, CP-7) answers the standing question by drawing: the
 * drawn part is derived here, and whatever the box held travels as the typed part.
 *
 *   200 { ok, copilot, spawned, run_id }   started, joined, or answered
 *   400 { error }                          not an answer (core/answer.ts), or nothing was drawn
 *   409 { error }                          closed, no question to draw an answer to, or parked on something else
 */
export function pressCopilot(ctx: FeatureCtx, featureId: string, body: { answer?: unknown; drew?: unknown }, now_ms = Date.now()): RouteResult {
  const state = foldFeature(readFeatureEvents(ctx.featuresDir, featureId));
  if (state.closed) return { status: 409, body: { error: "This feature is closed. Reopen it to question the drawing." } };
  const now = copilotView(ctx, featureId);
  // the drawn part is never the client's: dropped here, derived below only for I drew it
  const sent = body.answer && typeof body.answer === "object" && !Array.isArray(body.answer) ? { ...(body.answer as Record<string, unknown>), drawn: "" } : body.answer;
  let answer: OperatorAnswer | null = null;
  if (body.drew === true) {
    if (!now || now.state !== "asking" || !now.ask) return { status: 409, body: { error: "There is no question to answer by drawing." } };
    const read = (hash: string | null): Scene | null | string => {
      if (hash === null) return null;
      const r = readSceneFile(ctx.featuresDir, featureId, hash);
      return r.ok ? r.scene : r.reason;
    };
    const before = read(now.ask.scene_hash);
    const after = read(state.latestScene);
    if (typeof before === "string" || typeof after === "string") {
      return { status: 409, body: { error: `What you drew cannot be described: ${typeof before === "string" ? before : after}. Type your answer and press Send.` } };
    }
    const drawn = now.ask.scene_hash === state.latestScene ? "" : describeSceneChange(before, after, state);
    if (drawn === "") return { status: 400, body: { error: "Nothing changed in the drawing since this question was asked. Draw your answer and press I drew it, or type it and press Send." } };
    const typed = (sent as { typed?: unknown } | null | undefined)?.typed;
    answer = { kind: "answer", typed: typeof typed === "string" ? typed : "", drawn };
  } else if (sent !== undefined && sent !== null) {
    answer = parseOperatorAnswer(sent);
    if (!answer) return { status: 400, body: { error: "That is not an answer: kind must be answer, skip, show-me or look-again, and an answer must say something." } };
  }
  const press = answer ?? { kind: "look-again" as const, typed: "", drawn: "" };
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

/**
 * HOW-131 (CP-8): Accept or Dismiss a turn's sketch — `POST /api/features/:id/copilot/ghost
 * {generation, visit, decision}`. Appended to the FEATURE log under its lock; the first decision
 * for a turn stands.
 *
 *   200 { ok, event }   decided — or already decided the same way (event: null)
 *   400 { error }       not a decision
 *   404 { error }       that turn drew no sketch
 *   409 { error }       closed, or already decided the other way (naming the first)
 *
 * Accept's elements are NOT written here: the page inserts them through the canvas and the
 * ordinary scene save stores them as the operator's edit. This only records the gesture.
 */
export function decideGhost(ctx: Pick<FeatureCtx, "featuresDir" | "runsDir">, featureId: string, body: { generation?: unknown; visit?: unknown; decision?: unknown }): RouteResult {
  const { generation, visit, decision } = body;
  const positive = (v: unknown): v is number => typeof v === "number" && Number.isInteger(v) && v > 0;
  if (!positive(generation) || !positive(visit) || (decision !== "accepted" && decision !== "dismissed")) {
    return { status: 400, body: { error: "A sketch is decided with {generation, visit, decision: accepted | dismissed}." } };
  }
  const path = join(ctx.runsDir, copilotRunId(featureId, generation), "run.jsonl");
  const finished = existsSync(path)
    ? readLog(path).findLast((e) => e.type === "node-finished" && e.node === COPILOT_TURN_NODE && e.visit === visit && e.status === "succeeded")
    : undefined;
  const turn = finished?.type === "node-finished" ? asCopilotTurn(finished.writes?.[COPILOT_TURN_KEY]) : null;
  if (!turn?.ghost) return { status: 404, body: { error: "That question came with no sketch." } };
  return decide(ctx.featuresDir, featureId, ({ state }) => {
    const first = state.ghosts.find((g) => g.generation === generation && g.visit === visit);
    if (first?.decision === decision) return { status: 200, body: { ok: true, event: null } };
    if (first) return { status: 409, body: { error: `This sketch was already ${first.decision}.` } };
    return { type: "ghost-decided", generation, visit, decision };
  });
}
