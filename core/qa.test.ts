/** HOW-117: the QA contract — parsing a case, reading a result, deriving the overall verdict. */
import { describe, expect, test } from "bun:test";
import { asQaResult, flowCase, parseQaCaseInput, qaCaseHash, qaNotChecked, qaStatusOf, type QaStep } from "./qa";

const CASE = { path: "/runs", steps: [{ do: "Open the runs list", expect: "a row per run" }, { do: "Click the first run", expect: "" }] };

describe("parseQaCaseInput", () => {
  test("empty, whitespace, null and undefined are no case (FC-9), never an error", () => {
    for (const v of ["", "   \n", null, undefined]) expect(parseQaCaseInput(v)).toEqual({ ok: true, qaCase: null });
  });
  test("a JSON case parses, an empty expect is allowed, a path gains its slash", () => {
    const r = parseQaCaseInput(JSON.stringify({ ...CASE, path: "runs" }));
    expect(r).toEqual({ ok: true, qaCase: { ...CASE, path: "/runs" } });
  });
  test("an object is accepted as well as its JSON text", () => {
    expect(parseQaCaseInput(CASE)).toEqual({ ok: true, qaCase: CASE });
  });
  test("garbage is refused with a reason, never thrown", () => {
    for (const v of ["{not json", "[]", '{"path":"/","steps":[]}', '{"steps":[{"do":"  "}]}', "42"]) {
      const r = parseQaCaseInput(v);
      expect(r.ok).toBe(false);
      if (!r.ok) expect(r.reason.length).toBeGreaterThan(10);
    }
  });
});

describe("the verdict", () => {
  const step = (verdict: QaStep["verdict"], n = 1): QaStep => ({ step: n, do: "d", expect: "e", verdict, reason: "r" });
  test("pass only when there is a step and every step passed", () => {
    expect(qaStatusOf([])).toBe("not-checked");
    expect(qaStatusOf([step("pass"), step("pass", 2)])).toBe("pass");
    expect(qaStatusOf([step("pass"), step("not-checked", 2)])).toBe("not-checked");
    expect(qaStatusOf([step("pass"), step("fail", 2), step("not-checked", 3)])).toBe("fail");
  });
  test("asQaResult re-derives the status from the steps — an agent's 'pass' over a failed step is a fail", () => {
    const r = asQaResult({ status: "pass", steps: [step("pass"), step("fail", 2)] });
    expect(r?.status).toBe("fail");
  });
  test("asQaResult drops malformed steps and never throws", () => {
    expect(asQaResult(null)).toBeNull();
    expect(asQaResult("nope")).toBeNull();
    expect(asQaResult({ steps: [{ verdict: "maybe" }] })).toBeNull();
    const r = asQaResult(JSON.stringify({ steps: [{ verdict: "pass", reason: "seen", screenshot: "evidence/qa/x/01-step-1.png" }, 7] }));
    expect(r).toEqual({ status: "pass", steps: [{ step: 1, do: "", expect: "", verdict: "pass", reason: "seen", screenshot: "evidence/qa/x/01-step-1.png" }] });
  });
  test("a declared pass with no steps is not a pass", () => {
    expect(asQaResult({ status: "pass", steps: [] })?.status).toBe("not-checked");
    expect(asQaResult({ status: "pending", steps: [], case_hash: "h" })).toEqual({ status: "pending", steps: [], case_hash: "h" });
    expect(asQaResult(qaNotChecked("why"))).toEqual({ status: "not-checked", reason: "why", steps: [] });
  });
});

describe("flows and hashes", () => {
  test("a flow becomes a case: one step per non-blank line, the path defaulting to /", () => {
    expect(flowCase({ steps: ["Open runs", " ", "Click a run "] })).toEqual({ path: "/", steps: [{ do: "Open runs", expect: "" }, { do: "Click a run", expect: "" }] });
    expect(flowCase({ steps: ["x"], path: "features" }).path).toBe("/features");
  });
  test("the hash names the case: stable, and moved by any change", () => {
    expect(qaCaseHash(CASE)).toBe(qaCaseHash(JSON.parse(JSON.stringify(CASE))));
    expect(qaCaseHash(CASE)).not.toBe(qaCaseHash({ ...CASE, path: "/" }));
    expect(qaCaseHash(CASE)).toMatch(/^c53:[0-9a-f]{14}$/);
  });
});
