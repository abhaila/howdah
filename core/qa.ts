/**
 * HOW-117 (Feature Canvas 3a, FC-8, FC-9, R13, R14): the QA contract as DATA. The planner, the
 * QA pair (`qa:replay` + `qa.run`), the Review tab's Proof lens and the prompts share it. It is
 * node-free, like core/evidence.ts and core/verify.ts: core/graph-spec.ts (bundled into the
 * browser) gates a step on QA_REPLAY_PRODUCES, and the Proof lens draws a QaResult.
 *
 *   QaCase    FC-8's case: a URL path and ordered plain-English steps, each with what to expect.
 *             The planner writes one per slice (graphs/slice-plan.ts). A flow becomes one through
 *             `flowCase`; a flow step has no separate "expect", so that half may be empty.
 *   QaResult  what the pair publishes as `qa.result`. Three verdicts, never two, as with verify
 *             and evidence:
 *               pass         the agent saw the expected result AND the screenshot the step named
 *                            exists in the run dir. A pass with no screenshot is downgraded to
 *                            not-checked by the executor (engine/executors/qa.ts), so a pass is
 *                            never silent.
 *               fail         the agent saw something else. Evidence for the reviewer, not a park.
 *               not-checked  the step could not be judged, with a reason.
 *             The OVERALL status is derived, never trusted from the agent: pass only when there
 *             is at least one step and every step passed. `pending` is the hand-off from
 *             `qa:replay` to `qa.run`: a valid case is waiting to be run.
 *
 * FC-9: an empty `qa_case` is not an error. `qa:replay` publishes `not-checked` with
 * NO_CASE_REASON and the graph routes straight on to the review.
 */

/** FC-8's case: the base URL path and ordered plain-English steps, each with what to expect */
export interface QaCase {
  path: string;
  steps: Array<{ do: string; expect: string }>;
}

export type QaVerdict = "pass" | "fail" | "not-checked";
export type QaStatus = QaVerdict | "pending";

export interface QaStep {
  /** 1-based, in case order */
  step: number;
  do: string;
  expect: string;
  verdict: QaVerdict;
  /** why — always set; for a pass, what was seen */
  reason: string;
  /** the PNG, RELATIVE to the run dir (`evidence/qa/<node>@<visit>/NN-step-N.png`) — what the viewer serves */
  screenshot?: string;
}

export interface QaResult {
  status: QaStatus;
  /** why the overall status is what it is — always set for not-checked */
  reason?: string;
  steps: QaStep[];
  /** the case this result judged (qaCaseHash) */
  case_hash?: string;
  /** the preview's base URL the agent drove, when one ran */
  url?: string;
}

/** the built-in that reads the case and hands it on */
export const QA_REPLAY_BUILTIN = "qa:replay";
export const QA_RESULT_KEY = "qa.result";
export const QA_CASE_KEY = "qa_case";
export const QA_REPLAY_PRODUCES = [QA_RESULT_KEY] as const;
export const QA_REPLAY_READS = [QA_CASE_KEY] as const;

/** FC-9: the reason an empty case publishes */
export const NO_CASE_REASON = "no QA case for this slice";
/** R2 of the S2 spike: the browser tool is proven on claude only */
export const QA_CLAUDE_ONLY_REASON = "QA runs on claude only until R2 is re-checked on a machine with codex";
/** what qa.ts allows a preview to take to come up, unless the workspace says otherwise (S2 measured) */
export const QA_READY_TIMEOUT_MS = 60_000;

/** the MCP server's name in mcp.json — its tools are `mcp__qa__<tool>` to claude */
export const QA_MCP_SERVER = "qa";

/**
 * HOW-118 (FC-10): the live QA frame, relative to the run dir. It is LIVENESS, not run state (like
 * heartbeat.json and viewer.json): qa-browser-mcp.ts overwrites it with the screencast's latest
 * frame while a browser step runs, qa.ts deletes it when the step ends, nothing logs it, and
 * replay and derive never read it. It sits outside `evidence/`, so the evidence route never
 * serves it and the report never embeds it.
 */
export const QA_LIVE_DIR = "qa-live";
export const QA_LIVE_FRAME = `${QA_LIVE_DIR}/frame.jpg`;

const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
const text = (v: unknown) => (typeof v === "string" ? v.trim() : "");

/**
 * The case a `qa_case` input holds: "" (or only whitespace) is no case, anything else must be
 * JSON in FC-8's shape with at least one step whose `do` is not blank. `expect` may be empty
 * (a flow step says what to do and what to see in one sentence). Never throws.
 */
export function parseQaCaseInput(raw: unknown): { ok: true; qaCase: QaCase | null } | { ok: false; reason: string } {
  if (raw === undefined || raw === null) return { ok: true, qaCase: null };
  let v: unknown = raw;
  if (typeof raw === "string") {
    if (!raw.trim()) return { ok: true, qaCase: null };
    try { v = JSON.parse(raw); } catch (err) {
      return { ok: false, reason: `the QA case is not JSON (${err instanceof Error ? err.message : String(err)})` };
    }
  }
  const shape = 'it must be { "path": <URL path>, "steps": [{ "do": <action>, "expect": <what you see> }, …] } with at least one step';
  if (!isObj(v) || !Array.isArray(v.steps)) return { ok: false, reason: `the QA case cannot be read: ${shape}` };
  const steps: QaCase["steps"] = [];
  for (const [i, st] of v.steps.entries()) {
    if (!isObj(st) || !text(st.do)) return { ok: false, reason: `step ${i + 1} of the QA case has nothing to do: ${shape}` };
    steps.push({ do: text(st.do), expect: text(st.expect) });
  }
  if (!steps.length) return { ok: false, reason: `the QA case has no steps: ${shape}` };
  const path = text(v.path) || "/";
  return { ok: true, qaCase: { path: path.startsWith("/") ? path : `/${path}`, steps } };
}

/**
 * The identity of a case — what a result says it judged. cyrb53 over a fixed-order JSON, like
 * core/graph-spec.ts draftHashOf: synchronous and node-free, because the Proof lens reads it in
 * the browser (core/template.ts hashes with node:crypto). Identity, not a security boundary.
 */
export function qaCaseHash(c: QaCase): string {
  const s = JSON.stringify([c.path, c.steps.map((st) => [st.do, st.expect])]);
  let h1 = 0xdeadbeef;
  let h2 = 0x41c6ce57;
  for (let i = 0; i < s.length; i++) {
    const ch = s.charCodeAt(i);
    h1 = Math.imul(h1 ^ ch, 2654435761);
    h2 = Math.imul(h2 ^ ch, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return `c53:${(4294967296 * (2097151 & h2) + (h1 >>> 0)).toString(16).padStart(14, "0")}`;
}

/** the overall status of a set of judged steps: pass only if there is one and all passed */
export function qaStatusOf(steps: readonly QaStep[]): QaVerdict {
  if (steps.some((s) => s.verdict === "fail")) return "fail";
  if (steps.length > 0 && steps.every((s) => s.verdict === "pass")) return "pass";
  return "not-checked";
}

const VERDICTS: readonly string[] = ["pass", "fail", "not-checked"];
const STATUSES: readonly string[] = [...VERDICTS, "pending"];

/**
 * The QA result a context value holds, or null — context is untrusted to the viewer and to the
 * executor that normalises an agent's answer. Malformed steps are dropped, never thrown on; the
 * overall status of a result WITH steps is re-derived from them.
 */
export function asQaResult(raw: unknown): QaResult | null {
  let v = raw;
  if (typeof v === "string") { try { v = JSON.parse(v); } catch { return null; } }
  if (!isObj(v)) return null;
  const steps: QaStep[] = [];
  for (const [i, s] of (Array.isArray(v.steps) ? v.steps : []).entries()) {
    if (!isObj(s)) continue;
    const verdict = typeof s.verdict === "string" && VERDICTS.includes(s.verdict) ? (s.verdict as QaVerdict) : null;
    if (!verdict) continue;
    const step = typeof s.step === "number" && Number.isInteger(s.step) && s.step > 0 ? s.step : i + 1;
    steps.push({
      step, do: text(s.do), expect: text(s.expect), verdict, reason: text(s.reason),
      ...(typeof s.screenshot === "string" && s.screenshot.trim() ? { screenshot: s.screenshot.trim() } : {}),
    });
  }
  const declared = typeof v.status === "string" && STATUSES.includes(v.status) ? (v.status as QaStatus) : null;
  if (!declared && !steps.length) return null;
  const status: QaStatus = steps.length ? qaStatusOf(steps) : declared === "pass" || declared === "fail" ? "not-checked" : declared!;
  return {
    status, steps,
    ...(text(v.reason) ? { reason: text(v.reason) } : status === "not-checked" && !steps.length ? { reason: "no step was judged" } : {}),
    ...(typeof v.case_hash === "string" ? { case_hash: v.case_hash } : {}),
    ...(typeof v.url === "string" ? { url: v.url } : {}),
  };
}

/** a not-checked result with nothing judged */
export function qaNotChecked(reason: string, extra: Partial<QaResult> = {}): QaResult {
  return { ...extra, status: "not-checked", reason, steps: [] };
}

/** the case a feature flow becomes — each step is what to do and see, in one sentence */
export function flowCase(flow: { steps: readonly string[]; path?: string }): QaCase {
  const p = (flow.path ?? "").trim() || "/";
  return { path: p.startsWith("/") ? p : `/${p}`, steps: flow.steps.map((s) => s.trim()).filter(Boolean).map((s) => ({ do: s, expect: "" })) };
}
