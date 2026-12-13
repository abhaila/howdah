/**
 * The Where lens on the canvas (HOW-116, T13; docs/designs/feature-canvas.md FC-6, FCD-7, FCD-9,
 * R7, R8; feature-canvas-s3.md "What this means for the build" → PR 2).
 *
 * `whereOverlay` turns the server's WhereView into the canvas host's two inputs: corner items
 * (one row of 24px Buttons per box, each with a Tooltip that states its rule in words) and marks
 * (shapes and captions the host draws over the drawing). FCD-9's vocabulary, exactly:
 *
 *   Claimed                 done glyph (`--status-done`, which IS `--fg-muted`), top-right
 *   In progress             running glyph
 *   Not built               hollow ring + a dashed 1px muted outline on the box
 *   Not built — run failed  failed glyph: the ONLY red on Review
 *   Not planned             the box veiled to 60%, in this lens only
 *   Off-slice               neutral badge "off-slice"
 *   Removed after build     a ghost dashed outline at its last place, captioned "removed" (R7)
 *   Drawn, not built        a dashed line along the arrow, captioned "not built"
 *   Built, not drawn        a 1px muted line between the two boxes' edges, captioned "not drawn"
 *   Link unproven           a muted "unproven" caption at the arrow's midpoint; the line unchanged
 *
 * S3 point 3 adds one neutral word on every box no building component claimed: "neighbour"
 * (a reused or external component named it, the R8 neighbour naming) or "not touched".
 *
 * A mark a still-running child gave is PROVISIONAL (FCD-3): the outlined form of the same glyph.
 * Present (FCD-5) keeps only built / drawn-not-built / built-not-drawn and nothing provisional.
 * Nothing here is ever amber, and every mark is also listed in words in the Review panel.
 */
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Tooltip } from "@/components/ui/tooltip";
import type { BoxMarker, BoxRef, Revision } from "../../../core/feature";
import type { WhereView } from "../../feature";
import { StatusGlyph } from "../status";
import type { Mark, OverlayItem } from "./excalidraw-host";

export type WhereMode = "review" | "present";

/** each marker's rule, in the operator's words — the Tooltip and the panel say the same thing */
export const MARKER_RULE: Record<BoxMarker, { word: string; rule: string }> = {
  claimed: { word: "Built", rule: "A change map says a part it built belongs to this box." },
  "in-progress": { word: "In progress", rule: "A run whose slice names this box has not finished." },
  "not-built": { word: "Not built", rule: "Every run whose slice names this box finished, and no change map claims it." },
  "not-built-run-failed": { word: "Not built: the run failed", rule: "Every run whose slice names this box failed." },
  "not-planned": { word: "Not planned", rule: "No slice names this box: an existing part, or one nobody planned." },
  "off-slice": { word: "Off-slice", rule: "A part claims this box, but its run's slice does not name it." },
};
export const TOUCH_RULE = {
  neighbour: { word: "Reached as a neighbour", rule: "No part was built here, but a change map names it as a neighbour it uses." },
  untouched: { word: "Not touched", rule: "No change map names this box at all." },
} as const;
export const LINK_RULE = {
  "drawn-not-built": { word: "Not built", rule: "Drawn, not built: every run naming either end finished, and no change map shows this link." },
  "built-not-drawn": { word: "Not drawn", rule: "Built, not drawn: a change map joins these two boxes, and no bound link does." },
  "link-unproven": { word: "Unproven", rule: "Link unproven: no single change map can show it — its ends were built by different runs, or a map only named a neighbour." },
  removed: { word: "Removed", rule: "Box removed after build: a part claims a box the latest approved drawing no longer has." },
} as const;

const GLYPH: Partial<Record<BoxMarker, "done" | "running" | "queued" | "failed-terminal">> = {
  claimed: "done", "in-progress": "running", "not-built": "queued", "not-built-run-failed": "failed-terminal",
};
/** one glyph per box: the in-progress, failure or not-built state outranks a claim beside it */
const GLYPH_ORDER: BoxMarker[] = ["not-built-run-failed", "in-progress", "not-built", "claimed"];

function Rule({ title, rule, extra }: { title: string; rule: string; extra?: string }) {
  return (
    <span className="flex max-w-72 flex-col gap-0.5">
      <span className="font-medium">{title}</span>
      <span className="text-muted-foreground">{rule}</span>
      {extra && <span className="text-muted-foreground">{extra}</span>}
    </span>
  );
}

/** a caption on the canvas: a 24px neutral Button whose Tooltip states the rule (FCD-9) */
export function Caption({ word, rule, label, onActivate }: { word: string; rule: string; label: string; onActivate?: () => void }) {
  return (
    <Tooltip side="top" content={<Rule title={label} rule={rule} />}>
      <Button variant="outline" size="sm" className="h-6 px-1.5 text-xs text-muted-foreground" aria-label={`${label}: ${word}. ${rule}`} data-slot="where-caption-button" onClick={onActivate}>{word}</Button>
    </Tooltip>
  );
}

function BoxMarks({ box, markers, touch, provisional, still, mode, onSelect }: {
  box: BoxRef; markers: readonly BoxMarker[]; touch: "claimed" | "neighbour" | "untouched"; provisional: boolean; still: number; mode: WhereMode; onSelect?: (slug: string) => void;
}) {
  const top = GLYPH_ORDER.find((m) => markers.includes(m));
  const present = mode === "present";
  const glyphMarker = present ? (markers.includes("claimed") && !provisional ? "claimed" : undefined) : top;
  const glyph = glyphMarker ? GLYPH[glyphMarker] : undefined;
  const offSlice = !present && markers.includes("off-slice");
  const quiet = !present && !markers.includes("claimed") && !markers.includes("in-progress") ? TOUCH_RULE[touch === "neighbour" ? "neighbour" : "untouched"] : null;
  if (!glyph && !offSlice && !quiet) return null;
  const pending = provisional && !present ? `Provisional: ${still === 1 ? "1 run is" : `${still} runs are`} still building.` : undefined;
  const select = () => onSelect?.(box.slug);
  return (
    <span className="inline-flex items-center gap-1" data-slot="where-box" data-box={box.slug}>
      {glyph && glyphMarker && (
        <Tooltip side="right" content={<Rule title={`${box.name}: ${MARKER_RULE[glyphMarker].word}`} rule={MARKER_RULE[glyphMarker].rule} extra={pending} />}>
          <Button variant="outline" size="icon-sm" aria-label={`${box.name}: ${MARKER_RULE[glyphMarker].word}. ${MARKER_RULE[glyphMarker].rule}${pending ? ` ${pending}` : ""}`}
            data-slot="where-glyph" data-marker={glyphMarker} data-provisional={pending ? "true" : undefined}
            className={pending ? "border-dashed border-muted-foreground bg-transparent" : undefined} onClick={select}>
            <StatusGlyph status={glyph} />
          </Button>
        </Tooltip>
      )}
      {offSlice && (
        <Tooltip side="right" content={<Rule title={`${box.name}: Off-slice`} rule={MARKER_RULE["off-slice"].rule} />}>
          <Button variant="ghost" size="sm" className="h-6 px-0" aria-label={`${box.name}: Off-slice. ${MARKER_RULE["off-slice"].rule}`} data-slot="where-off-slice" onClick={select}>
            <Badge variant="outline">off-slice</Badge>
          </Button>
        </Tooltip>
      )}
      {quiet && (
        <Tooltip side="right" content={<Rule title={`${box.name}: ${quiet.word}`} rule={quiet.rule} extra={markers.includes("not-planned") ? MARKER_RULE["not-planned"].rule : undefined} />}>
          <Button variant="outline" size="sm" className="h-6 px-1.5 text-xs text-muted-foreground" aria-label={`${box.name}: ${quiet.word}. ${quiet.rule}`} data-slot="where-touch" data-touch={touch} onClick={select}>
            {touch === "neighbour" ? "neighbour" : "not touched"}
          </Button>
        </Tooltip>
      )}
    </span>
  );
}

export interface WhereDrawing {
  overlay: OverlayItem[];
  marks: Mark[];
}

const NAME = (rev: Pick<Revision, "boxes">, slug: string) => rev.boxes.find((b) => b.slug === slug)?.name ?? slug;

/**
 * The lens over a revision's boxes and links. `onSelect` is a box's (or a caption's) way into the
 * panel. In `present` mode only built / drawn-not-built / built-not-drawn survive (FCD-5).
 */
export function whereOverlay(where: WhereView, rev: Pick<Revision, "boxes" | "links">, mode: WhereMode = "review", onSelect?: (slug: string) => void): WhereDrawing {
  const overlay: OverlayItem[] = [];
  const marks: Mark[] = [];
  const present = mode === "present";
  for (const b of rev.boxes) {
    const w = where.boxes[b.slug];
    if (!w) continue;
    const node = <BoxMarks box={b} markers={w.markers} touch={w.touch} provisional={w.provisional} still={where.stillBuilding} mode={mode} onSelect={onSelect} />;
    if (present ? w.markers.includes("claimed") && !w.provisional : true) overlay.push({ elementId: b.element_id, node });
    if (present) continue;
    if (w.markers.includes("not-planned")) marks.push({ id: `dim-${b.slug}`, kind: "dim", elementId: b.element_id, label: `${b.name}: not planned` });
    if (w.markers.includes("not-built")) marks.push({ id: `nb-${b.slug}`, kind: "dashed-outline", elementId: b.element_id, label: `${b.name}: not built` });
  }
  const linkName = (from: string, to: string) => `${NAME(rev, from)} → ${NAME(rev, to)}`;
  for (const l of where.links) {
    const label = linkName(l.from, l.to);
    if (l.marker === "drawn-not-built")
      marks.push({ id: `dnb-${l.element_id}`, kind: "path-dash", elementId: l.element_id, label: `${label}: drawn, not built`, caption: <Caption word="not built" rule={LINK_RULE["drawn-not-built"].rule} label={label} /> });
    else if (l.marker === "link-unproven" && !present)
      marks.push({ id: `unp-${l.element_id}`, kind: "caption", elementId: l.element_id, label: `${label}: unproven`, caption: <Caption word="unproven" rule={LINK_RULE["link-unproven"].rule} label={label} /> });
  }
  const elementOf = new Map(rev.boxes.map((b) => [b.slug, b.element_id]));
  for (const s of where.builtNotDrawn) {
    const a = elementOf.get(s.from), z = elementOf.get(s.to);
    if (!a || !z) continue;
    const label = linkName(s.from, s.to);
    marks.push({ id: `bnd-${s.from}-${s.to}`, kind: "edge-line", between: [a, z], label: `${label}: built, not drawn`, caption: <Caption word="not drawn" rule={LINK_RULE["built-not-drawn"].rule} label={label} /> });
  }
  if (!present) {
    for (const u of where.unprovenArrows) {
      const label = linkName(u.from, u.to);
      marks.push({ id: `unpa-${u.element_id}`, kind: "caption", elementId: u.element_id, label: `${label}: unproven`, caption: <Caption word="unproven" rule={LINK_RULE["link-unproven"].rule} label={`${label} (an arrow you did not bind)`} /> });
    }
    for (const g of where.ghosts) {
      if (!g.rect) continue;
      marks.push({ id: `ghost-${g.slug}`, kind: "ghost", rect: g.rect, label: `${g.name}: removed after build`, caption: <Caption word="removed" rule={LINK_RULE.removed.rule} label={g.name} /> });
    }
  }
  return { overlay, marks };
}
