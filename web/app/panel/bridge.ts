/**
 * HOW-148: the bridge from the /panel page to the Mac app that hosts it. Three messages, and
 * the whole vocabulary is the `PanelMessage` type:
 *
 *   {type:"close"}              after an answer, and on Esc when no layer is open
 *   {type:"openViewer", path}   open this path in the viewer (a browser), not in the panel
 *   {type:"size", height}       the content's height, so the panel can fit it
 *
 * They go through `window.webkit.messageHandlers.howdah.postMessage` — WKWebView's script
 * message handler — and NOTHING is sent when any link of that chain is absent: in a browser
 * tab the page is just a page. A handler that throws is swallowed for the same reason.
 */
export type PanelMessage =
  | { type: "close" }
  | { type: "openViewer"; path: string }
  | { type: "size"; height: number };

interface Handler { postMessage(message: PanelMessage): void }

function handler(): Handler | null {
  if (typeof window === "undefined") return null;
  const h = (window as unknown as { webkit?: { messageHandlers?: { howdah?: Partial<Handler> } } }).webkit?.messageHandlers?.howdah;
  return h && typeof h.postMessage === "function" ? (h as Handler) : null;
}

/** is the page hosted by the app (so a viewer link is a message, not a new tab) */
export function hasBridge(): boolean {
  return handler() !== null;
}

/** Send a message to the app. True when one was sent; false (and nothing happens) without the app. */
export function post(message: PanelMessage): boolean {
  const h = handler();
  if (!h) return false;
  try {
    h.postMessage(message);
    return true;
  } catch {
    return false;
  }
}
