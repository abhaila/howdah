/**
 * HOW-81 test helper: a `fetch` that carries the viewer's write token, for the server suites.
 * A test file shadows the global with `const fetch = withApiToken(globalThis.fetch)` and its
 * writes keep working unchanged.
 *
 * The token is read the way the VIEWER reads it — from the `<meta name="howdah-token">` in the
 * shell the server serves at `/` — rather than from `$HOWDAH_HOME/api-token`, because a call
 * site knows a URL, not which temp home its server was started over. So every write in those
 * suites also proves the shell carries the right token. Nothing is cached: ports are reused
 * across tests whose servers sit on different homes.
 *
 * Only a write to a loopback origin that carries NO token is touched; a test asserting the
 * 401 calls `globalThis.fetch` directly, or sets the header itself.
 */
import { API_TOKEN_HEADER } from "./api-token";

const WRITES = new Set(["POST", "PUT", "PATCH", "DELETE"]);

/** the token in a viewer's shell, or null when the shell is not served (a refused Host, …) */
export async function shellToken(origin: string, base: typeof fetch = globalThis.fetch): Promise<string | null> {
  const res = await base(`${origin}/`);
  if (!res.ok) return null;
  return (await res.text()).match(/<meta name="howdah-token" content="([0-9a-f]+)"/)?.[1] ?? null;
}

export function withApiToken(base: typeof fetch): typeof fetch {
  const wrapped = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    const method = (init?.method ?? (input instanceof Request ? input.method : "GET")).toUpperCase();
    const headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined));
    const loopback = url.hostname === "localhost" || url.hostname === "127.0.0.1";
    if (!loopback || !WRITES.has(method) || headers.has(API_TOKEN_HEADER)) return base(input, init);
    const token = await shellToken(url.origin, base);
    if (token === null) return base(input, init);
    headers.set(API_TOKEN_HEADER, token);
    return base(input, { ...init, headers });
  };
  return wrapped as typeof fetch;
}
