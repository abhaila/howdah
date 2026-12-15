/**
 * The runs list — the app's front door, out of main.tsx (HOW-16 P1).
 *
 * HOW-50 made it a live BOARD: grouped — Needs you / Running / Finished / Older — with
 * needs-you always first, because a run waiting on a human outranks everything (CLAUDE.md),
 * each row carrying its vital signs (web/board.ts derives them from the log, incrementally)
 * and the whole list fed by ONE board-level SSE stream, never a poll per row.
 *
 * HOW-159 (DESIGN.md Chrome, "a row is its status, its name and its time") made the row QUIET:
 *
 *   status glyph · name · time
 *
 * HOW-68's row had five columns, the third being what the run was waiting for or doing. That
 * sentence, the stage, the graph, the run id, the feature, the pull request and the cost have
 * not gone: they are one step away, in the row's detail (`RowDetail`), which opens when the
 * pointer rests on the row and while the row has keyboard focus, and the filter still searches
 * all of it. The row is 46px.
 *
 * THE ALARM IS SAID ONCE PER ROW. A waiting row is marked by its amber triangle and by its time
 * reading "asks · 12m" in amber, the design's own wording, and by nothing else: no tinted row,
 * no side stripe. A live run that has gone quiet says so in words in its detail ("no output for
 * 6m") rather than turning amber — amber means "waiting on you" and nothing else.
 *
 * NOTHING IS CUT WITHOUT A WAY TO READ IT. The name is a `Truncate`, so a long name shows whole
 * on hover and while its row has keyboard focus. The name column gives; the time is fixed and
 * `tabular-nums`, so a long name can never squeeze it.
 *
 * KEYBOARD (lib/list-nav.ts): J/K or the arrows move a visible selection, Enter opens it, `/`
 * focuses the filter. The filter is client-side over name, goal, id, graph, status, step and
 * feature (HOW-122, whose name a feature run's row shows as secondary text).
 *
 * The home / source / supervisor strip that sat above the list is one quiet line now, and
 * only when it has something to say: a supervisor that is not running. Where the home and the
 * source are lives behind "About this home" — true every day, needed once.
 */
import { Fragment, useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { Info, Plus, Search } from "lucide-react";
import type { RunBoardRow } from "../../board";
import { boardGroup, matchesFilter, prChip, runAge, runLine, type BoardGroup, type RunLine } from "@/lib/board";
import type { AppInfo } from "@/lib/types";
import { getJSON } from "@/lib/net";
import { fmtWhen, runLabel } from "@/lib/format";
import { useAttentionSurfaces } from "@/lib/attention-surfaces";
import { useNow } from "@/lib/hooks";
import { readStored, writeStored } from "@/lib/panel";
import { useShortcuts } from "@/lib/shortcuts";
import { useListNav } from "@/lib/list-nav";
import { parkSummary } from "../../../core/park-summary";
import { Button, buttonVariants } from "@/components/ui/button";
import { EmptyState } from "@/components/ui/empty-state";
import { Input } from "@/components/ui/input";
import { Kbd } from "@/components/ui/kbd";
import { KeyValue } from "@/components/ui/key-value";
import { Popover } from "@/components/ui/popover";
import { Row } from "@/components/ui/row";
import { SectionLabel } from "@/components/ui/section-label";
import { Tooltip } from "@/components/ui/tooltip";
import { Truncate } from "@/components/ui/truncate";
import { STATUS_LABEL, StatusGlyph } from "../status";
import { Mark } from "../brand";
import { anyLive, LiveWell } from "../swarm/live-well";
import { KeyHints, LoadError, Screen, ScreenLoading } from "./frame";

const GROUPS: Array<{ key: BoardGroup; label: string }> = [
  { key: "needs-you", label: "Needs you" },
  { key: "running", label: "Running" },
  { key: "recent", label: "Finished" },
  { key: "older", label: "Older" },
];

/** the slow safety refresh: a runner that DIES writes nothing, so the stream cannot see it */
export const BOARD_SAFETY_REFRESH_MS = 15_000;

/** rows into their groups, keeping the server's order (sortRuns) inside each */
export function groupRuns(runs: RunBoardRow[], now: number): Array<{ key: BoardGroup; label: string; rows: RunBoardRow[] }> {
  return GROUPS.map((g) => ({ ...g, rows: runs.filter((r) => boardGroup(r, now) === g.key) })).filter((g) => g.rows.length > 0);
}

/**
 * The number beside a group's label. "Needs you" holds two kinds of run: the ones WAITING ON
 * YOU (amber; what the rail's badge and the Needs you screen count) and the ones that stopped
 * and can be resumed or retried (a dead runner, a recoverable failure). A bare "24" under a
 * rail that says "21" reads as one of the two being wrong, so when the group holds both the
 * count says which is which. Neither number changes.
 */
export function groupCount(key: BoardGroup, rows: readonly Pick<RunBoardRow, "status">[]): string | number {
  if (key !== "needs-you") return rows.length;
  const waiting = rows.filter((r) => r.status === "needs-input").length;
  const stopped = rows.length - waiting;
  if (stopped === 0 || waiting === 0) return rows.length;
  return `${rows.length} · ${waiting} waiting on you, ${stopped} to resume or retry`;
}

const money = (n: number) => (n >= 10 ? `$${n.toFixed(1)}` : `$${n.toFixed(2)}`);

/**
 * The row's columns: status, name, time. One line, 46px; the name gives, the time does not.
 */
export const RUN_ROW = "grid min-h-[46px] grid-cols-[18px_minmax(0,1fr)_auto] items-center gap-x-3.5 border-b border-border px-2 py-1.5 text-sm leading-[1.4] no-underline";

/** a `RunLine`'s parts, drawn: bold label, mono step id, read text */
export function Line({ line }: { line: RunLine }) {
  const full = line.parts.map((p) => p.value).join(" ");
  return (
    <Truncate text={full} className="text-muted-foreground">
      {line.parts.map((p, i) => (
        // the space between parts is its own text node: inside a mono span it would be a mono-width gap
        <Fragment key={i}>
          {i > 0 ? " " : ""}
          <span className={p.kind === "strong" ? "font-semibold text-foreground" : p.kind === "mono" ? "font-mono text-code text-foreground" : undefined}>{p.value}</span>
        </Fragment>
      ))}
    </Truncate>
  );
}

/** how long the pointer rests on a row before its detail opens: a sweep down the list opens none */
const DETAIL_HOVER_MS = 450;

/** what left the row in HOW-159, in the order it is read: the sentence first, then the facts */
export function rowDetail(r: RunBoardRow, now: number): { line: RunLine; facts: Array<{ label: string; value: string; mono?: boolean }> } {
  const pr = prChip(r);
  const cost = r.cost_usd ?? 0;
  const facts: Array<{ label: string; value: string; mono?: boolean }> = [];
  if (r.stage) facts.push({ label: "Stage", value: r.stage });
  facts.push({ label: "Graph", value: r.graph });
  facts.push({ label: "Run", value: r.id, mono: true });
  if (r.feature) facts.push({ label: "Feature", value: r.feature.name ?? r.feature.id });
  if (pr !== null && r.pr) facts.push({ label: "Pull request", value: r.pr.state.toLowerCase().replace(/_/g, " ") });
  if (cost > 0) facts.push({ label: "Cost", value: `${r.cost_partial ? "at least " : ""}${money(cost)}` });
  else if (r.cost_partial) facts.push({ label: "Cost", value: "not reported yet" });
  return { line: runLine(r, now), facts };
}

/**
 * The row's time cell, and the anchor of the row's detail. The detail belongs to the ROW: it
 * opens when the pointer rests anywhere on the row and while the row has keyboard focus (the
 * way `Truncate` rides its link's focus), so nothing that left the columns is mouse-only.
 */
function RowDetail({ r, now }: { r: RunBoardRow; now: number }) {
  const cell = useRef<HTMLSpanElement | null>(null);
  const [open, setOpen] = useState(false);
  useLayoutEffect(() => {
    const host = cell.current?.closest("a[href]") ?? null;
    if (!host) return;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const clear = () => { if (timer !== null) clearTimeout(timer); timer = null; };
    const focus = () => setOpen(typeof host.matches !== "function" || host.matches(":focus-visible"));
    const enter = () => { clear(); timer = setTimeout(() => setOpen(true), DETAIL_HOVER_MS); };
    const close = () => { clear(); setOpen(false); };
    host.addEventListener("focus", focus);
    host.addEventListener("blur", close);
    host.addEventListener("mouseenter", enter);
    host.addEventListener("mouseleave", close);
    return () => { clear(); host.removeEventListener("focus", focus); host.removeEventListener("blur", close); host.removeEventListener("mouseenter", enter); host.removeEventListener("mouseleave", close); };
  }, []);
  const age = runAge(r, now);
  const asking = r.status === "needs-input";
  const detail = rowDetail(r, now);
  return (
    <span ref={cell} data-col="time" data-asking={asking || undefined} className={asking ? "whitespace-nowrap text-right text-xs font-semibold tabular-nums text-[var(--attention)]" : "whitespace-nowrap text-right text-xs tabular-nums text-muted-foreground"}>
      <Tooltip
        side="bottom"
        align="end"
        forceOpen={open}
        content={
          <span data-slot="row-detail" className="flex flex-col gap-1.5 py-0.5">
            <span data-quiet={detail.line.quiet ? "true" : "false"} className="[overflow-wrap:anywhere]">
              {detail.line.parts.map((p, i) => (
                <Fragment key={i}>
                  {i > 0 ? " " : ""}
                  <span className={p.kind === "strong" ? "font-semibold" : p.kind === "mono" ? "font-mono text-code" : "text-muted-foreground"}>{p.value}</span>
                </Fragment>
              ))}
            </span>
            <span className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-0.5 text-xs">
              {detail.facts.map((f) => (
                <Fragment key={f.label}>
                  <span className="text-muted-foreground">{f.label}</span>
                  <span className={f.mono ? "font-mono text-code [overflow-wrap:anywhere]" : "[overflow-wrap:anywhere]"}>{f.value}</span>
                </Fragment>
              ))}
              {age.at && <><span className="text-muted-foreground">{age.what}</span><span>{fmtWhen(age.at)}</span></>}
            </span>
          </span>
        }
      >
        {/* the design's own words: an asking row's time reads "asks · 12m" */}
        <span>{asking ? `asks · ${age.text}` : age.text}</span>
      </Tooltip>
    </span>
  );
}

function RunRow({ r, now, selected }: { r: RunBoardRow; now: number; selected: boolean }) {
  return (
    <Row className={RUN_ROW} href={`/run/${r.id}`} needsInput={r.status === "needs-input"} selected={selected} data-nav-row={r.id}>
      <StatusGlyph status={r.status} label={STATUS_LABEL[r.status]} />
      <span data-col="name" className="flex min-w-0">
        <Truncate className="text-foreground">{runLabel(r)}</Truncate>
      </span>
      <RowDetail r={r} now={now} />
    </Row>
  );
}

/** where the live well's shown-or-hidden preference is kept: a preference, never run state */
const LIVE_KEY = "howdah.runs.live";

/**
 * The live well (DESIGN.md "The live well"): the panel's swarm over the rows below it, only
 * while something is live. Hiding it keeps its label row, so the way back is on screen.
 */
function LiveSection({ runs, open, onToggle }: { runs: RunBoardRow[]; open: boolean; onToggle: () => void }) {
  if (!anyLive(runs)) return null;
  return (
    <section data-slot="live-well" aria-label="Live" className="flex flex-col gap-2">
      <div className="flex items-center justify-between border-b border-border pb-1">
        <SectionLabel as="h2" count={runs.filter((r) => r.ending === null).length}>Live</SectionLabel>
        <Button variant="ghost" size="sm" aria-expanded={open} onClick={onToggle}>
          {open ? "Hide" : "Show"} <Kbd keys="v" decorative />
        </Button>
      </div>
      {open && <LiveWell runs={runs} />}
    </section>
  );
}

/** what a notification about each waiting run says: its name, and the question (lib/notify.ts) */
export function waitingNotes(runs: readonly RunBoardRow[]): Record<string, { name: string; body: string }> {
  const out: Record<string, { name: string; body: string }> = {};
  for (const r of runs) {
    if (r.status === "needs-input") out[r.id] = { name: runLabel(r), body: parkSummary(r.park ?? { node: r.current?.node }).title };
  }
  return out;
}

function AboutHome({ app }: { app: AppInfo }) {
  return (
    <Popover
      align="end"
      title="This Howdah home"
      className="w-[min(420px,calc(100vw-16px))]"
      trigger={<Button variant="ghost" size="icon" aria-label="About this home: where runs are stored"><Info /></Button>}
    >
      <KeyValue
        labelWidth={84}
        items={[
          { label: "Home", value: app.home, mono: true, copy: true },
          { label: "Source", value: app.repoRoot, mono: true, copy: true },
          { label: "Supervisor", value: app.supervisorHeartbeat ? "Running: a run whose runner dies is resumed automatically." : "Not running." },
        ]}
      />
    </Popover>
  );
}

export function RunsList() {
  const [runs, setRuns] = useState<RunBoardRow[] | null>(null);
  const [app, setApp] = useState<AppInfo | null>(null);
  const [query, setQuery] = useState("");
  const filterRef = useRef<HTMLInputElement | null>(null);
  const now = useNow();
  const [failed, setFailed] = useState(false);
  // a failed refresh keeps the rows already on screen; only a failed FIRST load has nothing to show
  const load = useCallback(() => getJSON<RunBoardRow[]>("/api/runs").then((r) => { setRuns(r); setFailed(false); }).catch(() => setFailed(true)), []);
  useEffect(() => {
    getJSON<AppInfo>("/api/app").then(setApp).catch(() => {});
    void load();
    const t = setInterval(load, BOARD_SAFETY_REFRESH_MS);
    // one stream for the whole board; a change to any run refetches the (incremental) board
    const es = typeof EventSource === "undefined" ? null : new EventSource("/api/board/events");
    if (es) es.onmessage = () => void load();
    return () => { clearInterval(t); es?.close(); };
  }, [load]);
  const waitingIds = runs?.filter((r) => r.status === "needs-input").map((r) => r.id);
  // ALL waiting runs, never the filtered ones: a filter must not make a standing ask look answered
  useAttentionSurfaces(!!waitingIds?.length, runs && waitingIds ? { waiting: waitingIds, cleared: "others", info: waitingNotes(runs) } : null);
  const nav = useListNav({ noun: "run", filterRef, enabled: !!runs?.length });
  const [liveOpen, setLiveOpen] = useState(() => readStored(LIVE_KEY, true, (raw) => (raw === "open" ? true : raw === "hidden" ? false : null)));
  const toggleLive = useCallback(() => setLiveOpen((o) => { writeStored(LIVE_KEY, o ? "hidden" : "open"); return !o; }), []);
  useShortcuts([{ id: "runs.live", scope: "Runs", label: "Show or hide the live view", keys: "v", keywords: "swarm field picture", disabled: !runs || !anyLive(runs), run: toggleLive }]);

  if (!runs) return failed ? <Screen name="runs" title="Runs" strip={false}><LoadError what="the runs" onRetry={() => void load()} /></Screen> : <ScreenLoading name="runs" title="Runs" label="Loading runs" strip={false} />;

  const shown = runs.filter((r) => matchesFilter(r, query));
  const groups = groupRuns(shown, now);
  const newRun = <a className={buttonVariants()} href="/new"><Plus aria-hidden />New run <Kbd keys="c" decorative /></a>;
  return (
    <Screen
      name="runs"
      title="Runs"
      strip={false}
      actions={
        <>
          {runs.length > 0 && (
            <span className="relative block w-56 max-[1099px]:w-44">
              <Search aria-hidden className="pointer-events-none absolute left-2 top-1/2 size-3.5 -translate-y-1/2 text-faint" />
              <Input
                ref={filterRef}
                type="search"
                aria-label="Filter runs by name, graph or status"
                placeholder="Filter runs"
                className="pl-7 pr-8"
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Escape") { e.preventDefault(); if (query) setQuery(""); else e.currentTarget.blur(); }
                  if (e.key === "ArrowDown" || e.key === "Enter") { e.preventDefault(); nav.move(1); }
                }}
              />
              {query === "" && <Kbd keys="/" decorative className="pointer-events-none absolute right-1.5 top-1/2 -translate-y-1/2" />}
            </span>
          )}
          {app && <AboutHome app={app} />}
          {newRun}
        </>
      }
      footer={runs.length > 0 ? (
        <KeyHints hints={[{ keys: ["j", "k"], label: "move" }, { keys: ["enter"], label: "open" }, { keys: ["/"], label: "filter" }, { keys: ["g n"], label: "needs you" }, { keys: ["mod+k"], label: "commands" }, { keys: ["?"], label: "all shortcuts" }]} />
      ) : undefined}
    >
      {app && !app.supervisorHeartbeat && runs.length > 0 && (
        <p data-slot="supervisor-note" className="m-0 text-sm text-muted-foreground">
          The supervisor is not running, so a run whose runner dies will not be resumed automatically. Start it with <code className="font-mono text-code text-foreground">bun cli/main.ts up</code>.
        </p>
      )}
      {runs.length === 0 ? (
        <EmptyState mark={<Mark className="mark" />} title="No runs yet" actions={newRun}>
          A run is one graph of agent work against a workspace. Start one here, or from a terminal
          with <code>bun cli/main.ts run &lt;graph&gt;</code>.
        </EmptyState>
      ) : groups.length === 0 ? (
        <EmptyState actions={<Button variant="outline" onClick={() => { setQuery(""); filterRef.current?.focus(); }}>Clear the filter</Button>}>
          No run matches “{query}”. The filter looks at name, goal, id, graph, status and step.
        </EmptyState>
      ) : (
        <div className="flex flex-col gap-5">
        <LiveSection runs={shown} open={liveOpen} onToggle={toggleLive} />
        {/* the rows keep 8px of their own for the selection's outline, so the list steps out by
            that much and the glyphs sit on the pane's 32px gutter (DESIGN.md Chrome) */}
        <div ref={nav.ref} {...nav.containerProps} className="-mx-2 flex flex-col gap-7">
          {groups.map((g) => (
            <section key={g.key} data-group={g.key} aria-label={g.label} className="flex flex-col">
              <SectionLabel as="h2" count={groupCount(g.key, g.rows)} className="border-b border-border px-2 pb-1.5">{g.label}</SectionLabel>
              {/* a real list: "list, 21 items", and one tab stop for all of it (lib/list-nav.ts) */}
              <div role="list" aria-label={g.label}>
                {g.rows.map((r) => <div role="listitem" key={r.id}><RunRow r={r} now={now} selected={nav.selected === r.id} /></div>)}
              </div>
            </section>
          ))}
        </div>
        </div>
      )}
    </Screen>
  );
}
