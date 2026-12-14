import { describe, expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { KAPPA_MIN_N, kappaReport, labelTemplate, readLabels, type LabelLine } from "./kappa";

const line = (judge: boolean, human: boolean | null, i = 0): LabelLine => ({ case: `c${i}`, arm: "A", repeat: 1, judge, human, labeller: "op", at: "2026-12-14" });

describe("HOW-100 judge–human κ (HOW-129 tooling)", () => {
  test("a template has one unlabelled line per JUDGED rubric result only", () => {
    const t = labelTemplate({
      results: [
        { case: "a", arm: "A", repeat: 1, oracle: { kind: "rubric", passed: true } },
        { case: "a", arm: "B", repeat: 1, oracle: { kind: "rubric", passed: null } },
        { case: "b", arm: "A", repeat: 1, oracle: { kind: "command", passed: true } },
        { case: "c", arm: "A", repeat: 1, oracle: null },
      ],
    });
    expect(t).toEqual([{ case: "a", arm: "A", repeat: 1, judge: true, human: null, labeller: "", at: "" }]);
  });

  test("fewer than 30 labels is never trusted, however well they agree", () => {
    const labels = Array.from({ length: KAPPA_MIN_N - 1 }, (_, i) => line(i % 2 === 0, i % 2 === 0, i));
    const r = kappaReport(labels);
    expect(r.kappa).toBe(1);
    expect(r.trusted).toBe(false);
    expect(r.summary).toContain("at least 30 needed");
  });

  test("enough labels with substantial agreement is trusted; unlabelled lines are not counted", () => {
    const labels = [...Array.from({ length: 40 }, (_, i) => line(i % 2 === 0, i === 3 ? true : i % 2 === 0, i)), line(true, null, 99)];
    const r = kappaReport(labels);
    expect(r.n).toBe(40);
    expect(r.unlabelled).toBe(1);
    expect(r.kappa!).toBeGreaterThan(0.9);
    expect(r.trusted).toBe(true);
  });

  test("agreement that is only chance is not trusted", () => {
    const labels = Array.from({ length: 40 }, (_, i) => line(i % 2 === 0, Math.floor(i / 2) % 2 === 0, i));
    expect(kappaReport(labels).trusted).toBe(false);
  });

  test("a malformed labels file is refused naming the line", () => {
    const dir = mkdtempSync(join(tmpdir(), "howdah-kappa-"));
    writeFileSync(join(dir, "l.jsonl"), JSON.stringify(line(true, false)) + "\n" + JSON.stringify({ case: "x", arm: "A", judge: "yes", human: null }) + "\n");
    expect(() => readLabels(join(dir, "l.jsonl"))).toThrow(/l\.jsonl:2/);
  });
});
