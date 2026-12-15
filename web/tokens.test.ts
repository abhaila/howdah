/**
 * HOW-149: GET /api/tokens — the five colours the native swarm draws, from tokens.css.
 *
 * The ticket's three "Done when" lines are each a test here: the route returns the five with
 * `light` and `dark`; a value changed in a COPY of tokens.css is the value served; and the
 * real tokens.css losing any one of the five fails.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHowdahServer, guardRequest } from "./server";
import { lightDarkPair, SWARM_TOKENS, swarmTokens, type ColourPair } from "./tokens";

const REAL = readFileSync(join(import.meta.dir, "public/tokens.css"), "utf8");
const HEX = /^#[0-9A-Fa-f]{6}$/;

/** the stylesheet with one token's declaration taken out */
function without(css: string, token: string): string {
  const out = css.replace(new RegExp(`^\\s*${token}:[^;]*;.*\\n`, "m"), "");
  expect(out).not.toBe(css);
  return out;
}

describe("lightDarkPair", () => {
  const css = `:root {
  --attention: light-dark(#8A5A00, #F2A93B);
  --attention-fg: light-dark(#7A4E00, #F6C570);
  --attention-border: light-dark(#D9A441, #8F6A24);
  --status-needs-input: var(--attention);
  --x-attention: light-dark(#000000, #FFFFFF);
}`;

  test("splits a pair into its halves, as written", () => {
    expect(lightDarkPair(css, "--attention-border")).toEqual({ light: "#D9A441", dark: "#8F6A24" });
  });

  test("a name never matches inside a longer one", () => {
    expect(lightDarkPair(css, "--attention")).toEqual({ light: "#8A5A00", dark: "#F2A93B" });
    expect(lightDarkPair(css.replace(/^\s*--attention: .*\n/m, ""), "--attention")).toBeNull();
  });

  test("an alias and an absent token are null, never half-resolved", () => {
    expect(lightDarkPair(css, "--status-needs-input")).toBeNull();
    expect(lightDarkPair(css, "--status-running")).toBeNull();
  });
});

describe("swarmTokens over the real tokens.css", () => {
  test("all five are there, each a light and a dark hex", () => {
    const tokens = swarmTokens(REAL);
    expect(Object.keys(tokens).sort()).toEqual([...SWARM_TOKENS].sort());
    for (const t of SWARM_TOKENS) {
      expect(tokens[t].light).toMatch(HEX);
      expect(tokens[t].dark).toMatch(HEX);
    }
  });

  test.each([...SWARM_TOKENS])("without %s it throws, naming it", (token) => {
    expect(() => swarmTokens(without(REAL, token))).toThrow(token);
  });

  test("every missing token is named in the one error", () => {
    const css = without(without(REAL, "--status-queued"), "--attention-border");
    expect(() => swarmTokens(css)).toThrow("tokens.css has no light-dark() pair of hex colours for --status-queued, --attention-border");
  });
});

describe("GET /api/tokens", () => {
  const servers: Array<ReturnType<typeof createHowdahServer>> = [];
  afterEach(() => {
    for (const s of servers.splice(0)) s.stop(true);
  });

  function serve(css?: string) {
    const base = mkdtempSync(join(tmpdir(), "howdah-tokens-"));
    const runsDir = join(base, "runs");
    mkdirSync(runsDir, { recursive: true });
    let tokensCss: string | undefined;
    if (css !== undefined) {
      tokensCss = join(base, "tokens.css");
      writeFileSync(tokensCss, css);
    }
    const server = createHowdahServer({ runsDir, attentionDir: join(base, "attention"), port: 0, tokensCss });
    servers.push(server);
    return { server, url: (p: string) => `http://localhost:${server.port}${p}` };
  }

  test("returns the five tokens, each with light and dark — and needs no write token", async () => {
    const { url } = serve();
    const res = await fetch(url("/api/tokens")); // plain fetch: no x-howdah-token
    expect(res.status).toBe(200);
    const body = (await res.json()) as { tokens: Record<string, ColourPair> };
    expect(Object.keys(body.tokens).sort()).toEqual([...SWARM_TOKENS].sort());
    for (const t of SWARM_TOKENS) {
      expect(Object.keys(body.tokens[t]!).sort()).toEqual(["dark", "light"]);
      expect(body.tokens[t]!.light).toMatch(HEX);
      expect(body.tokens[t]!.dark).toMatch(HEX);
    }
    expect(body.tokens).toEqual(swarmTokens(REAL));
  });

  test("a value changed in a copy of tokens.css is the value served", async () => {
    const changed = REAL.replace(/--status-running:\s*light-dark\([^)]*\)/, "--status-running: light-dark(#112233, #AABBCC)");
    expect(changed).not.toBe(REAL);
    const { url } = serve(changed);
    const body = (await (await fetch(url("/api/tokens"))).json()) as { tokens: Record<string, ColourPair> };
    expect(body.tokens["--status-running"]).toEqual({ light: "#112233", dark: "#AABBCC" });
    const real = swarmTokens(REAL);
    for (const t of SWARM_TOKENS) if (t !== "--status-running") expect(body.tokens[t]).toEqual(real[t]);
  });

  test("a stylesheet missing one answers 500 naming it, and the viewer still serves", async () => {
    const { url } = serve(without(REAL, "--attention-border"));
    const res = await fetch(url("/api/tokens"));
    expect(res.status).toBe(500);
    expect(((await res.json()) as { error: string }).error).toContain("--attention-border");
    expect((await fetch(url("/api/runs"))).status).toBe(200);
  });

  test("a foreign Host is refused, like every route", async () => {
    const { server, url } = serve();
    const res = await fetch(url("/api/tokens"), { headers: { host: "evil.test" } });
    expect(res.status).toBe(403);
    expect(((await res.json()) as { error: string }).error).toContain("foreign Host");
    // and the guard itself, in case a runtime ever stops forwarding an overridden Host
    const refused = guardRequest(new Request(url("/api/tokens"), { headers: { host: "evil.test" } }), server.port!, "t");
    expect(refused?.status).toBe(403);
  });

  test("only GET: a POST there is not this route", async () => {
    const { url } = serve();
    const res = await fetch(url("/api/tokens"), { method: "POST" });
    expect(res.status).not.toBe(200);
  });
});
