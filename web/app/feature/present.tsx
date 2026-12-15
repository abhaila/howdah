/**
 * Present (HOW-116, DT8; docs/designs/feature-canvas.md FCD-5): explaining the feature to the lead.
 *
 * `P` on Review (and More → Present) enters Focus plus the Where lens with the operator's noise
 * removed: no unassigned list, no provisional marks, no lanes — only built / drawn-not-built /
 * built-not-drawn. The untagged figure stays, because S3 says it is always visible. ← and → step
 * through the flows; each step draws its arrow strong, and the box the step reaches shows its
 * pinned decisions and their trade-offs as a caption beside it (the body face, neutral). A bottom
 * line says "Step i of n · flow · step". Esc leaves. It is a view only: nothing is stored.
 *
 * Flows have no authoring UI until phase 3, so a feature with none steps through its approved
 * links in the order they were bound, under the name "Every link, in the order it was bound".
 * FCD-5's per-step QA verdict needs QA (phase 3) and is not drawn.
 */
import type { Decision, FeatureState, Revision } from "../../../core/feature";
import type { Mark } from "./excalidraw-host";

export interface PresentStep {
  /** the arrow this step highlights */
  linkElement: string;
  /** the box it reaches (the link's `to`), or null when the arrow is not a bound link */
  reaches: string | null;
  flow: string;
  text: string;
}

export const ALL_LINKS_FLOW = "Every link, in the order it was bound";

/** the steps, in order: every flow's steps, else every approved link in binding order */
export function presentSteps(state: Pick<FeatureState, "flows">, rev: Pick<Revision, "links" | "boxes">): PresentStep[] {
  const linkOf = new Map(rev.links.map((l) => [l.element_id, l]));
  const name = (slug: string) => rev.boxes.find((b) => b.slug === slug)?.name ?? slug;
  const fromFlows = state.flows.flatMap((f) => f.links.map((el, i): PresentStep => ({
    linkElement: el, reaches: linkOf.get(el)?.to ?? null, flow: f.name, text: f.steps[i] ?? (linkOf.get(el) ? `${name(linkOf.get(el)!.from)} → ${name(linkOf.get(el)!.to)}` : ""),
  })));
  if (fromFlows.length > 0) return fromFlows;
  return rev.links.map((l) => ({ linkElement: l.element_id, reaches: l.to, flow: ALL_LINKS_FLOW, text: `${name(l.from)} → ${name(l.to)}` }));
}

/** the decisions pinned to a box */
export const decisionsOn = (decisions: readonly Decision[], slug: string | null) => (slug ? decisions.filter((d) => d.boxes.includes(slug)) : []);

/** the caption beside the reached box: its decisions and trade-offs, or that it has none */
export function DecisionNote({ box, decisions }: { box: string; decisions: readonly Decision[] }) {
  return (
    <div className="flex max-w-72 flex-col gap-1 rounded-[var(--radius)] border border-border bg-card px-3 py-2 text-body text-foreground" data-slot="present-note" role="note" aria-label={`Decisions on ${box}`}>
      <span className="font-medium">{box}</span>
      {decisions.length === 0 ? <span className="text-muted-foreground">No decision is pinned here.</span> : decisions.map((d) => (
        <span key={d.id} className="flex flex-col">
          <span>{d.text}</span>
          {d.tradeoff && <span className="text-muted-foreground">Trade-off: {d.tradeoff}</span>}
        </span>
      ))}
    </div>
  );
}

/** the marks one step adds: its arrow drawn strong, and the note beside the box it reaches */
export function stepMarks(step: PresentStep | undefined, rev: Pick<Revision, "boxes">, decisions: readonly Decision[]): Mark[] {
  if (!step) return [];
  const marks: Mark[] = [{ id: `present-${step.linkElement}`, kind: "path-strong", elementId: step.linkElement, label: `Step: ${step.text}` }];
  const box = step.reaches ? rev.boxes.find((b) => b.slug === step.reaches) : undefined;
  if (box) marks.push({ id: `present-note-${box.slug}`, kind: "note", elementId: box.element_id, label: `Decisions on ${box.name}`, caption: <DecisionNote box={box.name} decisions={decisionsOn(decisions, box.slug)} /> });
  return marks;
}

/** the bottom line: "Step 2 of 5 · Checkout · The API validates the address" */
export function PresentLine({ steps, at }: { steps: readonly PresentStep[]; at: number }) {
  const s = steps[at];
  return (
    <div className="flex flex-none items-center gap-3 border-t border-border px-4 py-2 text-body" data-slot="present-line" aria-live="polite">
      {s ? (
        <>
          <span className="shrink-0 tabular-nums text-muted-foreground">Step {at + 1} of {steps.length}</span>
          <span className="shrink-0 text-muted-foreground">· {s.flow}</span>
          <span className="min-w-0 text-foreground">· {s.text}</span>
        </>
      ) : <span className="text-muted-foreground">Nothing to step through: the approved drawing has no links.</span>}
      <span className="ml-auto shrink-0 text-sm text-muted-foreground">← → to step · Esc to leave</span>
    </div>
  );
}
