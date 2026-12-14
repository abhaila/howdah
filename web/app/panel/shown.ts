/**
 * HOW-148: is the panel SHOWN — in front of a person — and may it acknowledge an ask.
 *
 * The viewer's own rule (lib/attention-ack.ts) is "visible and focused", which is true of a
 * WKWebView behind a locked screen. So the Mac app says it outright: a `window` CustomEvent,
 * `howdah:shown`, with `detail: {shown}` — true when the panel opens, false when it closes and
 * on screen lock, display sleep and screensaver. Once one such event has arrived the page is
 * hosted and the event is the ONLY authority. Until then it is a browser tab, and
 * `document.visibilityState` together with focus stands in.
 *
 *   shown    someone can be looking: the gate on an acknowledgement
 *   visible  the page is on screen at all: the gate on drawing the field. A visible tab that
 *            does not hold focus still draws; it acknowledges nothing.
 *
 * `decidePanelAck` is the whole acknowledgement rule, pure: an ask is acknowledged only when
 * the panel is shown AND that ask's card has been drawn, and once.
 */
import { useEffect, useState } from "react";

export const SHOWN_EVENT = "howdah:shown";

export interface Shown { shown: boolean; visible: boolean }

const tabVisible = (): boolean => typeof document !== "undefined" && document.visibilityState === "visible";
const tabFocused = (): boolean => typeof document !== "undefined" && (typeof document.hasFocus === "function" ? document.hasFocus() : true);

export function useShown(): Shown {
  // null until the app has spoken
  const [told, setTold] = useState<boolean | null>(null);
  const [tab, setTab] = useState(() => ({ visible: tabVisible(), focused: tabFocused() }));
  useEffect(() => {
    const onShown = (e: Event): void => {
      const detail = (e as CustomEvent<{ shown?: unknown } | null>).detail;
      setTold(detail?.shown === true);
    };
    const onTab = (): void => setTab({ visible: tabVisible(), focused: tabFocused() });
    window.addEventListener(SHOWN_EVENT, onShown);
    document.addEventListener("visibilitychange", onTab);
    window.addEventListener("focus", onTab);
    window.addEventListener("blur", onTab);
    return () => {
      window.removeEventListener(SHOWN_EVENT, onShown);
      document.removeEventListener("visibilitychange", onTab);
      window.removeEventListener("focus", onTab);
      window.removeEventListener("blur", onTab);
    };
  }, []);
  if (told !== null) return { shown: told, visible: told };
  return { shown: tab.visible && tab.focused, visible: tab.visible };
}

/** Which record to acknowledge now: the drawn card's, while shown, and never twice. Pure. */
export function decidePanelAck(recordId: string | null, cardDrawn: boolean, shown: boolean, sent: ReadonlySet<string>): string[] {
  if (recordId === null || !cardDrawn || !shown || sent.has(recordId)) return [];
  return [recordId];
}
