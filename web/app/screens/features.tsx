/**
 * The Features screen (HOW-114, DT2; docs/designs/feature-canvas.md FCD-2, FCD-3, FCD-10).
 *
 * The Runs list's anatomy, so nothing about it has to be learned twice: a `Screen`, one 36px
 * row per feature with hairline separators, ONE tab stop for the whole list (lib/list-nav.ts),
 * J/K to move, Enter to open, `/` to filter. A row is
 *
 *   rollup glyph · name · phase word (· waiting · drift) · workspaces · updated
 *
 * HOW-116: the drift count (core/feature.ts `driftCount`) rides in the phase column, in muted
 * words like the rest of it.
 *
 * The glyph is the feature's most urgent run (core/feature.ts `rollupStatus`, FCD-10's order),
 * so a feature with a child waiting on you shows the amber triangle and sorts first (the server
 * sorts: web/feature.ts `sortFeatures`). Closed features sit under a fold at the end.
 *
 * New feature is the screen's one primary action and its `C` (a screen row, which the registry
 * resolves ahead of the shell's "New run" for the same key). It opens a Dialog — name, goal and
 * the workspaces it spans (at least one, R16) — that posts to the same createFeature() the CLI
 * calls.
 */
import { useCallback, useEffect, useRef, useState } from "react";
import { ChevronDown, ChevronRight, Plus, Search } from "lucide-react";
import type { FeatureSummary } from "../../feature";
import { getJSON } from "@/lib/net";
import { navigate } from "@/lib/nav";
import { fmtWhen } from "@/lib/format";
import { useListNav } from "@/lib/list-nav";
import { useShortcuts } from "@/lib/shortcuts";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Dialog } from "@/components/ui/dialog";
import { EmptyState } from "@/components/ui/empty-state";
import { Input } from "@/components/ui/input";
import { Kbd } from "@/components/ui/kbd";
import { Label } from "@/components/ui/label";
import { Row } from "@/components/ui/row";
import { Skeleton } from "@/components/ui/skeleton";
import { Textarea } from "@/components/ui/textarea";
import { Truncate } from "@/components/ui/truncate";
import { STATUS_LABEL, StatusGlyph } from "../status";
import { FieldError, Hint, KeyHints, Screen } from "./frame";

/** the row's columns: glyph · name · phase · workspaces · updated; one 36px line down to 1024px */
export const FEATURE_ROW = "grid min-h-9 grid-cols-[16px_minmax(0,5fr)_minmax(0,3fr)_minmax(0,3fr)_96px] items-center gap-x-3 border-b border-border px-2 py-1.5 text-sm leading-[1.4] no-underline";

export const matchesFeature = (f: FeatureSummary, q: string): boolean => {
  const t = q.trim().toLowerCase();
  return t === "" || [f.name, f.id, f.phase.word, ...f.workspaces].some((s) => s.toLowerCase().includes(t));
};

/** HOW-116 (FCD-2): the Where lens's drift count, neutral — never amber, never red */
export const driftWords = (n: number | null): string | null => (n && n > 0 ? `${n} ${n === 1 ? "difference" : "differences"} from the picture` : null);

function FeatureRow({ f, selected }: { f: FeatureSummary; selected: boolean }) {
  const status = f.rollup?.status ?? f.phase.status;
  const glyphLabel = f.rollup ? `${STATUS_LABEL[f.rollup.status]}${f.rollup.count > 1 ? ` (most urgent of ${f.rollup.count} runs)` : ""}` : f.phase.word;
  return (
    <Row className={FEATURE_ROW} href={`/features/${encodeURIComponent(f.id)}`} needsInput={f.waiting > 0} selected={selected} data-nav-row={f.id}>
      <StatusGlyph status={status} label={glyphLabel} />
      <span data-col="name" className="flex min-w-0"><Truncate className="text-body font-medium text-foreground">{f.name}</Truncate></span>
      <span data-col="phase" className="flex min-w-0 text-muted-foreground"><Truncate>{[f.phase.word, f.waiting > 0 ? `${f.waiting} waiting on you` : null, driftWords(f.drift)].filter(Boolean).join(" · ")}</Truncate></span>
      <span data-col="workspaces" className="flex min-w-0 text-muted-foreground"><Truncate>{f.workspaces.join(", ")}</Truncate></span>
      <span data-col="updated" className="whitespace-nowrap text-right text-xs tabular-nums text-muted-foreground">{f.updated ? fmtWhen(f.updated) : "—"}</span>
    </Row>
  );
}

/** FCD-3 "Loading": six skeleton rows in the row's shape */
export function FeatureRowsLoading() {
  return (
    <div className="flex flex-col" role="status" aria-busy="true" aria-live="polite" data-slot="features-loading">
      <span className="sr-only">Loading features</span>
      {Array.from({ length: 6 }, (_, i) => (
        <div key={i} className={FEATURE_ROW}>
          <Skeleton className="size-3.5 rounded-full" /><Skeleton className="h-3.5 w-3/4" /><Skeleton className="h-3.5 w-1/2" /><Skeleton className="h-3.5 w-1/2" /><Skeleton className="h-3.5 w-full" />
        </div>
      ))}
    </div>
  );
}

/** New feature: name, goal and the workspaces it spans (R16), through the same createFeature() as the CLI */
export function NewFeatureDialog({ open, onClose, onCreated }: { open: boolean; onClose: () => void; onCreated: (id: string) => void }) {
  const [name, setName] = useState("");
  const [goal, setGoal] = useState("");
  const [workspaces, setWorkspaces] = useState<string[]>([]);
  const [known, setKnown] = useState<string[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    if (!open) return;
    setError(null);
    getJSON<{ repos: Array<{ name: string }>; folders: Array<{ name: string }> }>("/api/workspaces")
      .then((w) => setKnown([...(w.repos ?? []), ...(w.folders ?? [])].map((x) => x.name)))
      .catch(() => setKnown([]));
  }, [open]);
  const submit = async () => {
    setBusy(true);
    setError(null);
    try {
      const res = await fetch("/api/features", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ name, goal, workspaces }) });
      const body = (await res.json().catch(() => ({}))) as { id?: string; error?: string };
      if (!res.ok || !body.id) { setError(body.error ?? `The server answered ${res.status}.`); return; }
      setName(""); setGoal(""); setWorkspaces([]);
      onCreated(body.id);
    } catch {
      setError("The viewer's server did not answer.");
    } finally {
      setBusy(false);
    }
  };
  const ready = name.trim() !== "" && goal.trim() !== "" && workspaces.length > 0;
  return (
    <Dialog open={open} onClose={onClose} title="New feature" description="Draw it before you build it. A feature spans one or more workspaces; each slice of its plan names one.">
      <form className="flex flex-col gap-4" onSubmit={(e) => { e.preventDefault(); if (ready && !busy) void submit(); }}>
        <Label>Name<Input data-autofocus value={name} onChange={(e) => setName(e.target.value)} placeholder="Monthly billing" /></Label>
        <Label>Goal<Textarea value={goal} onChange={(e) => setGoal(e.target.value)} rows={3} placeholder="What should be true when this feature is done?" /></Label>
        <fieldset className="m-0 flex flex-col gap-2 border-0 p-0">
          <legend className="mb-1 p-0 text-xs font-semibold text-muted-foreground">Workspaces</legend>
          {known === null ? <Skeleton className="h-6 w-40" />
            : known.length === 0 ? <Hint>No workspace is configured. Add one in Settings, or with <code>bun cli/main.ts workspace add</code>.</Hint>
            : known.map((w) => (
              <Checkbox key={w} label={w} checked={workspaces.includes(w)} onChange={(e) => setWorkspaces((cur) => (e.target.checked ? [...cur, w] : cur.filter((x) => x !== w)))} />
            ))}
        </fieldset>
        {error && <FieldError>{error}</FieldError>}
        <div className="flex justify-end gap-2">
          <Button variant="ghost" onClick={onClose}>Cancel</Button>
          <Button type="submit" disabled={!ready} loading={busy}>Create feature</Button>
        </div>
      </form>
    </Dialog>
  );
}

export function FeaturesList() {
  const [list, setList] = useState<FeatureSummary[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [query, setQuery] = useState("");
  const [creating, setCreating] = useState(false);
  const [showClosed, setShowClosed] = useState(false);
  const filterRef = useRef<HTMLInputElement | null>(null);
  const load = useCallback(async () => {
    try {
      const res = await fetch("/api/features");
      const body = (await res.json().catch(() => null)) as FeatureSummary[] | { error?: string } | null;
      if (!res.ok || !Array.isArray(body)) { setError((body as { error?: string } | null)?.error ?? `The server answered ${res.status}.`); return; }
      setList(body); setError(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : "The viewer's server did not answer.");
    }
  }, []);
  useEffect(() => {
    void load();
    const t = setInterval(() => void load(), 15_000);
    return () => clearInterval(t);
  }, [load]);
  const nav = useListNav({ noun: "feature", filterRef, enabled: !!list?.length });
  useShortcuts([{ id: "feature.new", scope: "Features", label: "New feature", keys: "c", keywords: "create draw", run: () => setCreating(true) }]);

  const shown = (list ?? []).filter((f) => matchesFeature(f, query));
  const open = shown.filter((f) => !f.closed);
  const closed = shown.filter((f) => f.closed);
  const newButton = <Button onClick={() => setCreating(true)}><Plus aria-hidden />New feature<Kbd keys="c" decorative /></Button>;
  return (
    <Screen
      name="features"
      title="Features"
      actions={
        <>
          {list && list.length > 0 && (
            <span className="relative block w-56 max-[1099px]:w-44">
              <Search aria-hidden className="pointer-events-none absolute left-2 top-1/2 size-3.5 -translate-y-1/2 text-faint" />
              <Input
                ref={filterRef} type="search" aria-label="Filter features by name, phase or workspace" placeholder="Filter features" className="pl-7 pr-8"
                value={query} onChange={(e) => setQuery(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Escape") { e.preventDefault(); if (query) setQuery(""); else e.currentTarget.blur(); }
                  if (e.key === "ArrowDown" || e.key === "Enter") { e.preventDefault(); nav.move(1); }
                }}
              />
              {query === "" && <Kbd keys="/" decorative className="pointer-events-none absolute right-1.5 top-1/2 -translate-y-1/2" />}
            </span>
          )}
          {newButton}
        </>
      }
      footer={list && list.length > 0 ? <KeyHints hints={[{ keys: ["j", "k"], label: "move" }, { keys: ["enter"], label: "open" }, { keys: ["/"], label: "filter" }, { keys: ["c"], label: "new feature" }, { keys: ["?"], label: "all shortcuts" }]} /> : undefined}
    >
      {error !== null && list === null ? (
        <EmptyState title="Could not load the features" actions={<Button variant="outline" onClick={() => void load()}>Retry</Button>}>
          <span role="alert" data-slot="features-error">{error}</span>
        </EmptyState>
      ) : list === null ? (
        <FeatureRowsLoading />
      ) : list.length === 0 ? (
        <EmptyState title="No features yet" actions={newButton}>Draw a feature before you build it.</EmptyState>
      ) : shown.length === 0 ? (
        <EmptyState actions={<Button variant="outline" onClick={() => { setQuery(""); filterRef.current?.focus(); }}>Clear the filter</Button>}>
          No feature matches “{query}”.
        </EmptyState>
      ) : (
        <div ref={nav.ref} {...nav.containerProps} className="flex flex-col gap-5">
          {open.length > 0 && (
            <div role="list" aria-label="Features">
              {open.map((f) => <div role="listitem" key={f.id}><FeatureRow f={f} selected={nav.selected === f.id} /></div>)}
            </div>
          )}
          {closed.length > 0 && (
            <section aria-label="Closed features" className="flex flex-col">
              <Button variant="ghost" size="sm" className="self-start" aria-expanded={showClosed} onClick={() => setShowClosed((v) => !v)}>
                {showClosed ? <ChevronDown aria-hidden /> : <ChevronRight aria-hidden />}Closed · {closed.length}
              </Button>
              {showClosed && (
                <div role="list" aria-label="Closed features">
                  {closed.map((f) => <div role="listitem" key={f.id}><FeatureRow f={f} selected={nav.selected === f.id} /></div>)}
                </div>
              )}
            </section>
          )}
        </div>
      )}
      <NewFeatureDialog open={creating} onClose={() => setCreating(false)} onCreated={(id) => { setCreating(false); navigate(`/features/${encodeURIComponent(id)}`); }} />
    </Screen>
  );
}
