/**
 * `runs:launch` — HOW-23's fan-out built-in: one detached run per approved slice of a
 * `plan-feature` decomposition, each with its own worktree, branch, PR and ticket. A slice with
 * no dependencies runs `implement-ticket`; one WITH dependencies runs `implement-stacked`
 * (HOW-57, G11), handed its dependencies as a `deps` input. A parent started with
 * `-i child_graph=<local graph>` runs that graph instead, and its `-stacked` form for a
 * dependent slice (graphs/registry.ts derives it).
 *
 * It runs IN-PROCESS behind the command executor, beside the map built-ins and `probe:pr`, for
 * the same reasons: a shell command cannot read the node's declared reads, cannot append typed
 * events, and cannot take the engine's exactly-once `effects` handle. Launching a run IS a side
 * effect, and the most expensive one in the system — N agent harnesses, each spending tokens —
 * so the whole point of doing it here is that the engine's intent-before / proof-after record
 * covers it.
 *
 * THE PARENT NEVER SUPERVISES ITS CHILDREN. It launches them — ALL of them, at once — and
 * finishes. A child is an ordinary independent run: it parks for its own operator, fails on its
 * own terms and merges its own PR, and nothing in this file waits for any of that.
 * `depends_on` is a gate the CHILD keeps (HOW-57, decision 1A): a dependent slice is launched as
 * `implement-stacked`, whose first step (`runs:await`) reads each dependency's own log until it
 * has got as far as its `until` — published (and then it stacks on that PR), merged, or merged
 * with its package out. The parent still only orders the launches, writes the dependencies into
 * the ticket body, and records which graph each child runs on its `run-spawned`.
 *
 * Exactly-once, three guards deep, because a half-finished fan-out is the failure that costs
 * real money:
 *   1. NOTHING IS SPAWNED UNTIL EVERYTHING CHECKS OUT — the NODE'S OWN DECLARATION included.
 *      The keys it says it reads and the keys it says it PRODUCES are checked first (they are
 *      the cheapest refusals and they are pure graph bugs), then the plan is re-validated,
 *      slices and tickets must match one-to-one, and every resolved workspace must be a
 *      registered repo. A failure here fails the attempt with the reason — the run parks with
 *      nothing launched, rather than three good slices started and a fourth that can never be.
 *      The declaration has to be checked HERE because `declaredWrites()` below THROWS on a key
 *      this built-in cannot produce and it runs after the loop: a node declaring anything but
 *      `launched` spawned every child and only then parked `executor-threw`, and every retry
 *      threw again, so the node could never succeed after having spent N runs (HOW-23 review,
 *      finding 1).
 *   2. DETERMINISTIC CHILD IDS (`<parent>--<slice id>`, which is why the slice id grammar in
 *      graphs/slice-plan.ts is a path-safe slug). A re-attempt sees the child's run directory
 *      and records it as skipped instead of starting a second run on the same ticket —
 *      observed reality beats recorded state.
 *   3. `effects.claim()` / `done()` around each spawn. A death between the two leaves an
 *      AMBIGUOUS intent, which parks the run for `howdah resolve-effect` rather than guessing.
 * The spawn is detached and unawaited — the parent never learns a child's exit code, by design
 * — so "proven done" here means "we started it", not "it is running". Where the record and the
 * run directory disagree, guard 2 is asked FIRST and the disagreement is reported as a fact
 * (observed reality beats recorded state), never silently read as a launch that happened.
 *
 * The spawn itself goes through a `spawn` seam, defaulted to a detached, unref'd `Bun.spawn`,
 * for the same reason `ServerOpts.spawnRun` and `CommandExecutorOpts.prProbe` have one: the
 * real thing starts an engine that spends tokens, so a test must never reach it.
 */
import { selfCommand } from "../../install/assets";
import { existsSync } from "node:fs";
import { join } from "node:path";
import type { AttemptResult, ExecArgs, Executor } from "../run";
import { declaredWrites } from "./map";
import { launchArgs, type LaunchRequest } from "../../core/launch-args";
import { normalizeRunName } from "../../core/run-name";
// the slice-plan contract (the plan, its tickets, and what a launch publishes) is pure data
// and lives with the graph that declares those keys — no graph imports an executor
import { CHILD_GRAPH_INPUT, STACKED_GRAPH, stackedGraphName, type DepRef } from "../../core/stack";
import { describeDep, planFeatureOf, validateSlicePlan, type LaunchResult, type Slice, type SlicePlan, type SliceTicket } from "../../graphs/slice-plan";
import { featureInput, featureRunTag } from "../../core/feature";
import { TRACKER_NONE_KEY } from "../../core/tracker";
import type { Registry } from "../../graphs/registry";
import type { LoggedEvent } from "../../log/events";

export type { LaunchResult, SliceTicket };

export const LAUNCH_BUILTIN = "runs:launch";

/** The graph a slice with no dependencies runs. Named here rather than inlined: the log records it per child. */
export const CHILD_GRAPH = "implement-ticket";
/** HOW-57: the graph a slice WITH dependencies runs — it waits for them, then stacks or builds. */
export const STACKED_CHILD_GRAPH = STACKED_GRAPH;

/**
 * The graph `slice` is launched as (G11): the one place the choice is made. `base` is the
 * parent's `child_graph` input, when it names one: that graph, or its stacked form for a slice
 * with dependencies.
 */
export function childGraph(slice: Pick<Slice, "depends_on">, base?: string): string {
  if (base) return slice.depends_on.length > 0 ? stackedGraphName(base) : base;
  return slice.depends_on.length > 0 ? STACKED_CHILD_GRAPH : CHILD_GRAPH;
}

/**
 * The inputs a child graph may declare: what childRequest hands it, and nothing else. HOW-115:
 * `feature` and `qa_case` are handed only to the children of a feature's plan, and the graphs
 * that take them take them as OPTIONAL inputs, so a child graph may require neither.
 */
const CHILD_INPUTS = new Set(["goal", "work", "deps", "feature", "qa_case"]);

/**
 * The parent's `child_graph` input, checked against the registry before anything is spawned:
 * a graph that is missing, cannot run stacked, or wants an input no child is given would fail
 * in every child at once.
 */
async function checkedChildBase(
  started: LoggedEvent | undefined,
  slices: readonly Slice[],
  registry: (() => Promise<Registry>) | undefined,
): Promise<{ base: string | undefined } | Failed> {
  const raw = started?.type === "run-started" ? started.inputs[CHILD_GRAPH_INPUT] : undefined;
  if (raw === undefined) return { base: undefined };
  const base = typeof raw === "string" ? raw.trim() : "";
  if (!base) return failed(`${CHILD_GRAPH_INPUT} must name a graph. NOTHING WAS LAUNCHED.`);
  if (!registry) return failed(`${LAUNCH_BUILTIN} cannot check ${CHILD_GRAPH_INPUT} "${base}": it was built without a graph registry. NOTHING WAS LAUNCHED.`);
  const reg = await registry();
  const needed = [...new Set(slices.map((s) => childGraph(s, base)))];
  for (const name of needed) {
    const graph = reg.graphs[name];
    if (!graph) {
      const why = name === base
        ? `no graph is called "${base}"`
        : `"${base}" cannot run stacked (it needs implement-ticket's create_worktree and delivery steps), so a slice with dependencies has no graph`;
      return failed(`${CHILD_GRAPH_INPUT}: ${why}. NOTHING WAS LAUNCHED.`);
    }
    const extra = graph.def.inputs.filter((k) => !CHILD_INPUTS.has(k));
    if (extra.length)
      return failed(`${CHILD_GRAPH_INPUT}: "${name}" needs ${extra.join(", ")}, which ${LAUNCH_BUILTIN} cannot give a child (it gives goal, work and deps). NOTHING WAS LAUNCHED.`);
  }
  return { base };
}

/**
 * HOW-57: the `deps` input of a stacked child — each dependency's run id (deterministic, so the
 * child can find it before it exists) and the workspace it is built in. A JSON STRING, because a
 * run input travels as argv text (`-i deps=<json>`); core/stack.ts parseDeps reads it back.
 */
export function childDeps(slice: Slice, parentRunId: string, workspaceOf: (sliceId: string) => string): string {
  const deps: DepRef[] = slice.depends_on.map((d) => ({ slice: d.slice, until: d.until, run_id: childRunId(parentRunId, d.slice), workspace: workspaceOf(d.slice) }));
  return JSON.stringify(deps);
}

/**
 * The context keys this built-in reads, by NAME — the map built-ins name `map.base` and
 * `map.neighbourhood` the same way. A built-in is half of a graph contract, not a generic
 * shell step, so the keys are part of it and a node that declares different ones is refused
 * rather than guessed at.
 */
export const PLAN_KEY = "plan.slices";
export const TICKETS_KEY = "tickets";

/**
 * The two halves of this built-in's contract, as DATA, because three places must agree and
 * nothing else could tell them apart: the `declaredWrites()` call below, precheck()'s two
 * refusals, and core/graph-spec.ts's COMMAND_BUILTINS — which is what the HOW-22 builder gates
 * a step against in the browser and again at the save. core/ is node-free and cannot import an
 * executor, so it repeats the strings and graphs/builder.test.ts pins the repetition.
 */
export const LAUNCH_READS = [PLAN_KEY, TICKETS_KEY] as const;
/** The ONLY fact this built-in publishes — the object handed to `declaredWrites()` below. */
export const LAUNCH_PRODUCES = ["launched"] as const;

export function isLaunchBuiltin(run: string): boolean {
  return run.trim().split(/\s+/)[0] === LAUNCH_BUILTIN;
}

/**
 * The workspace registry, injected rather than loaded — the engine stays free of config
 * reading, exactly as the worktree executor takes `reposDir` / `repoName` from its caller.
 */
export interface WorkspaceLookup {
  /** the registered REPO workspace names — the only workspaces a child run can be built in */
  repoNames(): string[];
  /** the registered name for a path, or null when nothing is registered at it */
  nameFor(path: string): string | null;
}

export interface LaunchBuiltinOpts {
  /** `$HOWDAH_HOME/runs` — where a child's run directory would already be */
  runsDir?: string;
  /** the entrypoint a child is spawned through (there is no installed `howdah` binary) */
  cliEntry?: string;
  workspaces?: WorkspaceLookup;
  /** default: detached, unref'd `bun <cliEntry> <argv>` inheriting this process's env */
  spawn?: (argv: string[]) => void;
  /** built-ins + local graphs — needed only to check a parent's `child_graph` input */
  registry?: () => Promise<Registry>;
}

type Failed = AttemptResult & { status: "failed" };
const failed = (reason: string): Failed => ({ status: "failed", writes: {}, reason });

export function launchBuiltinExecutor(opts: LaunchBuiltinOpts = {}): Executor {
  return async (args) => {
    const { def, nodeId, visit, runId, log, reads, effects } = args;
    if (def.kind !== "command") throw new Error("runs:launch on a non-command node");
    const runsDir = opts.runsDir;
    if (!runsDir) return failed(`${LAUNCH_BUILTIN} has no runs directory to launch into (the executor was built without one)`);
    const workspaces = opts.workspaces;
    if (!workspaces) return failed(`${LAUNCH_BUILTIN} has no workspace registry to resolve a slice's workspace through`);

    const started = log.read().find((e) => e.type === "run-started");
    // HOW-115: the feature this plan is for, read from the run's own input exactly as
    // validatePlanProposal reads it, so the approval's check and the launch's cannot disagree
    const featureRaw = started?.type === "run-started" ? started.inputs.feature : undefined;
    const checked = precheck(reads, def, workspaces, started?.type === "run-started" ? started.cwd : undefined, featureRaw);
    if ("status" in checked) return checked;
    const child = await checkedChildBase(started, checked.plan.slices, opts.registry);
    if ("status" in child) return child;
    const base = child.base;

    const command = (argv: string[]) => (opts.cliEntry === undefined ? selfCommand(argv) : ["bun", opts.cliEntry, ...argv]);
    const spawn = opts.spawn ?? ((argv: string[]) => void Bun.spawn(command(argv), { stdout: "ignore", stderr: "ignore", env: { ...process.env } }).unref());
    const overrides = started?.type === "run-started" ? started.overrides : undefined;

    const result: LaunchResult = { launched: [], skipped: [] };
    const unaccounted: string[] = [];
    for (const { slice, ticket, workspace } of checked.targets) {
      const child = childRunId(runId, slice.id);
      // OBSERVED REALITY FIRST. An existing child run dir is a re-attempt, a resume, or an
      // operator jump back onto this node — never a reason to start a second run against the
      // same ticket. It is checked BEFORE the record, so that a record and a reality that
      // disagree are caught below instead of being read as "already launched".
      if (existsSync(join(runsDir, child, "run.jsonl"))) {
        result.skipped.push({ slice_id: slice.id, run_id: child, reason: `run ${child} already exists` });
        continue;
      }
      const effect = `launch-run:${child}`;
      if (effects.claim(effect)) {
        // proven done, and yet no run. The spawn is detached and unawaited — the parent never
        // sees a child's exit code — so the honest thing is to say what is and is not known
        // rather than to report the slice as launched or to silently launch it twice. Doing it
        // again could duplicate a real run that is merely slow to write its first line, and
        // the operator can start it by hand: the id is deterministic and printed here.
        unaccounted.push(child);
        result.skipped.push({
          slice_id: slice.id, run_id: child,
          reason: `${nodeId} recorded launching ${child}, but no run exists at ${join(runsDir, child)} — it never started, or it has not written its first line yet`,
        });
        continue;
      }
      const workspaceOf = (id: string) => checked.targets.find((t) => t.slice.id === id)?.workspace ?? workspace;
      spawn(launchArgs(childRequest(slice, ticket, workspace, checked.plan, runId, overrides, workspaceOf, base, featureRaw), child));
      effects.done(effect, { child, workspace, ticket: ticket.identifier });
      log.append({
        type: "run-spawned", node: nodeId, visit,
        child, graph: childGraph(slice, base), slice_id: slice.id, ticket: ticket.identifier, workspace,
      });
      result.launched.push({ slice_id: slice.id, ticket: ticket.identifier, run_id: child, workspace });
    }

    return {
      status: "succeeded",
      writes: declaredWrites(LAUNCH_BUILTIN, def, { launched: result }),
      // a thread note, not a park: the fan-out that DID happen still stands, and this is a
      // disagreement for a human to look at, never something to auto-resolve
      ...(unaccounted.length ? { reason: `recorded as launched but not found: ${unaccounted.join(", ")} — start each by hand if it is really missing` } : {}),
    };
  };
}

/** `<parent>--<slice id>`: deterministic, so a retry recognises its own earlier launch. */
export function childRunId(parentRunId: string, sliceId: string): string {
  return `${parentRunId}--${sliceId}`;
}

interface Target {
  slice: Slice;
  ticket: SliceTicket;
  /** the registered workspace the child is launched in — never a path */
  workspace: string;
}

/**
 * Everything that could refuse the fan-out, decided BEFORE the first spawn. Returns the
 * launch order (dependencies first) or the one reason the whole node fails.
 */
function precheck(
  reads: ExecArgs["reads"],
  def: Extract<ExecArgs["def"], { kind: "command" }>,
  workspaces: WorkspaceLookup,
  parentCwd: string | undefined,
  featureRaw?: unknown,
): { plan: SlicePlan; targets: Target[] } | Failed {
  const declared = ((def.reads ?? []) as readonly string[]);
  for (const key of LAUNCH_READS)
    if (!declared.includes(key))
      return failed(`${LAUNCH_BUILTIN} reads "${key}", which this node does not declare (it declares: ${declared.join(", ") || "nothing"})`);

  // …and what it says it PRODUCES. `declaredWrites()` would throw on an unproducible key, but
  // only after the fan-out; refusing here is the difference between a graph bug reported with
  // nothing spent and N agent runs started against a node that can never succeed.
  const producible = LAUNCH_PRODUCES as readonly string[];
  const unproducible = Object.keys(def.writes ?? {}).filter((k) => !producible.includes(k));
  if (unproducible.length)
    return failed(
      `${LAUNCH_BUILTIN} cannot produce ${unproducible.join(", ")} — it publishes only ` +
        `${producible.join(", ")}. NOTHING WAS LAUNCHED.`,
    );

  // the plan was already validated when the round opened; checking it again is what makes an
  // operator jump straight onto this node safe, and costs one pass over at most 8 slices
  const validated = validateSlicePlan(reads[PLAN_KEY], {
    knownWorkspaces: workspaces.repoNames(),
    parentWorkspace: parentCwd ? workspaces.nameFor(parentCwd) : null,
    feature: planFeatureOf(featureRaw),
  });
  if (!validated.ok) return failed(`the approved plan in "${PLAN_KEY}" is not launchable: ${validated.errors.join("; ")}`);
  const plan = validated.plan;

  const noTracker = typeof reads[TRACKER_NONE_KEY] === "string" && (reads[TRACKER_NONE_KEY] as string).trim() !== "";
  const tickets = readTickets(reads[TICKETS_KEY]);
  if (!tickets) return failed(`"${TICKETS_KEY}" is not { "tickets": [ { "slice_id", "identifier", "url" }, … ] } — nothing was launched`);

  const bySlice = new Map<string, SliceTicket>();
  for (const t of tickets) {
    if (bySlice.has(t.slice_id)) return failed(`two tickets name slice "${t.slice_id}" (${bySlice.get(t.slice_id)!.identifier} and ${t.identifier}) — nothing was launched`);
    bySlice.set(t.slice_id, t);
  }
  const ids = new Set(plan.slices.map((s) => s.id));
  for (const t of tickets) {
    if (!ids.has(t.slice_id)) return failed(`ticket ${t.identifier || "(unnamed)"} names slice "${t.slice_id}", which is not in the approved plan — nothing was launched`);
    if (!t.identifier.trim()) return failed(`the ticket for slice "${t.slice_id}" has no identifier — nothing was launched`);
    // HOW-143: a workspace with no issue tracker files nothing, so its "tickets" have no url —
    // accepted only when the step was really told so (`tracker.none`, from create_worktree)
    if (!t.url.trim() && !noTracker) return failed(`ticket ${t.identifier} (slice "${t.slice_id}") has no url — nothing was launched`);
  }

  const targets: Target[] = [];
  for (const slice of launchOrder(plan.slices)) {
    const ticket = bySlice.get(slice.id);
    if (!ticket) return failed(`slice "${slice.id}" was approved but no ticket was raised for it — nothing was launched`);
    const workspace = slice.workspace ?? (parentCwd ? workspaces.nameFor(parentCwd) : null);
    if (!workspace)
      return failed(
        `slice "${slice.id}" names no workspace and this run's folder (${parentCwd ?? "none"}) is not a registered one, ` +
          `so there is nowhere to launch it — register it with \`howdah workspace add\`, or give the slice a workspace`,
      );
    if (!workspaces.repoNames().includes(workspace))
      return failed(
        `slice "${slice.id}" would be built in workspace "${workspace}", which is not a registered REPO workspace — ` +
          `${childGraph(slice)} needs one to make a worktree in (registered: ${workspaces.repoNames().join(", ") || "none"})`,
      );
    targets.push({ slice, ticket, workspace });
  }
  return { plan, targets };
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/** A tolerant read of the tickets step's output; null when it is not that shape at all. */
function readTickets(v: unknown): SliceTicket[] | null {
  const list = isRecord(v) && Array.isArray(v.tickets) ? v.tickets : Array.isArray(v) ? v : null;
  if (!list) return null;
  const tickets: SliceTicket[] = [];
  for (const t of list) {
    if (!isRecord(t) || typeof t.slice_id !== "string") return null;
    tickets.push({
      slice_id: t.slice_id,
      identifier: typeof t.identifier === "string" ? t.identifier : "",
      url: typeof t.url === "string" ? t.url : "",
      ...(typeof t.title === "string" ? { title: t.title } : {}),
    });
  }
  return tickets;
}

/**
 * Plan order, with a slice's dependencies ahead of it (Kahn, ties broken by declaration order,
 * so a plan with no dependencies launches exactly as it was written). The validator already
 * refused cycles; anything that somehow survives one is appended in declaration order rather
 * than dropped — a slice with a ticket always gets launched.
 */
export function launchOrder(slices: readonly Slice[]): Slice[] {
  const ids = new Set(slices.map((s) => s.id));
  const pending = slices.map((s) => ({ slice: s, deps: new Set(s.depends_on.map((d) => d.slice).filter((d) => ids.has(d) && d !== s.id)) }));
  const done = new Set<string>();
  const ordered: Slice[] = [];
  while (pending.length) {
    const i = pending.findIndex((p) => [...p.deps].every((d) => done.has(d)));
    const next = pending.splice(i === -1 ? 0 : i, 1)[0]!;
    done.add(next.slice.id);
    ordered.push(next.slice);
  }
  return ordered;
}

/** The child's whole launch: its inputs, its workspace, its label, and the parent's overrides. */
function childRequest(
  slice: Slice,
  ticket: SliceTicket,
  workspace: string,
  plan: SlicePlan,
  parentRunId: string,
  parentOverrides: ParentOverrides,
  workspaceOf: (sliceId: string) => string,
  base?: string,
  featureRaw?: unknown,
): LaunchRequest {
  const feature = childFeature(slice, featureRaw);
  const request: LaunchRequest = {
    graph: childGraph(slice, base),
    inputs: {
      goal: childGoal(slice, plan),
      work: childWork(slice, ticket, plan),
      // HOW-57: only a stacked child declares `deps` — implement-ticket's inputs are unchanged
      ...(slice.depends_on.length ? { deps: childDeps(slice, parentRunId, workspaceOf) } : {}),
      // HOW-115 (FC-4/FC-5): a feature's child is tagged the HOW-122 way — featureInput, read
      // back by featureRunTag — and handed its slice's QA case; a plan with no feature adds neither
      ...(feature ? { feature } : {}),
      ...(feature && slice.qa_case ? { qa_case: JSON.stringify(slice.qa_case) } : {}),
    },
    workspace,
    parent: parentRunId,
  };
  const name = childName(slice, ticket);
  if (name) request.name = name;
  const overrides = inheritedOverrides(parentOverrides);
  if (overrides) request.overrides = overrides;
  return request;
}

/**
 * HOW-115: the child's `feature` input — the parent's feature id and EVERY approved box with its
 * name, this slice's own boxes marked `mine: true` and the rest `mine: false` (so a slice with no
 * box of its own is on none), neighbours flagged. Written by core/feature.ts `featureInput`, the
 * same writer HOW-122's New run uses, so `featureRunTag` reads a child exactly as it reads a
 * single run. Undefined when the parent has no feature.
 */
export function childFeature(slice: Pick<Slice, "boxes" | "neighbours">, featureRaw: unknown): string | undefined {
  const tag = featureRunTag({ inputs: { feature: featureRaw } });
  if (!tag) return undefined;
  const parsed = typeof featureRaw === "string" && featureRaw.trim().startsWith("{") ? safeJson(featureRaw) : featureRaw;
  const listed = isRecord(parsed) && Array.isArray(parsed.boxes) ? parsed.boxes : [];
  const mine = new Set(slice.boxes ?? []);
  const near = new Set(slice.neighbours ?? []);
  const boxes = listed.flatMap((b) => {
    const slug = typeof b === "string" ? b : isRecord(b) && typeof b.slug === "string" ? b.slug : null;
    if (!slug) return [];
    const name = isRecord(b) && typeof b.name === "string" ? b.name : undefined;
    return [{ slug, ...(name !== undefined ? { name } : {}), mine: mine.has(slug), ...(near.has(slug) ? { neighbour: true } : {}) }];
  });
  return featureInput(tag.feature, boxes);
}

const safeJson = (t: string): unknown => { try { return JSON.parse(t); } catch { return null; } };

type ParentOverrides = Extract<import("../../log/events").RunEvent, { type: "run-started" }>["overrides"];

/**
 * The parent's run-level overrides, carried to every child: a fan-out started on codex fans
 * out to codex, and one pinned to a model or an effort keeps it.
 *
 * `permissionMode` is DELIBERATELY not inherited. The parent's planning step is read-only by
 * declaration, so an operator who launched the parent in `plan` mode was talking about the
 * planning — inheriting it would hand every child a mode in which it cannot edit a file, and
 * a run override beats the node setting, so every child would fail for a reason that never
 * appeared in the plan the operator approved.
 */
function inheritedOverrides(parent: ParentOverrides): LaunchRequest["overrides"] | undefined {
  if (!parent) return undefined;
  const { permissionMode: _ignored, ...inherited } = parent;
  return Object.values(inherited).some((v) => v !== undefined) ? inherited : undefined;
}

/** The slice's own outcome, with the one line of feature context that says what it is part of. */
function childGoal(slice: Slice, plan: SlicePlan): string {
  return plan.feature ? `${slice.goal} (one vertical slice of: ${plan.feature})` : slice.goal;
}

/**
 * The ticket as `implement-ticket` reads it — its prompts render `work` under the heading
 * "Ticket:", so this is the ticket, not a summary of one.
 */
function childWork(slice: Slice, ticket: SliceTicket, plan: SlicePlan): string {
  // HOW-143: with no tracker there is no url to print, and no blank line where one would be
  const parts = [`${ticket.identifier}: ${ticket.title ?? slice.title}`, ...(ticket.url.trim() ? [ticket.url] : []), "", slice.work, "", `How to verify:\n${slice.verify}`];
  if (slice.depends_on.length)
    parts.push(
      "",
      `Depends on other slices of this feature (each has its own ticket and PR; this run waits for them): ${slice.depends_on.map(describeDep).join(", ")}`,
    );
  if (plan.out_of_scope.length) parts.push("", `Out of scope for the whole feature: ${plan.out_of_scope.join("; ")}`);
  return parts.join("\n");
}

/**
 * The child's display label: the ticket, then the slice id if that is not a legal run name
 * (a long enough title is not). A label is never worth refusing a launch over.
 */
function childName(slice: Slice, ticket: SliceTicket): string | undefined {
  for (const candidate of [`${ticket.identifier} ${ticket.title ?? slice.title}`, ticket.identifier, slice.id]) {
    const r = normalizeRunName(candidate);
    if (r.ok && r.name) return r.name;
  }
  return undefined;
}
