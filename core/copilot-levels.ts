/**
 * HOW-130 (Feature co-pilot B1c; docs/designs/feature-copilot.md CP-4, CP-6, "Your understanding",
 * eng review D5, R6b, R2-5): understanding levels, EARNED ONLY FROM THE OPERATOR'S OWN WORDS.
 *
 * A co-pilot turn may rate how well the operator understands a bound box, 1 to 5, in
 * `copilot.turn.levels`. A rating is a claim about a person, so — like an acceptance row
 * (core/acceptance.ts, which this sits beside) — it is accepted only with evidence, and the
 * evidence is checked by code, not by asking nicely in the prompt:
 *
 *   QUOTE  the entry's `quote` is a substring of the TYPED part of the answer this turn was
 *          rendered with (`copilot.answer`, published by feature:scene). Never the drawn part
 *          (R6b, CP-7): drawing a box, or accepting a suggestion, is not explaining it. A quote
 *          found only in the drawn part is refused by name, and so is any rating on a turn that
 *          answers a skip, a look-again, or nothing at all.
 *   SLUG   the entry names a box BOUND in the feature log (`feature.scene.slugs`). A shape the
 *          operator never bound is not a part of the product, so there is nothing to understand.
 *   STEP   a level moves at most one step per turn, up or down, from the level the history holds
 *          (0 when unrated). The tutor's slower rules — two checks before a rise, 5/5 only after
 *          an edge case — are the prompt's job; the one-step bound is what code can hold.
 *
 * A refusal returns one sentence per problem, phrased for the outputs repair turn
 * (engine/executors/outputs.ts buildRepairInstruction); a second refusal parks the run like any
 * refused output, and that park RINGS — only `awaiting-answer` is page-scoped (D4).
 *
 * NODE-FREE: the panel's "Your understanding" rows and Approve's summary are drawn from the same
 * fold the turn reads (core/copilot.ts foldCopilotHistory → `levels`).
 */
import type { OperatorAnswer } from "./answer";
import type { PictureBox } from "./feature";

export const MIN_LEVEL = 1;
export const MAX_LEVEL = 5;

/** one rating a turn gives: which box, the new level, and the operator's words that earned it */
export interface LevelEntry {
  slug: string;
  level: number;
  quote: string;
}

/** the latest ACCEPTED rating of one box, as the history folds it (D5) */
export interface LevelRecord {
  level: number;
  quote: string;
  /** the co-pilot generation and copilot.turn visit that gave it */
  generation: number;
  visit: number;
}

const ENTRY_KEYS = new Set(["slug", "level", "quote"]);

function isEntry(v: unknown): v is LevelEntry {
  if (!v || typeof v !== "object" || Array.isArray(v)) return false;
  const o = v as Record<string, unknown>;
  return typeof o.slug === "string" && o.slug.trim() !== "" &&
    Number.isInteger(o.level) && (o.level as number) >= MIN_LEVEL && (o.level as number) <= MAX_LEVEL &&
    typeof o.quote === "string" && o.quote.trim() !== "";
}

/** a turn's levels as the page and the fold read them back: tolerant, malformed entries dropped */
export function asLevels(v: unknown): LevelEntry[] {
  if (!Array.isArray(v)) return [];
  return v.filter(isEntry).map((e) => ({ slug: e.slug.trim(), level: e.level, quote: e.quote.trim() }));
}

/** whitespace runs collapse and the ends are trimmed; case is kept — a quote is the operator's words */
const norm = (s: string) => s.replace(/\s+/g, " ").trim();

/** does `quote` appear in `text`, modulo whitespace? */
export function quotes(text: string, quote: string): boolean {
  const q = norm(quote);
  return q !== "" && norm(text).includes(q);
}

export interface LevelsContext {
  /** the answer this turn was rendered with (feature:scene's `copilot.answer`); null = none */
  answer: unknown;
  /** every slug bound in the feature log (feature:scene's `feature.scene.slugs`) */
  boundSlugs: unknown;
  /** the current level per slug (`copilot.history.levels`) */
  current: unknown;
}

function asAnswerRead(v: unknown): OperatorAnswer | null {
  if (!v || typeof v !== "object" || Array.isArray(v)) return null;
  const o = v as Record<string, unknown>;
  if (typeof o.kind !== "string" || typeof o.typed !== "string") return null;
  return { kind: o.kind as OperatorAnswer["kind"], typed: o.typed, drawn: typeof o.drawn === "string" ? o.drawn : "" };
}

function currentLevel(current: unknown, slug: string): number {
  if (!current || typeof current !== "object" || Array.isArray(current)) return 0;
  const r = (current as Record<string, unknown>)[slug];
  const lv = (r as { level?: unknown } | null | undefined)?.level;
  return Number.isInteger(lv) ? (lv as number) : 0;
}

/**
 * CP-4's three rules over one turn's `levels`. [] when every entry may be accepted; otherwise one
 * sentence per problem. Fails CLOSED: a non-empty list on a turn that did not read the bound
 * slugs or the answer is refused — an unchecked rating is not a rating.
 */
export function levelsProblem(levels: unknown, ctx: LevelsContext, key = "copilot.turn.levels"): string[] {
  if (!Array.isArray(levels)) return [`${key} must be a list of {slug, level, quote} ([] when this answer explained nothing)`];
  if (levels.length === 0) return [];
  const out: string[] = [];
  const answer = asAnswerRead(ctx.answer);
  const typed = answer && answer.kind === "answer" ? answer.typed : "";
  if (norm(typed) === "") {
    const why = !answer ? "this turn has no answer to quote" : answer.kind !== "answer" ? `the operator's last reply was a ${answer.kind}, not an answer` : "the operator typed nothing (only the drawn part, which is never evidence)";
    return [`${key} must be [] on this turn: ${why}. A level is earned only from words the operator typed.`];
  }
  const bound = Array.isArray(ctx.boundSlugs) ? new Set(ctx.boundSlugs.filter((s): s is string => typeof s === "string")) : null;
  if (!bound) return [`${key} cannot be checked: this turn did not read the feature's bound boxes, so give []`];
  const seen = new Set<string>();
  levels.forEach((raw, i) => {
    const at = `${key}[${i}]`;
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) { out.push(`${at} must be an object {slug, level, quote}`); return; }
    const o = raw as Record<string, unknown>;
    const extra = Object.keys(o).filter((k) => !ENTRY_KEYS.has(k));
    if (extra.length) out.push(`${at} has keys the contract does not take: ${extra.join(", ")}`);
    if (typeof o.slug !== "string" || !o.slug.trim()) { out.push(`${at}.slug must be a box's slug from feature.scene`); return; }
    const slug = o.slug.trim();
    if (seen.has(slug)) out.push(`${at} rates "${slug}" twice in one turn — give each box at most one entry`);
    seen.add(slug);
    if (!bound.has(slug)) out.push(`${at}: "${slug}" is not a box bound in this feature — use a slug from the Boxes list in feature.scene`);
    if (!Number.isInteger(o.level) || (o.level as number) < MIN_LEVEL || (o.level as number) > MAX_LEVEL) out.push(`${at}.level must be a whole number from ${MIN_LEVEL} to ${MAX_LEVEL}`);
    else {
      const from = currentLevel(ctx.current, slug);
      const to = o.level as number;
      if (Math.abs(to - from) > 1) out.push(`${at} moves "${slug}" from ${from} to ${to} — a level moves at most one step per turn, so give ${to > from ? from + 1 : from - 1}`);
    }
    if (typeof o.quote !== "string" || !norm(o.quote)) out.push(`${at}.quote must be the operator's own words, copied from the typed part of their answer`);
    else if (!quotes(typed, o.quote)) {
      out.push(answer && quotes(answer.drawn, o.quote)
        ? `${at}.quote comes from the drawn part of the answer, which is never evidence — quote only words the operator typed, or give no level`
        : `${at}.quote is not in the operator's typed answer — copy their words exactly, or give no level`);
    }
  });
  return out;
}

/** a turn's accepted entries, applied in log order: the latest per slug wins */
export function applyLevels(into: Record<string, LevelRecord>, entries: readonly LevelEntry[], at: { generation: number; visit: number }): void {
  for (const e of entries) into[e.slug] = { level: e.level, quote: e.quote, generation: at.generation, visit: at.visit };
}

/** one row of the panel's "Your understanding" */
export interface UnderstandingRow {
  slug: string;
  name: string;
  element_id: string;
  /** 0 = not explained yet */
  level: number;
  quote: string | null;
}

/**
 * One row per bound box that is in the drawing, in binding order. A level whose box is no longer
 * bound, or no longer drawn, is hidden — never deleted: the log still has it (CP-6).
 */
export function understandingRows(boxes: readonly Pick<PictureBox, "slug" | "name" | "element_id" | "state">[], levels: Record<string, LevelRecord> | undefined): UnderstandingRow[] {
  return boxes.filter((b) => b.state === "in-drawing").map((b) => {
    const r = levels?.[b.slug];
    return { slug: b.slug, name: b.name, element_id: b.element_id, level: r?.level ?? 0, quote: r?.quote ?? null };
  });
}

/** Approve's information line: how many boxes the operator has explained, and the lowest few */
export function levelsSummary(rows: readonly UnderstandingRow[]): { headline: string; lowest: string[] } | null {
  if (rows.length === 0 || rows.every((r) => r.level === 0)) return null;
  const explained = rows.filter((r) => r.level > 0).length;
  const lowest = [...rows].sort((a, b) => a.level - b.level).slice(0, 3).map((r) => `${r.name} ${r.level}/${MAX_LEVEL}`);
  return { headline: `Explained in your own words: ${explained} of ${rows.length} box${rows.length === 1 ? "" : "es"}`, lowest };
}
