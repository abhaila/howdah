/**
 * HOW-103 on the checked-in fixture `map/fixtures/ts-workspace`, extracted for real into a
 * scratch store: path aliases (one whose first target names nothing), workspace packages with a
 * subpath export, and a relative import give edges with evidence — and every NON-relative import
 * nothing proves is an `unresolvedImports` row naming why, never an edge and never silent (the
 * map invariant; the run's ac-4).
 *
 * Kept apart from `map/ts-imports.test.ts`, which is the committed reproduction: verify:run
 * places that file into the merge-base, where `tsWorkspaceRepo` does not exist.
 */

import { beforeAll, describe, expect, test } from "bun:test";
import { assemble } from "./assemble";
import { extract } from "./extract";
import { MapStore } from "./store";
import { tsWorkspaceRepo } from "./testkit";
import type { AssembledMap, FileFacts } from "./types";

const MAIN = "apps/web/src/main.ts";

let map: AssembledMap;
let facts: { file: string; imports: FileFacts["imports"] }[];

beforeAll(async () => {
  const repo = tsWorkspaceRepo();
  const store = new MapStore(repo.storeDir);
  const { manifest } = await extract({ repoDir: repo.dir, store, workers: 0, commit: repo.commit });
  map = assemble(manifest, store);
  facts = Object.entries(manifest.files).map(([file, key]) => ({ file, imports: store.readObject(key)?.facts.imports ?? [] }));
});

describe("HOW-103: map/fixtures/ts-workspace", () => {
  test("alias (incl. first-existing-target), workspace, subpath export and relative imports give edges", () => {
    const imports = map.edges.filter((e) => e.kind === "import").map((e) => `${e.from} → ${e.to} @ ${e.evidence} (${e.tier})`);
    expect(imports.sort()).toEqual([`apps/web → packages/shared @ ${MAIN}:3 (syntactic)`, `apps/web → packages/ui @ ${MAIN}:1 (syntactic)`]);
    const calls = map.edges.filter((e) => e.kind === "call").map((e) => `${e.from} → ${e.to}`);
    expect(calls.sort()).toEqual([
      "apps/web/src/main#render → apps/web/src/title#title",
      "apps/web/src/main#render → packages/shared/src/deep#deep",
      "apps/web/src/main#render → packages/shared/src/index#fmt",
      "apps/web/src/main#render → packages/ui/src/badge#badge",
      "apps/web/src/main#render → packages/ui/src/button#button",
    ]);
  });

  test("every unproven non-relative import is an unresolved row with evidence and a reason — and never an edge", () => {
    const rows = map.unresolvedImports ?? [];
    expect(rows.map((r) => `${r.evidence} ${r.specifier} ${r.reason} (${r.tier})`)).toEqual([
      `${MAIN}:6 @ws/lonely not-workspace-member (unresolved)`,
      `${MAIN}:7 react external (unresolved)`,
      `${MAIN}:8 @ui/nothing-here alias-no-target (unresolved)`,
    ]);
    const byspec = new Map(rows.map((r) => [r.specifier, r]));
    expect(byspec.get("@ws/lonely")?.detail).toContain("tools/lonely");
    expect(byspec.get("@ws/lonely")).toMatchObject({ file: MAIN, line: 6 });
    expect(byspec.get("react")?.detail).toContain('declares "react"');
    expect(byspec.get("@ui/nothing-here")?.detail).toContain('alias "@ui/*" matched');
    expect(map.edges.some((e) => e.to.startsWith("tools/lonely"))).toBe(false);
    expect(map.edges.some((e) => e.to.endsWith("#lonely") || e.to.endsWith("#ghost") || e.to.endsWith("#useState"))).toBe(false);
  });

  test("completeness: each non-relative import gave an edge or exactly one unresolved row, never both, never neither", () => {
    const rows = map.unresolvedImports ?? [];
    const importEvidence = new Set(map.edges.filter((e) => e.kind === "import").map((e) => e.evidence));
    const callTargets = map.edges.filter((e) => e.kind === "call").map((e) => e.to);
    let checked = 0;
    for (const { file, imports } of facts) {
      for (const imp of imports) {
        if (imp.source === undefined || imp.source.startsWith(".")) continue;
        checked++;
        const mine = rows.filter((r) => r.file === file && r.line === imp.line && r.specifier === imp.source);
        const edged = importEvidence.has(`${file}:${imp.line}`) || (imp.names ?? []).some((b) => callTargets.some((t) => t.endsWith(`#${b.imported}`)));
        expect({ spec: imp.source, rows: mine.length, edged }).toEqual({ spec: imp.source, rows: edged ? 0 : 1, edged });
      }
    }
    expect(checked).toBe(7);
  });
});
