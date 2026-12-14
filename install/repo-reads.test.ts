/**
 * HOW-141, the ticket's second "Done when": a repo-relative read fails this test unless it is
 * behind the dev-only flag.
 *
 * A module that asks where it is on disk (`import.meta.dir`, `import.meta.url`, `__dirname`,
 * `require.resolve`, …) is reading a path that does not exist inside the installed binary.
 * Every run-time module asks install/assets.ts instead (`assetRoot`, `selfCommand`, …), and
 * the one way to reach the checkout itself is `sourceRoot()`, which throws when installed.
 *
 * So a hit is legal only:
 *   - in install/assets.ts, the owner; or
 *   - in a file listed in DEV_ONLY, which says why it never runs from the binary; or
 *   - on a line listed in BUILD_TIME, matched by its text (the viewer's bundler, which only a
 *     checkout runs — `howdah web` serves the packed app and never calls `buildApp`).
 * An entry that no longer matches anything fails too, so the lists cannot rot.
 *
 * `import.meta.main` is not a path and is not matched. `web/app` is the browser bundle.
 */
import { expect, test } from "bun:test";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";

const ROOT = join(import.meta.dir, "..");
const SCANNED = ["adapter", "cli", "config", "core", "engine", "graphs", "install", "log", "map", "prompts", "reviser", "watchdog", "web"];
const READ = /import\.meta\.(dir|path|url|dirname|filename|file)\b|\b__dirname\b|\b__filename\b|\bcreateRequire\b|\brequire\.resolve\b/;

/** whole files that only ever run from a checkout, each with its reason */
const DEV_ONLY: Record<string, string> = {
  "install/assets.ts": "the owner: the one module allowed to know where the checkout is",
  "install/build.ts": "builds the binary; runs from a checkout by definition",
  "engine/executors/fake-claude.ts": "a test double of the claude CLI; reads a captured fixture",
  "install/formula.ts": "a release script: renders the Homebrew formula from a checkout",
  "install/npm/stage.ts": "a release script: stages the npm launcher from a checkout",
  "prompts/codegen.ts": "regenerates core/prompt-ids.ts in the repository",
  "graphs/capture-feature-renders.ts": "captures a test fixture",
  "graphs/capture-tracker-renders.ts": "captures a test fixture",
  "graphs/feature-renders.ts": "the fixture captures' renderer; imported by tests and the capture scripts only",
  "graphs/slice-fixture.ts": "a test fixture's path",
  "map/testkit.ts": "test fixtures; map/score.ts imports it lazily, and score is a CI script",
  "reviser/revise.ts": "the reviser: rewrites files of a checkout; its routes are refused when installed and every other caller passes a root",
  "reviser/eval/ab.ts": "an eval script",
  "reviser/eval/mine.ts": "an eval script",
  "reviser/eval/split.ts": "the golden set's location, read by eval scripts",
  "reviser/eval/copilot.eval.ts": "an eval script",
  "reviser/eval/delivery-publish.eval.ts": "an eval script",
  "reviser/eval/plan-feature.eval.ts": "an eval script",
  "reviser/eval/plan-until.eval.ts": "an eval script",
  "reviser/eval/slice-propose.eval.ts": "an eval script",
};

/** single lines, by their text: the viewer's build, which the binary never runs */
const BUILD_TIME: Array<{ file: string; has: string; why: string }> = [
  { file: "web/server.ts", has: 'outdir: string = join(import.meta.dir, "public"),', why: "buildApp's default output" },
  { file: "web/server.ts", has: 'entrypoints: [join(import.meta.dir, "app", "main.tsx")],', why: "buildApp's app entry" },
  { file: "web/server.ts", has: 'entrypoints: [join(import.meta.dir, "app", "feature", "excalidraw-host.tsx")],', why: "buildApp's canvas host entry" },
  { file: "web/server.ts", has: 'entrypoints: [join(import.meta.dir, "app", "panel", "main.tsx")],', why: "buildApp's /panel entry (HOW-148)" },
  { file: "web/server.ts", has: 'require.resolve("@excalidraw/excalidraw/package.json")', why: "copyExcalidrawAssets, called by buildApp" },
];

function sources(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(join(ROOT, dir)).sort()) {
    const rel = `${dir}/${name}`;
    if (rel === "web/app" || rel === "web/public" || name === "fixtures" || name === "node_modules" || name === "cases" || name.startsWith(".")) continue;
    if (statSync(join(ROOT, rel)).isDirectory()) sources(rel, out);
    else if (/\.tsx?$/.test(name) && !/\.test\.tsx?$/.test(name) && !name.endsWith(".d.ts")) out.push(rel);
  }
  return out;
}

/** strip comments well enough for this: a `//` line comment and `*`-led block comment lines */
const code = (line: string) => (/^\s*(\*|\/\*|\/\/)/.test(line) ? "" : line.replace(/\s\/\/ .*$/, ""));

test("no run-time module reads a repo-relative path except through install/assets.ts", () => {
  const hits: Array<{ file: string; line: number; text: string }> = [];
  for (const dir of SCANNED) {
    for (const file of sources(dir)) {
      readFileSync(join(ROOT, file), "utf8").split("\n").forEach((text, i) => {
        if (READ.test(code(text))) hits.push({ file, line: i + 1, text: text.trim() });
      });
    }
  }
  const usedBuildTime = new Set<number>();
  const offenders = hits.filter((h) => {
    if (DEV_ONLY[h.file] !== undefined) return false;
    const at = BUILD_TIME.findIndex((b) => b.file === h.file && h.text.includes(b.has));
    if (at >= 0) { usedBuildTime.add(at); return false; }
    return true;
  });
  expect(offenders.map((h) => `${h.file}:${h.line}: ${h.text} — read it through install/assets.ts (assetRoot, selfCommand, internalCommand), or sourceRoot() if it needs a checkout`)).toEqual([]);

  // the lists cannot rot: every entry still excuses something
  const hitFiles = new Set(hits.map((h) => h.file));
  expect(Object.keys(DEV_ONLY).filter((f) => !hitFiles.has(f))).toEqual([]);
  expect(BUILD_TIME.filter((_, i) => !usedBuildTime.has(i)).map((b) => b.has)).toEqual([]);
});

test("the scan sees what it is meant to see", () => {
  expect(READ.test('const ROOT = join(import.meta.dir, "..");')).toBe(true);
  expect(READ.test("new URL(import.meta.url).pathname")).toBe(true);
  expect(READ.test('require.resolve("x/package.json")')).toBe(true);
  expect(READ.test("if (import.meta.main) await main();")).toBe(false);
  expect(code(" * `import.meta.dir` is mentioned in a comment")).toBe("");
});
