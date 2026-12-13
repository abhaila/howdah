/**
 * HOW-85: the reproduction pair — SWE-bench's fail-to-pass signal, as data the graph, the
 * verify executor, the outputs check and the acceptance contract share.
 *
 * Why it exists: a green suite does not show that the REPORTED bug is fixed, only that no
 * known test fails. HOW-83 made the suite's green trustworthy (the same suite, not a weakened
 * one); this makes it relevant. On a bug or behaviour ticket, `implementation.reproduce` writes
 * ONE test that asserts the reported behaviour, before the build starts, commits it alone and
 * publishes `repro` (ReproSpec). `verify:run` then runs that test's command at HEAD and at the
 * merge-base — with HEAD's copy of the reproduction files placed into the base checkout, which
 * is "apply the test patch to base" — and records both inside `verify.result.repro`
 * (ReproResult). Only a real failure at base and a pass at HEAD is `fail_to_pass`.
 *
 * While a run's reproduction is required, a `tests` acceptance row may flip ONLY by citing
 * `verify.result`, and only while `fail_to_pass` is true (core/acceptance.ts). A row that cannot
 * flip is disclosed at publish with the reason (HOW-72), so a bug ticket reaches publish with a
 * passing tests row only when the pair held.
 *
 * Whether a ticket IS a bug is the reproduce agent's decision, with a recorded `reason`; the
 * local reviewer reads it in `verify.result.repro` and a wrong `required: false` is a finding.
 *
 * Node-free, like core/verify.ts: the outputs check and the viewer both read it. Every reader
 * returns null/false on a malformed value instead of throwing.
 */

export const REPRO_KEY = "repro";

/** What the reproduce step publishes. */
export type ReproSpec =
  | { required: false; reason: string }
  | { required: true; reason: string; files: string[]; command: string };

export type ReproOutcome = "pass" | "fail" | "not-checked";

/** One run of the reproduction command, at HEAD or at the base. */
export interface ReproRun {
  outcome: ReproOutcome;
  exit_code?: number | null;
  timed_out?: boolean;
  output_tail?: string;
  reason?: string;
}

/** What verify:run records about the reproduction, inside `verify.result.repro`. */
export interface ReproResult {
  required: true;
  files: string[];
  command: string;
  head: ReproRun;
  base: ReproRun;
  /** base failed on a real non-zero exit AND head passed — the only thing a tests row may cite */
  fail_to_pass: boolean;
  /** why the pair could not be checked at all, when it could not */
  reason?: string;
}

/** Recorded in `verify.result.repro` too, so the reviewer can judge the decision and its reason. */
export interface ReproNotRequired {
  required: false;
  reason: string;
}

const isRecord = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);

/** A path the reproduction may name: relative, inside the worktree. */
function pathProblem(p: unknown): string | null {
  if (typeof p !== "string" || !p.trim()) return "every entry of repro.files must be a non-empty path";
  if (p.startsWith("/") || /^[A-Za-z]:[\\/]/.test(p)) return `repro.files entry "${p}" is absolute — name it relative to the repository root`;
  if (p.split(/[\\/]/).includes("..")) return `repro.files entry "${p}" leaves the repository ("..") — name a file inside it`;
  return null;
}

/** Why this `repro` write must not be accepted (the outputs check), or null when it may. */
export function reproProblem(v: unknown): string | null {
  const shape = `"repro" must be {"required": false, "reason": "..."} or {"required": true, "reason": "...", "files": ["<test file>"], "command": "<runs only that test>"}`;
  if (!isRecord(v) || typeof v.required !== "boolean") return shape;
  if (typeof v.reason !== "string" || !v.reason.trim()) return `repro.reason is required — say why this ticket ${v.required ? "is" : "is not"} a bug or behaviour ticket`;
  if (!v.required) return null;
  if (!Array.isArray(v.files) || v.files.length === 0) return `repro.files must list the reproduction test file(s) you committed — ${shape}`;
  for (const f of v.files) {
    const p = pathProblem(f);
    if (p) return p;
  }
  if (typeof v.command !== "string" || !v.command.trim()) return "repro.command must be the command that runs only the reproduction test";
  const files = v.files as string[];
  if (!files.some((f) => (v.command as string).includes(f)))
    return `repro.command must name the reproduction test file it runs (one of ${files.join(", ")}) — a command that does not run that test cannot show it failing at base and passing at HEAD`;
  return null;
}

/** The spec a context value holds, or null when it is malformed or absent (never throws). */
export function asReproSpec(v: unknown): ReproSpec | null {
  if (reproProblem(v) !== null || !isRecord(v)) return null;
  if (v.required === false) return { required: false, reason: v.reason as string };
  return { required: true, reason: v.reason as string, files: [...(v.files as string[])], command: (v.command as string).trim() };
}

/** The reproduction result a verify result carries, or null. */
function reproOf(verify: unknown): Record<string, unknown> | null {
  if (!isRecord(verify) || !isRecord(verify.repro) || verify.repro.required !== true) return null;
  return verify.repro;
}

/** Was a reproduction required in this run? (verify.result carries one only when it was) */
export function reproRequired(verify: unknown): boolean {
  return reproOf(verify) !== null;
}

/** Did the reproduction fail at base and pass at HEAD? */
export function reproFailToPass(verify: unknown): boolean {
  return reproOf(verify)?.fail_to_pass === true;
}

const runLine = (r: unknown): string => {
  if (!isRecord(r) || typeof r.outcome !== "string") return "unknown";
  const why = typeof r.reason === "string" && r.reason ? ` (${r.reason})` : "";
  return `${r.outcome}${why}`;
};

/** One plain line — read in a refusal, a review and a PR description. "" when none was required. */
export function reproSummary(verify: unknown): string {
  const r = reproOf(verify);
  if (!r) return "";
  const cmd = typeof r.command === "string" ? r.command : "?";
  const why = typeof r.reason === "string" && r.reason ? `; ${r.reason}` : "";
  return `\`${cmd}\` at base: ${runLine(r.base)}, at HEAD: ${runLine(r.head)}${why}`;
}

/** A base run counts as a reproduction only on a REAL non-zero exit — never a timeout or a signal. */
export function failedForReal(r: ReproRun): boolean {
  return r.outcome === "fail" && typeof r.exit_code === "number" && r.exit_code !== 0 && r.timed_out !== true;
}

export function failToPass(base: ReproRun, head: ReproRun): boolean {
  return failedForReal(base) && head.outcome === "pass";
}
