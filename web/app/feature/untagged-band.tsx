/**
 * The untagged figure and the two lanes, always on (HOW-116; feature-canvas-s3.md "How should
 * the lens show it" points 1 and 2; docs/designs/feature-canvas.md FC-5, the 2026-12-13 note
 * "Boxes are drawn at the operator's level").
 *
 * A band at the foot of the canvas region — NOT in the panel, so a closed drawer at 1024px never
 * hides it, and never behind a toggle. For each change (child run with a change map), one line:
 * "4 of 9 parts of this change have no box (44%)", counted in COMPONENTS from the tags as given
 * (`none` and unassigned together). A change map has no line counts per part, so components are
 * the unit; the tooltip says so. Nothing is filled in by matching names.
 *
 * Then two lanes, both ALWAYS drawn, empty or not: "How we check it" (none_kind `check`: tests
 * and stand-ins) and "Behind the scenes" (`internal`: helpers, wiring, docs, settings text). The
 * lane is the report's `none_kind`, never guessed from a file name. A `none` with no lane (an
 * older report) is its own row, and UNASSIGNED — no tag, or a slug no revision had — is a gap
 * with a dashed border, never filed into a lane, and kept apart from outside-the-picture.
 *
 * Present (FCD-5) keeps the figure lines and drops the lanes and the gap rows. The band takes at
 * most 40% of the canvas region and scrolls inside that, so the picture is never squeezed out.
 */
import { ScrollPane } from "@/components/ui/scroll-pane";
import { Truncate } from "@/components/ui/truncate";
import { untaggedLine, type Claim, type OutsideClaim } from "../../../core/feature";
import type { WhereView } from "../../feature";

const nameOf = (where: WhereView, c: Claim) => where.components[c.run]?.[c.component]?.label ?? c.component;

function Lane({ title, hint, items, where, gap = false, slot }: { title: string; hint: string; items: readonly Claim[]; where: WhereView; gap?: boolean; slot: string }) {
  return (
    <section aria-label={title} data-slot={slot} data-count={items.length}
      className={`flex min-w-0 flex-1 basis-40 flex-col gap-1 rounded-[var(--radius)] border px-2 py-1.5 ${gap ? "border-dashed border-muted-foreground" : "border-border"}`}>
      <h3 className="m-0 flex items-baseline justify-between gap-2 text-xs font-semibold text-foreground" aria-description={hint}>
        <span>{title}</span><span className="tabular-nums text-muted-foreground">{items.length}</span>
      </h3>
      {items.length === 0 ? <p className="m-0 text-xs text-muted-foreground">Nothing here</p> : (
        <ul className="m-0 flex list-none flex-col p-0 text-xs text-muted-foreground">
          {items.slice(0, 4).map((c) => <li key={`${c.run}/${c.component}`} className="min-w-0"><Truncate>{nameOf(where, c)}</Truncate></li>)}
          {items.length > 4 && <li>and {items.length - 4} more, listed in the panel</li>}
        </ul>
      )}
    </section>
  );
}

export function UntaggedBand({ where, present = false }: { where: WhereView; present?: boolean }) {
  const lane = (k: OutsideClaim["lane"]) => where.outsidePicture.filter((c) => c.lane === k);
  const noLane = lane(null);
  return (
    // at most 40% of the canvas region: at 1024px the picture keeps the room, and the band
    // scrolls on its own (a focus stop only while it overflows) rather than squeezing it
    <ScrollPane label="Work with no box" className="max-h-[40%] flex-none border-t border-border">
    <section aria-label="Work with no box" data-slot="untagged-band" className="flex flex-col gap-2 px-3 py-2">
      <div className="flex flex-col gap-0.5" data-slot="untagged-figures">
        {where.untagged.length === 0 ? (
          <p className="m-0 text-sm text-muted-foreground">No change map yet, so nothing to count.</p>
        ) : where.untagged.map((u) => (
          <p key={u.run} className="m-0 flex min-w-0 items-baseline gap-2 text-sm" data-slot="untagged-figure" data-run={u.run}>
            <Truncate className="min-w-0 max-w-[45%] shrink text-muted-foreground">{where.runs[u.run]?.name ?? u.run}</Truncate>
            <span className="text-foreground">{untaggedLine(u)}</span>
          </p>
        ))}
        {where.untagged.length > 0 && <p className="m-0 text-xs text-muted-foreground">Counted in parts of each change map, from the tags the run gave. A part tagged none and a part with no box both count.</p>}
      </div>
      {!present && (
        <div className="flex flex-wrap gap-2" data-slot="untagged-lanes">
          <Lane slot="lane-check" title="How we check it" hint="Tests and test stand-ins: parts the run said have no box and are there to check the work." items={lane("check")} where={where} />
          <Lane slot="lane-internal" title="Behind the scenes" hint="Helpers, wiring, documentation and settings text: parts the run said have no box and do the work out of sight." items={lane("internal")} where={where} />
          {noLane.length > 0 && <Lane slot="lane-none" title="Outside the picture, lane not given" hint="The run said these have no box but did not say which lane: an older report." items={noLane} where={where} />}
          {where.unassigned.length > 0 && <Lane slot="lane-unassigned" gap title="Not tagged" hint="A gap: the run gave no box, or a box no drawing ever had. Not filed into either lane." items={where.unassigned} where={where} />}
        </div>
      )}
    </section>
    </ScrollPane>
  );
}
