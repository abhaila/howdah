/**
 * The ONE door for every read in the viewer, moved out of main.tsx verbatim (HOW-16 P1).
 * Its contract is load-bearing and must not be rewritten in passing:
 *
 * Every read model in this app arrives over fetch, and `fetch` only rejects on a transport
 * failure: a 404 resolves, and its error body parses as JSON just fine. `.then(r => r.json())
 * .then(setState)` therefore stores `{error: "unknown run"}` where a RunDetail belongs, which
 * is worse than no data — a truthy non-value walks straight past every `if (!x) return
 * <Skeleton/>` guard and the next property read throws mid-render. With no error boundary in
 * this app, that throw unmounts the tree and the operator gets a blank page.
 *
 * So: one door for every read, and a non-ok response leaves the page's state alone, which is
 * what makes the loading and empty states it already has do their job.
 */
export class HttpError extends Error {
  constructor(readonly status: number, url: string) {
    super(`${status} from ${url}`);
  }
}

export async function getJSON<T>(url: string, init?: RequestInit): Promise<T> {
  const r = await fetch(url, init);
  if (!r.ok) throw new HttpError(r.status, url);
  return (await r.json()) as T;
}

/**
 * HOW-81: every write to the viewer API must carry the capability token the server writes to
 * `$HOWDAH_HOME/api-token`. The shell this page was served from carries it in
 * `<meta name="howdah-token">` — only a same-origin page can read that (no CORS; the Host
 * guard blocks DNS rebinding) — so the ONE place it is attached is here: `window.fetch` is
 * wrapped once, before the app mounts, and every same-origin request gains the header. One
 * wrapper rather than ~36 call sites means a write added tomorrow cannot forget it, and
 * component tests (which mock `fetch` and never mount main.tsx) are untouched.
 *
 * A cross-origin request never sees the token. No meta (a test DOM, a page not served by
 * howdah) installs nothing. The header name is web/api-token.ts `API_TOKEN_HEADER`, repeated
 * because that module is node-side; net.test.ts pins the two together.
 */
export const API_TOKEN_HEADER = "x-howdah-token";
const INSTALLED = Symbol.for("howdah.api-token-installed");

type TokenWindow = Pick<Window, "document" | "location"> & { fetch: typeof fetch; [INSTALLED]?: true };

export function installApiToken(win: TokenWindow = window as unknown as TokenWindow): boolean {
  if (win[INSTALLED]) return true;
  const token = win.document.querySelector<HTMLMetaElement>('meta[name="howdah-token"]')?.content;
  if (!token) return false;
  const original = win.fetch.bind(win);
  const sameOrigin = (input: RequestInfo | URL): boolean => {
    const href = input instanceof Request ? input.url : String(input);
    try {
      return new URL(href, win.location.href).origin === win.location.origin;
    } catch {
      return false;
    }
  };
  const wrapped = (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    if (!sameOrigin(input)) return original(input, init);
    const headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined));
    if (!headers.has(API_TOKEN_HEADER)) headers.set(API_TOKEN_HEADER, token);
    return original(input, { ...init, headers });
  };
  win.fetch = wrapped as typeof fetch;
  win[INSTALLED] = true;
  return true;
}
