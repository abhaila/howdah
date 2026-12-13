/**
 * The Review tab's side panel (HOW-116, T13; docs/designs/feature-canvas.md FCD-1, FCD-3, FCD-9,
 * FC-6, FC-7, R7, R8, R16; feature-canvas-s3.md → PR 2).
 *
 * FCD-1's order: the one summary sentence ("6 of 7 boxes built · 1 drawn link missing · 2
 * unassigned"), then the Where lens — every marker on the canvas said again in words, so nothing
 * is colour- or shape-only (FCD-9) — then what has no place on the canvas: outside the picture by
 * lane, unassigned as a gap, finished runs with no change map ("Map this change", FCD-3), the
 * decisions pinned to each box (FC-7), and the map proof under each claim (phase 2c).
 *
 * HOW-117 (3a) adds the lens picker: Where (this panel, unchanged) and Proof (`proof-lens.tsx`,
 * the feature's flows and their QA runs). `ReviewLenses` is the picker; Proof is open before the
 * first approval too, because a flow is written and run against the running app, not the drawing.
 *
 * THE MAP PROOF (2c) is fetched from its own route when Review opens, because an extraction is
 * seconds of work the page's poll must never wait on. Each claim shows the map's own tier,
 * verbatim, and never a stronger one; each workspace is covered on its own (R16), and the page
 * says once that links between repos are not proven here.
 */
import { useEffect, useState } from "react";
import { Tabs, tabPanelProps } from "@/components/ui/tabs";
import { Row } from "@/components/ui/row";
import { Skeleton } from "@/components/ui/skeleton";
import { Truncate } from "@/components/ui/truncate";
import { isTerminal, TIER_WORDS, type BoxRef, type Claim, type MapTier, type Revision } from "../../../core/feature";
import type { FeatureView, WhereView } from "../../feature";
import type { FeatureProof, ProofClaim } from "../../feature-proof";
import { STATUS_LABEL, StatusGlyph } from "../status";
import { Hint, Section } from "../screens/frame";
import { LINK_RULE, MARKER_RULE, TOUCH_RULE } from "./where";
import { ProofLens } from "./proof-lens";

const LIST = "m-0 flex list-none flex-col gap-1 p-0 text-sm";

export type ProofLoad = { kind: "loading" } | { kind: "ready"; proof: FeatureProof } | { kind: "error"; message: string };

/** the 2c proof, loaded once per Review visit (and again when a run finishes) */
export function useProof(id: string, active: boolean, finished: number): ProofLoad | null {
  const [load, setLoad] = useState<ProofLoad | null>(null);
  useEffect(() => {
    if (!active) return;
    let live = true;
    setLoad((l) => (l?.kind === "ready" ? l : { kind: "loading" }));
    void fetch(`/api/features/${encodeURIComponent(id)}/proof`)
      .then(async (r) => (r.ok ? { kind: "ready" as const, proof: (await r.json()) as FeatureProof } : { kind: "error" as const, message: `The server answered ${r.status}.` }))
      .catch(() => ({ kind: "error" as const, message: "The viewer's server did not answer." }))
      .then((l) => { if (live) setLoad(l); });
    return () => { live = false; };
  }, [id, active, finished]);
  return load;
}

const tierLine = (t: MapTier | null) => (t ? TIER_WORDS[t] : "no map entity");

function ClaimRow({ where, c, proof }: { where: WhereView; c: Claim; proof: ProofClaim | undefined }) {
  const comp = where.components[c.run]?.[c.component];
  return (
    <li className="flex min-w-0 flex-col" data-slot="where-claim">
      <span className="flex min-w-0 items-baseline gap-1.5">
        <Truncate className="text-foreground">{comp?.label ?? c.component}</Truncate>
        <Truncate className="shrink-[2] text-xs text-muted-foreground">{where.runs[c.run]?.name ?? c.run}</Truncate>
      </span>
      {proof && <span className="text-xs text-muted-foreground" data-slot="claim-tier" data-tier={proof.weakest ?? "none"}>Map: {proof.reason ? `not checked: ${proof.reason}` : tierLine(proof.weakest)}</span>}
    </li>
  );
}

function linkWord(marker: WhereView["links"][number]["marker"]): string {
  if (marker === "built") return "Built";
  if (marker === "pending") return "Waiting on its runs";
  if (marker === "drawn-not-built") return "Drawn, not built";
  return "Unproven";
}

export interface ReviewPanelProps {
  view: FeatureView;
  where: WhereView;
  rev: Revision;
  proof: ProofLoad | null;
  /** select a box on the canvas (FC-2: every marker is reachable from the panel) */
  onShowBox?: (box: BoxRef) => void;
}

export type ReviewLens = "where" | "proof";
const LENSES = [{ value: "where", label: "Where" }, { value: "proof", label: "Proof" }];

/** HOW-117: the lens picker over the Review panel — Where (HOW-116) and Proof (flows, QA runs) */
export function ReviewLenses({ view, where, rev, proof, onShowBox, onChanged, emptyWhere }: Omit<ReviewPanelProps, "where" | "rev"> & {
  where: WhereView | null;
  rev: Revision | null;
  onChanged: () => unknown;
  /** what Where says before there is anything to compare */
  emptyWhere: React.ReactNode;
}) {
  const [lens, setLens] = useState<ReviewLens>("where");
  return (
    <div className="flex flex-col gap-4" data-slot="review-lenses">
      <Tabs label="Review lens" panel="review-lens" value={lens} onValueChange={(v) => setLens(v as ReviewLens)} items={LENSES} />
      <div {...tabPanelProps("review-lens", lens)}>
        {lens === "proof" ? <ProofLens view={view} onChanged={onChanged} />
          : where && rev ? <ReviewPanel view={view} where={where} rev={rev} proof={proof} onShowBox={onShowBox} />
          : emptyWhere}
      </div>
    </div>
  );
}

export function ReviewPanel({ view, where, rev, proof, onShowBox }: ReviewPanelProps) {
  const name = (slug: string) => rev.boxes.find((b) => b.slug === slug)?.name ?? view.state.boxes.find((b) => b.slug === slug)?.name ?? slug;
  const finished = Object.values(where.runs).filter((r) => isTerminal(r.status));
  const proofFor = (c: Claim) => (proof?.kind === "ready" ? proof.proof.groups.flatMap((g) => g.claims).find((p) => p.run === c.run && p.component === c.component) : undefined);
  const compName = (c: Claim) => where.components[c.run]?.[c.component]?.label ?? c.component;
  const claimList = (items: readonly Claim[], label: string) => (
    <ul className={LIST} aria-label={label}>
      {items.map((c) => <ClaimRow key={`${c.run}/${c.component}`} where={where} c={c} proof={undefined} />)}
    </ul>
  );

  if (finished.length === 0) {
    return (
      <div className="flex flex-col gap-6" data-slot="review-panel">
        <Section title="Where"><Hint>Nothing to compare yet: no run has finished.</Hint>{where.stillBuilding > 0 && <Hint>{where.stillBuilding === 1 ? "1 run is" : `${where.stillBuilding} runs are`} still building.</Hint>}</Section>
      </div>
    );
  }

  const lanes = [
    { key: "check" as const, title: "How we check it", hint: "Tests and test stand-ins." },
    { key: "internal" as const, title: "Behind the scenes", hint: "Helpers, wiring, documentation and settings text." },
    { key: null, title: "Outside the picture, lane not given", hint: "The run said these have no box but not which lane (an older report)." },
  ];

  return (
    <div className="flex flex-col gap-6" data-slot="review-panel">
      <p className="m-0 text-md font-medium text-foreground" data-slot="where-summary">{where.summary}</p>
      {where.stillBuilding > 0 && <Hint>{where.stillBuilding === 1 ? "1 run is" : `${where.stillBuilding} runs are`} still building: their marks are provisional (outlined).</Hint>}

      <Section title="Where" description="Where the built work sits on the approved drawing, read only from the tags the runs gave.">
        <ul className="m-0 flex list-none flex-col gap-2 p-0" aria-label="Boxes" data-slot="where-boxes">
          {rev.boxes.map((b) => {
            const w = where.boxes[b.slug];
            if (!w) return null;
            const words = w.markers.map((m) => MARKER_RULE[m].word);
            if (!w.markers.includes("claimed") && !w.markers.includes("in-progress")) words.push(TOUCH_RULE[w.touch === "neighbour" ? "neighbour" : "untouched"].word);
            return (
              <li key={b.slug} className="flex flex-col gap-1" data-slot="where-box-row" data-box={b.slug}>
                <Row className="flex min-h-8 w-full min-w-0 items-center gap-2 px-2 text-left text-sm" onClick={() => onShowBox?.(b)} aria-label={`${b.name}: ${words.join(", ")}${w.provisional ? ", provisional" : ""}. Show it on the drawing.`}>
                  <Truncate className="min-w-0 flex-1 font-medium text-foreground">{b.name}</Truncate>
                  <span className="shrink-0 text-xs text-muted-foreground">{words.join(" · ")}{w.provisional ? " · provisional" : ""}</span>
                </Row>
                {w.claims.length > 0 && (
                  <ul className={`${LIST} pl-4`} aria-label={`Parts claiming ${b.name}`}>
                    {w.claims.map((c) => <ClaimRow key={`${c.run}/${c.component}`} where={where} c={c} proof={proofFor(c)} />)}
                  </ul>
                )}
              </li>
            );
          })}
        </ul>
      </Section>

      {where.links.length > 0 && (
        <Section title="Links" count={where.links.length}>
          <ul className={LIST} aria-label="Bound links" data-slot="where-links">
            {where.links.map((l) => (
              <li key={l.element_id} className="flex min-w-0 items-baseline justify-between gap-2" data-marker={l.marker}>
                <Truncate className="text-foreground">{name(l.from)} → {name(l.to)}</Truncate>
                <span className="shrink-0 text-xs text-muted-foreground">{linkWord(l.marker)}</span>
              </li>
            ))}
          </ul>
        </Section>
      )}

      {where.builtNotDrawn.length > 0 && (
        <Section title="Built, not drawn" count={where.builtNotDrawn.length} description={LINK_RULE["built-not-drawn"].rule}>
          <ul className={LIST} data-slot="where-built-not-drawn">{where.builtNotDrawn.map((s) => <li key={`${s.from}-${s.to}`}>{name(s.from)} → {name(s.to)} <span className="text-xs text-muted-foreground">· {where.runs[s.run]?.name ?? s.run}</span></li>)}</ul>
        </Section>
      )}

      {where.unprovenLinks.length > 0 && (
        <Section title="Unproven links" count={where.unprovenLinks.length} description="A change map named a neighbour across these boxes. That is not a drawn link, so it is not proven.">
          <ul className={LIST} data-slot="where-unproven">
            {where.unprovenLinks.map((s) => (
              <li key={`${s.from}-${s.to}`}>{name(s.from)} → {name(s.to)} <span className="text-xs text-muted-foreground">· {where.unprovenArrows.some((a) => a.from === s.from && a.to === s.to) ? "over an arrow you did not bind" : "no arrow drawn"}</span></li>
            ))}
          </ul>
        </Section>
      )}

      {where.removedAfterBuild.length > 0 && (
        <Section title="Removed after build" count={where.removedAfterBuild.length} description={LINK_RULE.removed.rule}>
          <ul className="m-0 flex list-none flex-col gap-2 p-0" data-slot="where-removed">
            {where.removedAfterBuild.map((r) => <li key={r.slug} className="flex flex-col gap-1"><span className="text-sm text-foreground">{name(r.slug)}</span>{claimList(r.claims, `Parts claiming ${name(r.slug)}`)}</li>)}
          </ul>
        </Section>
      )}

      <Section title="Outside the picture" count={where.outsidePicture.length} description="Parts the runs said have no box, by the lane each report gave.">
        <div className="flex flex-col gap-3" data-slot="where-outside">
          {lanes.map((l) => {
            const items = where.outsidePicture.filter((c) => c.lane === l.key);
            if (l.key === null && items.length === 0) return null;
            return (
              <div key={String(l.key)} className="flex flex-col gap-1" data-lane={l.key ?? "none"}>
                <span className="text-sm font-medium text-foreground">{l.title} <span className="tabular-nums text-muted-foreground">{items.length}</span></span>
                {items.length === 0 ? <Hint>Nothing here.</Hint> : claimList(items, l.title)}
              </div>
            );
          })}
        </div>
      </Section>

      <Section title="Not tagged" count={where.unassigned.length} description="A gap: the run gave no box, or a box no drawing ever had. Never filed into a lane.">
        {where.unassigned.length === 0 ? <Hint>Every part has a tag.</Hint> : (
          <ul className={`${LIST} rounded-[var(--radius)] border border-dashed border-muted-foreground p-2`} data-slot="where-unassigned">
            {where.unassigned.map((c) => <li key={`${c.run}/${c.component}`} className="min-w-0"><Truncate>{compName(c)}</Truncate> <span className="text-xs text-muted-foreground">· {where.runs[c.run]?.name ?? c.run}</span></li>)}
          </ul>
        )}
      </Section>

      {where.unmapped.length > 0 && (
        <Section title="No change map" count={where.unmapped.length}>
          <ul className={LIST} data-slot="where-unmapped">
            {where.unmapped.map((u) => {
              const r = where.runs[u.run];
              return (
                <li key={u.run}>
                  <Row className="flex min-h-8 w-full min-w-0 items-center gap-2 px-2 text-sm no-underline" href={`/run/${encodeURIComponent(u.run)}?tab=report`} aria-label={`${r?.name ?? u.run}: ${u.state === "failed" ? "failed before it mapped its change" : "Map this change, on its Report"}`}>
                    {r && <StatusGlyph status={r.status} label={STATUS_LABEL[r.status]} />}
                    <Truncate className="min-w-0 flex-1 text-foreground">{r?.name ?? u.run}</Truncate>
                    <span className="shrink-0 text-xs text-muted-foreground">{u.state === "failed" ? "Failed" : "Map this change"}</span>
                  </Row>
                </li>
              );
            })}
          </ul>
        </Section>
      )}

      <Section title="Decisions" count={view.state.decisions.length}>
        {view.state.decisions.length === 0 ? <Hint>No decisions are pinned. Pin them on Plan; Export ADR writes them out with the picture.</Hint> : (
          <ul className="m-0 flex list-none flex-col gap-3 p-0" data-slot="where-decisions">
            {view.state.decisions.map((d) => (
              <li key={d.id} className="flex flex-col gap-0.5 text-sm">
                <span className="text-foreground">{d.text}</span>
                {d.tradeoff && <span className="text-muted-foreground">Trade-off: {d.tradeoff}</span>}
                <span className="text-xs text-muted-foreground">On {d.boxes.length === 0 ? "the whole feature" : d.boxes.map(name).join(", ")}</span>
              </li>
            ))}
          </ul>
        )}
      </Section>

      <Section title="Map proof" description="Each claim's files, read from that repo's code map at the run's last commit. The tier is the map's own.">
        <ProofSection proof={proof} where={where} />
      </Section>
    </div>
  );
}

export function ProofSection({ proof, where }: { proof: ProofLoad | null; where: WhereView }) {
  if (!proof || proof.kind === "loading") return <div role="status" aria-busy="true" className="flex flex-col gap-2"><span className="sr-only">Reading the code maps</span><Skeleton className="h-6 w-full" /><Skeleton className="h-6 w-3/4" /></div>;
  if (proof.kind === "error") return <p role="alert" className="m-0 text-sm text-foreground">{proof.message}</p>;
  return (
    <div className="flex flex-col gap-4" data-slot="proof">
      {proof.proof.groups.map((g) => (
        <section key={g.workspace} aria-label={`${g.workspace} map`} className="flex flex-col gap-1.5" data-slot="proof-group" data-status={g.status}>
          <span className="text-sm font-medium text-foreground">{g.workspace} map {g.commits.length > 0 && <span className="font-mono text-xs text-muted-foreground" data-slot="proof-commits">{g.commits.map((c) => c.slice(0, 10)).join(", ")}</span>}</span>
          {g.status === "not-checked" && <Hint>Not checked: {g.reason ?? "no reason recorded"}</Hint>}
          {g.status === "partial" && <Hint>Partly checked. Not checked: {g.reason ?? "no reason recorded"}</Hint>}
          {g.claims.length > 0 && (
            <ul className={LIST}>
              {g.claims.map((c) => (
                <li key={`${c.run}/${c.component}`} className="flex flex-col gap-0.5">
                  <span className="text-foreground">{where.components[c.run]?.[c.component]?.label ?? c.component} <span className="text-xs text-muted-foreground">· {c.reason ? "not checked" : tierLine(c.weakest)}</span>{g.commits.length > 1 && c.commit && <span className="font-mono text-xs text-muted-foreground" data-slot="claim-commit"> {c.commit.slice(0, 10)}</span>}</span>
                  {c.files.length === 0 && !c.reason && <span className="text-xs text-muted-foreground">Its change map names no file.</span>}
                  {c.files.map((f) => (
                    <span key={f.path} className="flex min-w-0 flex-col pl-3 text-xs text-muted-foreground">
                      <span className="font-mono break-all">{f.path}</span>
                      <span>{f.state === "mapped" ? f.entities.map((e) => `${e.name} (${e.tier})`).join(", ") : `${f.state.replace(/-/g, " ")}: ${f.reason ?? ""}`}</span>
                    </span>
                  ))}
                </li>
              ))}
            </ul>
          )}
        </section>
      ))}
      <Hint>{proof.proof.crossRepo}</Hint>
    </div>
  );
}
