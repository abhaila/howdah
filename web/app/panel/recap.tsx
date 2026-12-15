/**
 * HOW-155: the morning recap on the /panel page — the hook that reads and plays it, and the one
 * line under the field. recap-plan.ts holds every decision; this file is the timing around them.
 *
 *   on each open       (shown becoming true) last looked is read, then written, and ONE
 *                      GET /api/swarm/replay is made. A refusal or a failed read draws nothing.
 *   the first open     of a local day plays by itself (`shouldAutoPlay`): never over a standing
 *                      ask, never under reduced motion, and only when something moved.
 *   Play / Skip        the same playback, asked for.
 *   playing            hands the field `runsAt(replay, clock)` at the dial's speed, like
 *                      `?replay=` does, and ends at the window's end, on Skip, or when the
 *                      panel stops being shown. The page then gives the field the live runs
 *                      again and the engine glides to them: that is "settles on the current state".
 *
 * IT ACKNOWLEDGES NOTHING. While `playing` is true the page draws no ask card (main.tsx), so
 * `decidePanelAck` has nothing to acknowledge; this file makes one GET and no write. Like the
 * rest of the panel it must not import lib/presence, lib/notify, lib/attention-sound or
 * lib/attention-surfaces (web/bundle-split.test.ts).
 */
import { useCallback, useEffect, useRef, useState } from "react";
import type { Replay } from "../../swarm";
import { Button } from "@/components/ui/button";
import { DEFAULT_DIALS } from "../swarm/engine";
import { runsAt } from "../swarm/replay";
import type { PanelRun } from "../swarm/runs";
import {
  localDay, readLastLooked, readRecapDay, recapClock, recapLabelText, recapPlan, recapSentence, recapSince,
  shouldAutoPlay, writeLastLooked, writeRecapDay, type RecapPlan,
} from "./recap-plan";

const TICK_MS = 100;

interface Loaded { replay: Replay; plan: RecapPlan; names: Map<string, string | null>; sentence: string }
interface Frame { runs: PanelRun[]; at: number }

export interface Recap {
  /** the replayed runs while playing, else null: the page draws the live ones */
  runs: PanelRun[] | null;
  playing: boolean;
  /** the replayed moment, while playing */
  at: number | null;
  /** the summary of the window, once it has been read */
  sentence: string | null;
  /** is there anything to play */
  canPlay: boolean;
  play: () => void;
  skip: () => void;
}

export function useRecap({ enabled, shown, askStanding, reducedMotion }: {
  /** false in `?replay=` and in the screensaver: no read, no storage, no line */
  enabled: boolean;
  shown: boolean;
  /** null until the live poll has answered once */
  askStanding: boolean | null;
  reducedMotion: boolean;
}): Recap {
  const [data, setData] = useState<Loaded | null>(null);
  const [playId, setPlayId] = useState<number | null>(null);
  const [frame, setFrame] = useState<Frame | null>(null);
  const decided = useRef<Loaded | null>(null);

  const skip = useCallback(() => { setPlayId(null); setFrame(null); }, []);
  const play = useCallback(() => setPlayId((id) => id ?? Date.now()), []);

  // ---- one open: last looked, then the one read ------------------------------------------
  useEffect(() => {
    if (!enabled || !shown) return;
    const now = Date.now();
    const looked = readLastLooked();
    writeLastLooked(now);
    setData(null);
    let stop = false;
    void (async () => {
      try {
        const r = await fetch(`/api/swarm/replay?${new URLSearchParams({ since: recapSince(looked, now) }).toString()}`);
        if (!r.ok) return;
        const replay = (await r.json()) as Replay;
        const plan = recapPlan(replay, looked);
        if (stop || plan === null) return;
        setData({ replay, plan, names: new Map(replay.runs.map((x) => [x.id, x.name])), sentence: recapSentence(plan.summary, recapLabelText(plan.label, now)) });
      } catch { /* no recap this open: the live panel is whole without it */ }
    })();
    const onHide = (): void => writeLastLooked(Date.now());
    window.addEventListener("pagehide", onHide);
    return () => {
      stop = true;
      window.removeEventListener("pagehide", onHide);
      // it stopped being shown: that moment is "last looked", and a recap nobody sees ends
      writeLastLooked(Date.now());
      skip();
    };
  }, [enabled, shown, skip]);

  // ---- the first open of the day, decided once per read ----------------------------------
  useEffect(() => {
    if (!enabled || !shown || data === null || askStanding === null || decided.current === data) return;
    decided.current = data;
    const verdict = shouldAutoPlay({ day: readRecapDay(), today: localDay(Date.now()), moved: data.plan.summary.moved, askStanding, reducedMotion });
    if (verdict.markDay) writeRecapDay(localDay(Date.now()));
    if (verdict.play) play();
  }, [enabled, shown, data, askStanding, reducedMotion, play]);

  // ---- playing ---------------------------------------------------------------------------
  useEffect(() => {
    if (playId === null || data === null) return;
    const began = performance.now();
    let last = "";
    let timer: ReturnType<typeof setInterval> | undefined;
    const tick = (): void => {
      const at = recapClock(data.plan, performance.now() - began, DEFAULT_DIALS.replaySpeed);
      if (at >= data.plan.untilMs) { skip(); return; }
      const runs = runsAt(data.replay, at);
      const key = JSON.stringify(runs);
      // a new array only when something changed, decided here and not in the updater (see useReplay)
      const changed = key !== last;
      last = key;
      setFrame((f) => (changed || f === null ? { runs: runs.map((r) => ({ ...r, name: data.names.get(r.id) ?? null, last_event_at: null })), at } : { ...f, at }));
    };
    timer = setInterval(tick, TICK_MS);
    tick();
    return () => { if (timer !== undefined) clearInterval(timer); };
  }, [playId, data, skip]);

  const playing = playId !== null && data !== null;
  return {
    runs: playing ? frame?.runs ?? null : null,
    playing,
    at: playing ? frame?.at ?? null : null,
    sentence: data?.sentence ?? null,
    canPlay: data !== null && data.plan.summary.moved > 0,
    play,
    skip,
  };
}

const CLOCK = new Intl.DateTimeFormat(undefined, { hour: "2-digit", minute: "2-digit" });

/**
 * The recap's line under the field: the sentence, and Play (Skip while it plays). The sentence
 * stays while the picture plays, because it is the picture in words. Plain text on the page's
 * own text tokens: a recap is history, and amber is only ever a run waiting on you now.
 */
export function RecapLine({ recap }: { recap: Recap }) {
  if (recap.sentence === null) return null;
  return (
    <section aria-label="Recap" data-slot="recap" className="flex items-center gap-3 text-sm text-muted-foreground">
      <p className="m-0 min-w-0 flex-1">
        {recap.sentence}
        {recap.playing && recap.at !== null && <span className="block text-xs">{`Playing back at ${DEFAULT_DIALS.replaySpeed}x: ${CLOCK.format(recap.at)}`}</span>}
      </p>
      {(recap.playing || recap.canPlay) && (
        <Button variant="outline" size="sm" className="shrink-0" onClick={recap.playing ? recap.skip : recap.play}>
          {recap.playing ? "Skip" : "Play"}
        </Button>
      )}
    </section>
  );
}
