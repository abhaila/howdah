/**
 * HOW-159 — the live strip (DESIGN.md The window): "the swarm in one row on `--night`, in the
 * toolbar of every screen except Runs (which has the well). It says how many run and how many
 * ask in words, and opens Runs. It can be switched off in Settings."
 *
 * Three parts, so that a header only has to say `<LiveStrip />`:
 *
 *   THE PREFERENCE (`useLiveStrip`) is a browser preference, kept the way `useSingleKeys` keeps
 *   its own (lib/shortcuts.ts): it is about this window, not about a run, so it is not in
 *   config.json and it is certainly not run state. Default on.
 *
 *   THE PROVIDER (`LiveStripProvider`, mounted once by the shell) owns the data: `GET /api/runs`,
 *   refetched on the board's one SSE stream with the Runs list's own slow safety refresh
 *   (a runner that DIES writes nothing). It loads NOTHING while the strip is switched off or the
 *   screen is Runs, which has the same rows already and the well to draw them in.
 *
 *   THE STRIP (`LiveStrip`) draws what the provider has: the swarm field's `strip` variant behind
 *   DOM text — "3 running · 1 asking" — in a link to Runs. With no provider (the /panel page, a
 *   component test), switched off, or with nothing live, it renders nothing at all: an empty
 *   night box in every header would be chrome that says nothing.
 *
 * AMBER IS STILL ONLY "WAITING ON YOU": the asking count is the one amber thing here, and it is
 * omitted, not greyed, at zero. The counts are pure functions of the rows (`stripCounts`).
 *
 * This file must stay off the shell's notifier (lib/presence, lib/notify, lib/attention-sound,
 * lib/attention-surfaces): screens/frame.tsx imports it, and the /panel bundle reaches frame
 * through the ask card (web/bundle-split.test.ts).
 */
import { createContext, useContext, useEffect, useMemo, useState, useSyncExternalStore } from "react";
import type { RunBoardRow } from "../../board";
import { getJSON } from "@/lib/net";
import { useMediaQuery, usePageVisible } from "@/lib/hooks";
import { readStored, writeStored } from "@/lib/panel";
import { DEFAULT_DIALS } from "./engine";
import { SwarmField } from "./field";
import { anyLive } from "./live-well";
import { fieldRuns, type PanelRun } from "./runs";

/** the same slow safety refresh as the Runs list (screens/runs.tsx BOARD_SAFETY_REFRESH_MS) */
const SAFETY_REFRESH_MS = 15_000;

// ---- the preference ----------------------------------------------------------------------

const STRIP_KEY = "howdah.strip";
let stripOn: boolean | null = null;
const listeners = new Set<() => void>();
const subscribe = (l: () => void): (() => void) => { listeners.add(l); return () => { listeners.delete(l); }; };

export function liveStripEnabled(): boolean {
  if (stripOn === null) stripOn = readStored(STRIP_KEY, true, (raw) => (raw === "1" ? true : raw === "0" ? false : null));
  return stripOn;
}

/** The function Settings calls. Persisted; every header follows at once. */
export function setLiveStripEnabled(on: boolean): void {
  stripOn = on;
  writeStored(STRIP_KEY, on ? "1" : "0");
  for (const l of listeners) l();
}

export function useLiveStrip(): [boolean, (on: boolean) => void] {
  return [useSyncExternalStore(subscribe, liveStripEnabled, liveStripEnabled), setLiveStripEnabled];
}

// ---- the counts --------------------------------------------------------------------------

/**
 * How many run and how many ask. A run that asks is not also counted as running: the two
 * numbers are the two things the operator can do about the board — wait, or answer. Pure.
 */
export function stripCounts(runs: readonly Pick<PanelRun, "status" | "ending">[]): { running: number; asking: number } {
  const live = runs.filter((r) => r.ending === null);
  const asking = live.filter((r) => r.status === "needs-input").length;
  return { running: live.length - asking, asking };
}

/** the strip in words: what it shows, and what the link's name says. Pure. */
export function stripWords(c: { running: number; asking: number }): string {
  return c.asking > 0 ? `${c.running} running, ${c.asking} asking` : `${c.running} running`;
}

// ---- the provider ------------------------------------------------------------------------

/** `null` = no rows to draw from: no provider, switched off, on Runs, or not loaded yet */
const StripRuns = createContext<readonly RunBoardRow[] | null>(null);

export function LiveStripProvider({ active, children }: {
  /** false on Runs, which has the well: nothing is fetched there */
  active: boolean;
  children: React.ReactNode;
}) {
  const [on] = useLiveStrip();
  const [runs, setRuns] = useState<RunBoardRow[] | null>(null);
  const loading = on && active;
  useEffect(() => {
    if (!loading) { setRuns(null); return; }
    let stop = false;
    // a failed refresh keeps the rows already drawn; the strip is never an error surface
    const load = () => getJSON<RunBoardRow[]>("/api/runs").then((r) => { if (!stop) setRuns(r); }).catch(() => {});
    void load();
    const t = setInterval(load, SAFETY_REFRESH_MS);
    const es = typeof EventSource === "undefined" ? null : new EventSource("/api/board/events");
    if (es) es.onmessage = () => void load();
    return () => { stop = true; clearInterval(t); es?.close(); };
  }, [loading]);
  return <StripRuns.Provider value={loading ? runs : null}>{children}</StripRuns.Provider>;
}

// ---- the strip ---------------------------------------------------------------------------

/** The strip itself, over rows it is handed: the gallery and the tests draw it without a server. */
export function LiveStripView({ runs }: { runs: readonly PanelRun[] }) {
  const visible = usePageVisible();
  const reducedMotion = useMediaQuery("(prefers-reduced-motion: reduce)");
  const field = useMemo(() => fieldRuns(runs, Date.now()), [runs]);
  if (!anyLive(field)) return null;
  const counts = stripCounts(field);
  return (
    <a
      data-slot="live-strip"
      href="/"
      aria-label={`${stripWords(counts)}. Open Runs`}
      // always night (DESIGN.md): `color-scheme: dark` makes every token inside read its dark half
      className="relative flex h-[34px] w-[300px] shrink-0 items-center overflow-hidden rounded-[var(--radius)] border border-border bg-night no-underline [color-scheme:dark] max-[1279px]:w-[220px] max-[1099px]:w-auto"
    >
      {/* where the strip is only as wide as its words (under 1100px, or a crowded run header) the
          field is not drawn at all: a comet under the words would cost them their contrast */}
      <span data-slot="live-strip-field" className="max-[1099px]:hidden">
        <SwarmField variant="strip" runs={field} dials={DEFAULT_DIALS} visible={visible} reducedMotion={reducedMotion} />
      </span>
      {/* the words sit over the field's right end on a fade back to night, so a comet never runs under them */}
      <span data-slot="live-strip-words" className="relative ml-auto flex h-full items-center gap-1.5 whitespace-nowrap bg-[linear-gradient(90deg,transparent,var(--night)_26%)] pl-8 pr-3 text-xs tabular-nums text-muted-foreground max-[1099px]:bg-none max-[1099px]:pl-3">
        <span>{counts.running} running</span>
        {counts.asking > 0 && <><span aria-hidden>·</span><span data-slot="live-strip-asking" className="font-semibold text-[var(--attention)]">{counts.asking} asking</span></>}
      </span>
    </a>
  );
}

/** A header's strip: the provider's rows, or nothing. */
export function LiveStrip() {
  const runs = useContext(StripRuns);
  if (runs === null) return null;
  return <LiveStripView runs={runs} />;
}
