/**
 * The co-pilot panel's Picture section (HOW-124; docs/designs/feature-copilot.md CP-3, "What
 * the operator sees" → Picture). B1a draws ONLY this section: the structural gap kinds, found by
 * code (core/feature.ts `pictureGaps`) on every scene change, each with a count; and CP-3's
 * question kinds, which the AI will ask in B1b, as "not asked yet" rows that do nothing.
 *
 * INFORMATION, NEVER AN ALARM. No amber and no attention token: a gap is something worth a look,
 * not something waiting on you (DESIGN.md rule 1), and Approve is never blocked by one.
 *
 * Selecting a kind rings its shapes through the canvas overlay (FCD-7) — feature.tsx turns the
 * selection into `OutlineItem`s of kind "gap"; nothing here or there writes to the scene.
 *
 * ONE TAB STOP. The rows with a count are buttons under a roving tabindex, moved with Up/Down
 * on the list itself. Not `useListKeys`: that binds J/K globally, and the Plan panel's bound-box
 * list already owns them on this page. A row with nothing to show is plain text, not a control.
 *
 * HOW-126 (B1b-2) adds the question loop around it:
 *
 *   - `card`: the co-pilot's question card (copilot-card.tsx) when it belongs at the TOP of the
 *     panel — a question about the whole picture, or one whose element is gone. A question pinned
 *     on the canvas is not repeated here.
 *   - the PARK: any park of the co-pilot's run other than its quiet question — a refused output, a
 *     logged-out harness, a crash — in parkSummary's words, with its remedy (Retry this step, where
 *     that is the remedy) and the way to the run. It rings like any run's park; this is the page
 *     saying so too, so a broken co-pilot is never silent (CP-5). Neutral, never amber here: the
 *     amber is the ringing record's, on the Runs list and the inbox.
 *   - Questions: each of CP-3's kinds reads "asked" once a session has asked it
 *     (`history.asked_kinds`, the same fold the turn reads — D5).
 *   - Earlier questions: answered or skipped exchanges, newest first, each a collapsed disclosure
 *     holding the operator's answer.
 *
 * HOW-130 (B1c) adds Your understanding, between Questions and Earlier questions: one row per bound
 * box in the drawing (core/copilot-levels.ts understandingRows over `history.levels`, the same fold
 * the turn reads), its name, a 5-step bar, "n/5" and the operator's own words that earned it, in
 * full. Neutral tokens only — a low level is not something waiting on you. The rows are one tab
 * stop with a roving tabindex, moved with Up/Down/Home/End (J/K belong to the Plan panel here).
 *
 * HOW-131 (B2, CP-9) adds Pin as decision to Earlier questions. Where a later turn said an answer
 * settled something (`exchange.decision`, core/copilot.ts), the exchange offers a form: the box
 * holds the OPERATOR's own words — what they typed, else what they drew — and the co-pilot's
 * sentence is context beside it, never in the box. Confirming posts the existing /decisions
 * route, so Plan's Decisions list, Review and the ADR pick it up; nothing is pinned without the
 * gesture. "Pinned as a decision" is read from the feature's decisions (`decision.copilot`),
 * never from page state, so a reload cannot offer a second pin.
 */
import { useEffect, useRef, useState, type ReactNode } from "react";
import { Check, Pin, RotateCw } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { SectionLabel } from "@/components/ui/section-label";
import { Skeleton } from "@/components/ui/skeleton";
import { cn } from "@/lib/utils";
import { gapCounts, PICTURE_KINDS, QUESTION_KINDS, type BoxRef, type Decision, type PictureGap, type PictureKind, type Scene } from "../../../core/feature";
import type { CopilotExchange } from "../../../core/copilot";
import { MAX_LEVEL, type UnderstandingRow } from "../../../core/copilot-levels";
import type { CopilotView } from "../../copilot";

/** an answer as the panel says it */
export function answerWords(x: Pick<CopilotExchange, "answer">): string {
  const a = x.answer;
  if (!a) return "Not answered yet";
  if (a.kind === "skip") return "You skipped it";
  if (a.kind === "look-again") return "You asked it to look again";
  if (a.kind === "show-me") return "You asked to be shown";
  const typed = a.typed.trim(), drawn = a.drawn.trim();
  // HOW-131: an answer may be words, a drawing, or both — each said apart, as it was sent
  return [typed, drawn ? `Drew: ${drawn}` : ""].filter(Boolean).join(" · ") || "(no words)";
}

/** HOW-131 (CP-9): what Pin as decision starts from — the operator's own words, never the co-pilot's */
export function pinDraft(x: Pick<CopilotExchange, "answer" | "about">, boxes: readonly BoxRef[]): { text: string; boxes: string[] } {
  const a = x.answer;
  return { text: a ? a.typed.trim() || a.drawn.trim() : "", boxes: boxes.filter((b) => x.about.includes(b.element_id)).map((b) => b.slug) };
}

/** the confirmed pin: its text, the bound boxes it applies to, and the exchange it came from */
export interface PinRequest {
  text: string;
  boxes: string[];
  copilot: { generation: number; visit: number };
}

/** Earlier questions: answered or skipped, newest first (a look-again is a new session, not an answer) */
export function earlierQuestions(copilot: CopilotView | null | undefined): CopilotExchange[] {
  return (copilot?.history.exchanges ?? []).filter((x) => x.answer && x.answer.kind !== "look-again" && !x.complete).reverse();
}

export const COPILOT_LIST = "copilot-list";

export function CopilotPanel({ gaps, scene, selected, onSelect, copilot = null, card = null, onRetry, understanding = [], boxes = [], decisions = [], onPin }: {
  gaps: readonly PictureGap[];
  /** the live drawing, or null while it loads */
  scene: Scene | null;
  selected: PictureKind | null;
  onSelect: (kind: PictureKind | null) => void;
  /** HOW-126: the co-pilot's run, or null before the first Question my drawing */
  copilot?: CopilotView | null;
  /** HOW-126: the question card, when it belongs at the top of the panel */
  card?: ReactNode;
  /** HOW-126: Retry this step on a park whose remedy it is (a resume of the co-pilot's run) */
  onRetry?: () => void;
  /** HOW-130: one row per bound box in the drawing, with its level (core/copilot-levels.ts understandingRows) */
  understanding?: readonly UnderstandingRow[];
  /** HOW-131: the feature's bound boxes — what a pinned decision may apply to */
  boxes?: readonly BoxRef[];
  /** HOW-131: the feature's decisions — which exchanges are already pinned */
  decisions?: readonly Decision[];
  /** HOW-131 (CP-9): pin a decision from an exchange; resolves to the server's refusal, or null */
  onPin?: (pin: PinRequest) => Promise<string | null>;
}) {
  const counts = gapCounts(gaps);
  const active = PICTURE_KINDS.filter((k) => counts[k.kind] > 0).map((k) => k.kind);
  const [cursor, setCursor] = useState<PictureKind | null>(null);
  const stop = cursor !== null && active.includes(cursor) ? cursor : selected !== null && active.includes(selected) ? selected : active[0] ?? null;
  const list = useRef<HTMLUListElement | null>(null);
  useEffect(() => { if (cursor !== null && !active.includes(cursor)) setCursor(null); }, [cursor, active]);

  const empty = scene !== null && !scene.elements.some((e) => e.isDeleted !== true);
  const onKeyDown = (e: React.KeyboardEvent) => {
    if (e.key !== "ArrowDown" && e.key !== "ArrowUp") return;
    if (active.length === 0) return;
    e.preventDefault();
    const at = stop === null ? -1 : active.indexOf(stop);
    const next = active[Math.min(active.length - 1, Math.max(0, at + (e.key === "ArrowDown" ? 1 : -1)))]!;
    setCursor(next);
    list.current?.querySelector<HTMLElement>(`[data-kind="${next}"]`)?.focus();
  };

  return (
    // tabIndex -1: where `p` lands when no row is a control (nothing drawn, or no gaps)
    <section aria-label="Co-pilot" data-slot="copilot-panel" tabIndex={-1} className="flex flex-col gap-3 rounded-[var(--radius-sm)] focus-visible:outline-2 focus-visible:outline-[var(--ring)] focus-visible:outline-offset-2">
      <h2 className="m-0 text-md font-medium text-foreground">Co-pilot</h2>
      {card}
      {copilot?.park && <CopilotParkNotice copilot={copilot} onRetry={onRetry} />}
      <div className="flex flex-col gap-1">
        <SectionLabel as="h3" className="border-b border-border pb-1.5">Picture</SectionLabel>
        {scene === null ? (
          <div role="status" aria-busy="true" className="flex flex-col gap-2 py-1" data-slot="copilot-loading">
            <span className="sr-only">Checking the drawing</span>
            {PICTURE_KINDS.slice(0, 4).map((k) => <Skeleton key={k.kind} className="h-6 w-full" />)}
          </div>
        ) : empty ? (
          <p className="m-0 py-1 text-sm text-muted-foreground" data-slot="copilot-empty">Nothing drawn yet. Gaps in the picture show here as you draw.</p>
        ) : (
          <>
            <ul ref={list} role="list" aria-label="Gaps in the picture" data-slot={COPILOT_LIST} className="m-0 flex list-none flex-col p-0" onKeyDown={onKeyDown}>
              {PICTURE_KINDS.map(({ kind, label }) => {
                const n = counts[kind];
                return (
                  <li key={kind} className="flex">
                    {n > 0 ? (
                      <Button
                        variant="ghost"
                        size="sm"
                        data-kind={kind}
                        aria-pressed={selected === kind}
                        tabIndex={stop === kind ? 0 : -1}
                        aria-label={`${label}: ${n}. ${selected === kind ? "Shown on the drawing" : "Show them on the drawing"}`}
                        onFocus={() => setCursor(kind)}
                        onClick={() => onSelect(selected === kind ? null : kind)}
                        className={cn("h-auto min-h-7 w-full justify-between whitespace-normal py-1 text-left font-normal text-foreground", selected === kind && "bg-card shadow-[inset_0_0_0_1px_var(--border-strong)]")}
                      >
                        <span>{label}</span>
                        <span className="tabular-nums text-muted-foreground">{n}</span>
                      </Button>
                    ) : (
                      <span className="flex min-h-7 w-full items-center justify-between gap-1.5 px-2.5 text-sm text-muted-foreground" data-kind-zero={kind}>
                        <span className="inline-flex items-center gap-1.5"><Check aria-hidden className="size-3.5 shrink-0" />{label}</span>
                        <span className="tabular-nums">0</span>
                      </span>
                    )}
                  </li>
                );
              })}
            </ul>
            {active.length === 0 && <p className="m-0 py-1 text-sm text-muted-foreground" data-slot="copilot-clean">No gaps in the picture.</p>}
          </>
        )}
      </div>
      <div className="flex flex-col gap-1" data-slot="copilot-questions">
        <SectionLabel as="h3" className="border-b border-border pb-1.5">Questions</SectionLabel>
        <ul role="list" className="m-0 flex list-none flex-col p-0">
          {QUESTION_KINDS.map((q) => {
            const asked = copilot?.history.asked_kinds.includes(q.kind) ?? false;
            return (
              <li key={q.kind} className="flex min-h-7 flex-col justify-center px-2.5 py-1 text-sm text-foreground" data-asked={asked || undefined}>
                <span>{q.label}</span>
                <span className="inline-flex items-center gap-1 text-muted-foreground">{asked ? <><Check aria-hidden className="size-3.5" />asked</> : "not asked yet"}</span>
              </li>
            );
          })}
        </ul>
      </div>
      <YourUnderstanding rows={understanding} />
      <EarlierQuestions copilot={copilot} boxes={boxes} decisions={decisions} onPin={onPin} />
    </section>
  );
}

export const UNDERSTANDING_LIST = "copilot-understanding-list";

/** HOW-130: how well the operator has explained each bound box, and the words that earned it */
export function YourUnderstanding({ rows }: { rows: readonly UnderstandingRow[] }) {
  const [cursor, setCursor] = useState(0);
  const list = useRef<HTMLUListElement | null>(null);
  const stop = Math.min(cursor, Math.max(0, rows.length - 1));
  const onKeyDown = (e: React.KeyboardEvent) => {
    const last = rows.length - 1;
    const next = e.key === "ArrowDown" ? Math.min(last, stop + 1) : e.key === "ArrowUp" ? Math.max(0, stop - 1) : e.key === "Home" ? 0 : e.key === "End" ? last : null;
    if (next === null || last < 0) return;
    e.preventDefault();
    setCursor(next);
    list.current?.querySelectorAll<HTMLElement>("[data-slot=copilot-understanding-row]")[next]?.focus();
  };
  return (
    <div className="flex flex-col gap-1" data-slot="copilot-understanding">
      <SectionLabel as="h3" className="border-b border-border pb-1.5">Your understanding</SectionLabel>
      <p className="m-0 text-sm text-muted-foreground">Earned by explaining in your own words.</p>
      {rows.length === 0 ? (
        <p className="m-0 py-1 text-sm text-muted-foreground" data-slot="copilot-understanding-empty">Bind a box on the drawing and it shows here.</p>
      ) : (
        <ul ref={list} role="list" aria-label="Your understanding of each box" data-slot={UNDERSTANDING_LIST} className="m-0 flex list-none flex-col p-0" onKeyDown={onKeyDown}>
          {rows.map((row, i) => (
            <li
              key={row.slug}
              data-slot="copilot-understanding-row"
              data-level={row.level}
              tabIndex={i === stop ? 0 : -1}
              onFocus={() => setCursor(i)}
              aria-label={`${row.name}: ${row.level} of ${MAX_LEVEL}. ${row.quote ? `Earned by: ${row.quote}` : "Not explained yet"}`}
              className="flex min-h-7 flex-col gap-0.5 rounded-[var(--radius-sm)] px-2.5 py-1 text-sm focus-visible:outline-2 focus-visible:outline-[var(--ring)] focus-visible:outline-offset-2"
            >
              <span className="flex items-center justify-between gap-2">
                <span className="text-foreground">{row.name}</span>
                <span className="inline-flex items-center gap-2">
                  <LevelBar level={row.level} />
                  <span className="tabular-nums text-muted-foreground">{row.level}/{MAX_LEVEL}</span>
                </span>
              </span>
              <span className={cn("break-words", row.quote ? "text-foreground" : "text-muted-foreground")} data-slot="copilot-understanding-quote">
                {row.quote ? `“${row.quote}”` : "Not explained yet"}
              </span>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

/** five segments, filled up to the level — neutral ink, never the attention colour */
function LevelBar({ level }: { level: number }) {
  return (
    <span aria-hidden className="inline-flex gap-0.5" data-slot="copilot-level-bar">
      {Array.from({ length: MAX_LEVEL }, (_, i) => (
        <span key={i} data-on={i < level || undefined} className={cn("h-1.5 w-3 rounded-full", i < level ? "bg-foreground" : "bg-[var(--border-strong)]")} />
      ))}
    </span>
  );
}

/** HOW-126: answered and skipped questions, newest first, each collapsed to its answer */
function EarlierQuestions({ copilot, boxes, decisions, onPin }: { copilot: CopilotView | null; boxes: readonly BoxRef[]; decisions: readonly Decision[]; onPin?: (pin: PinRequest) => Promise<string | null> }) {
  const earlier = earlierQuestions(copilot);
  return (
    <div className="flex flex-col gap-1" data-slot="copilot-earlier">
      <SectionLabel as="h3" className="border-b border-border pb-1.5">Earlier questions</SectionLabel>
      {earlier.length === 0 ? (
        <p className="m-0 py-1 text-sm text-muted-foreground">None yet. Press Question my drawing and your answers collect here.</p>
      ) : (
        <ul role="list" className="m-0 flex list-none flex-col gap-1 p-0">
          {earlier.map((x) => (
            <li key={`${x.generation}-${x.visit}`} data-slot="copilot-exchange">
              <details className="rounded-[var(--radius-sm)] text-sm">
                <summary className="cursor-pointer rounded-[var(--radius-sm)] px-2.5 py-1 text-foreground hover:bg-[color-mix(in_srgb,var(--fg)_6%,transparent)] focus-visible:outline-2 focus-visible:outline-[var(--ring)] focus-visible:outline-offset-2">{x.question}</summary>
                <p className={cn("m-0 px-2.5 pb-1.5 pt-0.5", x.answer?.kind === "answer" ? "text-foreground" : "text-muted-foreground")} data-slot="copilot-exchange-answer">{answerWords(x)}</p>
                {x.decision && x.answer?.kind === "answer" && (
                  <PinAsDecision exchange={x} boxes={boxes} pinned={decisions.some((d) => d.copilot?.generation === x.generation && d.copilot.visit === x.visit)} onPin={onPin} />
                )}
              </details>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

/** HOW-126 (CP-5): a co-pilot park that is NOT its quiet question — what it is and what to do */
function CopilotParkNotice({ copilot, onRetry }: { copilot: CopilotView; onRetry?: () => void }) {
  const park = copilot.park!;
  return (
    <div role="status" data-slot="copilot-park" data-code={park.code ?? undefined} className="flex flex-col gap-1.5 rounded-[var(--radius)] border border-[var(--border-strong)] p-3 text-sm">
      <p className="m-0 font-medium text-foreground">{park.label}: {park.title}</p>
      {park.hint && <p className="m-0 text-muted-foreground">{park.hint}</p>}
      <span className="flex flex-wrap items-center gap-2">
        {park.retry && onRetry && <Button size="sm" variant="outline" onClick={onRetry} data-slot="copilot-retry"><RotateCw aria-hidden />Retry this step</Button>}
        <a href={`/run/${encodeURIComponent(copilot.run_id)}`} className="inline-flex min-h-6 items-center text-foreground underline underline-offset-2" data-slot="copilot-open-run">Open the co-pilot's run</a>
      </span>
    </div>
  );
}

/** HOW-131 (CP-9): Pin as decision, on an exchange whose answer the co-pilot said settled something */
function PinAsDecision({ exchange, boxes, pinned, onPin }: { exchange: CopilotExchange; boxes: readonly BoxRef[]; pinned: boolean; onPin?: (pin: PinRequest) => Promise<string | null> }) {
  const [draft, setDraft] = useState<{ text: string; boxes: string[] } | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  if (pinned) {
    return <p className="m-0 inline-flex items-center gap-1 px-2.5 pb-1.5 text-muted-foreground" data-slot="copilot-pinned"><Check aria-hidden className="size-3.5" />Pinned as a decision</p>;
  }
  if (!onPin) return null;
  if (!draft) {
    return (
      <div className="px-2.5 pb-1.5">
        <Button variant="outline" size="sm" data-slot="copilot-pin" onClick={() => { setError(null); setDraft(pinDraft(exchange, boxes)); }}><Pin aria-hidden />Pin as decision</Button>
      </div>
    );
  }
  const confirm = async () => {
    setBusy(true);
    const refused = await onPin({ text: draft.text.trim(), boxes: draft.boxes, copilot: { generation: exchange.generation, visit: exchange.visit } });
    setBusy(false);
    if (refused) setError(refused); else setDraft(null);
  };
  return (
    <form className="flex flex-col gap-2 px-2.5 pb-2" data-slot="copilot-pin-form" onSubmit={(e) => { e.preventDefault(); if (draft.text.trim() && !busy) void confirm(); }}>
      <p className="m-0 text-muted-foreground" data-slot="copilot-pin-context">The co-pilot heard: {exchange.decision}</p>
      <Label>Decision, in your words<Textarea rows={3} value={draft.text} onChange={(e) => setDraft({ ...draft, text: e.target.value })} /></Label>
      {boxes.length > 0 && (
        <fieldset className="m-0 flex flex-col gap-1 border-0 p-0">
          <legend className="p-0 text-sm text-muted-foreground">Applies to</legend>
          {boxes.map((b) => (
            <Checkbox key={b.slug} label={b.name} checked={draft.boxes.includes(b.slug)} onChange={(e) => setDraft({ ...draft, boxes: e.target.checked ? [...draft.boxes, b.slug] : draft.boxes.filter((s) => s !== b.slug) })} />
          ))}
        </fieldset>
      )}
      {error && <p className="m-0 text-foreground" role="alert" data-slot="copilot-pin-error">{error}</p>}
      <span className="flex flex-wrap justify-end gap-2">
        <Button type="button" variant="ghost" size="sm" disabled={busy} onClick={() => setDraft(null)}>Cancel</Button>
        <Button type="submit" variant="outline" size="sm" loading={busy} disabled={!draft.text.trim()} data-slot="copilot-pin-confirm">Pin decision</Button>
      </span>
    </form>
  );
}
