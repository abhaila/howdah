/**
 * The behavioural-evidence contract (HOW-12) — what `verify:run` publishes, as DATA a graph,
 * the builder and the executor share. Node-free on purpose: graphs must not import an
 * executor, and core/graph-spec.ts (which the browser bundles) reads VERIFY_PRODUCES.
 *
 * Why it exists: drift (map/drift.ts) is tree-sitter over source, so a `verified` ghost proves
 * a function with that name exists where the design said — not that it runs. Before HOW-12 the
 * only behavioural signal in implement-slice was CI on the PR, i.e. after `delivery.publish`.
 * `verify:run` runs the workspace's own test command in the run's worktree BEFORE the local
 * review, and hands the reviewer a verdict tied to the commit it ran against.
 *
 * Three outcomes, never two. `not-checked` is not a pass: it says the code was never run and
 * why (no command configured, no worktree), in the same spirit as the map's `not-checked` — a
 * gap is reported as a gap, never presented as evidence either way.
 *
 * This is Option A of HOW-12. Option B — a runtime-evidence tier joined to each ghost, so a
 * ghost reaches `verified` only with structural AND behavioural proof — is the follow-up
 * target (shaping.md, "Behavioural evidence").
 *
 * HOW-85: on a bug ticket the run also carries `repro` — the reproduction test's command, run
 * at HEAD and at the merge-base (core/repro.ts). Optional, like `base` and `integrity`, so a
 * graph that never reads `repro` publishes exactly what it did before.
 */

import type { ReproNotRequired, ReproResult } from "./repro";

export const VERIFY_BUILTIN = "verify:run";

/** The context key the built-in publishes — and the ONLY one (the builder gates on it). */
export const VERIFY_RESULT_KEY = "verify.result";
export const VERIFY_PRODUCES = [VERIFY_RESULT_KEY] as const;

/** How much of the combined stdout+stderr reaches context: the tail, where failures print. */
export const VERIFY_OUTPUT_TAIL_CHARS = 4096;

export type VerifyOutcome = "pass" | "fail" | "not-checked";

export interface VerifyResult {
  outcome: VerifyOutcome;
  /** the command that ran (absent when nothing did) */
  command?: string;
  /** null when the process ended on a signal (a timeout kill) */
  exit_code?: number | null;
  duration_ms?: number;
  timed_out?: boolean;
  /** the last VERIFY_OUTPUT_TAIL_CHARS of stdout+stderr; the whole output is in the log as chunks */
  output_tail: string;
  /** HEAD of the worktree the command ran in — the verdict is about THIS commit */
  commit?: string | null;
  /** uncommitted changes were on top of `commit` when it ran (the verdict covers those too) */
  dirty?: boolean;
  /** the command's final stdout line, when it is a JSON object ("facts from the final JSON line") */
  facts?: Record<string, unknown>;
  /** why the outcome is what it is — always set for `not-checked` */
  reason?: string;
  /** HOW-83: the outcome at the merge-base; the top-level fields stay the HEAD outcome */
  base?: VerifyBaseResult;
  /** HOW-83: did the change weaken the suite? findings block a tests criterion from flipping */
  integrity?: TestIntegrity;
  /** HOW-85: the reproduction test at HEAD and at base, or the reproduce step's decision that
   * none was needed — present only when the node read a `repro` */
  repro?: ReproResult | ReproNotRequired;
}

/** The last `max` characters of `text`, marked as cut when it was. */
export function tail(text: string, max = VERIFY_OUTPUT_TAIL_CHARS): string {
  if (text.length <= max) return text;
  const marker = `… [${text.length - max} earlier characters are in the run log]\n`;
  return marker + text.slice(text.length - max);
}

/*
 * HOW-83: a green suite is evidence only if it is the SAME suite. A "tests" criterion used to
 * flip on any `pass`, and the suite runs in a worktree the author edits — so deleting the
 * failing test, adding `.skip`, or narrowing the test config turned every tests row green and
 * the PR said the work was proven. `verify:run` therefore also runs the command at the BASE
 * (the merge-base, in a throwaway detached worktree) and runs a mechanical integrity check
 * over base..working tree (core/test-integrity.ts). Both ride INSIDE `verify.result`, so no
 * graph, edge, key or event changed; every field is optional so older logs still parse.
 */

/** The same command at the merge-base — informational: what this change broke or fixed. */
export interface VerifyBaseResult {
  outcome: VerifyOutcome;
  /** the merge-base sha it ran at; null when no base could be resolved */
  commit: string | null;
  /** the ref the merge-base was taken against (`origin/main`, a stack base, a recorded sha) */
  ref?: string;
  exit_code?: number | null;
  duration_ms?: number;
  timed_out?: boolean;
  output_tail?: string;
  reason?: string;
}

export const INTEGRITY_KINDS = ["deleted-test", "skipped-test", "fewer-assertions", "test-config"] as const;
export type IntegrityKind = (typeof INTEGRITY_KINDS)[number];

export interface IntegrityFinding {
  kind: IntegrityKind;
  file: string;
  detail: string;
}

export type TestIntegrity =
  | { checked: true; base_commit: string; findings: IntegrityFinding[] }
  | { checked: false; reason: string; findings: [] };

const isRecord = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);

/** The integrity findings a verify result carries — [] when absent or malformed (never throws). */
export function integrityFindings(v: unknown): IntegrityFinding[] {
  if (!isRecord(v) || !isRecord(v.integrity) || !Array.isArray(v.integrity.findings)) return [];
  const out: IntegrityFinding[] = [];
  for (const f of v.integrity.findings) {
    if (!isRecord(f) || typeof f.file !== "string" || typeof f.detail !== "string") continue;
    if (!(INTEGRITY_KINDS as readonly unknown[]).includes(f.kind)) continue;
    out.push({ kind: f.kind as IntegrityKind, file: f.file, detail: f.detail });
  }
  return out;
}

/** One plain line naming every finding — read in a refusal, a review and a PR description. */
export function integritySummary(findings: readonly IntegrityFinding[]): string {
  return findings.map((f) => `${f.detail} in ${f.file}`).join("; ");
}
