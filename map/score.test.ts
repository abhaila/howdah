/**
 * HOW-103: precision/recall scoring (`map/score.ts`) — the arithmetic, and the whole pipeline on
 * map/fixtures/ts-workspace against the real compiler tier (`map/compiler.ts`, tsgo's API).
 */

import { describe, expect, test } from "bun:test";
import type { CompilerTier } from "./compiler";
import { formatScore, scoreAgainst, scoreRepo, scoreSets } from "./score";
import { tsWorkspaceRepo } from "./testkit";
import type { AssembledMap } from "./types";

describe("scoreSets", () => {
  test("tp/fp/fn, precision and recall", () => {
    const r = scoreSets("call", [{ key: "a" }, { key: "b" }, { key: "x" }], new Set(["a", "b", "c", "d"]));
    expect(r).toMatchObject({ tp: 2, fp: 1, fn: 2, ambiguous: 0, precision: 2 / 3, recall: 0.5, fpExamples: ["x"], fnExamples: ["c", "d"] });
  });

  test("an empty denominator is n/a, never 1 or 0", () => {
    const r = scoreSets("import", [], new Set());
    expect(r.precision).toBeNull();
    expect(r.recall).toBeNull();
    const onlyCompiler = scoreSets("import", [], new Set(["a"]));
    expect(onlyCompiler.precision).toBeNull();
    expect(onlyCompiler.recall).toBe(0);
    expect(formatScore({ repo: "r", available: true, covered: 0, notCovered: 0, projects: [], rows: [r], notMeasured: [] })).toContain("| import | n/a | n/a |");
  });

  test("an ambiguous syntactic edge is neither a hit nor a miss", () => {
    const r = scoreSets("call", [{ key: "a", ambiguous: true }, { key: "b" }], new Set(["a", "b"]));
    expect(r).toMatchObject({ tp: 1, fp: 0, fn: 0, ambiguous: 1, precision: 1, recall: 1 });
  });

  test("only files the compiler covered are scored, and --exclude drops more", () => {
    const map = {
      files: [
        { path: "a.ts", block: "a", language: "typescript", objectKey: "", module: "a" },
        { path: "b.ts", block: "b", language: "typescript", objectKey: "", module: "b" },
        { path: "x/c.ts", block: "c", language: "typescript", objectKey: "", module: "x/c" },
      ],
      edges: [
        { key: "a→b:import", from: "a", to: "b", kind: "import", tier: "syntactic", evidence: "a.ts:1" },
        { key: "c→b:import", from: "c", to: "b", kind: "import", tier: "syntactic", evidence: "x/c.ts:1" },
        { key: "u→b:import", from: "u", to: "b", kind: "import", tier: "syntactic", evidence: "uncovered.ts:1" },
      ],
    } as unknown as AssembledMap;
    const compiler: CompilerTier = {
      available: true,
      covered: new Set(["a.ts", "b.ts", "x/c.ts"]),
      notCovered: [{ path: "uncovered.ts", reason: "no project" }],
      modules: new Map([
        ["a.ts:1:./b", "b.ts"],
        ["x/c.ts:1:../b", "b.ts"],
      ]),
      calls: [],
      projects: ["tsconfig.json"],
    };
    const imports = [
      { file: "a.ts", line: 1, source: "./b", resolved: "b.ts" },
      { file: "x/c.ts", line: 1, source: "../b", resolved: "b.ts" },
      { file: "uncovered.ts", line: 1, source: "./b", resolved: "b.ts" },
    ];
    const all = scoreAgainst("r", map, imports, compiler);
    expect(all.rows.find((r) => r.kind === "import")).toMatchObject({ tp: 2, fp: 0, fn: 0 });
    expect(all.rows.find((r) => r.kind === "import (module)")).toMatchObject({ tp: 2, fp: 0, fn: 0 });
    const some = scoreAgainst("r", map, imports, compiler, ["x/"]);
    expect(some.covered).toBe(2);
    expect(some.rows.find((r) => r.kind === "import")).toMatchObject({ tp: 1, fp: 0, fn: 0 });
  });
});

describe("the fixture against the compiler tier", () => {
  test(
    "import, import (module) and call are all precision 1 and recall 1",
    async () => {
      const r = await scoreRepo(tsWorkspaceRepo().dir, { label: "fixture ts-workspace" });
      console.log(formatScore(r));
      if (!r.available) throw new Error(r.reason);
      expect(r.notCovered).toBe(0);
      const row = (k: string) => r.rows.find((x) => x.kind === k);
      // 2 block edges (web→ui, web→shared); 5 resolved statements (alias ×2, workspace ×2,
      // relative); 5 calls. @ws/lonely, react and @ui/nothing-here are agreed-unresolved.
      expect(row("import")).toMatchObject({ tp: 2, fp: 0, fn: 0, precision: 1, recall: 1 });
      expect(row("import (module)")).toMatchObject({ tp: 5, fp: 0, fn: 0, precision: 1, recall: 1 });
      expect(row("call")).toMatchObject({ tp: 5, fp: 0, fn: 0, precision: 1, recall: 1 });
      expect(r.notMeasured.map((x) => x.kind)).toEqual(["route-handler", "fe-be"]);
    },
    60_000,
  );
});
