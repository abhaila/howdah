/**
 * FC-2's admission conditions, held by the real build (HOW-110; docs/designs/feature-canvas-s1.md).
 *
 * Excalidraw is admitted as a larger dependency ON CONDITION that no other screen pays for it.
 * That is a property of the bundle, not of the source, so this builds the app exactly as the
 * server does (`buildApp`, into a temp dir) — and builds it a SECOND time with the canvas loader
 * (`feature/canvas-loader.tsx`, HOW-114; S1 stubbed its `/dev/canvas` route) replaced by an empty
 * component. That second build is the app
 * without the canvas, computed here rather than recorded, so it cannot go stale:
 *
 *   - the app is one app.js that imports nothing (no code splitting: a split build hoisted
 *     the modules the entry shared with the canvas into the entry's static closure and grew it
 *     33 KB — the review finding this test exists for);
 *   - the real app's modules are the baseline's plus `feature/canvas-loader.tsx` and nothing
 *     else — the Feature screens are in both builds, so what this measures is that the loader
 *     pulls no library into the entry — read from the `// <path>` comment Bun writes before every module in an
 *     unminified bundle — and app.js / app.css grow by no more than a stated budget;
 *   - Excalidraw, its Radix and its rules are absent from app.js / app.css, and present in the
 *     separately built host under canvas/, which carries NO React of its own (the app's is
 *     shared through a shim; two Reacts break hooks) and no other web/app module;
 *   - the stylesheet and EVERY font directory are self-hosted, so the loader's CDN fallback
 *     (esm.sh) never has a reason to fire.
 *
 * HOW-148 holds the /panel bundle the same way. The page the menu-bar panel hosts reuses the
 * viewer's ask card but must carry none of the shell's notifier — the app that hosts it is the
 * notifier — and "imports none of them" is true of a bundle only if it is true of everything
 * the entry reaches, which is what the built module list says and a grep of main.tsx cannot.
 */
import { beforeAll, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readdirSync, readFileSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { BunPlugin } from "bun";
import { buildApp } from "./server";

/** strings only Excalidraw's own code contains */
const EXCALIDRAW_MARKERS = ["excalidraw-container", "excalidraw-textEditorContainer", "excalidraw-tooltip"];
/** strings only Radix's code contains */
const RADIX_MARKERS = ["DismissableLayer", "FocusScope", "data-radix-"];
/**
 * What the canvas loader may add to app.js (raw bytes, unminified). S1 measured its route stub at 3.3 KB when
 * written; the margin is for an edit to the stub, not for a library.
 */
const JS_BUDGET = 6 * 1024;
/** what it may add to app.css: the few utilities only the canvas files use */
const CSS_BUDGET = 1024;

const STUB: BunPlugin = {
  name: "no-canvas-route",
  setup(build) {
    build.onResolve({ filter: /feature\/canvas-loader$/ }, () => ({ path: "canvas-loader", namespace: "baseline-stub" }));
    build.onLoad({ filter: /.*/, namespace: "baseline-stub" }, () => ({
      contents: "export const HOST_URL = ''; export const CANVAS_SHEETS = []; export function CanvasLoader() { return null; } export function CanvasSkeleton() { return null; } export function resetCanvasLoaderForTest() {}",
      loader: "js",
    }));
  },
};

let real = "";
let base = "";
const read = (f: string) => readFileSync(f, "utf8");
const size = (f: string) => statSync(f).size;
/** the module paths of an unminified Bun bundle, from the comment it writes before each */
const modules = (f: string) => new Set([...read(f).matchAll(/^\/\/ ((?:node_modules|web)\/\S+)$/gm)].map((m) => m[1]!));
const hostFiles = () => {
  const dir = join(real, "canvas");
  return [join(dir, "excalidraw-host.js"), ...readdirSync(join(dir, "chunks")).filter((f) => f.endsWith(".js")).map((f) => join(dir, "chunks", f))];
};

beforeAll(async () => {
  real = mkdtempSync(join(tmpdir(), "howdah-bundle-"));
  base = mkdtempSync(join(tmpdir(), "howdah-bundle-base-"));
  await Promise.all([buildApp(real), buildApp(base, { appPlugins: [STUB] })]);
}, 240_000);

describe("no other screen pays for the canvas (FC-2, HOW-110)", () => {
  test("the app is one app.js that imports no chunk", () => {
    expect(existsSync(join(real, "chunks"))).toBe(false);
    expect(read(join(real, "app.js"))).not.toMatch(/(?:\bfrom|\bimport)\s*\(?\s*["']\.\.?\/[^"']+\.js["']/);
  });

  test("its modules are the baseline's plus the canvas loader, and nothing else", () => {
    const b = modules(join(real, "app.js"));
    const a = modules(join(base, "app.js"));
    expect(a.size).toBeGreaterThan(100); // the comments are there to read
    expect([...b].filter((m) => !a.has(m))).toEqual(["web/app/feature/canvas-loader.tsx"]);
    expect([...a].filter((m) => !b.has(m))).toEqual([]);
  });

  test("app.js and app.css grow by no more than the canvas loader's budget", () => {
    const js = size(join(real, "app.js")) - size(join(base, "app.js"));
    const css = size(join(real, "app.css")) - size(join(base, "app.css"));
    expect(js).toBeLessThanOrEqual(JS_BUDGET);
    expect(css).toBeLessThanOrEqual(CSS_BUDGET);
  });

  test("app.js carries no Excalidraw and no Radix; app.css none of Excalidraw's rules", () => {
    const js = read(join(real, "app.js"));
    for (const m of [...EXCALIDRAW_MARKERS, ...RADIX_MARKERS]) expect(js.includes(m), m).toBe(false);
    expect(read(join(real, "app.css"))).not.toContain(".excalidraw");
  });

  test("the host bundle carries Excalidraw and Radix, but not React and no other web/app module", () => {
    const files = hostFiles();
    const text = files.map(read).join("\n");
    expect(text).toContain("excalidraw-container");
    expect(RADIX_MARKERS.some((m) => text.includes(m))).toBe(true);
    const mods = new Set(files.flatMap((f) => [...modules(f)]));
    expect([...mods].filter((m) => /^node_modules\/react(-dom)?\//.test(m))).toEqual([]);
    // overlay-place.ts is the host's one app import: no imports of its own, no state (HOW-114)
    expect([...mods].filter((m) => m.startsWith("web/")).sort()).toEqual(["web/app/feature/excalidraw-host.tsx", "web/app/feature/overlay-place.ts"]);
    expect(text).toContain("globalThis.__howdahHost");
  });

  test("the canvas files' utilities still reach app.css", () => {
    // the host is outside the app's module graph; Tailwind must still see its classes
    expect(read(join(real, "app.css"))).toContain(".will-change-transform");
  });

  test("the stylesheet and every font directory are self-hosted under excalidraw/", () => {
    const dest = join(real, "excalidraw");
    expect(read(join(dest, "index.css"))).toContain("./fonts/Assistant/");
    const pkgFonts = join(dirname(require.resolve("@excalidraw/excalidraw/package.json")), "dist", "prod", "fonts");
    const want = readdirSync(pkgFonts).sort();
    expect(want).toContain("Xiaolai"); // the CJK fallback: 12 MB, and the one most likely to be skipped
    expect(readdirSync(join(dest, "fonts")).sort()).toEqual(want);
    for (const d of want) expect(readdirSync(join(dest, "fonts", d)).length, d).toBe(readdirSync(join(pkgFonts, d)).length);
  });

  test("a rebuild leaves no stale host chunks behind", async () => {
    const before = readdirSync(join(real, "canvas", "chunks")).length;
    await buildApp(real);
    expect(readdirSync(join(real, "canvas", "chunks")).length).toBe(before);
    expect(existsSync(join(real, "app.js"))).toBe(true);
  }, 120_000);
});

describe("the /panel bundle carries the ask card and none of the shell (HOW-148)", () => {
  const panelJs = () => join(real, "panel", "panel.js");

  test("it is its own panel.js and panel.css, and imports no chunk", () => {
    expect(existsSync(panelJs())).toBe(true);
    expect(existsSync(join(real, "panel", "panel.css"))).toBe(true);
    expect(read(panelJs())).not.toMatch(/(?:\bfrom|\bimport)\s*\(?\s*["']\.\.?\/[^"']+\.js["']/);
    expect(readdirSync(join(real, "panel")).sort()).toEqual(["panel.css", "panel.js"]);
  });

  test("it holds the panel, the viewer's own ask card, and the swarm engine", () => {
    const mods = modules(panelJs());
    for (const m of ["web/app/panel/main.tsx", "web/app/panel/bridge.ts", "web/app/panel/shown.ts", "web/app/panel/recap-plan.ts", "web/app/panel/recap.tsx", "web/app/run/ask.tsx", "web/app/swarm/engine.ts", "web/app/swarm/field.tsx", "web/app/swarm/replay.ts", "web/public/motion/swarm.json"]) {
      expect(mods.has(m), m).toBe(true);
    }
  });

  test("it imports none of the shell's presence, observeAsks, notify or attention-sound modules", () => {
    const mods = modules(panelJs());
    for (const m of ["web/app/lib/presence.ts", "web/app/lib/attention-sound.ts", "web/app/lib/notify.ts", "web/app/lib/attention-surfaces.ts", "web/app/main.tsx"]) {
      expect(mods.has(m), m).toBe(false);
    }
    const js = read(panelJs());
    for (const name of ["startPresence", "observeAsks", "notifyDelivers", "decideNews"]) expect(js.includes(name), name).toBe(false);
    // and the shell still has them: the names above are real, not misspelt
    const app = read(join(real, "app.js"));
    for (const name of ["startPresence", "observeAsks", "notifyDelivers", "decideNews"]) expect(app.includes(name), name).toBe(true);
  });

  test("it carries no React Flow, no dagre, no Excalidraw, and none of the server's read model", () => {
    const mods = [...modules(panelJs())];
    expect(mods.filter((m) => /node_modules\/(@xyflow|@dagrejs|@excalidraw)\//.test(m))).toEqual([]);
    // engine.ts and field.tsx import TYPES from web/swarm.ts and web/derive.ts; a value import
    // would pull the log fold into the browser
    expect(mods.filter((m) => m === "web/swarm.ts" || m === "web/derive.ts" || m === "web/server.ts")).toEqual([]);
    const js = read(panelJs());
    for (const m of EXCALIDRAW_MARKERS) expect(js.includes(m), m).toBe(false);
  });

  test("the same Tailwind plugin built its sheet: the panel's own utilities are in panel.css", () => {
    const css = read(join(real, "panel", "panel.css"));
    expect(css).toContain(".max-h-dvh");
    expect(css).toContain(".grid-cols-5");
  });

  test("a rebuild replaces the panel bundle and leaves nothing else in its directory", async () => {
    await buildApp(real);
    expect(readdirSync(join(real, "panel")).sort()).toEqual(["panel.css", "panel.js"]);
  }, 120_000);
});
