/**
 * HOW-85 — the reproduction spec's shape rules (the outputs check) and the readers over a
 * verify result, none of which may throw on a malformed value.
 */
import { describe, expect, test } from "bun:test";
import { asReproSpec, failToPass, reproFailToPass, reproProblem, reproRequired, reproSummary } from "./repro";

const ok = { required: true, reason: "the ticket reports a wrong total", files: ["test/total.test.ts"], command: "bun test test/total.test.ts" };

describe("reproProblem", () => {
  test("both valid shapes are accepted", () => {
    expect(reproProblem(ok)).toBeNull();
    expect(reproProblem({ required: false, reason: "a new feature, no prior wrong behaviour" })).toBeNull();
  });
  test("each broken shape is refused, saying what to fix", () => {
    expect(reproProblem("yes")).toContain('"repro" must be');
    expect(reproProblem({ required: "true", reason: "x" })).toContain('"repro" must be');
    expect(reproProblem({ required: false })).toContain("repro.reason is required");
    expect(reproProblem({ ...ok, reason: " " })).toContain("repro.reason is required");
    expect(reproProblem({ ...ok, files: [] })).toContain("repro.files must list");
    expect(reproProblem({ ...ok, files: ["/abs/x.test.ts"], command: "bun test /abs/x.test.ts" })).toContain("is absolute");
    expect(reproProblem({ ...ok, files: ["../x.test.ts"], command: "bun test ../x.test.ts" })).toContain('("..")');
    expect(reproProblem({ ...ok, command: "" })).toContain("repro.command must be");
    expect(reproProblem({ ...ok, command: "test -f src/fix.ts" })).toContain("must name the reproduction test file");
  });
});

describe("readers", () => {
  test("asReproSpec returns null on malformed input, never throws", () => {
    for (const v of [undefined, null, 3, [], { required: true }]) expect(asReproSpec(v)).toBeNull();
    expect(asReproSpec({ ...ok, command: "  bun test test/total.test.ts " })).toEqual({ ...ok });
    expect(asReproSpec({ required: false, reason: "docs" })).toEqual({ required: false, reason: "docs" });
  });
  test("reproRequired / reproFailToPass / reproSummary over verify results", () => {
    for (const v of [undefined, "x", { outcome: "pass" }, { repro: { required: false } }, { repro: [] }]) {
      expect(reproRequired(v)).toBe(false);
      expect(reproFailToPass(v)).toBe(false);
      expect(reproSummary(v)).toBe("");
    }
    const v = { repro: { required: true, command: "c t.sh", head: { outcome: "pass" }, base: { outcome: "not-checked", reason: "no base" }, fail_to_pass: false } };
    expect(reproRequired(v)).toBe(true);
    expect(reproFailToPass(v)).toBe(false);
    expect(reproSummary(v)).toBe("`c t.sh` at base: not-checked (no base), at HEAD: pass");
    expect(reproFailToPass({ repro: { ...v.repro, fail_to_pass: true } })).toBe(true);
  });
  test("failToPass needs a real non-zero exit at base", () => {
    const pass = { outcome: "pass" as const, exit_code: 0 };
    expect(failToPass({ outcome: "fail", exit_code: 1 }, pass)).toBe(true);
    expect(failToPass({ outcome: "fail", exit_code: null, timed_out: true }, pass)).toBe(false);
    expect(failToPass({ outcome: "fail", exit_code: null }, pass)).toBe(false);
    expect(failToPass({ outcome: "fail", reason: "file missing" }, pass)).toBe(false);
    expect(failToPass({ outcome: "not-checked" }, pass)).toBe(false);
    expect(failToPass({ outcome: "fail", exit_code: 1 }, { outcome: "fail", exit_code: 1 })).toBe(false);
  });
});

describe("the outputs check routes a repro write through reproProblem", () => {
  test("a bad spec is refused (and gets the repair turn); a good one is accepted", async () => {
    const { checkWrites } = await import("../engine/executors/outputs");
    expect(checkWrites({ repro: { ...ok, command: "true" } }, {})).toContain("must name the reproduction test file");
    expect(checkWrites({ repro: ok }, {})).toBeNull();
    expect(checkWrites({ repro: { required: false, reason: "refactor" } }, {})).toBeNull();
  });
});
