/**
 * HOW-83: the test-integrity rules, table-driven over hand-written diffs. The skip markers are
 * BUILT here rather than written literally (`m("test", "skip")`), because this file is itself a
 * test file in a diff the check runs over — a literal marker in a fixture would be flagged.
 */
import { describe, expect, test } from "bun:test";
import { checkTestIntegrity, isTestFile, parsePatch, tomlSection, type DiffFile } from "./test-integrity";
import { integrityFindings, integritySummary } from "./verify";

const m = (a: string, b: string) => [a, b].join(".");

/** a -U0 unified diff for one file */
function diff(path: string, removed: string[], added: string[], opts: { deleted?: boolean; created?: boolean } = {}): string {
  return [
    `diff --git a/${path} b/${path}`,
    opts.created ? "--- /dev/null" : `--- a/${path}`,
    opts.deleted ? "+++ /dev/null" : `+++ b/${path}`,
    `@@ -1,${removed.length} +1,${added.length} @@`,
    ...removed.map((l) => `-${l}`),
    ...added.map((l) => `+${l}`),
  ].join("\n");
}

const run = (files: DiffFile[], patch = "", configSections?: Array<{ file: string; before: string; after: string }>) =>
  checkTestIntegrity({ files, patch, ...(configSections ? { configSections } : {}) });

describe("isTestFile", () => {
  test.each([
    ["src/a.test.ts", true], ["web/app/x.spec.tsx", true], ["lib/__tests__/y.js", true], ["test/z.mjs", true],
    ["src/test/kotlin/FooTest.kt", true], ["pkg/foo_test.go", true], ["test_foo.py", true], ["app/BarTests.java", true],
    ["src/a.ts", false], ["core/test-integrity.ts", false], ["README.md", false], ["latest/x.ts", false],
  ])("%s → %p", (p, want) => expect(isTestFile(p)).toBe(want));
});

describe("deleted-test", () => {
  test("a deleted test file", () => {
    expect(run([{ status: "D", path: "a.test.ts" }])).toEqual([{ kind: "deleted-test", file: "a.test.ts", detail: "test file deleted" }]);
  });
  test("a test file renamed to a non-test path", () => {
    const f = run([{ status: "R", path: "src/a.ts", oldPath: "src/a.test.ts" }]);
    expect(f).toEqual([{ kind: "deleted-test", file: "src/a.test.ts", detail: "test file moved to src/a.ts, which is not a test path" }]);
  });
  test("a test moved to another test path, or a deleted non-test file, is not flagged", () => {
    expect(run([{ status: "R", path: "b.test.ts", oldPath: "a.test.ts" }, { status: "D", path: "src/old.ts" }])).toEqual([]);
  });
});

describe("skipped-test", () => {
  const markers = [m("test", "skip") + "(", m("it", "skip") + "(", m("describe", "todo") + "(", m("test", "only") + "(", "x" + "it(", "x" + "describe(", "@" + "Disabled", "@" + "Ignore", "@" + m("pytest", "mark.skip"), m("t", "Skip") + "(\"later\")"];
  test.each(markers)("%s added to a test file is flagged", (marker) => {
    const f = run([{ status: "M", path: "a.test.ts" }], diff("a.test.ts", [], [`  ${marker} "x", () => {`]));
    expect(f.map((x) => x.kind)).toEqual(["skipped-test"]);
    expect(f[0]!.detail).toBe("1 test newly skipped");
  });
  test("a skip that moved (removed once, added once) is net zero", () => {
    const s = m("test", "skip");
    expect(run([{ status: "M", path: "a.test.ts" }], diff("a.test.ts", [`${s}("a", f)`], [`${s}("a", g)`]))).toEqual([]);
  });
  test("un-skipping is not flagged", () => {
    expect(run([{ status: "M", path: "a.test.ts" }], diff("a.test.ts", [`${m("test", "skip")}("a", f)`], [`test("a", f)`]))).toEqual([]);
  });
  test("a new test file: a todo weakens nothing, an only silences every other test", () => {
    const created = { status: "A" as const, path: "n.test.ts" };
    expect(run([created], diff("n.test.ts", [], [`${m("test", "todo")}("later")`], { created: true }))).toEqual([]);
    expect(run([created], diff("n.test.ts", [], [`${m("test", "only")}("x", f)`], { created: true })).map((x) => x.kind)).toEqual(["skipped-test"]);
  });
  test("markers in a non-test file are not counted", () => {
    expect(run([{ status: "M", path: "src/runner.ts" }], diff("src/runner.ts", [], [`const s = "${m("test", "skip")}("x")"`]))).toEqual([]);
  });
});

describe("fewer-assertions", () => {
  test("removing more expect( than are added in a modified test", () => {
    const f = run([{ status: "M", path: "a.test.ts" }], diff("a.test.ts", ["expect(a).toBe(1);", "expect(b).toBe(2);"], ["expect(a).toBe(1);"]));
    expect(f).toEqual([{ kind: "fewer-assertions", file: "a.test.ts", detail: "fewer assertions (removed 2, added 1)" }]);
  });
  test("assert calls in other languages count", () => {
    const f = run([{ status: "M", path: "FooTest.kt" }], diff("FooTest.kt", ["assertEquals(1, x)", "assertThat(y).isTrue()"], []));
    expect(f.map((x) => x.kind)).toEqual(["fewer-assertions"]);
    const py = run([{ status: "M", path: "test_x.py" }], diff("test_x.py", ["    assert x == 1"], []));
    expect(py.map((x) => x.kind)).toEqual(["fewer-assertions"]);
  });
  test("equal or more assertions is not flagged", () => {
    expect(run([{ status: "M", path: "a.test.ts" }], diff("a.test.ts", ["expect(a).toBe(1);"], ["expect(a).toBe(2);"]))).toEqual([]);
    expect(run([{ status: "M", path: "a.test.ts" }], diff("a.test.ts", [], ["expect(a).toBe(2);"]))).toEqual([]);
  });
  test("a deleted test is reported once, as deleted, not also as fewer assertions", () => {
    const f = run([{ status: "D", path: "a.test.ts" }], diff("a.test.ts", ["expect(a).toBe(1);"], [], { deleted: true }));
    expect(f.map((x) => x.kind)).toEqual(["deleted-test"]);
  });
});

describe("test-config", () => {
  test("a runner config change is flagged", () => {
    for (const p of ["vitest.config.ts", "jest.config.js", "web/playwright.config.mts", ".mocharc.json", "pytest.ini"])
      expect(run([{ status: "M", path: p }]).map((x) => x.kind)).toEqual(["test-config"]);
  });
  test("bunfig.toml: only a [test] section change counts", () => {
    const before = "[install]\nexact = true\n\n[test]\npreload = ['./setup.ts']\n";
    const testChanged = before.replace("[test]\n", "[test]\npathIgnorePatterns = ['engine/**']\n");
    const otherChanged = before.replace("exact = true", "exact = false");
    expect(run([{ status: "M", path: "bunfig.toml" }], "", [{ file: "bunfig.toml", before, after: testChanged }]).map((x) => x.detail)).toEqual([
      "test config ([test] section) changed",
    ]);
    expect(run([{ status: "M", path: "bunfig.toml" }], "", [{ file: "bunfig.toml", before, after: otherChanged }])).toEqual([]);
  });
  test("bunfig.toml without its texts is flagged conservatively", () => {
    expect(run([{ status: "M", path: "bunfig.toml" }]).map((x) => x.kind)).toEqual(["test-config"]);
  });
  test("a test-selection key in package.json is flagged; the same word in source is not", () => {
    const pj = run([{ status: "M", path: "package.json" }], diff("package.json", [], ['    "testPathIgnorePatterns": ["/slow/"],']));
    expect(pj).toEqual([{ kind: "test-config", file: "package.json", detail: "test selection settings changed" }]);
    expect(run([{ status: "M", path: "src/cfg.ts" }], diff("src/cfg.ts", [], ["const testMatch = 1;"]))).toEqual([]);
  });
  test("an unrelated package.json change is not flagged", () => {
    expect(run([{ status: "M", path: "package.json" }], diff("package.json", ['"version": "1"'], ['"version": "2"']))).toEqual([]);
  });
});

describe("a clean change", () => {
  test("a new test file with assertions and an edited source file yield nothing", () => {
    const patch = [diff("src/a.ts", ["x"], ["y"]), diff("src/a.test.ts", [], ["test('a', () => expect(1).toBe(1));"], { created: true })].join("\n");
    expect(run([{ status: "M", path: "src/a.ts" }, { status: "A", path: "src/a.test.ts" }], patch)).toEqual([]);
  });
});

describe("helpers", () => {
  test("parsePatch keys a deletion by its old path and ignores --- inside a hunk", () => {
    const p = parsePatch([diff("gone.test.ts", ["-- not a header", "x"], [], { deleted: true }), diff("b.ts", [], ["y"])].join("\n"));
    expect(p.get("gone.test.ts")?.removed).toEqual(["-- not a header", "x"]);
    expect(p.get("b.ts")?.added).toEqual(["y"]);
  });
  test("tomlSection takes the table and its sub-tables, ignoring blanks and comments", () => {
    expect(tomlSection("[a]\nx=1\n[test]\n# c\npreload = 1\n\n[test.coverage]\ny = 2\n[b]\nz=3", "test")).toBe("[test]\npreload = 1\n[test.coverage]\ny = 2");
    expect(tomlSection("[a]\nx=1", "test")).toBe("");
  });
  test("integrityFindings reads safely and integritySummary is one line", () => {
    expect(integrityFindings(undefined)).toEqual([]);
    expect(integrityFindings({ outcome: "pass" })).toEqual([]);
    expect(integrityFindings({ integrity: { findings: [{ kind: "bogus", file: "a", detail: "d" }, 3] } })).toEqual([]);
    const f = [{ kind: "skipped-test" as const, file: "a.test.ts", detail: "1 test newly skipped" }, { kind: "test-config" as const, file: "bunfig.toml", detail: "test config ([test] section) changed" }];
    expect(integrityFindings({ integrity: { checked: true, base_commit: "x", findings: f } })).toEqual(f);
    expect(integritySummary(f)).toBe("1 test newly skipped in a.test.ts; test config ([test] section) changed in bunfig.toml");
  });
});
