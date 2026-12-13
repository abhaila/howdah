/**
 * The Build tab's side panel (HOW-114; docs/designs/feature-canvas.md FCD-1, FCD-3, FCD-4,
 * FCD-10, FCD-11).
 *
 * First what is waiting on you — one row per parked run, each a link straight to that run's
 * ask (`#needs-input`), never a copy of it (FCD-4) — then the feature's runs grouped by the box
 * their slice names, most urgent first, and last the runs on no box (the plan run, or a child
 * whose tag names none). The same rows the canvas overlay rolls up into one glyph per box.
 */
import { Row } from "@/components/ui/row";
import { Skeleton } from "@/components/ui/skeleton";
import { Truncate } from "@/components/ui/truncate";
import type { FeatureRunView, FeatureView } from "../../feature";
import { STATUS_LABEL, StatusGlyph } from "../status";
import { Hint, Section } from "../screens/frame";
import { runHref } from "./overlay";

const RUN_LINE = "grid min-h-8 grid-cols-[16px_minmax(0,1fr)] items-center gap-x-2 px-2 py-1.5 text-sm no-underline";

function RunLink({ r }: { r: FeatureRunView }) {
  return (
    <Row className={RUN_LINE} href={runHref(r)} needsInput={r.status === "needs-input"} aria-label={`${r.name}: ${STATUS_LABEL[r.status]}`}>
      <StatusGlyph status={r.status} />
      <span className="flex min-w-0 flex-col">
        <Truncate className="text-foreground">{r.name}</Truncate>
        <span className="text-xs text-muted-foreground">{STATUS_LABEL[r.status]} · {r.graph}</span>
      </span>
    </Row>
  );
}

export function BuildPanelLoading() {
  return (
    <div className="flex flex-col gap-2" role="status" aria-busy="true" aria-live="polite">
      <span className="sr-only">Loading the feature's runs</span>
      {Array.from({ length: 4 }, (_, i) => <Skeleton key={i} className="h-8 w-full" />)}
    </div>
  );
}

export function BuildPanel({ view, notice }: { view: FeatureView; /** HOW-115: the plan block, first thing */ notice?: React.ReactNode }) {
  const byId = new Map(view.runs.map((r) => [r.id, r]));
  // HOW-115: once launched, the plan run is the plan block's row at the top — not listed again
  const plan = view.launch?.state === "launched" && notice ? view.launch.run_id : null;
  const waiting = view.waiting.filter((id) => id !== plan).map((id) => byId.get(id)).filter((r): r is FeatureRunView => !!r);
  const notOnBox = view.notOnBox.filter((id) => id !== plan);
  if (view.runs.length === 0) {
    return (
      <div className="flex flex-col gap-6" data-slot="build-panel">
        {notice}
        <Section title="Runs"><Hint>Runs appear here once the plan is approved.</Hint></Section>
      </div>
    );
  }
  return (
    <div className="flex flex-col gap-6" data-slot="build-panel">
      {notice}
      {waiting.length > 0 && (
        <Section title="Waiting on you" count={waiting.length}>
          <ul className="m-0 flex list-none flex-col p-0" aria-label="Runs waiting on you" data-slot="build-waiting">
            {waiting.map((r) => <li key={r.id}><RunLink r={r} /></li>)}
          </ul>
        </Section>
      )}
      {plan && view.byBox.length === 0 && waiting.length === 0 && notOnBox.length === 0 && (
        <Section title="Runs"><Hint>Each slice's run appears on its box once you approve the plan.</Hint></Section>
      )}
      {view.byBox.map((g) => (
        <Section key={g.slug} title={g.name} count={g.runs.length}>
          <ul className="m-0 flex list-none flex-col p-0" aria-label={`Runs on ${g.name}`}>
            {g.runs.map((id) => byId.get(id)).filter((r): r is FeatureRunView => !!r).map((r) => <li key={r.id}><RunLink r={r} /></li>)}
          </ul>
        </Section>
      ))}
      {notOnBox.length > 0 && (
        <Section title="Not on a box" count={notOnBox.length}>
          <ul className="m-0 flex list-none flex-col p-0" aria-label="Runs not on a box">
            {notOnBox.map((id) => byId.get(id)).filter((r): r is FeatureRunView => !!r).map((r) => <li key={r.id}><RunLink r={r} /></li>)}
          </ul>
        </Section>
      )}
    </div>
  );
}
