/**
 * HOW-81 — the viewer attaches its write token in ONE place. Each case is a way the token
 * could be missing from a write, or leak to somewhere it does not belong.
 */
import { describe, expect, test } from "bun:test";
import { API_TOKEN_HEADER, installApiToken, writeFailure } from "./net";
import { API_TOKEN_HEADER as SERVER_HEADER } from "../../api-token";

const TOKEN = "c".repeat(64);

/** a window-shaped fake: a document with (or without) the meta, a location, and a recording fetch */
function fakeWindow(meta: string | null) {
  const doc = document.implementation.createHTMLDocument("t");
  if (meta !== null) {
    const m = doc.createElement("meta");
    m.setAttribute("name", "howdah-token");
    m.setAttribute("content", meta);
    doc.head.appendChild(m);
  }
  const sent: Array<{ url: string; headers: Headers }> = [];
  const win = {
    document: doc,
    location: { href: "http://localhost:4711/runs/x", origin: "http://localhost:4711" },
    fetch: (async (input: RequestInfo | URL, init?: RequestInit) => {
      sent.push({ url: input instanceof Request ? input.url : String(input), headers: new Headers(init?.headers) });
      return new Response("{}");
    }) as typeof fetch,
  };
  return { win: win as unknown as Parameters<typeof installApiToken>[0], sent };
}

describe("installApiToken", () => {
  test("names the header the server checks", () => {
    expect(API_TOKEN_HEADER).toBe(SERVER_HEADER);
  });

  test("a same-origin write carries the token, relative or absolute, and keeps its own headers", async () => {
    const { win, sent } = fakeWindow(TOKEN);
    expect(installApiToken(win)).toBe(true);
    await win!.fetch("/api/settings", { method: "PUT", headers: { "content-type": "application/json" }, body: "{}" });
    await win!.fetch("http://localhost:4711/api/runs/x/approval", { method: "POST" });
    expect(sent.map((s) => s.headers.get(API_TOKEN_HEADER))).toEqual([TOKEN, TOKEN]);
    expect(sent[0]?.headers.get("content-type")).toBe("application/json");
  });

  test("a cross-origin request never sees the token", async () => {
    const { win, sent } = fakeWindow(TOKEN);
    installApiToken(win);
    await win!.fetch("https://evil.test/collect", { method: "POST" });
    await win!.fetch("http://localhost:9999/api/settings", { method: "PUT" });
    expect(sent.map((s) => s.headers.get(API_TOKEN_HEADER))).toEqual([null, null]);
  });

  test("installing twice does not wrap twice", async () => {
    const { win, sent } = fakeWindow(TOKEN);
    installApiToken(win);
    const once = win!.fetch;
    expect(installApiToken(win)).toBe(true);
    expect(win!.fetch).toBe(once);
    await win!.fetch("/api/x", { method: "POST" });
    expect(sent).toHaveLength(1);
  });

  test("no meta installs nothing", () => {
    const { win } = fakeWindow(null);
    const before = win!.fetch;
    expect(installApiToken(win)).toBe(false);
    expect(win!.fetch).toBe(before);
  });
});

/**
 * HOW-107 — a write's non-OK response is sorted once: the token 401 means the PAGE is stale
 * (reload), everything else is the server's refusal in its own words. Neither is "did not reach".
 */
describe("writeFailure", () => {
  const res = (status: number, body: string) => new Response(body, { status });

  test("the server's token 401 is a stale page", async () => {
    const body = JSON.stringify({ error: `a write must carry the ${SERVER_HEADER} header — the token is in $HOWDAH_HOME/api-token` });
    expect(await writeFailure(res(401, body))).toEqual({ kind: "stale" });
  });

  test("a 401 that does not name the token header is an ordinary refusal", async () => {
    expect(await writeFailure(res(401, JSON.stringify({ error: "nope" })))).toEqual({ kind: "refused", status: 401, message: "nope" });
  });

  test("a 404 carries the server's error", async () => {
    expect(await writeFailure(res(404, JSON.stringify({ error: "graph not registered: x" }))))
      .toEqual({ kind: "refused", status: 404, message: "graph not registered: x" });
  });

  test("a non-JSON body is the message, trimmed", async () => {
    expect(await writeFailure(res(500, "  Internal Server Error\n"))).toEqual({ kind: "refused", status: 500, message: "Internal Server Error" });
  });

  test("an empty body has no message", async () => {
    expect(await writeFailure(res(502, ""))).toEqual({ kind: "refused", status: 502, message: null });
  });

  test("the response body is still readable afterwards", async () => {
    const r = res(409, JSON.stringify({ error: "x" }));
    await writeFailure(r);
    expect(await r.json()).toEqual({ error: "x" });
  });
});
