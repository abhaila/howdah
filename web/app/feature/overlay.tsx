/**
 * The Build tab's status glyphs (HOW-114, DT4; FCD-7, FCD-10).
 *
 * One 24px button per bound box that has runs: the MOST URGENT run's glyph (core/feature.ts
 * `rollupStatus`, the Runs list's order — waiting on you > failed > running > queued > done)
 * and a muted "×N" when there are several. A Tooltip on hover AND focus lists every run with
 * its own glyph. Activating it opens the most urgent run — at `#needs-input` when it is waiting
 * on you, so the ask is one press away (FCD-4).
 *
 * These are the APP's own React nodes, handed to the canvas host as `overlay` items; the host
 * only positions them, by a direct style write. They are never scene elements, never saved and
 * never dragged, so they cannot change the scene hash or trigger an autosave
 * (overlay.test.tsx proves it).
 */
import { Button } from "@/components/ui/button";
import { Tooltip } from "@/components/ui/tooltip";
import { navigate } from "@/lib/nav";
import { byUrgency, rollupStatus, type BoxRef } from "../../../core/feature";
import type { FeatureRunView } from "../../feature";
import { STATUS_LABEL, StatusGlyph } from "../status";
import type { OverlayItem } from "./excalidraw-host";

/** where a run opens: its ask, when it is waiting on you */
export const runHref = (r: Pick<FeatureRunView, "id" | "status">) => `/run/${encodeURIComponent(r.id)}${r.status === "needs-input" ? "#needs-input" : ""}`;

export function BoxGlyph({ name, runs, onOpen = navigate }: { name: string; runs: readonly FeatureRunView[]; onOpen?: (href: string) => void }) {
  const ordered = byUrgency(runs);
  const roll = rollupStatus(ordered.map((r) => r.status));
  const top = ordered[0];
  if (!roll || !top) return null;
  const label = `${name}: ${STATUS_LABEL[roll.status]}${roll.count > 1 ? `, ${roll.count} runs` : ""}. Opens ${top.name}.`;
  return (
    <Tooltip
      side="right"
      content={
        <span className="flex flex-col gap-1">
          <span className="font-medium">{name}</span>
          {ordered.map((r) => (
            <span key={r.id} className="inline-flex items-center gap-1.5"><StatusGlyph status={r.status} />{r.name}<span className="text-muted-foreground">· {STATUS_LABEL[r.status]}</span></span>
          ))}
        </span>
      }
    >
      <Button variant="outline" size="icon-sm" aria-label={label} data-slot="box-glyph" data-status={roll.status} className={roll.count > 1 ? "w-auto gap-1 px-1.5" : undefined} onClick={() => onOpen(runHref(top))}>
        <StatusGlyph status={roll.status} />
        {roll.count > 1 && <span className="text-xs tabular-nums text-muted-foreground">×{roll.count}</span>}
      </Button>
    </Tooltip>
  );
}

/**
 * The overlay for a revision's boxes: one item per bound box with at least one run, placed on
 * the box's element. Boxes with no runs get nothing — an empty glyph would say "queued".
 */
export function buildOverlay(boxes: readonly BoxRef[], runs: readonly FeatureRunView[], onOpen?: (href: string) => void): OverlayItem[] {
  const out: OverlayItem[] = [];
  for (const b of boxes) {
    const mine = runs.filter((r) => r.boxes.includes(b.slug));
    if (mine.length === 0) continue;
    out.push({ elementId: b.element_id, node: <BoxGlyph name={b.name} runs={mine} onOpen={onOpen} /> });
  }
  return out;
}
