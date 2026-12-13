/**
 * FC-2's admission conditions, held by the real build (HOW-110; docs/designs/feature-canvas-s1.md).
 *
 * Excalidraw is admitted as a larger dependency ON CONDITION that no other screen pays for it.
 * That is a property of the bundle, not of the source, so this builds the app exactly as the
 * server does (`buildApp`, into a temp dir) and reads what came out:
 *
 *   - the STATIC import closure of app.js — everything a browser downloads before any screen
 *     asks for more — contains no Excalidraw code and no Radix code (Radix arrives inside
 *     Excalidraw, so it must stay in the lazy chunk too);
 *   - app.css carries none of Excalidraw's rules (a CSS import from the lazy module would be
 *     merged into it, which is why the stylesheet is a static file instead);
 *   - Excalidraw IS in a chunk reachable only through a dynamic `import()`;
 *   - the stylesheet and EVERY font directory are self-hosted, so the loader's CDN fallback
 *     (esm.sh) never has a reason to fire.
 */
import { beforeAll, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { buildApp } from "./server";

/** strings only Excalidraw's own code contains */
const EXCALIDRAW_MARKERS = ["excalidraw-container", "ExcalidrawImperativeAPI", "excalidraw-textEditorContainer"];
/** strings only Radix's code contains */
const RADIX_MARKERS = ["DismissableLayer", "FocusScope", "data-radix-"];

let out = "";
const read = (f: string) => readFileSync(f, "utf8");
const refs = (f: string, re: RegExp) => [...read(f).matchAll(re)].map((m) => resolve(dirname(f), m[1]!));
const staticRefs = (f: string) => refs(f, /(?:\bfrom|\bimport)\s*["'](\.\/[^"']+\.js)["']/g);
const dynamicRefs = (f: string) => refs(f, /\bimport\(\s*["'](\.\/[^"']+\.js)["']\s*\)/g);
function closure(start: string): string[] {
  const seen = new Set<string>();
  const queue = [start];
  while (queue.length) {
    const f = queue.pop()!;
    if (seen.has(f)) continue;
    seen.add(f);
    queue.push(...staticRefs(f));
  }
  return [...seen];
}

beforeAll(async () => {
  out = mkdtempSync(join(tmpdir(), "howdah-bundle-"));
  await buildApp(out);
}, 120_000);

describe("the Excalidraw chunk is lazy (FC-2, HOW-110)", () => {
  test("app.js's static closure carries no Excalidraw and no Radix", () => {
    const entry = closure(join(out, "app.js"));
    expect(entry.length).toBeGreaterThan(0);
    for (const f of entry) {
      const src = read(f);
      for (const m of [...EXCALIDRAW_MARKERS, ...RADIX_MARKERS]) expect(src.includes(m), `${f} contains ${m}`).toBe(false);
    }
  });

  test("app.css carries none of Excalidraw's rules", () => {
    expect(read(join(out, "app.css"))).not.toContain(".excalidraw");
  });

  test("Excalidraw (and its Radix) is reachable only through a dynamic import", () => {
    const entry = closure(join(out, "app.js"));
    const lazy = new Set(entry.flatMap(dynamicRefs).flatMap(closure).filter((f) => !entry.includes(f)));
    const text = [...lazy].map(read).join("\n");
    for (const m of EXCALIDRAW_MARKERS.slice(0, 1)) expect(text).toContain(m);
    expect(RADIX_MARKERS.some((m) => text.includes(m))).toBe(true);
  });

  test("the stylesheet and every font directory are self-hosted under excalidraw/", () => {
    const dest = join(out, "excalidraw");
    expect(read(join(dest, "index.css"))).toContain("./fonts/Assistant/");
    const pkgFonts = join(dirname(require.resolve("@excalidraw/excalidraw/package.json")), "dist", "prod", "fonts");
    const want = readdirSync(pkgFonts).sort();
    expect(want).toContain("Xiaolai"); // the CJK fallback: 12 MB, and the one most likely to be skipped
    expect(readdirSync(join(dest, "fonts")).sort()).toEqual(want);
    for (const d of want) expect(readdirSync(join(dest, "fonts", d)).length, d).toBe(readdirSync(join(pkgFonts, d)).length);
  });

  test("a rebuild leaves no stale chunks behind", async () => {
    const before = readdirSync(join(out, "chunks")).length;
    await buildApp(out);
    expect(readdirSync(join(out, "chunks")).length).toBe(before);
    expect(existsSync(join(out, "app.js"))).toBe(true);
  }, 120_000);
});
