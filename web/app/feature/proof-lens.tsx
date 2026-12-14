/**
 * The Review tab's Proof lens (HOW-117, Feature Canvas 3a; docs/designs/feature-canvas.md FCD-1,
 * FCD-3, FC-9, R15).
 *
 * A FLOW is what a user does, step by step. Here it is written, edited and run: Run flow launches
 * the `qa-flow` graph against one of the feature's OWN registered workspaces (the server refuses
 * any other, R15), and the run's `qa.result` comes back as one verdict per step — Passed, Failed or
 * Not checked, each with its reason and, where the harness took one, its screenshot. A verdict is
 * read only from that run's log (web/feature-flows.ts `flowViews`), never kept here.
 *
 * No S2 design review of this lens exists, so the layout follows FCD-1 (the summary first, then
 * the list in words) and FCD-3 (an empty state that says what to do, and a failed run shown as its
 * own failure, never as a step verdict). Every verdict is a word, never only a colour (FCD-9).
 *
 * A run of an older version of the flow is labelled as such: the case it was handed is hashed and
 * compared with the flow as it stands (`current`), so an edit never borrows a stale pass.
 */
import { useState } from "react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Row } from "@/components/ui/row";
import { Select } from "@/components/ui/select";
import { Textarea } from "@/components/ui/textarea";
import { Truncate } from "@/components/ui/truncate";
import type { QaStep, QaVerdict } from "../../../core/qa";
import type { FeatureView } from "../../feature";
import type { FlowView } from "../../feature-flows";
import { evidenceUrl } from "../run/evidence";
import { STATUS_LABEL, StatusGlyph } from "../status";
import { FieldError, Hint, Section } from "../screens/frame";
import { postFeature } from "./use-feature";

const VERDICT_WORD: Record<QaVerdict, string> = { pass: "Passed", fail: "Failed", "not-checked": "Not checked" };

/** "3 of 4 flows passed · 1 not run yet" — the lens's one summary sentence (FCD-1) */
export function proofSummary(flows: readonly FlowView[]): string {
  if (flows.length === 0) return "No flows yet.";
  const n = (k: number, word: string) => `${k} ${word}`;
  const current = flows.map((f) => (f.latest && f.latest.current ? f.latest : null));
  const passed = current.filter((l) => l?.result?.status === "pass").length;
  const failed = current.filter((l) => l?.result?.status === "fail").length;
  const notRun = flows.filter((f) => !f.latest).length;
  const stale = flows.filter((f) => f.latest && !f.latest.current).length;
  const parts = [`${passed} of ${flows.length} ${flows.length === 1 ? "flow" : "flows"} passed`];
  if (failed) parts.push(n(failed, "failed"));
  if (stale) parts.push(n(stale, stale === 1 ? "changed since its last run" : "changed since their last runs"));
  if (notRun) parts.push(n(notRun, "not run yet"));
  return parts.join(" · ");
}

/** what the latest run says about the flow as a whole, in words */
function runLine(f: FlowView): string {
  const l = f.latest!;
  if (l.result && l.result.status !== "pending") {
    if (l.result.status === "not-checked") return `Not checked: ${l.result.reason ?? "no reason recorded"}`;
    return l.result.status === "pass" ? "Every step passed." : `${l.result.steps.filter((s) => s.verdict === "fail").length} of ${l.result.steps.length} steps failed.`;
  }
  if (l.status === "failed-terminal" || l.status === "failed-recoverable" || l.status === "harness-dead") return "The run failed before it judged any step. Open it to see why.";
  if (l.status === "done") return "The run finished without a verdict.";
  return "Running. The verdicts arrive when the run finishes.";
}

function StepRow({ index, text, verdict, runId }: { index: number; text: string; verdict: QaStep | undefined; runId: string | null }) {
  return (
    <li className="flex min-w-0 flex-col gap-0.5 text-sm" data-slot="flow-step" data-verdict={verdict?.verdict ?? "none"}>
      <span className="flex min-w-0 items-baseline gap-2">
        <span className="shrink-0 tabular-nums text-muted-foreground">{index + 1}.</span>
        <span className="min-w-0 flex-1 text-foreground [overflow-wrap:anywhere]">{text}</span>
        {verdict && <span className={verdict.verdict === "fail" ? "shrink-0 text-xs font-medium text-destructive" : "shrink-0 text-xs text-muted-foreground"}>{VERDICT_WORD[verdict.verdict]}</span>}
      </span>
      {verdict && (verdict.reason || verdict.screenshot) && (
        <span className="flex min-w-0 flex-col gap-0.5 pl-5 text-xs text-muted-foreground">
          {verdict.reason && <span className="[overflow-wrap:anywhere]">{verdict.reason}</span>}
          {verdict.screenshot && runId && (
            <a className="inline-flex min-h-6 w-fit items-center text-primary underline underline-offset-2" href={evidenceUrl(runId, verdict.screenshot)} target="_blank" rel="noopener noreferrer" data-slot="flow-screenshot">
              Screenshot of step {index + 1}
            </a>
          )}
        </span>
      )}
    </li>
  );
}

function FlowForm({ initial, busy, onSave, onCancel }: {
  initial: { name: string; steps: string; path: string };
  busy: boolean;
  onSave: (v: { name: string; steps: string; path: string }) => void;
  onCancel: () => void;
}) {
  const [v, setV] = useState(initial);
  return (
    <form className="flex flex-col gap-3" data-slot="flow-form" onSubmit={(e) => { e.preventDefault(); onSave(v); }}
      onKeyDown={(e) => { if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); onCancel(); } }}>
      <Label>Name<Input autoFocus value={v.name} onChange={(e) => setV({ ...v, name: e.target.value })} placeholder="Approve a drawing" /></Label>
      <Label>Steps, one per line<Textarea rows={5} value={v.steps} onChange={(e) => setV({ ...v, steps: e.target.value })} placeholder={"Open the feature\nPress Approve\nThe Build tab shows the plan run"} /></Label>
      <Label>Starts at<Input mono value={v.path} onChange={(e) => setV({ ...v, path: e.target.value })} placeholder="/" /></Label>
      <div className="flex justify-end gap-2">
        <Button variant="ghost" size="sm" onClick={onCancel}>Cancel</Button>
        <Button type="submit" size="sm" loading={busy}>Save flow</Button>
      </div>
    </form>
  );
}

function FlowItem({ view, flow, closed, onChanged }: { view: FeatureView; flow: FlowView; closed: boolean; onChanged: () => unknown }) {
  const [editing, setEditing] = useState(false);
  const [busy, setBusy] = useState<"save" | "run" | null>(null);
  const [error, setError] = useState<string | null>(null);
  const spaces = view.flowWorkspaces;
  const [workspace, setWorkspace] = useState(spaces[0] ?? "");
  const latest = flow.latest;
  const verdicts = latest?.current && latest.result ? latest.result.steps : [];

  const save = async (v: { name: string; steps: string; path: string }) => {
    setBusy("save"); setError(null);
    const r = await postFeature(view.id, "/flows", { id: flow.id, name: v.name, steps: v.steps, path: v.path });
    setBusy(null);
    if (!r.ok) { setError(r.error); return; }
    setEditing(false);
    await onChanged();
  };
  const run = async () => {
    setBusy("run"); setError(null);
    const r = await postFeature(view.id, `/flows/${encodeURIComponent(flow.id)}/run`, spaces.length > 1 ? { workspace } : {});
    setBusy(null);
    if (!r.ok) { setError(r.error); return; }
    await onChanged();
  };

  return (
    <li className="flex flex-col gap-2 rounded-[var(--radius)] border border-border p-3" data-slot="flow" data-flow={flow.id}>
      <div className="flex min-w-0 items-baseline gap-2">
        <h3 className="m-0 min-w-0 flex-1 text-md font-medium text-foreground"><Truncate>{flow.name}</Truncate></h3>
        {flow.path !== "/" && <Truncate className="shrink-[2] font-mono text-xs text-muted-foreground">{flow.path}</Truncate>}
      </div>

      {editing ? (
        <FlowForm initial={{ name: flow.name, steps: flow.steps.join("\n"), path: flow.path }} busy={busy === "save"} onSave={save} onCancel={() => { setEditing(false); setError(null); }} />
      ) : (
        <>
          <ol className="m-0 flex list-none flex-col gap-1.5 p-0" aria-label={`Steps of ${flow.name}`}>
            {flow.steps.map((s, i) => <StepRow key={i} index={i} text={s} verdict={verdicts.find((v) => v.step === i + 1)} runId={latest?.run_id ?? null} />)}
          </ol>

          {latest ? (
            <div className="flex flex-col gap-1" data-slot="flow-latest">
              <Row className="flex min-h-8 w-full min-w-0 items-center gap-2 px-2 text-sm no-underline" href={`/run/${encodeURIComponent(latest.run_id)}`} aria-label={`Latest run of ${flow.name}: ${STATUS_LABEL[latest.status]}. Open the run.`}>
                <StatusGlyph status={latest.status} label={STATUS_LABEL[latest.status]} />
                <span className="shrink-0 text-foreground">Latest run</span>
                <Truncate className="min-w-0 flex-1 text-xs text-muted-foreground">{STATUS_LABEL[latest.status]}{flow.runs > 1 ? ` · ${flow.runs} runs` : ""}</Truncate>
              </Row>
              <Hint>{latest.current ? runLine(flow) : "This run checked an older version of the flow. Run it again to check the steps as they are now."}</Hint>
            </div>
          ) : (
            <Hint>This flow has not run yet.</Hint>
          )}

          {error && <FieldError>{error}</FieldError>}
          {!closed && (
            <div className="flex flex-wrap items-end justify-end gap-2">
              {spaces.length > 1 && (
                <Label className="min-w-0">Workspace
                  <Select value={workspace} onChange={(e) => setWorkspace(e.target.value)} aria-label={`Workspace to check ${flow.name} in`}>
                    {spaces.map((w) => <option key={w} value={w}>{w}</option>)}
                  </Select>
                </Label>
              )}
              <Button variant="ghost" size="sm" onClick={() => { setEditing(true); setError(null); }} aria-label={`Edit ${flow.name}`}>Edit</Button>
              <Button variant="outline" size="sm" loading={busy === "run"} disabled={spaces.length === 0} onClick={() => void run()} aria-label={`Run ${flow.name}`}>{latest ? "Run again" : "Run flow"}</Button>
            </div>
          )}
        </>
      )}
    </li>
  );
}

export function ProofLens({ view, onChanged }: { view: FeatureView; onChanged: () => unknown }) {
  const flows = view.flows;
  const closed = view.state.closed;
  const [adding, setAdding] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const add = async (v: { name: string; steps: string; path: string }) => {
    setBusy(true); setError(null);
    const r = await postFeature(view.id, "/flows", { name: v.name, steps: v.steps, path: v.path });
    setBusy(false);
    if (!r.ok) { setError(r.error); return; }
    setAdding(false);
    await onChanged();
  };

  return (
    <div className="flex flex-col gap-6" data-slot="proof-lens">
      {flows.length > 0 && <p className="m-0 text-md font-medium text-foreground" data-slot="proof-summary">{proofSummary(flows)}</p>}
      {view.flowWorkspaces.length === 0 && (
        <Hint>None of this feature's workspaces ({view.state.workspaces.join(", ") || "none"}) is a registered repo with a preview, so a flow has nowhere to run. A flow is only ever checked in the feature's own workspaces.</Hint>
      )}
      <Section title="Flows" count={flows.length} description="What a user does, one step per line. Run flow checks each step in the running app and shows its own verdict and screenshot.">
        {flows.length === 0 && !adding && <Hint>No flows yet. Write the first one: what a user does, one step per line.</Hint>}
        {flows.length > 0 && (
          <ul className="m-0 flex list-none flex-col gap-3 p-0" aria-label="Flows" data-slot="flows">
            {flows.map((f) => <FlowItem key={f.id} view={view} flow={f} closed={closed} onChanged={onChanged} />)}
          </ul>
        )}
        {error && <FieldError>{error}</FieldError>}
        {!closed && (adding
          ? <FlowForm initial={{ name: "", steps: "", path: "/" }} busy={busy} onSave={add} onCancel={() => { setAdding(false); setError(null); }} />
          : <div><Button variant="outline" size="sm" onClick={() => setAdding(true)}>New flow</Button></div>)}
      </Section>
    </div>
  );
}
