/**
 * The plan, at the top of the Feature page's panel after Approve (HOW-115; docs/designs/
 * feature-canvas.md FCD-3 "After Approve", FCD-4, DT6).
 *
 * Approve claims the plan run in the feature log and starts it (web/feature.ts
 * `claimAndLaunchPlan`). This block says where that stands, on both tabs, first thing:
 *
 *   starting   "Starting the plan…" (muted) — the claim is younger than a minute
 *   unknown    "Launch did not start" + Retry — the claim stands and no run log ever appeared;
 *              Retry posts `/launch {retry: true}`, the same function the CLI's `--retry` runs
 *   launched   ONE row that is a link to the plan run. While it waits on you the row carries the
 *              amber glyph and parkSummary()'s words for what it is asking, and opens the run at
 *              `#needs-input` — the real approval card, never a copy of it (FCD-4). `A` does the
 *              same from anywhere on the page.
 *
 * While the plan's proposal is open the boxes each slice names are ringed on the canvas (the
 * screen hands `outlines` to the host); this block lists the slices, and selecting one makes its
 * boxes' rings solid. A slice that names no box says so — `none` is allowed and never forced (S3).
 * Nothing here is amber but the ask.
 */
import { useState } from "react";
import { RotateCw } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Kbd } from "@/components/ui/kbd";
import { useListKeys } from "@/components/ui/panel";
import { Row } from "@/components/ui/row";
import { Truncate } from "@/components/ui/truncate";
import { latestRevision } from "../../../core/feature";
import type { FeatureRunView, FeatureView, ProposedSlice } from "../../feature";
import { FieldError, Hint, Section } from "../screens/frame";
import { STATUS_LABEL, StatusGlyph } from "../status";
import { runHref } from "./overlay";
import { postFeature } from "./use-feature";

/** the plan run as the page knows it: from the feature's own runs, by the claimed id */
export function planRunOf(view: FeatureView): FeatureRunView | null {
  const id = view.launch?.run_id;
  return id ? view.runs.find((r) => r.id === id) ?? null : null;
}

/** the names of the boxes a slice changes, as the drawing calls them */
export function sliceBoxNames(view: FeatureView, s: ProposedSlice): string[] {
  const names = new Map([...(latestRevision(view.state)?.boxes ?? []), ...view.state.boxes].map((b) => [b.slug, b.name]));
  return s.boxes.map((slug) => names.get(slug) ?? slug);
}

export interface PlanStatusProps {
  view: FeatureView;
  /** the slice whose boxes are ringed solid, or null */
  selectedSlice: string | null;
  onSelectSlice: (id: string | null) => void;
  onChanged: () => Promise<unknown>;
}

export function PlanStatus({ view, selectedSlice, onSelectSlice, onChanged }: PlanStatusProps) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const slices = view.proposal?.slices ?? [];
  const keys = useListKeys({
    ids: slices.map((s) => s.id), selected: selectedSlice, name: "proposed slice",
    onSelect: (id) => onSelectSlice(id === selectedSlice ? null : id),
  });
  const launch = view.launch;
  if (!launch) return null;
  const run = planRunOf(view);

  const retry = async () => {
    setBusy(true); setError(null);
    try {
      const r = await postFeature(view.id, "/launch", { retry: true });
      if (!r.ok) { setError(r.error); return; }
      await onChanged();
    } finally {
      setBusy(false);
    }
  };

  return (
    <Section title="Plan">
      <div className="flex flex-col gap-3" data-slot="plan-status" data-launch={launch.state}>
        {error && <FieldError>{error}</FieldError>}
        {launch.state === "unknown" ? (
          <div className="flex flex-col gap-2" data-slot="launch-unknown">
            <p className="m-0 text-sm font-medium text-foreground">Launch did not start</p>
            <Hint>Revision {launch.revision}'s plan was claimed, but its run never started. Retry starts it; it is the only plan this revision gets.</Hint>
            <Button variant="outline" size="sm" className="self-start" loading={busy} onClick={() => void retry()}><RotateCw aria-hidden />Retry</Button>
          </div>
        ) : launch.state === "starting" || !run ? (
          <Hint>Starting the plan for revision {launch.revision}…</Hint>
        ) : (
          <Row
            className="grid min-h-8 grid-cols-[16px_minmax(0,1fr)] items-center gap-x-2 px-2 py-1.5 text-sm no-underline"
            href={runHref(run)} needsInput={run.status === "needs-input"} data-slot="plan-ask"
            aria-label={run.status === "needs-input" ? `The plan is waiting on you: ${view.planAsk?.title ?? STATUS_LABEL[run.status]} Opens it in the plan run.` : `The plan: ${STATUS_LABEL[run.status]}. Opens the plan run.`}
          >
            <StatusGlyph status={run.status} />
            <span className="flex min-w-0 flex-col">
              <Truncate className="text-foreground">{run.status === "needs-input" ? view.planAsk?.title ?? "The plan is waiting on you." : run.name}</Truncate>
              <span className="inline-flex items-center gap-1.5 text-xs text-muted-foreground">
                {run.status === "needs-input" ? <>{view.planAsk?.label ?? STATUS_LABEL[run.status]} · in the plan run <Kbd keys="a" decorative /></> : <>{STATUS_LABEL[run.status]} · revision {launch.revision}</>}
              </span>
            </span>
          </Row>
        )}
        {slices.length > 0 && (
          <div className="flex flex-col gap-1" data-slot="proposed-slices">
            <p className="m-0 text-sm text-muted-foreground">Proposed slices, ringed on the drawing</p>
            {/* ONE tab stop: J/K and the arrows move through them; selecting rings that slice's boxes solid */}
            <div ref={keys.ref} onKeyDown={keys.onKeyDown} role="list" aria-label="Proposed slices" className="flex flex-col">
              {slices.map((s) => {
                const names = sliceBoxNames(view, s);
                return (
                  <div role="listitem" key={s.id} className="border-b border-border py-0.5">
                    <Row className="flex min-h-8 w-full min-w-0 flex-col items-start px-2 py-1 text-left text-sm" selected={selectedSlice === s.id} aria-pressed={selectedSlice === s.id} data-slice={s.id}
                      onClick={() => onSelectSlice(selectedSlice === s.id ? null : s.id)}
                      aria-label={`${s.title}: ${names.length ? `changes ${names.join(", ")}` : "changes no box"}${selectedSlice === s.id ? ", its boxes are highlighted" : ""}`}>
                      <Truncate className="w-full text-foreground">{s.title}</Truncate>
                      <span className="text-xs text-muted-foreground">{names.length ? `Changes ${names.join(", ")}` : "Changes no box"}</span>
                    </Row>
                  </div>
                );
              })}
            </div>
          </div>
        )}
      </div>
    </Section>
  );
}
