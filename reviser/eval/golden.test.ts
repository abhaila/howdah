/**
 * HOW-100: the guard over the committed golden set (reviser/eval/cases/golden, mined by
 * reviser/eval/mine.ts). It holds what the set promises — every case loads, the split is by RUN
 * and agrees with every case, both sides exist, there are enough cases — and that the PUBLIC repo
 * carries nothing personal: the generic patterns, plus this machine's own names when it has any.
 */
import { describe, expect, test } from "bun:test";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { loadCases } from "./ab";
import { readSplit } from "./split";
import { findPersonal, localNames } from "./scrub";

const GOLDEN = join(import.meta.dir, "cases", "golden");
/** the documented floor (ticket HOW-100: "30 or more cases") */
const MIN_CASES = 30;

function walk(dir: string): string[] {
  return readdirSync(dir).flatMap((f) => {
    const p = join(dir, f);
    return statSync(p).isDirectory() ? walk(p) : [p];
  });
}

describe.skipIf(!existsSync(join(GOLDEN, "split.json")))("HOW-100 golden set", () => {
  const families = ["implement", "local-review"];
  const cases = families.flatMap((f) => loadCases(join(GOLDEN, f)).map((c) => ({ ...c, family: f })));
  const split = readSplit(join(GOLDEN, "split.json"))!;

  test(`every case loads through loadCases, and there are at least ${MIN_CASES}`, () => {
    expect(cases.length).toBeGreaterThanOrEqual(MIN_CASES);
    for (const c of cases) {
      expect(c.split === "heldout" || c.split === "train").toBe(true);
      expect(c.source?.run).toBeTruthy();
      expect(c.oracle_source).toBeTruthy();
      expect(existsSync(join(GOLDEN, c.family, "_shared", "graph.ts.tmpl"))).toBe(true);
    }
  });

  test("split.json agrees with every case, no run is on both sides, and both sides have cases", () => {
    const held = new Set(split.heldout);
    const train = new Set(split.train);
    for (const r of held) expect(train.has(r)).toBe(false);
    for (const c of cases) expect(c.split).toBe(held.has(c.source!.run) ? "heldout" : "train");
    for (const c of cases) expect(held.has(c.source!.run) || train.has(c.source!.run)).toBe(true);
    expect(cases.some((c) => c.split === "heldout")).toBe(true);
    expect(cases.some((c) => c.split === "train")).toBe(true);
  });

  test("the review family has rejects and clean controls, and every review case is honestly verdict-only", () => {
    const reviews = cases.filter((c) => c.oracle.kind === "review");
    expect(reviews.some((c) => c.oracle.kind === "review" && c.oracle.expect === "reject")).toBe(true);
    expect(reviews.some((c) => c.oracle.kind === "review" && c.oracle.expect === "pass")).toBe(true);
    for (const c of reviews) expect(c.oracle.kind === "review" && c.oracle.verdict_only).toBe(true);
    for (const c of reviews) expect(existsSync(join(c.dir, c.repo!.branch!.patch!))).toBe(true);
  });

  test("every builder oracle is a merged commit's tests, never copied from feedback", () => {
    for (const c of cases.filter((x) => x.family === "implement")) {
      expect(c.oracle.kind).toBe("command");
      if (c.oracle.kind !== "command") continue;
      expect(c.oracle.fromCommit?.paths.length).toBeGreaterThan(0);
      expect(c.oracle.files).toBeUndefined();
      expect(c.repo?.sha).toMatch(/^[0-9a-f]{40}$/);
    }
  });

  test("nothing personal is committed: home paths, emails, tokens, the Linear workspace, this machine's names", () => {
    // on CI the machine's names are an automation account's; the generic patterns still run
    const ctx = { names: process.env.CI ? [] : localNames(join(import.meta.dir, "..", "..")) };
    const problems: string[] = [];
    for (const file of walk(GOLDEN)) {
      const found = findPersonal(readFileSync(file, "utf8"), ctx);
      if (found.length) problems.push(`${relative(GOLDEN, file)}: ${found.length}`);
    }
    expect(problems).toEqual([]);
  });
});
