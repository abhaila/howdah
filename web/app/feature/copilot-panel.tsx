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
 */
import { useEffect, useRef, useState } from "react";
import { Check } from "lucide-react";
import { Button } from "@/components/ui/button";
import { SectionLabel } from "@/components/ui/section-label";
import { Skeleton } from "@/components/ui/skeleton";
import { cn } from "@/lib/utils";
import { gapCounts, PICTURE_KINDS, QUESTION_KINDS, type PictureGap, type PictureKind, type Scene } from "../../../core/feature";

export const COPILOT_LIST = "copilot-list";

export function CopilotPanel({ gaps, scene, selected, onSelect }: {
  gaps: readonly PictureGap[];
  /** the live drawing, or null while it loads */
  scene: Scene | null;
  selected: PictureKind | null;
  onSelect: (kind: PictureKind | null) => void;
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
          {QUESTION_KINDS.map((q) => (
            <li key={q.kind} className="flex min-h-7 flex-col justify-center px-2.5 py-1 text-sm text-foreground">
              <span>{q.label}</span>
              <span className="text-muted-foreground">not asked yet</span>
            </li>
          ))}
        </ul>
      </div>
    </section>
  );
}
