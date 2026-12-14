/**
 * HOW-100 (Fix step 2): feedback is tied to the version it judged, and RETIRED once a proposal
 * built from it is accepted.
 *
 * A feedback entry's identity is `<run>:<node>@<visit>:<rendered_hash>` (`feedbackKey`). The
 * reviser writes every key it reflected on into the proposal it drafts, as JSON on one
 * front-matter line (`feedback_from`). An entry is ADDRESSED when an ACCEPTED proposal lists it —
 * derived each time from the proposal files, never stored: no feedback file is ever rewritten,
 * and a pending or rejected proposal addresses nothing. A proposal drafted before HOW-100 has no
 * `feedback_from` and so addresses nothing, which is the honest reading.
 *
 * Deliberately a leaf (node:fs + the template module's front-matter helpers): reviser/revise.ts
 * imports it, and must not pull in the graph registry that prompts/proposals.ts does.
 */
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { frontMatterField, splitFrontMatter } from "../core/template";

export interface FeedbackKeyed {
  run: unknown;
  node: unknown;
  visit: unknown;
  rendered_hash: unknown;
}

export function feedbackKey(f: FeedbackKeyed): string {
  return `${String(f.run)}:${String(f.node)}@${String(f.visit)}:${String(f.rendered_hash)}`;
}

export interface AddressedBy {
  /** the proposal file (basename) that was accepted */
  file: string;
  /** the prompt it revised */
  id: string;
  proposed_version: number | null;
  accepted_at: string | null;
}

/** `feedback_from` of one proposal's front matter; [] when absent or unreadable */
export function feedbackFromOf(frontmatter: string | null): string[] {
  const raw = frontMatterField(frontmatter, "feedback_from");
  if (!raw) return [];
  try {
    const v = JSON.parse(raw) as unknown;
    return Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [];
  } catch {
    return [];
  }
}

/**
 * Every feedback key an ACCEPTED proposal in `proposalsDir` was built from → that proposal.
 * Across every prompt id: a key names one run's turn, and a partial's revision is built from its
 * includer's feedback, so the id of the proposal need not be the id of the feedback file.
 * When two accepted proposals list one key, the EARLIEST acceptance is the one that addressed it.
 */
export function addressedFeedback(proposalsDir: string): Map<string, AddressedBy> {
  const out = new Map<string, AddressedBy>();
  if (!existsSync(proposalsDir)) return out;
  const rows: Array<{ keys: string[]; by: AddressedBy }> = [];
  for (const file of readdirSync(proposalsDir)) {
    if (!file.endsWith(".proposal.md")) continue;
    let fm: string | null;
    try {
      fm = splitFrontMatter(readFileSync(join(proposalsDir, file), "utf8")).frontmatter;
    } catch {
      continue;
    }
    if (frontMatterField(fm, "status") !== "accepted") continue;
    const keys = feedbackFromOf(fm);
    if (!keys.length) continue;
    const pv = Number(frontMatterField(fm, "proposed_version"));
    rows.push({
      keys,
      by: { file, id: frontMatterField(fm, "id") ?? "", proposed_version: Number.isInteger(pv) ? pv : null, accepted_at: frontMatterField(fm, "accepted_at") },
    });
  }
  rows.sort((a, b) => (a.by.accepted_at ?? "").localeCompare(b.by.accepted_at ?? "") || a.by.file.localeCompare(b.by.file));
  for (const { keys, by } of rows) for (const k of keys) if (!out.has(k)) out.set(k, by);
  return out;
}
