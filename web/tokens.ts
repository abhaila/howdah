/**
 * HOW-149 (docs/designs/mac-app.md, Parts → Colours; eng review R7 / D8): the status colours
 * the native menu-bar swarm draws.
 *
 * The Mac app draws its dots in Swift, not in the browser, and tokens.css is the only place a
 * colour may be written — so Swift cannot hold a hex value. The server reads the five tokens
 * out of the stylesheet and serves them (`GET /api/tokens`), each as BOTH halves of its
 * `light-dark()` pair: the menu bar picks by its own appearance, not by the viewer's theme.
 *
 * This is the ONE `light-dark()` parser. `app/tokens.test.ts` (the contrast test) reads
 * through it too, so what the test proves readable is what the route serves.
 *
 * Pure: it takes the stylesheet's text. The caller resolves the path (the server through
 * `assetRoot()`, HOW-141), so nothing here asks where it is.
 */

/** the five tokens the menu bar draws — the same names `app/swarm/engine.ts` paints with */
export const SWARM_TOKENS = ["--status-running", "--status-queued", "--status-waiting", "--attention", "--attention-border"] as const;
export type SwarmToken = (typeof SWARM_TOKENS)[number];

export interface ColourPair {
  light: string;
  dark: string;
}

/**
 * One token's `light-dark(#RRGGBB, #RRGGBB)` declaration, split into its halves as written.
 * `null` when the token is absent or is anything but a pair of six-digit hex colours — an
 * alias (`var(--attention)`) is not half-resolved here. The lookbehind keeps a name from
 * matching inside a longer one; the `:` keeps `--attention` off `--attention-fg`.
 */
export function lightDarkPair(css: string, token: string): ColourPair | null {
  const name = token.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const m = css.match(new RegExp(`(?<![\\w-])${name}:\\s*light-dark\\(\\s*(#[0-9A-Fa-f]{6})\\s*,\\s*(#[0-9A-Fa-f]{6})\\s*\\)`));
  if (!m || m[1] === undefined || m[2] === undefined) return null;
  return { light: m[1], dark: m[2] };
}

/** All five, or one error naming EVERY token the stylesheet does not give as a pair. */
export function swarmTokens(css: string): Record<SwarmToken, ColourPair> {
  const found: Partial<Record<SwarmToken, ColourPair>> = {};
  const missing: string[] = [];
  for (const token of SWARM_TOKENS) {
    const pair = lightDarkPair(css, token);
    if (pair) found[token] = pair;
    else missing.push(token);
  }
  if (missing.length > 0) throw new Error(`tokens.css has no light-dark() pair of hex colours for ${missing.join(", ")}`);
  return found as Record<SwarmToken, ColourPair>;
}
