/**
 * HOW-159 — the stage track (DESIGN.md The window): "the five stages as stops on one rule, those
 * passed in `--primary`, the current one marked. When the run asks, its head is amber and
 * breathes (the live well's breath, 2.4s); that is the run screen's only motion besides the ask
 * arriving."
 *
 * NOTHING IS WORKED OUT HERE but an index. `stage` and `ending` are the run summary's own
 * (web/derive.ts, through web/swarm.ts — HOW-146), the same two facts the well and the menu-bar
 * swarm draw, so the track cannot disagree with them about where a run is.
 *
 * AMBER IS ONLY "WAITING ON YOU". The current stop is amber, and breathes, only while the run's
 * status is needs-input. A run that is simply running has its current stop marked in
 * `--primary` and still; a run that failed or was closed keeps the stop it reached, still and
 * neutral — the failure is said by the notice above the pane, once. A run that merged or
 * finished has passed all five.
 *
 * It is a list for assistive tech and says where the run is in words (`trackWords`), because
 * "which dot is filled" is a picture. Layout and the breath are `.stage-track` in howdah.css,
 * where `prefers-reduced-motion` removes the animation.
 */
import type { RunStatus } from "../../derive";
import type { Ending } from "../../swarm";
import { STAGES, type Stage } from "../../stages";
import { STAGE_WORD } from "../swarm/runs";

export type StopState = "past" | "now" | "ahead";

/** each stage's state on the track. Pure. */
export function trackStops(stage: Stage, ending: Ending | null): Array<{ stage: Stage; state: StopState }> {
  const complete = ending === "merged" || ending === "finished";
  const at = STAGES.indexOf(stage);
  return STAGES.map((s, i) => ({ stage: s, state: complete || i < at ? "past" : i === at ? "now" : "ahead" }));
}

/** the track in words. Pure. */
export function trackWords(stage: Stage, ending: Ending | null, status: RunStatus): string {
  if (ending === "merged" || ending === "finished") return `Stage: done, ${ending}`;
  const word = STAGE_WORD[stage].toLowerCase();
  if (status === "needs-input") return `Stage: ${word}, waiting on you`;
  return ending !== null ? `Stage: ${word}, ${ending}` : `Stage: ${word}`;
}

export function StageTrack({ stage, ending, status }: { stage: Stage; ending: Ending | null; status: RunStatus }) {
  const asking = status === "needs-input" && ending === null;
  // a run that stopped short (failed, closed, aborted) is not "at" its stage any more: nothing is marked as now-and-live
  const stopped = ending !== null && ending !== "merged" && ending !== "finished";
  return (
    <ol className="stage-track" data-slot="stage-track" data-asking={asking || undefined} data-stopped={stopped || undefined} aria-label={trackWords(stage, ending, status)}>
      {trackStops(stage, ending).map((s) => (
        <li key={s.stage} className="stage-stop" data-state={s.state} aria-current={s.state === "now" ? "step" : undefined}>
          <span className="stage-dot" aria-hidden />
          <span className="stage-word">{STAGE_WORD[s.stage]}</span>
        </li>
      ))}
    </ol>
  );
}
