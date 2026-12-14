/**
 * `useAttentionSurfaces`, moved out of lib/hooks.ts (HOW-148) and otherwise unchanged.
 *
 * It is the one hook that reaches lib/attention-sound.ts (and through it lib/notify.ts), and
 * lib/hooks.ts is imported by run/ask.tsx. While it lived there, any bundle holding the ask
 * card held the shell's notifier too — and the /panel page reuses that card but must post no
 * browser notification and play no sound of its own (the Mac app that hosts it is the
 * notifier). Only the shell's screens import this file; web/bundle-split.test.ts fails if the
 * panel bundle ever contains it.
 */
import { useEffect } from "react";
import { observeAsks, type Observation } from "./attention-sound";

/**
 * needs-attention surfaces: the trunk-raise favicon, and the sound.
 *
 * The favicon follows `needsInput` directly. The sound does not: it is decided by
 * lib/attention-sound.ts from WHICH runs are waiting, so it plays for news and never for
 * navigation (HOW-68). Pass `null` while the screen has no data yet — "nothing loaded" is not
 * "nothing waiting", and treating it as such is what forgot every standing ask on each mount.
 */
export function useAttentionSurfaces(needsInput: boolean, observation: Observation | null = null) {
  useEffect(() => {
    const fav = document.getElementById("favicon") as HTMLLinkElement | null;
    let timer: ReturnType<typeof setInterval> | undefined;
    if (needsInput) {
      let frame = 0;
      const frames = ["/favicon-raise-1.svg", "/favicon-raise-2.svg"];
      timer = setInterval(() => { if (fav) fav.href = frames[(frame = (frame + 1) % 2)]!; }, 900);
    } else if (fav) fav.href = "/favicon.svg";
    return () => { if (timer) clearInterval(timer); if (fav) fav.href = "/favicon.svg"; };
  }, [needsInput]);
  const seen = observation === null ? null : JSON.stringify(observation);
  useEffect(() => {
    if (seen !== null) void observeAsks(JSON.parse(seen) as Observation);
  }, [seen]);
}
