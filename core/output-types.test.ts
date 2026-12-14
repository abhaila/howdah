/** HOW-102: an agent's outputs are checked against their field's kind and choices. */
import { describe, expect, test } from "bun:test";
import { outputTypeProblem, outputTypesFor, valueTypeProblem } from "./output-types";
import type { FieldSpec } from "./graph-spec";

const FIELDS: FieldSpec[] = [
  { key: "verdict", kind: "choice", scope: "cleared", choices: ["pass", "reject"] },
  { key: "label", kind: "choice", scope: "sticky", choices: [] },
  { key: "ok", kind: "boolean", scope: "per-visit" },
  { key: "n", kind: "number", scope: "sticky" },
  { key: "summary", kind: "text", scope: "sticky" },
  { key: "blob", kind: "json", scope: "sticky" },
];

describe("outputTypesFor (HOW-102): a node's writes compiled from the field registry", () => {
  test("keeps the typed keys it is asked for, drops json and unregistered keys, and empty choices", () => {
    expect(outputTypesFor(FIELDS, ["verdict", "label", "ok", "n", "summary", "blob", "unknown"])).toEqual({
      verdict: { kind: "choice", choices: ["pass", "reject"] },
      label: { kind: "choice" },
      ok: { kind: "boolean" },
      n: { kind: "number" },
      summary: { kind: "text" },
    });
    expect(outputTypesFor(FIELDS, ["verdict"])).toEqual({ verdict: { kind: "choice", choices: ["pass", "reject"] } });
  });

  test("a graph with no field registry (hand-written defineGraph) has no types", () => {
    expect(outputTypesFor(undefined, ["verdict"])).toEqual({});
  });
});

describe("valueTypeProblem / outputTypeProblem (HOW-102)", () => {
  const T = outputTypesFor(FIELDS, FIELDS.map((f) => f.key));

  test("a choice must be spelled exactly as one of its choices — case is not normalised", () => {
    expect(valueTypeProblem("verdict", "pass", T.verdict!)).toBeNull();
    expect(valueTypeProblem("verdict", "PASS", T.verdict!)).toBe('verdict must be exactly one of "pass", "reject" — got "PASS"');
    expect(valueTypeProblem("verdict", null, T.verdict!)).toContain("got null");
    expect(valueTypeProblem("verdict", ["pass"], T.verdict!)).toContain('got ["pass"]');
  });

  test("a choice with no choices is any string", () => {
    expect(valueTypeProblem("label", "anything", T.label!)).toBeNull();
    expect(valueTypeProblem("label", 3, T.label!)).toBe("label must be a JSON string — got 3");
  });

  test("boolean and number take JSON values, not their spelling as a string", () => {
    expect(valueTypeProblem("ok", false, T.ok!)).toBeNull();
    expect(valueTypeProblem("ok", "true", T.ok!)).toContain("a JSON boolean");
    expect(valueTypeProblem("n", 3.5, T.n!)).toBeNull();
    expect(valueTypeProblem("n", "3", T.n!)).toContain("a JSON number");
    expect(valueTypeProblem("n", Number.NaN, T.n!)).not.toBeNull();
  });

  test("text is anything but null — a stacked publication_summary is an object by contract", () => {
    expect(valueTypeProblem("summary", "done", T.summary!)).toBeNull();
    expect(valueTypeProblem("summary", { pr_urls: [] }, T.summary!)).toBeNull();
    expect(valueTypeProblem("summary", "", T.summary!)).toBeNull();
    expect(valueTypeProblem("summary", null, T.summary!)).toBe("summary must not be null — got null");
  });

  test("outputTypeProblem names every bad key, ignores json and untyped keys, and is null with no types", () => {
    expect(outputTypeProblem({ verdict: "PASS", ok: "yes", blob: null, other: null }, T)).toBe(
      'verdict must be exactly one of "pass", "reject" — got "PASS"; ok must be true or false (a JSON boolean, not a string) — got "yes"',
    );
    expect(outputTypeProblem({ verdict: "reject", ok: true }, T)).toBeNull();
    expect(outputTypeProblem({ verdict: "PASS" }, undefined)).toBeNull();
    expect(outputTypeProblem({ verdict: "PASS" }, {})).toBeNull();
  });

  test("a long value is clipped in the refusal", () => {
    const p = valueTypeProblem("verdict", "x".repeat(200), T.verdict!)!;
    expect(p.length).toBeLessThan(200);
    expect(p).toEndWith("...");
  });
});

