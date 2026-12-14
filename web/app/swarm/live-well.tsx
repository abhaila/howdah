/**
 * The live well on the Runs screen: the panel's swarm field, drawn over the same board rows
 * the list below it shows (DESIGN.md "The live well"). It is the viewer's one window onto
 * work in motion, so the panel and the app speak one picture: the same five stages, the
 * same glow on a running head, the same amber bloom on a run waiting on you.
 *
 * It draws only while something is live. A board of finished runs has nothing moving, and
 * an empty well is a dark box for nothing, so then it renders nothing at all. Whether the
 * operator wants it is the Runs screen's (a remembered preference, `v`).
 */
import { useMemo } from "react";
import { useMediaQuery, usePageVisible } from "@/lib/hooks";
import { DEFAULT_DIALS } from "./engine";
import { SwarmField } from "./field";
import { fieldRuns, type PanelRun } from "./runs";

/** Is anything on the board in motion: a run with no ending yet. Pure. */
export function anyLive(runs: readonly Pick<PanelRun, "ending">[]): boolean {
  return runs.some((r) => r.ending === null);
}

export function LiveWell({ runs }: { runs: readonly PanelRun[] }) {
  const visible = usePageVisible();
  const reducedMotion = useMediaQuery("(prefers-reduced-motion: reduce)");
  const field = useMemo(() => fieldRuns(runs, Date.now()), [runs]);
  if (!anyLive(field)) return null;
  return <SwarmField runs={field} dials={DEFAULT_DIALS} visible={visible} reducedMotion={reducedMotion} />;
}
