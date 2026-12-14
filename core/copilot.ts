/**
 * The Feature co-pilot's node-free half (HOW-126, B1b-2; docs/designs/feature-copilot.md CP-1,
 * CP-2, CP-4, CP-6 and the eng review's D5, D7).
 *
 * NODE-FREE, like core/feature.ts: the browser imports it to draw the panel's Earlier questions,
 * and `feature:scene` (engine/executors/feature-scene.ts) runs the SAME functions before every
 * turn. What is decided here:
 *
 *   - `copilotRunId`         D7: one run per feature GENERATION, `copilot--<id>--g<n>`. A new
 *                            generation starts when the current one cannot continue (web/feature.ts
 *                            pressCopilot); the history fold reads every one, so nothing is lost.
 *   - `sceneText`            CP-2: the drawing as text — the goal, bound boxes by slug and name,
 *                            links and their labels, unbound shapes and arrows with their ends, free
 *                            text, then B1a's gaps. Element ids are shown so `about` can name them.
 *   - `foldCopilotHistory`   CP-6 / D5: continuity comes from the logs, nothing new is stored. The
 *                            fold `feature:scene` publishes as `copilot.history` AND the panel's
 *                            Earlier questions — one function, so the turn and the page cannot see
 *                            different histories.
 *   - `copilotTurnProblem`   CP-4: the outputs check on `copilot.turn` — one question, its kind, the
 *                            elements it is about, and (HOW-130, B1c) its `levels`, each earned
 *                            from the operator's typed words (core/copilot-levels.ts levelsProblem).
 *   - `answerForTurn`        HOW-130: the answer a turn is rendered with, published by feature:scene
 *                            as `copilot.answer` so the quote rule judges exactly what the turn read.
 *
 * HOW-131 (B2) adds two things a turn may carry, both checked or folded here:
 *   - `ghost`     CP-8: a sketch, only on the turn rendered with a Show me answer
 *                 (core/copilot-ghost.ts ghostProblem, through `copilotTurnProblem`). It is drawn as
 *                 an overlay; whether it was accepted or dismissed is the FEATURE log's
 *                 (`ghost-decided`), never this fold's.
 *   - `decision`  CP-9: a turn's `decision` says what the PREVIOUS answer settled, so the fold hangs
 *                 it on that exchange, where the panel offers Pin as decision — in the operator's
 *                 words, never this sentence.
 *
 * TWO WRITES, ONE QUESTION. HOW-125's `awaitsAnswer` parks on the step's ONE text write named
 * `question` or ending in `.question` (core/graph.ts questionKey), and the ticket's contract is the
 * `copilot.turn` object. So `copilot.turn` writes both, and the check requires
 * `copilot.question === copilot.turn.question` — the engine stays untouched.
 */
import type { LoggedEvent } from "../log/events";
import { parseOperatorAnswer, type OperatorAnswer } from "./answer";
import { asGhost, ghostProblem, type Ghost } from "./copilot-ghost";
import { applyLevels, asLevels, levelsProblem, type LevelEntry, type LevelRecord } from "./copilot-levels";
import {
  arrowEnds, BOXABLE, boundText, PICTURE_KINDS, QUESTION_KINDS,
  type FeatureState, type Picture, type PictureGap, type Scene, type UnapprovedChange,
} from "./feature";

// ---------------------------------------------------------------------------------------
// names

/** the built-in graph a co-pilot generation runs (graphs/question-feature.ts) */
export const COPILOT_GRAPH = "question-feature";
/** the step that asks, and the context keys it writes */
export const COPILOT_TURN_NODE = "copilot.turn";
export const COPILOT_TURN_KEY = "copilot.turn";
export const COPILOT_QUESTION_KEY = "copilot.question";
/** the step that reads the drawing before every turn */
export const FEATURE_SCENE_NODE = "feature.scene";

/**
 * `feature:scene`, the command built-in that publishes the drawing and the history before every
 * turn. Its contract is data here because core/graph-spec.ts COMMAND_BUILTINS repeats it.
 */
export const FEATURE_SCENE_BUILTIN = "feature:scene";
export const FEATURE_SCENE_READS = ["feature"] as const;
export const FEATURE_SCENE_KEY = "feature.scene";
export const COPILOT_HISTORY_KEY = "copilot.history";
/** HOW-130: the operator's answer this turn is rendered with — the evidence a level's quote is checked against */
export const COPILOT_ANSWER_KEY = "copilot.answer";
export const FEATURE_SCENE_PRODUCES = [FEATURE_SCENE_KEY, COPILOT_HISTORY_KEY, COPILOT_ANSWER_KEY] as const;

/** how many exchanges a turn sees (CP-6) */
export const HISTORY_EXCHANGES = 8;

/** D7: a co-pilot generation's run id — deterministic, so a double press or a second tab joins it */
export function copilotRunId(featureId: string, generation: number): string {
  return `copilot--${featureId}--g${generation}`;
}

/** the feature and generation a co-pilot run id names, or null for any other id */
export function parseCopilotRunId(runId: string): { feature: string; generation: number } | null {
  const m = /^copilot--([a-z0-9][a-z0-9-]{0,63})--g([1-9][0-9]{0,5})$/.exec(runId);
  return m ? { feature: m[1]!, generation: Number(m[2]) } : null;
}

// ---------------------------------------------------------------------------------------
// the turn's output (CP-4)

/** the kinds a turn may give its question: CP-3's semantic and structural kinds, and three of its own */
export const COPILOT_KINDS: readonly string[] = [
  ...QUESTION_KINDS.map((k) => k.kind),
  ...PICTURE_KINDS.map((k) => k.kind),
  "diagnostic", "follow-up", "complete",
];

export interface CopilotTurn {
  question: string;
  /** the element ids the question is about, most important first; [] for the whole picture */
  about: string[];
  kind: string;
  /** HOW-131 (B2): a ghost sketch (CP-8) — only on a turn answering Show me */
  ghost?: Ghost;
  /** HOW-130 (B1c): understanding levels this turn's answer earned, each with the typed words it quotes */
  levels: LevelEntry[];
  /** HOW-131 (CP-9): what the operator's last answer settled, in the co-pilot's words — a proposal to pin */
  decision?: string;
  complete?: boolean;
}

const TURN_KEYS = new Set(["question", "about", "kind", "ghost", "levels", "decision", "complete"]);

/** a turn as the page reads it back: tolerant, null for anything that is not one */
export function asCopilotTurn(v: unknown): CopilotTurn | null {
  if (!v || typeof v !== "object" || Array.isArray(v)) return null;
  const o = v as Record<string, unknown>;
  if (typeof o.question !== "string" || !o.question.trim()) return null;
  const ghost = asGhost(o.ghost);
  return {
    question: o.question.trim(),
    about: Array.isArray(o.about) ? o.about.filter((x): x is string => typeof x === "string") : [],
    kind: typeof o.kind === "string" ? o.kind : "follow-up",
    ...(ghost ? { ghost } : {}),
    levels: asLevels(o.levels),
    ...(typeof o.decision === "string" && o.decision.trim() ? { decision: o.decision.trim() } : {}),
    ...(o.complete === true ? { complete: true } : {}),
  };
}

/**
 * CP-4's outputs check, for a write of `copilot.turn` (engine/executors/outputs.ts checkWrites).
 * `reads` is what the turn read: `feature.scene` names the element ids `about` may name and the bound
 * slugs a level may rate, `copilot.answer` is the answer a quote must come from, and
 * `copilot.history.levels` is where each level moves from (core/copilot-levels.ts). Null when
 * the write may be accepted; otherwise every problem, one per line, for the repair turn.
 */
export function copilotTurnProblem(writes: Record<string, unknown>, reads: Record<string, unknown> = {}): string | null {
  const v = writes[COPILOT_TURN_KEY];
  if (!v || typeof v !== "object" || Array.isArray(v)) return `${COPILOT_TURN_KEY} must be an object {question, about, kind, levels, ghost?, decision?, complete?}`;
  const o = v as Record<string, unknown>;
  const out: string[] = [];
  const extra = Object.keys(o).filter((k) => !TURN_KEYS.has(k));
  if (extra.length) out.push(`${COPILOT_TURN_KEY} has keys the contract does not take: ${extra.join(", ")}`);
  if (typeof o.question !== "string" || !o.question.trim()) out.push(`${COPILOT_TURN_KEY}.question must be your one question, as text`);
  if (!Array.isArray(o.about) || o.about.some((x) => typeof x !== "string")) out.push(`${COPILOT_TURN_KEY}.about must be a list of element ids ([] for the whole picture)`);
  else {
    const known = sceneIds(reads[FEATURE_SCENE_KEY]);
    const unknown = known ? (o.about as string[]).filter((id) => !known.has(id)) : [];
    if (unknown.length) out.push(`${COPILOT_TURN_KEY}.about names ${unknown.map((x) => JSON.stringify(x)).join(", ")}, which ${unknown.length === 1 ? "is" : "are"} not in the drawing — use the ids shown in [brackets] in feature.scene`);
  }
  if (typeof o.kind !== "string" || !COPILOT_KINDS.includes(o.kind)) out.push(`${COPILOT_TURN_KEY}.kind must be one of: ${COPILOT_KINDS.join(", ")}`);
  out.push(...levelsProblem(o.levels, {
    answer: reads[COPILOT_ANSWER_KEY] ?? null,
    boundSlugs: (reads[FEATURE_SCENE_KEY] as { slugs?: unknown } | null | undefined)?.slugs,
    current: (reads[COPILOT_HISTORY_KEY] as { levels?: unknown } | null | undefined)?.levels,
  }, `${COPILOT_TURN_KEY}.levels`));
  out.push(...ghostProblem(o.ghost, {
    answer: reads[COPILOT_ANSWER_KEY] ?? null,
    elementIds: (reads[FEATURE_SCENE_KEY] as { element_ids?: unknown } | null | undefined)?.element_ids,
  }, `${COPILOT_TURN_KEY}.ghost`));
  if (o.decision !== undefined && typeof o.decision !== "string") out.push(`${COPILOT_TURN_KEY}.decision, when given, must be text`);
  if (o.complete !== undefined && typeof o.complete !== "boolean") out.push(`${COPILOT_TURN_KEY}.complete, when given, must be true or false`);
  if ((o.complete === true) !== (o.kind === "complete")) out.push(`${COPILOT_TURN_KEY}: "complete": true goes with kind "complete", and only with it`);
  if (typeof o.question === "string" && o.question.trim()) {
    const q = writes[COPILOT_QUESTION_KEY];
    if (typeof q !== "string" || q.trim() !== o.question.trim()) out.push(`${COPILOT_QUESTION_KEY} must be exactly ${COPILOT_TURN_KEY}.question (the run parks on it)`);
  }
  return out.length ? out.join("\n") : null;
}

function sceneIds(v: unknown): Set<string> | null {
  const ids = (v as { element_ids?: unknown } | null | undefined)?.element_ids;
  return Array.isArray(ids) ? new Set(ids.filter((x): x is string => typeof x === "string")) : null;
}

// ---------------------------------------------------------------------------------------
// the drawing as text (CP-2)

/** what `feature:scene` publishes as `feature.scene` */
export interface FeatureScene {
  /** the saved scene this text describes; null before the first save */
  scene_hash: string | null;
  text: string;
  /** B1a's structural checks — core/feature.ts pictureGaps, never a copy */
  gaps: PictureGap[];
  unapproved: UnapprovedChange[];
  /** the PNG of THIS scene in the run's directory, relative to it; null = text only */
  picture: string | null;
  /** every live element id — what `about` may name */
  element_ids: string[];
  /** HOW-130: every slug bound in the feature log — what a level may rate */
  slugs: string[];
}

const q = (s: string) => JSON.stringify(s.length > 80 ? `${s.slice(0, 79)}…` : s);

/**
 * The drawing as text: goal, bound boxes, links, unbound shapes and arrows, free text, the gaps,
 * and what changed since approval. Pure. Every element is shown with its id in [brackets].
 */
export function sceneText(state: Pick<FeatureState, "name" | "goal" | "boxes" | "links">, scene: Scene | null, picture: Picture, gaps: readonly PictureGap[], unapproved: readonly UnapprovedChange[] = []): string {
  const lines: string[] = [`Feature: ${state.name || "(unnamed)"}`, `Goal: ${state.goal || "(none written)"}`, ""];
  const els = (scene?.elements ?? []).filter((e) => e.isDeleted !== true);
  if (els.length === 0) {
    lines.push("Nothing has been drawn yet.");
    return lines.join("\n");
  }
  const byId = new Map(els.map((e) => [e.id, e]));
  const boundName = new Map(state.boxes.map((b) => [b.element_id, b.name]));
  const nameOf = (id: string | null) => {
    if (id === null || !byId.has(id)) return "nothing";
    const n = boundName.get(id) ?? boundText(scene, id);
    return n ? `${q(n)} [${id}]` : `an unnamed ${byId.get(id)!.type} [${id}]`;
  };

  const inDrawing = picture.boxes.filter((b) => b.state === "in-drawing");
  lines.push("Boxes (bound — each is a part of the product):");
  if (inDrawing.length === 0) lines.push("- (none bound yet)");
  for (const b of inDrawing) lines.push(`- ${b.slug}: ${q(b.name)} [${b.element_id}]`);
  const missing = picture.boxes.filter((b) => b.state === "missing");
  for (const b of missing) lines.push(`- ${b.slug}: ${q(b.name)} — bound, but its shape is no longer in the drawing`);

  const linked = new Set(state.links);
  lines.push("", "Links (bound arrows):");
  const linkLines = picture.links.filter((l) => byId.has(l.element_id)).map((l) => {
    const el = byId.get(l.element_id)!;
    const { start, end } = arrowEnds(el);
    const label = boundText(scene, el.id);
    return `- ${nameOf(start)} → ${nameOf(end)} [${el.id}]${label ? `, says ${q(label)}` : ", says nothing (no label)"}`;
  });
  lines.push(...(linkLines.length ? linkLines : ["- (none bound yet)"]));

  const shapes = els.filter((e) => BOXABLE.has(e.type) && !boundName.has(e.id));
  if (shapes.length) {
    lines.push("", "Shapes not bound as boxes:");
    for (const s of shapes) {
      const n = boundText(scene, s.id);
      lines.push(`- a ${s.type} [${s.id}]${n ? ` named ${q(n)}` : " with no name"}`);
    }
  }
  const arrows = els.filter((e) => e.type === "arrow" && !linked.has(e.id));
  if (arrows.length) {
    lines.push("", "Arrows not bound as links:");
    for (const a of arrows) {
      const { start, end } = arrowEnds(a);
      const label = boundText(scene, a.id);
      lines.push(`- from ${nameOf(start)} to ${nameOf(end)} [${a.id}]${label ? `, says ${q(label)}` : ", says nothing"}`);
    }
  }
  const free = els.filter((e) => e.type === "text" && typeof e.text === "string" && e.text.trim() !== "" && (typeof e.containerId !== "string" || !byId.has(e.containerId)));
  if (free.length) {
    lines.push("", "Free text (in no shape, on no arrow):");
    for (const t of free) lines.push(`- ${q(String(t.text).replace(/\s+/g, " ").trim())} [${t.id}]`);
  }
  const images = els.filter((e) => e.type === "image" || e.type === "freedraw" || e.type === "line");
  if (images.length) lines.push("", `Also drawn: ${images.map((e) => `a ${e.type} [${e.id}]`).join(", ")}.`);

  lines.push("", "Gaps found by code (structural — facts, not questions):");
  if (gaps.length === 0) lines.push("- none");
  for (const g of gaps) lines.push(`- ${g.kind}: ${g.message} (about ${g.element_ids.map((x) => `[${x}]`).join(" ")})`);

  if (unapproved.length) {
    lines.push("", "Changed since the last approval:");
    for (const c of unapproved) lines.push(`- ${c.message}`);
  }
  return lines.join("\n");
}

// ---------------------------------------------------------------------------------------
// continuity (CP-6, D5)

export interface CopilotExchange {
  generation: number;
  /** the copilot.turn visit that asked it — with the generation, its identity */
  visit: number;
  question: string;
  kind: string;
  about: string[];
  /** the scene the question was asked about */
  scene_hash: string | null;
  complete: boolean;
  /** the operator's answer; null while it stands unanswered */
  answer: OperatorAnswer | null;
  /** HOW-131 (CP-8): the sketch this turn drew, when it answered a Show me */
  ghost?: Ghost;
  /**
   * HOW-131 (CP-9): what the NEXT turn said this exchange's answer settled — the co-pilot's
   * sentence, shown as context beside Pin as decision. Only an exchange answered in words or by
   * drawing can carry one.
   */
  decision?: string;
}

export interface CopilotHistory {
  /**
   * HOW-130 (B1c): the latest ACCEPTED level per bound slug, with the quote that earned it, across
   * every generation. Only a succeeded copilot.turn's writes are folded, so a refused rating never
   * counts. The first-session rule does NOT read this — see `answered` (R2-5).
   */
  levels: Record<string, LevelRecord>;
  /** the last HISTORY_EXCHANGES exchanges, oldest first */
  exchanges: CopilotExchange[];
  /** the questions skipped in this session — never asked again in it */
  skipped: string[];
  /** has the operator ever answered (not skipped) a question? false = run the diagnostic */
  answered: boolean;
  /** every question kind ever asked, in first-asked order — the panel's "asked" marks */
  asked_kinds: string[];
}

export interface CopilotGeneration {
  generation: number;
  events: readonly LoggedEvent[];
}

const asAnswer = (raw: unknown): OperatorAnswer | null => {
  if (typeof raw !== "string" || raw.trim() === "") return null;
  try { return parseOperatorAnswer(JSON.parse(raw)); } catch { return null; }
};

/**
 * Fold every generation's log, oldest first, into the history a turn reads (D5). Pure.
 *
 *   - an exchange is a succeeded `copilot.turn` visit (its `copilot.turn` write), joined to the
 *     operator's `attention-resolved.answer` on the same visit;
 *   - a generation started WITH an answer (`run-started.inputs.opening_answer`, D7: an answer sent
 *     to a stale generation) answers the previous generation's last open question;
 *   - a session is the turns since the last look-again (a press of Question my drawing): a new
 *     generation is a new session, unless it opened by answering or skipping the old question;
 *   - `skipped` is this session's skips; `answered` is any answer, ever (the diagnostic rule);
 *   - HOW-131: a turn's `decision` is hung on the exchange BEFORE it, when that one was answered
 *     (kind `answer`) — across a generation too, since an opening answer is attached first.
 */
export function foldCopilotHistory(generations: readonly CopilotGeneration[], limit = HISTORY_EXCHANGES): CopilotHistory {
  const all: CopilotExchange[] = [];
  const levels: Record<string, LevelRecord> = {};
  let sessionStart = 0;
  for (const g of [...generations].sort((a, b) => a.generation - b.generation)) {
    const started = g.events.find((e) => e.type === "run-started");
    const opening = started?.type === "run-started" ? asAnswer(started.inputs?.opening_answer) : null;
    const last = all[all.length - 1];
    if (opening && last && last.answer === null) last.answer = opening;
    if (!opening || opening.kind === "look-again") sessionStart = all.length;
    let scene: string | null = null;
    const mine: CopilotExchange[] = [];
    for (const e of g.events) {
      if (e.type === "node-finished" && e.status === "succeeded") {
        if (e.node === FEATURE_SCENE_NODE) {
          const h = (e.writes?.[FEATURE_SCENE_KEY] as { scene_hash?: unknown } | undefined)?.scene_hash;
          scene = typeof h === "string" ? h : null;
        } else if (e.node === COPILOT_TURN_NODE) {
          const t = asCopilotTurn(e.writes?.[COPILOT_TURN_KEY]);
          if (!t) continue;
          applyLevels(levels, t.levels, { generation: g.generation, visit: e.visit });
          const before = all[all.length - 1];
          if (t.decision && before?.answer?.kind === "answer") before.decision = t.decision;
          const x: CopilotExchange = { generation: g.generation, visit: e.visit, question: t.question, kind: t.kind, about: t.about, scene_hash: scene, complete: t.complete === true, answer: null, ...(t.ghost ? { ghost: t.ghost } : {}) };
          mine.push(x);
          all.push(x);
        }
      } else if (e.type === "attention-resolved" && e.node === COPILOT_TURN_NODE && e.source === "operator" && e.answer) {
        const x = mine.find((m) => m.visit === e.visit && m.answer === null);
        if (!x) continue;
        x.answer = { kind: e.answer.kind, typed: e.answer.typed, drawn: e.answer.drawn };
        if (x.answer.kind === "look-again") sessionStart = all.indexOf(x) + 1;
      }
    }
  }
  const kinds: string[] = [];
  for (const x of all) if (!x.complete && !kinds.includes(x.kind)) kinds.push(x.kind);
  return {
    levels,
    exchanges: all.slice(-limit),
    skipped: all.slice(sessionStart).filter((x) => x.answer?.kind === "skip").map((x) => x.question),
    answered: all.some((x) => x.answer?.kind === "answer"),
    asked_kinds: kinds,
  };
}

/**
 * HOW-130: the answer the next turn is rendered with — the newest exchange's answer, or null when
 * it stands unanswered (or there is none). It is the answer suffix's answer on a resumed visit and
 * the D7 `opening_answer` on a new generation (the fold attaches both to the last question), so the
 * quote rule judges the same words the turn was shown.
 */
export function answerForTurn(history: Pick<CopilotHistory, "exchanges">): OperatorAnswer | null {
  return history.exchanges[history.exchanges.length - 1]?.answer ?? null;
}
