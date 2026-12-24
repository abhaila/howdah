/**
 * HOW-68: contrast is a test, not a comment.
 *
 * The old faint text was 3.06:1 in dark and 3.19:1 in light, on 93 screens, under a file
 * header that said every value cleared 4.5:1. tokens.css is the only place a colour is
 * decided, and every colour is one `light-dark()` pair, so the whole question can be answered
 * here without a browser: each text token, on each ground it is drawn on, in both themes.
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { lightDarkPair } from "../tokens";

const css = readFileSync(join(import.meta.dir, "../public/tokens.css"), "utf8");

/** HOW-149: the parser is web/tokens.ts's, the one /api/tokens serves from */
function pair(name: string): [string, string] {
  const p = lightDarkPair(css, `--${name}`);
  if (!p) throw new Error(`--${name} is not a light-dark() pair of hex colours`);
  return [p.light.slice(1), p.dark.slice(1)];
}
function luminance(hex: string): number {
  const ch = [0, 2, 4].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255).map((c) => (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4));
  return 0.2126 * ch[0]! + 0.7152 * ch[1]! + 0.0722 * ch[2]!;
}
function contrast(a: string, b: string): number {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x) as [number, number];
  return (hi + 0.05) / (lo + 0.05);
}

/** text token → the grounds it is drawn on */
const TEXT: Array<[string, string[]]> = [
  ["fg", ["bg", "bg-raised", "bg-inset"]],
  ["fg-muted", ["bg", "bg-raised", "bg-inset"]],
  ["fg-faint", ["bg", "bg-raised", "bg-inset"]],
  ["primary", ["bg", "bg-raised"]],
  ["primary-fg", ["primary", "primary-hover"]],
  ["attention", ["bg", "bg-raised"]],
  ["attention-fg", ["attention-bg"]],
  ["on-attention", ["attention"]],
  ["status-running", ["bg", "bg-raised"]],
  ["status-waiting", ["bg", "bg-raised"]],
  ["status-queued", ["bg", "bg-raised"]],
  ["status-done", ["bg", "bg-raised"]],
  ["status-failed-recoverable", ["bg", "bg-raised"]],
  ["status-failed-terminal", ["bg", "bg-raised"]],
  ["on-alarm", ["status-failed-recoverable"]],
  ["diff-add", ["bg", "bg-raised"]],
  ["diff-del", ["bg", "bg-raised"]],
  ["scope-cleared", ["bg", "bg-raised"]],
];

describe("tokens.css contrast (WCAG 2.2 AA)", () => {
  for (const [text, grounds] of TEXT) {
    for (const ground of grounds) {
      test(`--${text} on --${ground} is at least 4.5:1 in both themes`, () => {
        const t = pair(text);
        const g = pair(ground);
        expect(contrast(t[0], g[0]), "light").toBeGreaterThanOrEqual(4.5);
        expect(contrast(t[1], g[1]), "dark").toBeGreaterThanOrEqual(4.5);
      });
    }
  }

  test("control boundaries and the focus ring are at least 3:1 against the ground", () => {
    for (const ground of ["bg", "bg-raised"]) {
      const g = pair(ground);
      const ring = pair("ring");
      expect(contrast(ring[0], g[0])).toBeGreaterThanOrEqual(3);
      expect(contrast(ring[1], g[1])).toBeGreaterThanOrEqual(3);
    }
  });

  // HOW-68: a disabled label is exempt from 4.5:1 but was unreadable at 50% opacity (2.3–2.8:1)
  test("--fg-disabled is readable (≥3:1) on every ground and still reads as off (<4.5:1)", () => {
    const t = pair("fg-disabled");
    for (const ground of ["bg", "bg-raised", "bg-inset"]) {
      const g = pair(ground);
      for (const i of [0, 1] as const) {
        expect(contrast(t[i], g[i]), `${ground} ${i ? "dark" : "light"}`).toBeGreaterThanOrEqual(3);
        expect(contrast(t[i], g[i]), `${ground} ${i ? "dark" : "light"}`).toBeLessThan(4.5);
      }
    }
  });

  // the diff gutter and text sit on a row tinted with 13% of their own colour over the page
  test("--diff-add and --diff-del clear 4.5:1 on their own tinted row", () => {
    const mix = (fg: string, bg: string, a: number) => [0, 2, 4].map((i) => Math.round(parseInt(fg.slice(i, i + 2), 16) * a + parseInt(bg.slice(i, i + 2), 16) * (1 - a)).toString(16).padStart(2, "0")).join("");
    for (const token of ["diff-add", "diff-del"]) {
      const t = pair(token);
      for (const ground of ["bg", "bg-raised", "bg-inset"]) {
        const g = pair(ground);
        for (const i of [0, 1] as const) expect(contrast(t[i], mix(t[i], g[i], 0.13)), `${token} on tinted ${ground} ${i ? "dark" : "light"}`).toBeGreaterThanOrEqual(4.5);
      }
    }
  });
});

describe("tokens.css type", () => {
  // HOW-159: the viewer takes the window's design. DESIGN.md names the face, the six steps and
  // `--night`; before the ticket the sheet held DM Sans, a 12-28 scale and no night ground.
  test("HOW-159: Atkinson Hyperlegible Next, six sizes 13-28 with nothing below 13px, and --night", () => {
    const sizes = [...css.matchAll(/--type-[\w]+:\s*([\d.]+)px/g)].map((m) => Number(m[1]));
    expect(Math.min(...sizes)).toBe(13);
    expect([...new Set(sizes)].sort((a, b) => a - b)).toEqual([13, 14, 15, 18, 22, 28]);

    // Everything read is set in Atkinson Hyperlegible Next, and the face is bundled.
    const display = /--font-display:\s*([^;]+);/.exec(css)?.[1] ?? "";
    expect(display.trim().startsWith('"Atkinson Hyperlegible Next"')).toBe(true);
    expect(css).toMatch(/@font-face\s*\{[^}]*font-family:\s*"Atkinson Hyperlegible Next"[^}]*url\("\/fonts\/[^"]+\.woff2"\)/);

    // `--night` is the ground of the well and the strip: ONE colour, the same in both themes.
    const night = /--night:\s*([^;]+);/.exec(css)?.[1]?.trim() ?? "";
    expect(night).toMatch(/^#[0-9a-fA-F]{6}$/);
  });

  // HOW-159: the well and the strip set `color-scheme: dark` on `--night`, so what is read there is
  // each token's DARK half, in both themes.
  test("--night is one colour, not a pair, and the dark half of what sits on it clears 4.5:1", () => {
    const night = /--night:\s*#([0-9a-fA-F]{6});/.exec(css)?.[1];
    expect(night, "--night is a six-digit hex").toBeDefined();
    expect(lightDarkPair(css, "--night")).toBeNull();
    for (const token of ["fg", "fg-muted", "attention", "status-running"]) {
      expect(contrast(pair(token)[1], night!), `--${token} (dark) on --night`).toBeGreaterThanOrEqual(4.5);
    }
  });

  test("fonts are bundled: no stylesheet or font is fetched from another origin", () => {
    expect(css).not.toMatch(/https?:\/\//);
    const html = readFileSync(join(import.meta.dir, "../public/index.html"), "utf8");
    expect(html).not.toContain("fonts.googleapis.com");
  });
});
