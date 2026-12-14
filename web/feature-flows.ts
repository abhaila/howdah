/**
 * HOW-117 (Feature Canvas 3a, FC-8, R14, R15): a feature's FLOWS and their proof — the Review
 * tab's Proof lens reads and writes through here.
 *
 *   POST /api/features/:id/flows {id?, name, steps, path?}
 *     saves a flow — a new one, or an edit of one by id — as ONE `flow-saved` appended under the
 *     feature log's lock (web/feature.ts decide). The flow's links are kept as they are: binding a
 *     flow to links from the Proof lens is not part of this slice.
 *   POST /api/features/:id/flows/:flow/run {workspace?}
 *     launches `qa-flow` for that flow through the one argv builder (core/launch-args.ts), tagged
 *     with the feature through `featureInput` (the one way a run is tagged), with `flow` set so
 *     the read model can group runs by flow (R2-11) and `qa_case` = flowCase(flow). R15: only a
 *     workspace of THIS feature that is a registered repo is accepted — never anything else.
 *
 * The read model (`flowViews`) gives each flow its latest qa-flow run, found through the same
 * `featureRuns` lineage every feature run is found through, filtered to graph qa-flow and the
 * run's `inputs.flow`; its verdicts are that run's written `qa.result` (the last `node-finished`
 * that wrote one), read through core/qa.ts asQaResult — the run's log is the authority, nothing is
 * copied into the feature log. A qa-flow run is proof, not a build: web/feature.ts keeps it out
 * of the phase and the Where lens.
 *
 * HOW-118 (FC-10): `live` says a run's QA browser can be watched right now — the run is running
 * AND its live frame (core/qa.ts QA_LIVE_FRAME) exists. It is an existence check on a liveness
 * file, never stored, and the status half means a frame a dead runner left behind is never
 * presented as live.
 */
import { join } from "node:path";
import { existsSync } from "node:fs";
import { featureInput, foldFeature, type Flow } from "../core/feature";
import { asQaResult, flowCase, qaCaseHash, QA_LIVE_FRAME, QA_RESULT_KEY, type QaResult } from "../core/qa";
import { launchArgs } from "../core/launch-args";
import { normalizeRunName } from "../core/run-name";
import { readLog } from "../log/write";
import type { FeatureRunStatus } from "../core/feature";
import { QA_FLOW_GRAPH } from "../graphs/qa-flow";

/** what web/feature.ts lends this module — its lock-held writer and its spawn seam */
export interface FlowDeps {
  featuresDir: string;
  runsDir: string;
  /** registered REPO workspace names (a qa-flow run makes a worktree) */
  repoNames: () => string[];
  spawnRun: (argv: string[]) => void;
  decide: (build: (state: ReturnType<typeof foldFeature>) => { type: "flow-saved"; id: string; name: string; links: string[]; steps: string[]; path?: string } | { status: number; body: unknown }) => { status: number; body: unknown };
  readState: () => ReturnType<typeof foldFeature>;
}

export interface FlowRunView {
  run_id: string;
  name: string;
  status: FeatureRunStatus;
  started_at: string | null;
  /** the run's written qa.result, or null while it has none */
  result: QaResult | null;
  /** the case the run was handed, and whether it is the flow as it stands now */
  case_hash: string | null;
  current: boolean;
  /** HOW-118: the run is running and its QA browser's live frame is on disk — watch it now */
  live: boolean;
}

export interface FlowView {
  id: string;
  name: string;
  steps: string[];
  path: string;
  case_hash: string;
  /** the newest qa-flow run of this flow, or null before the first */
  latest: FlowRunView | null;
  /** how many qa-flow runs this flow has had */
  runs: number;
}

/** the workspaces a qa-flow of this feature may run in: its own, registered as repos (R15) */
export function flowWorkspaces(workspaces: readonly string[], repoNames: readonly string[]): string[] {
  return workspaces.filter((w) => repoNames.includes(w));
}

const text = (v: unknown, max = 2000): string | null => (typeof v === "string" && v.trim() ? v.trim().slice(0, max) : null);
const stepsOf = (v: unknown): string[] =>
  (Array.isArray(v) ? v : typeof v === "string" ? v.split("\n") : []).filter((s): s is string => typeof s === "string").map((s) => s.trim().slice(0, 1000)).filter(Boolean).slice(0, 40);

/** POST /flows: create (no id) or edit (an existing id) a flow */
export function saveFlow(deps: FlowDeps, body: Record<string, unknown>, newId: () => string = () => `fl-${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`): { status: number; body: unknown } {
  const name = text(body.name, 200);
  if (!name) return { status: 400, body: { error: "a flow needs a name" } };
  const steps = stepsOf(body.steps);
  if (!steps.length) return { status: 400, body: { error: "a flow needs at least one step — one line each, what a user does and what they should see" } };
  const rawPath = text(body.path, 500);
  const path = rawPath ? (rawPath.startsWith("/") ? rawPath : `/${rawPath}`) : undefined;
  if (path && /^\/\//.test(path)) return { status: 400, body: { error: "a flow's path is a path in the app, such as /runs" } };
  return deps.decide((state) => {
    const id = typeof body.id === "string" && body.id ? body.id : null;
    const existing = id ? state.flows.find((f) => f.id === id) : undefined;
    if (id && !existing) return { status: 404, body: { error: "no such flow" } };
    return { type: "flow-saved", id: existing?.id ?? newId(), name, links: [...(existing?.links ?? [])], steps, ...(path ? { path } : {}) };
  });
}

/** the id of one qa-flow launch: feature, flow and the moment — fixed width, so ids sort in launch order */
export const flowRunId = (featureId: string, flowId: string, now = Date.now()) => `qaflow--${featureId}--${flowId}--${now.toString(36).padStart(9, "0")}`;

/** POST /flows/:flow/run {workspace?}: launch qa-flow for one flow, in one of the feature's own repos */
export function runFlow(deps: FlowDeps, featureId: string, flowId: string, body: Record<string, unknown>, now = Date.now()): { status: number; body: unknown } {
  const state = deps.readState();
  if (state.closed) return { status: 409, body: { error: "this feature is closed — reopen it first" } };
  const flow = state.flows.find((f) => f.id === flowId);
  if (!flow) return { status: 404, body: { error: "no such flow" } };
  if (!flow.steps.length) return { status: 422, body: { error: "this flow has no steps to check" } };
  const eligible = flowWorkspaces(state.workspaces, deps.repoNames());
  const asked = typeof body.workspace === "string" && body.workspace ? body.workspace : null;
  if (asked && !eligible.includes(asked))
    return { status: 422, body: { error: `"${asked}" is not one of this feature's registered repo workspaces (${eligible.join(", ") || "none"}). A flow is only checked against the feature's own workspaces.` } };
  const workspace = asked ?? (eligible.length === 1 ? eligible[0]! : null);
  if (!workspace)
    return { status: 422, body: { error: eligible.length ? "choose which of this feature's workspaces to check the flow in" : `None of this feature's workspaces (${state.workspaces.join(", ")}) is a registered repo, so the flow has nowhere to run.` } };
  const runId = flowRunId(featureId, flow.id, now);
  const named = normalizeRunName(`QA: ${flow.name}`);
  deps.spawnRun(launchArgs({
    graph: QA_FLOW_GRAPH,
    inputs: {
      goal: flow.name,
      work: `Check the flow "${flow.name}" of the feature "${state.name}" (${featureId}) in the running app, step by step.`,
      qa_case: JSON.stringify(flowCase(flow)),
      flow: flow.id,
      feature: featureInput(featureId, []),
    },
    workspace,
    ...(named.ok && named.name ? { name: named.name } : {}),
  }, runId));
  return { status: 200, body: { ok: true, run_id: runId, workspace } };
}

/** run id → its `inputs.flow` and start time, from the run's first line */
function flowOfRun(firstLine: (path: string) => string | null, runsDir: string, runId: string): { flow: string; at: string | null; caseHash: string | null } | null {
  const line = firstLine(join(runsDir, runId, "run.jsonl"));
  if (!line) return null;
  try {
    const e = JSON.parse(line) as { type?: string; graph?: string; ts?: string; inputs?: Record<string, unknown> };
    if (e.type !== "run-started" || e.graph !== QA_FLOW_GRAPH || typeof e.inputs?.flow !== "string") return null;
    let caseHash: string | null = null;
    try {
      const c = JSON.parse(String(e.inputs.qa_case ?? "")) as { path?: string; steps?: Array<{ do: string; expect: string }> };
      if (c && Array.isArray(c.steps)) caseHash = qaCaseHash({ path: String(c.path ?? "/"), steps: c.steps.map((s) => ({ do: String(s.do ?? ""), expect: String(s.expect ?? "") })) });
    } catch { /* an unreadable case is shown as not current */ }
    return { flow: e.inputs.flow, at: e.ts ?? null, caseHash };
  } catch {
    return null;
  }
}

/** the last `qa.result` the run's log wrote — qa.run's judgment overrides qa.replay's hand-off */
export function writtenQaResult(runsDir: string, runId: string): QaResult | null {
  const path = join(runsDir, runId, "run.jsonl");
  if (!existsSync(path)) return null;
  let out: unknown;
  try {
    for (const e of readLog(path)) if (e.type === "node-finished" && e.status === "succeeded" && QA_RESULT_KEY in e.writes) out = e.writes[QA_RESULT_KEY];
  } catch { return null; }
  return out === undefined ? null : asQaResult(out);
}

/** each flow with its latest qa-flow run; `runs` are the feature's qa-flow runs (featureRuns, filtered) */
export function flowViews(
  flows: readonly Flow[],
  runs: ReadonlyArray<{ id: string; name: string; graph: string; status: FeatureRunStatus }>,
  runsDir: string,
  firstLine: (path: string) => string | null,
): FlowView[] {
  const tagged = runs
    .filter((r) => r.graph === QA_FLOW_GRAPH)
    .map((r) => ({ r, of: flowOfRun(firstLine, runsDir, r.id) }))
    .filter((x): x is { r: (typeof runs)[number]; of: NonNullable<ReturnType<typeof flowOfRun>> } => x.of !== null);
  return flows.map((f) => {
    const qaCase = flowCase(f);
    const caseHash = qaCaseHash(qaCase);
    const mine = tagged.filter((x) => x.of.flow === f.id).sort((a, b) => (b.of.at ?? "").localeCompare(a.of.at ?? "") || b.r.id.localeCompare(a.r.id));
    const top = mine[0];
    return {
      id: f.id, name: f.name, steps: [...f.steps], path: qaCase.path, case_hash: caseHash, runs: mine.length,
      latest: top
        ? { run_id: top.r.id, name: top.r.name, status: top.r.status, started_at: top.of.at, result: writtenQaResult(runsDir, top.r.id), case_hash: top.of.caseHash, current: top.of.caseHash === caseHash, live: isQaLive(runsDir, top.r.id, top.r.status) }
        : null,
    };
  });
}

/** HOW-118: a run's QA browser is watchable — running, with its live frame on disk */
export function isQaLive(runsDir: string, runId: string, status: FeatureRunStatus): boolean {
  return status === "running" && existsSync(join(runsDir, runId, QA_LIVE_FRAME));
}
