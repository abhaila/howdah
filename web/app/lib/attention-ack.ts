/**
 * The viewer tells the server which asks it SHOWED (HOW-94).
 *
 * D18 (engine/viewer-presence.ts) lets an open, notifying viewer stand in for the OS banner on
 * an ask's first ring. That trusted the tab's heartbeat as proof of delivery, and a tab nobody
 * is in front of beats forever. Now the proof is an acknowledgement per attention record:
 * POST /api/attention/ack. A first ring left to the viewer and not acknowledged within the
 * engine's VIEWER_ACK_MS is re-rung through the OS by the watchdog, and a record nobody
 * acknowledges is escalated to Slack.
 *
 * What counts as shown is decided here, purely:
 *   - the page is visible AND focused: every listed record. The operator is looking at the
 *     amber glyph and the count — the browser posts no notification then on purpose
 *     (lib/notify.ts), so this is the only way that delivery is ever acknowledged.
 *   - otherwise: only the records of runs a browser notification was actually posted for on
 *     this poll (`observeAsks`' answer).
 * An id already sent this session is not sent again. A failed POST is swallowed: it costs at
 * most one OS ring, which is the safe failure.
 */

export interface AckItem {
  /** the attention record's id */
  id: string;
  run: string;
}

/** Which record ids to acknowledge now. Pure. */
export function decideAck(
  items: readonly AckItem[],
  announced: readonly string[],
  env: { visible: boolean; focused: boolean },
  sent: ReadonlySet<string>,
): string[] {
  const looking = env.visible && env.focused;
  const runs = new Set(announced);
  return items.filter((i) => !sent.has(i.id) && (looking || runs.has(i.run))).map((i) => i.id);
}

/** Send the acknowledgement. The write token is attached by `installApiToken` (lib/net.ts). */
export async function ackAttention(ids: readonly string[]): Promise<boolean> {
  if (ids.length === 0) return true;
  try {
    const r = await fetch("/api/attention/ack", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ ids }),
    });
    return r.ok;
  } catch {
    return false;
  }
}

/** what the page looks like right now, for `decideAck` */
export function pageEnv(): { visible: boolean; focused: boolean } {
  if (typeof document === "undefined") return { visible: false, focused: false };
  return {
    visible: document.visibilityState === "visible",
    focused: typeof document.hasFocus === "function" ? document.hasFocus() : true,
  };
}
