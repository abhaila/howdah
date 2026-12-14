/**
 * HOW-148: /panel — the page the Mac app's menu-bar panel hosts, and an ordinary page in a
 * browser tab. It sits OUTSIDE the viewer shell (no rail, no router, no palette) and is its
 * own bundle (`buildApp`'s third build, served from public/panel.html), holding three things:
 *
 *   the swarm field        swarm/field.tsx over the pure engine, fed by GET /api/runs
 *   the standing ask       run/ask.tsx `StandingAsk`, the viewer's own card, reused unchanged
 *   at most four run rows  then "All runs"
 *
 * WHAT IT MUST NOT CARRY. The shell rings: lib/presence beats viewer.json, lib/attention-sound
 * and lib/notify post the browser Notification and the chime. The app that hosts this page is
 * the notifier, so none of those modules — nor lib/attention-surfaces, nor ../main — may be
 * imported from here, directly or through anything this file imports.
 * `web/bundle-split.test.ts` reads the built bundle's module list and fails if one is there.
 *
 * ACKNOWLEDGEMENT (HOW-94's contract, narrowed). The shell acknowledges every listed ask while
 * its tab is visible and focused. The panel acknowledges exactly ONE thing — the ask whose
 * card it has drawn — and only while it is SHOWN (panel/shown.ts: the app's `howdah:shown`
 * event, or visible-and-focused in a browser tab). A hidden panel sends nothing, so an ask that
 * arrives behind a locked screen still rings through the OS.
 *
 * THE BRIDGE (panel/bridge.ts) is three messages: `close` after an answer and on Esc when no
 * layer is open, `openViewer` for every link into the viewer, `size` when the content's height
 * changes. Without the app nothing is sent and a link is a link.
 *
 * `?replay=<since>[&until=<iso>]` feeds the same field from GET /api/swarm/replay at the
 * dial's speed (about 600x) instead of the live poll: no ask, no acknowledgement.
 */
import "../globals.css";
import { createRoot } from "react-dom/client";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { InboxItem } from "../../../engine/attention-inbox";
import type { RunDetail, RunStatus, RunSummary } from "../../derive";
import type { Replay, Stage } from "../../swarm";
import { getJSON, installApiToken } from "@/lib/net";
import { ackAttention } from "@/lib/attention-ack";
import { useMediaQuery } from "@/lib/hooks";
import { escapeLayerOpen } from "@/lib/shortcuts";
import { EmptyState } from "@/components/ui/empty-state";
import { ScrollPane } from "@/components/ui/scroll-pane";
import { ToastProvider } from "@/components/ui/toast";
import { Truncate } from "@/components/ui/truncate";
import { StandingAsk } from "../run/ask";
import { STATUS_LABEL, StatusGlyph } from "../status";
import { DEFAULT_DIALS, type SwarmRun } from "../swarm/engine";
import { SwarmField } from "../swarm/field";
import { replayClock, runsAt } from "../swarm/replay";
import { hasBridge, post } from "./bridge";
import { decidePanelAck, useShown } from "./shown";

const POLL_MS = 5000;
export const MAX_ROWS = 4;
/** a run that failed and was left: after a day it is history, not part of the live picture */
const FAILED_LINGER_MS = 24 * 3600_000;

/** what a row and the field need of a run — a live summary and a replayed state both have it */
export interface PanelRun extends SwarmRun { name: string | null; last_event_at: string | null; started_at?: string | null }

const RANK: Record<RunStatus, number> = {
  "needs-input": 0, "failed-recoverable": 1, "harness-dead": 1, running: 2, queued: 3, waiting: 3, "failed-terminal": 4, done: 5,
};

/** The rows: waiting on you first, then failed, then running, then the rest — newest first within each. Pure. */
export function panelRows<R extends Pick<PanelRun, "status" | "last_event_at">>(runs: readonly R[], max = MAX_ROWS): R[] {
  const when = (r: R): number => (r.last_event_at ? Date.parse(r.last_event_at) : 0);
  return [...runs].sort((a, b) => RANK[a.status] - RANK[b.status] || when(b) - when(a)).slice(0, max);
}

/** The runs the field draws: everything live, and a failed run only while it is recent. Pure. */
export function fieldRuns<R extends PanelRun>(runs: readonly R[], nowMs: number): R[] {
  return runs.filter((r) => r.ending !== "failed" || r.last_event_at === null || nowMs - Date.parse(r.last_event_at) < FAILED_LINGER_MS);
}

const ROW = "flex min-h-10 items-center gap-3 px-3 text-sm text-foreground no-underline hover:bg-card active:bg-accent focus-visible:outline-2 focus-visible:outline-[var(--ring)] focus-visible:-outline-offset-2";
const LINK = "rounded-[var(--radius-sm)] text-sm text-foreground underline underline-offset-2 focus-visible:outline-2 focus-visible:outline-[var(--ring)] focus-visible:outline-offset-2";

/**
 * A link into the viewer. A real anchor that opens a new tab — so in a browser it is copyable
 * and middle-clickable — and, when the app hosts the page, a message instead: the panel is not
 * where the viewer opens.
 */
function ViewerLink({ path, className, children, label }: { path: string; className: string; children: React.ReactNode; label?: string }) {
  return (
    <a
      href={path}
      target="_blank"
      rel="noopener noreferrer"
      className={className}
      aria-label={label}
      onClick={(e) => {
        if (!hasBridge()) return;
        e.preventDefault();
        post({ type: "openViewer", path });
      }}
    >
      {children}
    </a>
  );
}

const runName = (r: { id: string; name: string | null }): string => r.name ?? r.id;
/**
 * A run id without its graph's name — `implement-ticket-mxnrsj0l-sscuo` → `mxnrsj0l-sscuo`,
 * `implement-ticket-mxmfc027` → `mxmfc027`: from the first segment with a digit in it, which
 * is where the stamp that tells runs apart begins. An id with no such segment is kept whole.
 */
export function shortRunId(id: string): string {
  const parts = id.split("-");
  const at = parts.findIndex((p) => /\d/.test(p));
  return at <= 0 ? id : parts.slice(at).join("-");
}
const STAGE_WORD: Record<Stage, string> = { plan: "Plan", build: "Build", review: "Review", publish: "Publish", done: "Done" };

/** how long a run has been going (or went): "1:42:05" over an hour, else "42:05"; null when it has no start */
export function runDuration(r: Pick<PanelRun, "started_at" | "last_event_at" | "ending">, nowMs: number): string | null {
  if (!r.started_at) return null;
  const end = r.ending !== null && r.last_event_at ? Date.parse(r.last_event_at) : nowMs;
  const s = Math.max(0, Math.floor((end - Date.parse(r.started_at)) / 1000));
  const two = (n: number): string => String(n).padStart(2, "0");
  const hh = Math.floor(s / 3600);
  return hh > 0 ? `${hh}:${two(Math.floor(s / 60) % 60)}:${two(s % 60)}` : `${Math.floor(s / 60)}:${two(s % 60)}`;
}

function RunRows({ runs, total }: { runs: readonly PanelRun[]; total: number }) {
  const now = Date.now();
  return (
    <nav aria-label="Runs" className="flex flex-col overflow-hidden rounded-[var(--radius-card)] border border-border">
      <ul className="m-0 flex list-none flex-col divide-y divide-border p-0">
        {runs.map((r) => {
          const took = runDuration(r, now);
          return (
            <li key={r.id}>
              <ViewerLink path={`/run/${encodeURIComponent(r.id)}`} className={ROW}>
                <StatusGlyph status={r.status} />
                <Truncate className="min-w-0 flex-1">{runName(r)}</Truncate>
                <span className="w-16 shrink-0 text-xs text-muted-foreground">{r.ending === null ? STAGE_WORD[r.stage] : STATUS_LABEL[r.status]}</span>
                <span className="w-32 shrink-0 text-right font-mono text-xs text-muted-foreground" aria-label={`run ${r.id}`}>{shortRunId(r.id)}</span>
                {took !== null && <span className="w-14 shrink-0 text-right text-xs text-muted-foreground tabular-nums">{took}</span>}
              </ViewerLink>
            </li>
          );
        })}
      </ul>
      <ViewerLink path="/" className={`${ROW} border-t border-border text-muted-foreground`}>
        <span className="flex-1">All runs</span>
        <span className="text-xs tabular-nums">{total}</span>
      </ViewerLink>
    </nav>
  );
}

/** the page's own state: live from the two polls, or a replay of the past */
interface Live {
  runs: RunSummary[] | null;
  inbox: InboxItem[];
  /** the run whose ask is drawn, and its detail */
  asking: { item: InboxItem; detail: RunDetail } | null;
  error: boolean;
}

function useLive(enabled: boolean): Live & { refresh: () => void } {
  const [live, setLive] = useState<Live>({ runs: null, inbox: [], asking: null, error: false });
  const alive = useRef(true);
  const refresh = useCallback(async () => {
    try {
      const [runs, inbox] = await Promise.all([getJSON<RunSummary[]>("/api/runs"), getJSON<InboxItem[]>("/api/attention")]);
      // the first ask that has a run page; the harness record (no page) has no card to draw
      const item = inbox.find((i) => i.href !== null) ?? null;
      let asking: Live["asking"] = null;
      if (item) {
        try {
          const detail = await getJSON<RunDetail>(`/api/runs/${encodeURIComponent(item.run)}/shell`);
          if (detail.ask) asking = { item, detail };
        } catch { /* the run went away between the two reads: no card this poll */ }
      }
      if (alive.current) setLive({ runs, inbox, asking, error: false });
    } catch {
      if (alive.current) setLive((l) => ({ ...l, error: true }));
    }
  }, []);
  useEffect(() => {
    alive.current = true;
    if (!enabled) return () => { alive.current = false; };
    void refresh();
    const t = setInterval(() => void refresh(), POLL_MS);
    return () => { alive.current = false; clearInterval(t); };
  }, [enabled, refresh]);
  return { ...live, refresh: () => void refresh() };
}

interface ReplayState { runs: PanelRun[]; at: number | null; error: string | null }

function useReplay(window: { since: string; until: string | null } | null): ReplayState {
  const [state, setState] = useState<ReplayState>({ runs: [], at: null, error: null });
  const since = window?.since ?? null;
  const until = window?.until ?? null;
  useEffect(() => {
    if (since === null) return;
    let timer: ReturnType<typeof setInterval> | undefined;
    let stop = false;
    void (async () => {
      const q = new URLSearchParams({ since });
      if (until) q.set("until", until);
      let replay: Replay;
      try {
        const r = await fetch(`/api/swarm/replay?${q.toString()}`);
        const body = (await r.json()) as Replay | { error?: string };
        // the server's own sentence, verbatim: it says what was wrong with the window
        if (!r.ok || !("runs" in body)) { if (!stop) setState({ runs: [], at: null, error: ("error" in body && body.error) || `The replay could not be read (${r.status}).` }); return; }
        replay = body;
      } catch {
        if (!stop) setState({ runs: [], at: null, error: "The replay could not be read." });
        return;
      }
      if (stop) return;
      const names = new Map(replay.runs.map((r) => [r.id, r.name]));
      const began = performance.now();
      let last = "";
      const tick = (): void => {
        const at = replayClock(replay, performance.now() - began, DEFAULT_DIALS.replaySpeed);
        const runs = runsAt(replay, at);
        const key = JSON.stringify(runs);
        // a new array only when something changed, or the field would re-fold on every tick —
        // decided HERE, not inside the updater: React runs an updater later, by which time
        // `last` already holds this key, and the replay froze on whatever it first drew
        const changed = key !== last;
        last = key;
        setState((s) => (changed ? { runs: runs.map((r) => ({ ...r, name: names.get(r.id) ?? null, last_event_at: null })), at, error: null } : { ...s, at }));
        if (at >= Date.parse(replay.until) && timer !== undefined) clearInterval(timer);
      };
      timer = setInterval(tick, 100);
      tick();
    })();
    return () => { stop = true; if (timer !== undefined) clearInterval(timer); };
  }, [since, until]);
  return state;
}

/** `?replay=<since>[&until=<iso>]`, or null for the live panel */
export function replayWindow(search: string): { since: string; until: string | null } | null {
  const q = new URLSearchParams(search);
  const since = q.get("replay");
  return since === null ? null : { since, until: q.get("until") };
}

const WHEN = new Intl.DateTimeFormat(undefined, { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" });

export function Panel({ search = typeof location === "undefined" ? "" : location.search }: { search?: string }) {
  const replaying = useMemo(() => replayWindow(search), [search]);
  const live = useLive(replaying === null);
  const replay = useReplay(replaying);
  const { shown, visible } = useShown();
  const reducedMotion = useMediaQuery("(prefers-reduced-motion: reduce)");
  // in the app the native panel is the frame; in a browser tab the page draws one like it
  const hosted = useMemo(() => hasBridge(), []);

  const all: PanelRun[] | null = replaying ? replay.runs : live.runs;
  const field = useMemo(() => fieldRuns(all ?? [], Date.now()), [all]);
  const rows = useMemo(() => panelRows(all ?? []), [all]);

  // ---- acknowledgement: the drawn card's record, while shown, once ----------------------
  const asking = replaying ? null : live.asking;
  const ask = asking?.detail.ask ?? null;
  const recordId = asking && ask ? `${asking.item.run}:${ask.node}:${ask.visit}` : null;
  const sent = useRef(new Set<string>());
  useEffect(() => {
    const drawn = recordId !== null && document.getElementById("needs-input") !== null;
    for (const id of decidePanelAck(recordId, drawn, shown, sent.current)) {
      sent.current.add(id);
      // a failed POST is re-tried on a later render: it costs at most one OS ring (HOW-94)
      void ackAttention([id]).then((ok) => { if (!ok) sent.current.delete(id); });
    }
  });

  // ---- the bridge -----------------------------------------------------------------------
  const content = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const el = content.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    let last = -1;
    const report = (): void => {
      const height = Math.ceil(el.getBoundingClientRect().height);
      if (height === last) return;
      last = height;
      post({ type: "size", height });
    };
    const ro = new ResizeObserver(report);
    ro.observe(el);
    report();
    return () => ro.disconnect();
  }, []);
  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => {
      // Esc belongs to whatever is open first — a dialog, a menu, a registered layer
      if (e.key !== "Escape" || e.defaultPrevented || escapeLayerOpen()) return;
      post({ type: "close" });
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);
  const { refresh } = live;
  const onResolved = useCallback(() => {
    refresh();
    post({ type: "close" });
  }, [refresh]);

  const others = replaying ? [] : live.inbox.filter((i) => i.href !== null && i.id !== asking?.item.id);
  const runless = replaying ? [] : live.inbox.filter((i) => i.href === null);
  const empty = all !== null && all.length === 0 && !replay.error && (!replaying || replay.at !== null);

  return (
    <div className="flex max-h-dvh flex-col">
      <ScrollPane label="Panel">
        <main
          ref={content}
          data-slot="panel"
          data-shown={shown || undefined}
          className={hosted
            ? "flex w-full flex-col gap-3 p-3"
            : "mx-auto my-[3dvh] flex w-[min(1120px,94vw)] flex-col gap-4 rounded-[var(--radius-card)] border border-border bg-card p-4 shadow-float"}
        >
          <h1 className="sr-only">Howdah</h1>
          {empty && !replaying ? (
            <EmptyState title="No runs yet" actions={<ViewerLink path="/new" className={`${LINK} inline-flex min-h-6 items-center`}>Start a run</ViewerLink>}>
              Runs appear here as they move from plan to done.
            </EmptyState>
          ) : (
            <SwarmField runs={field} dials={DEFAULT_DIALS} visible={visible} reducedMotion={reducedMotion} tall={!hosted} />
          )}
          {replaying && (
            <p className="m-0 text-xs text-muted-foreground" role={replay.error ? "alert" : undefined}>
              {replay.error ?? (replay.at === null ? "Loading the replay" : `Replay at ${DEFAULT_DIALS.replaySpeed}x: ${WHEN.format(replay.at)}`)}
            </p>
          )}
          {live.error && !replaying && <p className="m-0 text-sm text-muted-foreground" role="status">Howdah is not answering. Trying again.</p>}
          {asking && ask && (
            <section aria-label="Waiting on you" className="flex flex-col gap-2">
              <div className="flex items-center gap-2 text-sm">
                <Truncate className="min-w-0 flex-1 font-semibold">{runName({ id: asking.item.run, name: live.runs?.find((r) => r.id === asking.item.run)?.name ?? null })}</Truncate>
                <ViewerLink path={`/run/${encodeURIComponent(asking.item.run)}`} className={`${LINK} inline-flex min-h-6 shrink-0 items-center`}>Open run</ViewerLink>
              </div>
              <StandingAsk key={recordId} runId={asking.item.run} detail={asking.detail} ask={ask} onResolved={onResolved} />
            </section>
          )}
          {(others.length > 0 || runless.length > 0) && (
            <p className="m-0 flex items-center gap-2 text-sm text-muted-foreground">
              <span className="min-w-0 flex-1">
                {others.length > 0 ? `${others.length} more ${others.length === 1 ? "run is" : "runs are"} waiting on you.` : runless[0]?.reason}
              </span>
              <ViewerLink path="/attention" className={`${LINK} inline-flex min-h-6 shrink-0 items-center`}>Open</ViewerLink>
            </p>
          )}
          {all !== null && all.length > 0 && <RunRows runs={rows} total={all.length} />}
        </main>
      </ScrollPane>
    </div>
  );
}

/** the stored theme, as the shell applies it (tools/visual sets it the same way) */
function applyTheme(): void {
  try {
    const theme = localStorage.getItem("howdah-theme");
    if (theme === "light" || theme === "dark") document.documentElement.dataset.theme = theme;
  } catch { /* storage refused: the OS scheme stands */ }
}

const mount = typeof document === "undefined" ? null : document.getElementById("root");
if (mount) {
  installApiToken();
  applyTheme();
  createRoot(mount).render(<ToastProvider><Panel /></ToastProvider>);
}
