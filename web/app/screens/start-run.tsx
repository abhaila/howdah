/**
 * The launch form (screen 6), out of main.tsx (HOW-16 P1). It borrows two pieces rather than
 * copying them: `AddWorkspace` from Settings (a repo graph with no repo registered has to be
 * able to register one here) and `ConfigFields` from Graphs (run overrides and node tuning
 * are the same six fields, and two copies is how they drift).
 *
 * The run-overrides disclosure was a `.linkish` span with an onClick — no role, no tabIndex,
 * no key handler (P2.8). It is a `Button variant="link"` carrying `aria-expanded`.
 *
 * The run name (HOW-18) is an optional display label; the server validates it with the same
 * core/run-name.ts rule the CLI uses, and its refusal shows here like any launch error.
 *
 * HOW-66 (HOW-56 D-1B): "Draft a graph" is not a form of the graph's inputs. draft-graph is
 * picked like any graph, and the generic input loop becomes ONE intent box, an optional base
 * ("Let the agent choose", or any graph the builder can open — the drafter's catalog) and the
 * optional workspace. The body is core/draft-launch.ts draftLaunchRequest, the same builder a
 * redraft goes through, so what a draft run is told cannot depend on where it was started.
 *
 * HOW-71: the Graphs page's "Draft a graph" lands here as `?graph=draft-graph[&base=<name>]`.
 * A `?base=` that is not one of `bases` reads as "Let the agent choose" AND is never sent: a
 * native select shown an invalid value must not hide what gets POSTed.
 *
 * HOW-68 put the form on the shared frame as a 720px reading column:
 *
 *   A real label above every field, and what is still missing said IN WORDS beside the one
 *   primary action ("Still needed: goal, a repo workspace") — the button used to go grey with
 *   no reason given.
 *   The command this form will run, in mono, with a copy button: the same argv
 *   core/launch-args.ts builds for the server, so what is previewed is what is spawned, and a
 *   run can be taken to a terminal exactly as configured.
 *   Run overrides behind an "Advanced options" disclosure — six fields most runs never touch.
 *   ⌘↵ / Ctrl ↵ launches from anywhere on the form, text fields included. The launch bar is the
 *   frame's foot, so it is on screen at 1024×640 however long the graph's inputs are.
 *
 * HOW-122: a run can be FOR A FEATURE. The Feature page's Start a run lands here as
 * `?feature=<id>`, or the operator picks one from the Feature list (only open features with an
 * approved revision). The attached feature is a removable chip ("For feature: <name>") over a
 * checklist of its approved boxes, all ticked, and the feature's goal prefills an empty `goal`
 * input (still editable). On launch the feature rides the request as one more input —
 * `inputs.feature = featureInput(id, boxes)`, the shape core/feature.ts `featureRunTag` reads
 * and HOW-115's runs:launch writes — through the same POST /api/runs → core/launch-args.ts
 * path, for any graph. No second launch path, and nothing stored beyond run-started. A
 * `?feature=` that cannot be attached says why and is never sent.
 */
import { useEffect, useState } from "react";
import { Check, ChevronDown, ChevronRight, Copy, Play, X } from "lucide-react";
import type { GraphCatalog, GraphInfo, Workspaces } from "@/lib/types";
import { getJSON } from "@/lib/net";
import { graphDescription } from "@/lib/format";
import { useShortcuts } from "@/lib/shortcuts";
import { DRAFT_GRAPH } from "../../../core/catalog";
import { draftLaunchRequest } from "../../../core/draft-launch";
import { launchArgs, type LaunchRequest } from "../../../core/launch-args";
import { featureInput, latestRevision, type BoxRef } from "../../../core/feature";
import type { FeatureSummary, FeatureView } from "../../feature";
import { Checkbox } from "@/components/ui/checkbox";
import type { AgentConfigDto } from "../graph-dag";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Kbd } from "@/components/ui/kbd";
import { Label } from "@/components/ui/label";
import { Select } from "@/components/ui/select";
import { Textarea } from "@/components/ui/textarea";
import { Tooltip } from "@/components/ui/tooltip";
import { useToast } from "@/components/ui/toast";
import { AddWorkspace } from "./settings";
import { ConfigFields } from "./graphs";
import { FieldError, Hint, LoadError, Screen, Section } from "./frame";
import { LINK } from "./prompts";

/** one argv word, quoted for a POSIX shell only when it needs to be */
const shellWord = (w: string) => (/^[A-Za-z0-9_@%+=:,./-]+$/.test(w) ? w : `'${w.replace(/'/g, `'\\''`)}'`);

/**
 * The command the form will run, as the operator would type it. Built from the SAME argv the
 * launch route spawns (core/launch-args.ts) minus the `--id` the server mints, so the preview
 * cannot drift from the launch. Pure, for the test.
 */
export function launchCommand(request: LaunchRequest): string {
  const args = launchArgs(request, "");
  const at = args.indexOf("--id");
  if (at !== -1) args.splice(at, 2);
  return ["bun", "cli/main.ts", ...args].map(shellWord).join(" ");
}

/** HOW-122: the graph input the feature rides on — `featureRunTag` reads exactly this name */
export const FEATURE_INPUT = "feature";

/** a feature the form can attach: open, with an approved revision for the run to cover */
export const attachable = (f: Pick<FeatureSummary, "closed" | "phase">): boolean => !f.closed && f.phase.kind !== "drawing";

type Attached =
  | { kind: "none" }
  | { kind: "loading"; id: string }
  | { kind: "ready"; id: string; name: string; goal: string; boxes: BoxRef[] }
  | { kind: "error"; id: string; message: string };

async function loadFeature(id: string): Promise<Attached> {
  const res = await fetch(`/api/features/${encodeURIComponent(id)}`).catch(() => null);
  if (!res) return { kind: "error", id, message: "The viewer's server did not answer, so the feature could not be attached." };
  const body = (await res.json().catch(() => null)) as (FeatureView & { error?: string }) | null;
  if (!res.ok || !body?.state) return { kind: "error", id, message: `No feature "${id}" could be found${body?.error ? `: ${body.error}` : "."}` };
  if (body.state.closed) return { kind: "error", id, message: `"${body.state.name}" is closed. Reopen it before starting a run for it.` };
  const rev = latestRevision(body.state);
  if (!rev) return { kind: "error", id, message: `"${body.state.name}" has no approved drawing yet. Approve it on its Plan tab first.` };
  return { kind: "ready", id, name: body.state.name, goal: body.state.goal, boxes: rev.boxes };
}

/** HOW-122: the request with the feature added as its `feature` input, ticked boxes in revision order */
export function withFeature(request: LaunchRequest, attached: Attached, ticked: ReadonlySet<string>): LaunchRequest {
  if (attached.kind !== "ready") return request;
  const boxes = attached.boxes.map((b) => b.slug).filter((slug) => ticked.has(slug));
  return { ...request, inputs: { ...(request.inputs ?? {}), [FEATURE_INPUT]: featureInput(attached.id, boxes) } };
}

export function StartRun() {
  const [catalog, setCatalog] = useState<GraphInfo[]>([]);
  // HOW-68: a catalog that could not be read is said. The form used to open with an empty graph
  // list and "Still needed: a graph", as if there were none to choose.
  const [catalogFailed, setCatalogFailed] = useState(false);
  const [workspaces, setWorkspaces] = useState<Workspaces>({ repos: [], folders: [] });
  // HOW-65: a just-saved draft's receipt says "Run it" and lands here with the graph picked
  const [graph, setGraph] = useState<string>(() => new URLSearchParams(location.search).get("graph") ?? "");
  const [name, setName] = useState<string>("");
  const [inputs, setInputs] = useState<Record<string, string>>({});
  const [workspace, setWorkspace] = useState<string>("");
  // draft-graph only (D-1B): the request, and the graph to start from ("" = the agent chooses)
  const [intent, setIntent] = useState<string>("");
  const [base, setBase] = useState<string>(() => new URLSearchParams(location.search).get("base") ?? "");
  const [overrides, setOverrides] = useState<AgentConfigDto>({});
  const [showOverrides, setShowOverrides] = useState(false);
  const [busy, setBusy] = useState(false);
  const [copied, setCopied] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const { toast } = useToast();
  // HOW-122: the feature this run is for, its ticked boxes, and the features the picker offers
  const [attached, setAttached] = useState<Attached>(() => {
    const id = new URLSearchParams(location.search).get("feature");
    return id ? { kind: "loading", id } : { kind: "none" };
  });
  const [ticked, setTicked] = useState<Set<string>>(new Set());
  const [features, setFeatures] = useState<FeatureSummary[] | null>(null);
  const [prefilled, setPrefilled] = useState<string>("");
  const attach = (id: string) => {
    if (!id) { setAttached({ kind: "none" }); return; }
    setAttached({ kind: "loading", id });
  };
  const attachingId = attached.kind === "loading" ? attached.id : null;
  useEffect(() => {
    if (attachingId === null) return;
    let live = true;
    void loadFeature(attachingId).then((a) => {
      if (!live) return;
      setAttached(a);
      if (a.kind === "ready") setTicked(new Set(a.boxes.map((b) => b.slug)));
    });
    return () => { live = false; };
  }, [attachingId]);

  const loadWorkspaces = () => getJSON<Workspaces>("/api/workspaces").then(setWorkspaces).catch(() => {});
  // a graph another graph starts takes inputs only its parent can fill (implement-stacked's
  // `deps` names sibling runs), so it is not offered here — the Graphs page says who starts it
  const loadCatalog = () => getJSON<GraphCatalog>("/api/graphs").then((c) => { setCatalog(c.graphs); setCatalogFailed(false); }).catch(() => setCatalogFailed(true));
  useEffect(() => {
    void loadCatalog();
    loadWorkspaces();
    getJSON<FeatureSummary[]>("/api/features").then(setFeatures).catch(() => setFeatures([]));
  }, []);
  const graphs = catalog.filter((g) => !g.launched_by);
  // a base is anything the drafter's catalog offers: every graph the builder can open
  const bases = catalog.filter((g) => g.builder);
  const chosenBase = bases.some((g) => g.name === base) ? base : "";
  const selected = graphs.find((g) => g.name === graph);
  const drafting = graph === DRAFT_GRAPH;
  const options = selected?.kind === "repo" ? workspaces.repos : [...workspaces.repos, ...workspaces.folders];
  // the chip carries the graph's own `feature` input, if it declares one
  const formInputs = selected?.inputs.filter((k) => !(k === FEATURE_INPUT && attached.kind === "ready")) ?? [];

  // HOW-122: the feature's goal fills an EMPTY goal once per (feature, graph); after that it is the operator's
  const prefillKey = attached.kind === "ready" && selected?.inputs.includes("goal") ? `${attached.id}\0${graph}` : "";
  useEffect(() => {
    if (!prefillKey || prefillKey === prefilled || attached.kind !== "ready") return;
    setPrefilled(prefillKey);
    if (!(inputs.goal ?? "").trim()) setInputs((cur) => ({ ...cur, goal: attached.goal }));
  }, [prefillKey, prefilled, attached, inputs.goal]);

  // what is still missing, in the form's own words — the reason the button is not ready
  const missing: string[] = !selected ? ["a graph"] : [
    ...(drafting ? (intent.trim() ? [] : ["what the graph should do"]) : formInputs.filter((k) => !(inputs[k] ?? "").trim())),
    ...(selected.kind === "repo" && !workspace ? ["a repo workspace"] : []),
    ...(attached.kind === "loading" ? ["the feature to finish loading"] : attached.kind === "error" ? ["a feature that can be attached, or remove it"] : []),
  ];
  const plain: LaunchRequest | null = !selected ? null : drafting
    ? draftLaunchRequest({ intent, base: chosenBase || undefined, workspace: workspace || undefined, name: name.trim() || undefined, overrides })
    : { graph, name: name.trim() || undefined, inputs, workspace: workspace || undefined, overrides };
  const request = plain && withFeature(plain, attached, ticked);
  const command = request ? launchCommand(request) : "";

  const launch = async () => {
    if (busy || missing.length > 0 || !request) return;
    setBusy(true);
    setError(null);
    try {
      const r = await fetch("/api/runs", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(request),
      });
      if (!r.ok) throw new Error((await r.json() as any).error ?? "launch failed");
      const { id } = (await r.json()) as { id: string };
      toast(name.trim() ? `Launched "${name.trim()}" as ${id}` : `Launched ${graph} as ${id}`);
      location.assign(`/run/${id}`);
    } catch (e) {
      const why = e instanceof Error ? e.message : String(e);
      setError(why);
      toast(why, "error");
      setBusy(false);
    }
  };
  // not a single key, so it works from inside a field — which is where the operator's hands are
  useShortcuts([{ id: "launch.submit", scope: "New run", label: "Launch the run", keys: "mod+enter", palette: false, disabled: missing.length > 0 || busy, run: () => void launch() }]);
  useEffect(() => {
    if (!copied) return;
    const t = setTimeout(() => setCopied(false), 1600);
    return () => clearTimeout(t);
  }, [copied]);

  if (catalogFailed && catalog.length === 0)
    return <Screen name="new-run" title="New run" width="form"><LoadError what="the graphs" onRetry={() => { void loadCatalog(); loadWorkspaces(); }} /></Screen>;
  return (
    <Screen
      name="new-run"
      title="New run"
      width="form"
      footer={
        <footer data-slot="launch-bar" className="flex min-h-12 shrink-0 flex-wrap items-center gap-x-3 gap-y-1 border-t border-border px-6 py-2">
          <Button disabled={busy ? false : missing.length > 0} loading={busy} onClick={launch}>
            {!busy && <Play />}{busy ? "Launching" : "Launch run"} <Kbd keys="mod+enter" decorative />
          </Button>
          {/* the reason the button is not ready, said in words and announced when it changes */}
          <p role="status" data-slot="launch-missing" className="m-0 min-w-0 flex-1 text-sm text-muted-foreground">
            {missing.length > 0 ? `Still needed: ${missing.join(", ")}.` : selected?.kind === "repo" ? "It will create a worktree and a branch in the workspace." : ""}
          </p>
        </footer>
      }
    >
      <Section title="What to run">
        <Label>
          Graph
          <Select value={graph} onChange={(e) => { setGraph(e.target.value); setInputs({}); }}>
            <option value="">Choose a graph…</option>
            {graphs.map((g) => <option key={g.name} value={g.name}>{g.name}</option>)}
          </Select>
        </Label>
        {selected ? graphDescription(selected.description) && <Hint>{graphDescription(selected.description)}</Hint> : <Hint>A graph is the shape of the work: its steps, and what each hands to the next. <a className={LINK} href="/graphs">See what each one does</a>.</Hint>}
        {selected && (
          <Label>
            Run name (optional)
            <Input value={name} onChange={(e) => setName(e.target.value)} placeholder="Shown in the runs list instead of the goal" />
          </Label>
        )}
      </Section>

      {/* HOW-122: after the graph, before the inputs it may prefill */}
      <FeatureSection
        attached={attached}
        features={features}
        ticked={ticked}
        onAttach={attach}
        onTick={(slug, on) => setTicked((cur) => { const next = new Set(cur); if (on) next.add(slug); else next.delete(slug); return next; })}
      />

      {selected && (
        <Section title={drafting ? "The graph to draft" : "Inputs"}>
          {drafting && (
            <>
              <Label>
                What should the graph do?
                <Textarea value={intent} onChange={(e) => setIntent(e.target.value)} rows={4} placeholder="like quick-task, but with a review step before it finishes" />
              </Label>
              <Label>
                Base (optional)
                <Select value={chosenBase} onChange={(e) => setBase(e.target.value)}>
                  <option value="">Let the agent choose</option>
                  {bases.map((g) => <option key={g.name} value={g.name}>{g.name}</option>)}
                </Select>
              </Label>
            </>
          )}
          {!drafting && formInputs.length === 0 && <Hint>This graph takes no inputs.</Hint>}
          {!drafting && formInputs.map((k) => (
            <Label key={k}>
              {k}
              <Input value={inputs[k] ?? ""} onChange={(e) => setInputs({ ...inputs, [k]: e.target.value })} />
            </Label>
          ))}
          <Label>
            Workspace {selected.kind === "repo" ? "(repo required)" : drafting ? "(optional)" : ""}
            <Select value={workspace} onChange={(e) => setWorkspace(e.target.value)}>
              <option value="">{selected.kind === "repo" ? (options.length ? "Choose a repo…" : "No repos registered") : "None (log only)"}</option>
              {options.map((w) => <option key={w.name} value={w.name}>{w.name} — {w.path}</option>)}
            </Select>
          </Label>
          {selected.kind === "repo" && options.length === 0 && (
            <AddWorkspace hint="This graph creates worktrees and pull requests, so it needs a registered git repository." onAdded={loadWorkspaces} />
          )}
        </Section>
      )}

      {selected && (
        <div className="flex flex-col gap-3">
          <Button variant="ghost" size="sm" className="-ml-2 self-start" aria-expanded={showOverrides} aria-controls="run-overrides" onClick={() => setShowOverrides(!showOverrides)}>
            {showOverrides ? <ChevronDown /> : <ChevronRight />}Advanced options
          </Button>
          {showOverrides && (
            <div id="run-overrides" className="flex flex-col gap-3">
              <Hint>Run overrides beat every step and graph setting, for this run only.</Hint>
              <ConfigFields value={overrides} onChange={setOverrides} />
            </div>
          )}
        </div>
      )}

      {selected && (
        <Section title="Command" description="What this form runs. Copy it to launch the same run from a terminal.">
          <div className="flex items-start gap-1 rounded-[var(--radius-sm)] border border-border bg-muted py-1.5 pl-3 pr-1.5">
            <code data-slot="launch-command" className="min-w-0 flex-1 whitespace-pre-wrap py-0.5 font-mono text-code leading-5 text-foreground [overflow-wrap:anywhere]">{command}</code>
            <Tooltip content={copied ? "Copied the command" : "Copy the command"} side="left" align="center">
              <Button variant="ghost" size="icon-sm" aria-label={copied ? "Copied the command" : "Copy the command"} onClick={() => { void navigator.clipboard?.writeText(command).then(() => setCopied(true), () => setCopied(false)); }}>
                {copied ? <Check /> : <Copy />}
              </Button>
            </Tooltip>
          </div>
        </Section>
      )}

      {error && <FieldError pre>{error}</FieldError>}
    </Screen>
  );
}

/**
 * HOW-122: the feature a run is for. Attached, it is a removable chip over the approved boxes'
 * checklist; otherwise a picker of the features a run can be for. Existing primitives only, no
 * amber: being for a feature is lineage, not news.
 */
function FeatureSection({ attached, features, ticked, onAttach, onTick }: {
  attached: Attached;
  features: FeatureSummary[] | null;
  ticked: ReadonlySet<string>;
  onAttach: (id: string) => void;
  onTick: (slug: string, on: boolean) => void;
}) {
  const offered = (features ?? []).filter(attachable);
  return (
    <Section title="Feature (optional)">
      {attached.kind === "ready" ? (
        <>
          <span data-slot="launch-feature" className="inline-flex min-h-7 max-w-full items-center gap-1 self-start rounded-[var(--radius-sm)] border border-border py-0.5 pl-2.5 pr-0.5 text-sm text-foreground">
            <span className="min-w-0 [overflow-wrap:anywhere]">For feature: {attached.name}</span>
            <Tooltip content="Remove the feature" side="top" align="center">
              <Button variant="ghost" size="icon-sm" aria-label="Remove the feature" onClick={() => onAttach("")}><X /></Button>
            </Tooltip>
          </span>
          {attached.boxes.length === 0 ? <Hint>Its approved drawing has no boxes, so the run is for the feature as a whole.</Hint> : (
            <fieldset data-slot="launch-feature-boxes" className="m-0 flex flex-col gap-2 border-0 p-0">
              <legend className="mb-1 p-0 text-sm font-medium text-foreground">Boxes this run covers</legend>
              {attached.boxes.map((b) => (
                <Checkbox key={b.slug} label={b.name} checked={ticked.has(b.slug)} onChange={(e) => onTick(b.slug, e.target.checked)} />
              ))}
              <Hint>Untick any box this run does not touch. The feature's Build tab shows the run on each ticked box.</Hint>
            </fieldset>
          )}
        </>
      ) : (
        <>
          <Label>
            Feature
            <Select data-slot="launch-feature-picker" value={attached.kind === "none" ? "" : attached.id} onChange={(e) => onAttach(e.target.value)} disabled={attached.kind === "loading"}>
              <option value="">No feature</option>
              {attached.kind !== "none" && !offered.some((f) => f.id === attached.id) && <option value={attached.id}>{attached.id}</option>}
              {offered.map((f) => <option key={f.id} value={f.id}>{f.name}</option>)}
            </Select>
          </Label>
          {attached.kind === "error" ? (
            <span className="flex flex-wrap items-center gap-2">
              <FieldError>{attached.message}</FieldError>
              <Button variant="outline" size="sm" onClick={() => onAttach("")}>Remove the feature</Button>
            </span>
          ) : features !== null && offered.length === 0 ? (
            <Hint>No feature is ready for a run. A feature can have runs once its drawing is approved. <a className={LINK} href="/features">See Features</a>.</Hint>
          ) : (
            <Hint>Start this run as part of a feature, and it shows on that feature's Build tab.</Hint>
          )}
        </>
      )}
    </Section>
  );
}
