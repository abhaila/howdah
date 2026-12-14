#!/usr/bin/env bun
/**
 * Judge–human agreement for the A/B harness's rubric judge (HOW-100 Fix step 5; the labelling
 * itself is HOW-129). A rubric verdict comes from a model call (ab.ts `claudeJudge`), and nobody
 * has checked that it agrees with a person — so until this report says TRUSTED, no rubric result
 * counts toward the accept gate (ab.ts `gateOf`).
 *
 *   bun reviser/eval/kappa.ts --template <ab-report.json> --out reviser/eval/labels/<set>.jsonl
 *       writes one line per JUDGED rubric result in the report, with `human: null`, for a person
 *       to fill in
 *   bun reviser/eval/kappa.ts --labels reviser/eval/labels/<set>.jsonl
 *       prints n, raw agreement and Cohen's κ, and whether the judge is trusted
 *   bun reviser/eval/ab.ts … --rubric-labels reviser/eval/labels/<set>.jsonl
 *       lets rubric results gate an accept only when this report says trusted
 *
 * THE LABELS FORMAT — `reviser/eval/labels/<set>.jsonl`, one JSON object per line:
 *
 *   { "case": "<case name>", "arm": "A" | "B" | "B2"…, "repeat": 1,
 *     "judge": true | false,          the rubric judge's verdict, copied from the report
 *     "human": true | false | null,   the labeller's own verdict on the same output; null = not yet
 *     "labeller": "<who>",            a handle, not an email — the repo is public
 *     "at": "<ISO date>",
 *     "note": "<optional: why>" }
 *
 * Only lines with a boolean `human` are counted. TRUSTED needs both n ≥ KAPPA_MIN_N labelled
 * outputs and κ ≥ KAPPA_MIN ("substantial" agreement on the Landis–Koch scale) — a high κ over a
 * handful of labels proves nothing, and raw agreement alone is inflated when one verdict
 * dominates, which is exactly what κ corrects for.
 */
import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { cohensKappa } from "./stats";

export const KAPPA_MIN_N = 30;
export const KAPPA_MIN = 0.6;

export interface LabelLine {
  case: string;
  arm: string;
  repeat: number;
  judge: boolean;
  human: boolean | null;
  labeller: string;
  at: string;
  note?: string;
}

/** read a labels file; a line that is not a well-formed label is refused naming its line number */
export function readLabels(path: string): LabelLine[] {
  const out: LabelLine[] = [];
  readFileSync(path, "utf8")
    .split("\n")
    .forEach((line, i) => {
      if (!line.trim()) return;
      let v: Partial<LabelLine>;
      try {
        v = JSON.parse(line) as Partial<LabelLine>;
      } catch {
        throw new Error(`${path}:${i + 1}: not JSON`);
      }
      if (typeof v.case !== "string" || typeof v.arm !== "string" || typeof v.judge !== "boolean" || !(v.human === null || typeof v.human === "boolean"))
        throw new Error(`${path}:${i + 1}: needs "case", "arm", a boolean "judge" and "human" true, false or null`);
      out.push({ case: v.case, arm: v.arm, repeat: Number(v.repeat ?? 1), judge: v.judge, human: v.human, labeller: String(v.labeller ?? ""), at: String(v.at ?? ""), ...(v.note ? { note: String(v.note) } : {}) });
    });
  return out;
}

export interface KappaReport {
  n: number;
  unlabelled: number;
  agreement: number | null;
  kappa: number | null;
  trusted: boolean;
  summary: string;
}

export function kappaReport(labels: readonly LabelLine[]): KappaReport {
  const labelled = labels.filter((l): l is LabelLine & { human: boolean } => typeof l.human === "boolean");
  const { n, agreement, kappa } = cohensKappa(labelled.map((l) => [l.judge, l.human] as const));
  const trusted = n >= KAPPA_MIN_N && kappa !== null && kappa >= KAPPA_MIN;
  const why = trusted
    ? "trusted"
    : n < KAPPA_MIN_N
      ? `NOT trusted — ${n} labelled output${n === 1 ? "" : "s"}, at least ${KAPPA_MIN_N} needed`
      : kappa === null
        ? "NOT trusted — κ is undefined (every label is the same verdict)"
        : `NOT trusted — κ ${kappa.toFixed(2)} is under ${KAPPA_MIN}`;
  const summary = `n = ${n}${labels.length > n ? ` (${labels.length - n} unlabelled)` : ""} · agreement ${agreement === null ? "—" : `${Math.round(agreement * 100)}%`} · κ ${kappa === null ? "—" : kappa.toFixed(2)} · ${why}`;
  return { n, unlabelled: labels.length - n, agreement, kappa, trusted, summary };
}

/** one unlabelled line per judged rubric result of an A/B report */
export function labelTemplate(report: { results: Array<{ case: string; arm: string; repeat: number; oracle: { kind: string; passed: boolean | null } | null }> }): LabelLine[] {
  return report.results
    .filter((r) => r.oracle?.kind === "rubric" && typeof r.oracle.passed === "boolean")
    .map((r) => ({ case: r.case, arm: r.arm, repeat: r.repeat, judge: r.oracle!.passed as boolean, human: null, labeller: "", at: "" }));
}

if (import.meta.main) {
  const argv = process.argv.slice(2);
  const get = (flag: string) => {
    const i = argv.indexOf(flag);
    return i >= 0 ? argv[i + 1] : undefined;
  };
  const template = get("--template");
  const labels = get("--labels");
  if (template) {
    const out = get("--out");
    if (!out) {
      console.error("--template needs --out <labels.jsonl>");
      process.exit(2);
    }
    const lines = labelTemplate(JSON.parse(readFileSync(template, "utf8")));
    mkdirSync(dirname(out), { recursive: true });
    writeFileSync(out, lines.map((l) => JSON.stringify(l)).join("\n") + (lines.length ? "\n" : ""));
    console.log(`${lines.length} rubric result${lines.length === 1 ? "" : "s"} to label → ${out}`);
  } else if (labels) {
    const r = kappaReport(readLabels(labels));
    console.log(r.summary);
    process.exit(r.trusted ? 0 : 1);
  } else {
    console.error("usage: bun reviser/eval/kappa.ts --template <ab-report.json> --out <labels.jsonl> | --labels <labels.jsonl>");
    process.exit(2);
  }
}
