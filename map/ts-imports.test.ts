/**
 * HOW-103 reproduction: the system map resolves TypeScript imports beyond relative paths.
 *
 * `resolveTsImport` (map/assemble.ts) gave up on any specifier not starting with ".", so a
 * tsconfig `paths` alias (`@ui/button`) and a workspace package (`@ws/shared`) produced no
 * import edge and no call edge, even though both resolve to source files in the snapshot. This
 * builds a tiny two-workspace repo inline (so the test is self-contained), extracts it for real
 * into a scratch store, and asserts the edges the ticket's "Done when" names exist with the
 * import line as evidence — while an external package and a non-member package still get none.
 */

import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { assemble } from "./assemble";
import { extract } from "./extract";
import { MapStore } from "./store";
import { commitAll, git } from "./testkit";
import type { AssembledMap } from "./types";

const FILES: Record<string, string> = {
  "package.json": JSON.stringify({ name: "ws-root", private: true, workspaces: ["apps/*", "packages/*"] }, null, 2),
  "tsconfig.json": `{
  // JSONC, as real tsconfigs are
  "compilerOptions": {
    "strict": true,
    "paths": { "@ui/*": ["./packages/ui/src/*"] },
  },
}
`,
  "apps/web/package.json": JSON.stringify({ name: "@ws/web", version: "0.0.0" }, null, 2),
  "apps/web/src/main.ts": [
    'import { button } from "@ui/button";',
    'import { fmt } from "@ws/shared";',
    'import { lonely } from "@ws/lonely";',
    'import { useState } from "react";',
    "",
    "export function render(): string {",
    "  useState();",
    "  lonely();",
    "  return button(fmt(1));",
    "}",
    "",
  ].join("\n"),
  "packages/ui/package.json": JSON.stringify({ name: "@ws/ui", version: "0.0.0" }, null, 2),
  "packages/ui/src/button.ts": "export function button(label: string): string {\n  return `<b>${label}</b>`;\n}\n",
  "packages/shared/package.json": JSON.stringify({ name: "@ws/shared", version: "0.0.0", exports: { ".": "./src/index.ts" } }, null, 2),
  "packages/shared/src/index.ts": "export function fmt(n: number): string {\n  return String(n);\n}\n",
  // A package outside the workspaces globs: importing it by name is not provably this file.
  "tools/lonely/package.json": JSON.stringify({ name: "@ws/lonely", version: "0.0.0", main: "./index.ts" }, null, 2),
  "tools/lonely/index.ts": "export function lonely(): void {}\n",
};

async function extractWorkspace(): Promise<AssembledMap> {
  const root = mkdtempSync(join(tmpdir(), "howdah-map-how103-"));
  const dir = join(root, "repo");
  for (const [p, body] of Object.entries(FILES)) {
    mkdirSync(dirname(join(dir, p)), { recursive: true });
    writeFileSync(join(dir, p), body);
  }
  git(dir, "init", "-q");
  const commit = commitAll(dir, "ts-workspace");
  const store = new MapStore(join(root, "store"));
  return assemble((await extract({ repoDir: dir, store, workers: 0, commit })).manifest, store);
}

describe("HOW-103: TS imports beyond relative paths", () => {
  test("path-alias and workspace-package imports become import and call edges", async () => {
    const map = await extractWorkspace();
    const blockOf = (path: string): string => {
      const f = map.files.find((x) => x.path === path);
      if (f === undefined) throw new Error(`no file ${path} in the map`);
      return f.block;
    };
    const web = blockOf("apps/web/src/main.ts");
    const ui = blockOf("packages/ui/src/button.ts");
    const shared = blockOf("packages/shared/src/index.ts");
    const lonely = blockOf("tools/lonely/index.ts");
    expect(new Set([web, ui, shared, lonely]).size).toBe(4);

    const imports = map.edges.filter((e) => e.kind === "import" && e.from === web);
    const alias = imports.find((e) => e.to === ui);
    expect(alias).toMatchObject({ tier: "syntactic", evidence: "apps/web/src/main.ts:1" });
    expect(imports.find((e) => e.to === shared)).toMatchObject({ tier: "syntactic", evidence: "apps/web/src/main.ts:2" });
    // Never a guess: a package outside the workspaces globs gets no edge.
    expect(imports.find((e) => e.to === lonely)).toBeUndefined();

    const calls = map.edges.filter((e) => e.kind === "call" && e.evidence.startsWith("apps/web/src/main.ts:"));
    const callTargets = calls.map((e) => e.to);
    expect(callTargets.some((k) => k.endsWith("#button"))).toBe(true);
    expect(callTargets.some((k) => k.endsWith("#fmt"))).toBe(true);
    expect(callTargets.some((k) => k.endsWith("#lonely"))).toBe(false);
  });
});
