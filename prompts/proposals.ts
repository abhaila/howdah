#!/usr/bin/env bun
/**
 * Proposal lifecycle over reviser output files (eng review D7 + OV-3).
 *
 *   bun prompts/proposals.ts accept reviser/proposals/<id>.vN.proposal.md [--override-eval "reason"]
 *   bun prompts/proposals.ts reject reviser/proposals/<id>.vN.proposal.md "reason"
 *
 * accept() is held by the EVAL first (HOW-99): a proposal is accepted only when a REAL A/B
 * result is stamped on it (`eval_gate`, written by `reviser/eval/ab.ts --stamp`) and B passed
 * at least as often as A. A dry run (HOWDAH_STUB — no agent ran), no stamp, or a revision that
 * did worse is refused by `evalGateProblem`, the ONE verdict the CLI, the server route and the
 * review screen all read. Accepting anyway is an explicit override that must carry a reason,
 * and the reason is recorded on the proposal and in the prompt's provenance. The override
 * waives only the eval: the store's guards still run.
 *
 * Then accept() delegates to PromptStore.accept (stale base — the prompt OR anything it
 * includes moved —, a changed include set without `fork: true`, template reads) and, on
 * success, stamps the proposal file `status: accepted`. reject() stamps
 * `status: rejected` + the reason — reviser/revise.ts reads every rejected proposal of the
 * same prompt (its diff and this reason) into the next reflection as a negative example, so
 * the reason is part of the loop, not just bookkeeping.
 *
 * Includes (system-map 1c review): a proposal records `base_includes` — the versions of the
 * prompts its prompt `{{> id }}`-included when it was drafted (JSON in the front-matter). The
 * review view shows the INDIRECT consumers accepting it affects: graph nodes whose prompt
 * includes this one.
 */
import { existsSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { PromptStore, PromptStoreError } from "./store";
import type { Graph } from "../core/graph";
import { frontMatterField, splitFrontMatter } from "../core/template";
import { consumersOf, readFeedback, repoRoot, type Consumer, type FeedbackEntry } from "./library";
import { GRAPHS } from "../graphs/index";
import { addressedFeedback, feedbackFromOf, feedbackKey, type AddressedBy } from "./feedback-addressed";

export interface Proposal {
  id: string;
  base_version: number;
  /** the included prompts' versions when drafted; undefined on proposals that predate it */
  base_includes: Record<string, number> | undefined;
  /** the revision deliberately changes its `{{> id }}` lines */
  fork: boolean;
  proposed_version: number;
  status: "pending" | "accepted" | "rejected";
  body: string;
  frontmatter: string;
  path: string;
}

const FM = /^---\n([\s\S]*?)\n---\n([\s\S]*)$/;

export function loadProposal(path: string): Proposal {
  const raw = readFileSync(path, "utf8");
  const m = raw.match(FM);
  if (!m || m[1] === undefined || m[2] === undefined) throw new PromptStoreError(`${path}: missing front-matter`);
  const fm = m[1];
  const field = (name: string): string => {
    const fmm = fm.match(new RegExp(`^${name}:\\s*(.+)$`, "m"));
    if (!fmm || fmm[1] === undefined) throw new PromptStoreError(`${path}: missing ${name}`);
    return fmm[1].trim();
  };
  const opt = (name: string): string | undefined => fm.match(new RegExp(`^${name}:\\s*(.+)$`, "m"))?.[1]?.trim();
  let baseIncludes: Record<string, number> | undefined;
  const rawIncludes = opt("base_includes");
  if (rawIncludes !== undefined) {
    try {
      baseIncludes = JSON.parse(rawIncludes) as Record<string, number>;
    } catch {
      throw new PromptStoreError(`${path}: base_includes is not JSON`);
    }
  }
  return {
    id: field("id"),
    base_version: Number(field("base_version")),
    base_includes: baseIncludes,
    fork: opt("fork") === "true",
    proposed_version: Number(field("proposed_version")),
    status: field("status") as Proposal["status"],
    body: m[2],
    frontmatter: fm,
    path,
  };
}

function stamp(p: Proposal, lines: string): void {
  const fm = p.frontmatter.replace(/^status:.*$/m, lines);
  writeFileSync(p.path, `---\n${fm}\n---\n${p.body}`);
}

/**
 * HOW-99: the machine-readable half of an A/B stamp. `eval_score` is prose for a person; the
 * accept gate reads this instead, so it never parses a sentence. Written only by
 * `ab.ts --stamp` (see `gateOf`); a checklist eval stamps no gate and cannot unlock accept.
 */
export interface EvalGate {
  dry_run: boolean;
  a: { pass: number; judged: number };
  b: { pass: number; judged: number };
  /**
   * HOW-100: judged RUBRIC results left out of a/b because the judge has not been checked
   * against human labels (HOW-129). Informational — the gate reads only a and b.
   */
  rubric_excluded?: number;
}

/** Refused by the eval gate — a distinct type so the route can say `code: "eval-gate"`. */
export class EvalGateError extends PromptStoreError {}

function parseGate(raw: string): EvalGate | null {
  try {
    const g = JSON.parse(raw) as Partial<EvalGate>;
    const arm = (x: unknown): x is { pass: number; judged: number } =>
      typeof x === "object" && x !== null && Number.isInteger((x as any).pass) && Number.isInteger((x as any).judged) && (x as any).pass >= 0 && (x as any).pass <= (x as any).judged;
    if (typeof g.dry_run !== "boolean" || !arm(g.a) || !arm(g.b)) return null;
    return g as EvalGate;
  } catch {
    return null;
  }
}

/**
 * The ONE eval verdict on accepting a proposal (HOW-99): null when a real A/B shows B no worse
 * than A, else the reason in plain words. Read by `acceptProposal` (CLI and route alike) and by
 * the review screen through `ProposalView.eval.gate_problem`, so they cannot disagree.
 */
export function evalGateProblem(frontmatter: string): string | null {
  const raw = frontMatterField(frontmatter, "eval_gate");
  if (raw === null) {
    const score = frontMatterField(frontmatter, "eval_score");
    if (score !== null && score.startsWith("DRY RUN")) return "the stamped eval is a DRY RUN (HOWDAH_STUB): no agent ran, so it says nothing about the revision";
    return "no A/B result is stamped on it; run `bun reviser/eval/ab.ts --cases <dir> --a <current> --b <this proposal> --stamp <this proposal>`";
  }
  const g = parseGate(raw);
  if (g === null) return "its stamped A/B result cannot be read";
  if (g.dry_run) return "the stamped A/B is a DRY RUN (HOWDAH_STUB): no agent ran, so it says nothing about the revision";
  if (g.a.judged === 0 || g.b.judged === 0) return `the stamped A/B judged no cases (A ${g.a.pass}/${g.a.judged}, B ${g.b.pass}/${g.b.judged})`;
  // B no worse than A: compare pass RATES, cross-multiplied so no float rounding decides it
  if (g.b.pass * g.a.judged < g.a.pass * g.b.judged) return `B passed ${g.b.pass}/${g.b.judged} against A's ${g.a.pass}/${g.a.judged}: the revision did worse`;
  return null;
}

export interface AcceptOptions {
  /** accept although the eval gate refuses — the reason is required and recorded */
  overrideEval?: string;
}

export function acceptProposal(path: string, graphs: Graph<any>[], store = new PromptStore(), opts: AcceptOptions = {}): number {
  const p = loadProposal(path);
  if (p.status !== "pending") throw new PromptStoreError(`${p.id} proposal is already ${p.status}`);
  const override = opts.overrideEval === undefined ? undefined : opts.overrideEval.replace(/\s+/g, " ").trim();
  if (override === "") throw new PromptStoreError("an eval override needs a reason");
  if (override === undefined) {
    const problem = evalGateProblem(p.frontmatter);
    if (problem !== null) throw new EvalGateError(`accept is held by the eval: ${problem}. Override it with a reason to accept anyway`);
  }
  const v = store.accept(
    {
      id: p.id,
      base_version: p.base_version,
      base_includes: p.base_includes,
      fork: p.fork,
      body: p.body,
      provenance: `proposal ${path}${override === undefined ? "" : ` (eval overridden: ${override})`}`,
    },
    graphs,
  );
  const now = new Date().toISOString();
  stamp(p, `status: accepted\naccepted_at: ${now}${override === undefined ? "" : `\neval_override: ${override}\neval_override_at: ${now}`}`);
  return v;
}

export function rejectProposal(path: string, reason: string): void {
  const p = loadProposal(path);
  if (p.status !== "pending") throw new PromptStoreError(`${p.id} proposal is already ${p.status}`);
  stamp(p, `status: rejected\nrejected_at: ${new Date().toISOString()}\nrejection_reason: ${reason.replace(/\n/g, " ")}`);
}

// ---- the review surface (T21) -----------------------------------------------------

/**
 * A proposal as the review screen needs it: the revision, the diff that shows what
 * changed, the reviser's own reasoning, the feedback it was drafted from, the eval result
 * if a case has been run — and, load-bearing, whether its base is still current.
 *
 * `stale` is D7 in a boolean: the prompt — or a prompt it includes — moved since this was
 * drafted, so accepting would silently drop whatever moved it. Accept refuses; the screen
 * offers a re-draft instead. `stale_reason` says which.
 */
export interface ProposalView extends Proposal {
  file: string;
  created: string | null;
  accepted_at: string | null;
  rejected_at: string | null;
  rejection_reason: string | null;
  diff: string | null;
  /** the reviser's stated reasoning for this revision (written alongside the proposal) */
  reflection: string | null;
  /** the prompt's version right now — null if the prompt no longer exists */
  current_version: number | null;
  stale: boolean;
  /** why it is stale (the prompt, or an included prompt, moved), when it is */
  stale_reason: string | null;
  /** graph nodes that run this prompt through an include — accepting changes them too */
  indirect_consumers: Consumer[];
  /** A3.3: per-prompt eval case, authored lazily; absent for most prompts. HOW-99:
   *  `gate_problem` is why accept is held by the eval (pending proposals only; null = it is
   *  not), and `override_reason` is what an operator gave when accepting over it */
  eval: {
    case: string | null;
    score: string | null;
    verdict: string | null;
    report: string | null;
    gate_problem: string | null;
    override_reason: string | null;
  };
  /**
   * A2.1 evidence: the prompt's feedback. HOW-100: `drafted_from` marks the entries this revision
   * was built from (its `feedback_from`; absent on a proposal drafted before HOW-100), and
   * `addressed_by` the accepted proposal that already retired an entry.
   */
  feedback: Array<FeedbackEntry & { drafted_from?: true; addressed_by?: AddressedBy }>;
  /** HOW-100: how many feedback keys this proposal lists (0 on a pre-HOW-100 proposal) */
  feedback_from?: number;
}

export function proposalsDir(root = repoRoot()): string {
  return join(root, "reviser", "proposals");
}

/** `delivery.publish` → `reviser/eval/delivery-publish.eval.ts`, when one has been authored. */
export function evalCaseFor(id: string, root = repoRoot()): string | null {
  const rel = join("reviser", "eval", `${id.replace(/\./g, "-")}.eval.ts`);
  return existsSync(join(root, rel)) ? rel : null;
}

function sidecar(dir: string, file: string, ext: string): string | null {
  const p = join(dir, file.replace(/\.proposal\.md$/, ext));
  return existsSync(p) ? readFileSync(p, "utf8") : null;
}

export function viewProposal(
  dir: string,
  file: string,
  store = new PromptStore(),
  root = repoRoot(),
  graphs: Graph<any>[] = Object.values(GRAPHS),
  addressed: Map<string, AddressedBy> = addressedFeedback(dir),
): ProposalView {
  const p = loadProposal(join(dir, file));
  const { frontmatter } = splitFrontMatter(readFileSync(p.path, "utf8"));
  let current: number | null = null;
  let staleReason: string | null = null;
  try {
    current = store.load(p.id).version;
  } catch {
    current = null; // the prompt was renamed or removed out from under the proposal
  }
  // staleness is a question about accepting, so only a PENDING proposal can be stale:
  // an accepted one has necessarily moved the prompt past its own base
  if (current !== null && p.status === "pending") {
    try {
      staleReason = store.staleness(p.id, p.base_version, p.base_includes);
    } catch (err) {
      staleReason = `cannot check what ${p.id} includes: ${err instanceof Error ? err.message : String(err)}`;
    }
  }
  const from = new Set(feedbackFromOf(frontmatter));
  return {
    ...p,
    file,
    created: frontMatterField(frontmatter, "created"),
    accepted_at: frontMatterField(frontmatter, "accepted_at"),
    rejected_at: frontMatterField(frontmatter, "rejected_at"),
    rejection_reason: frontMatterField(frontmatter, "rejection_reason"),
    diff: sidecar(dir, file, ".diff"),
    reflection: sidecar(dir, file, ".reflection.md"),
    current_version: current,
    stale: staleReason !== null,
    stale_reason: staleReason,
    indirect_consumers: current === null ? [] : consumersOf(graphs, p.id, store).filter((c) => c.via !== undefined),
    eval: {
      case: evalCaseFor(p.id, root),
      score: frontMatterField(frontmatter, "eval_score"),
      verdict: frontMatterField(frontmatter, "eval_verdict"),
      report: frontMatterField(frontmatter, "eval_report"),
      gate_problem: p.status === "pending" ? evalGateProblem(p.frontmatter) : null,
      override_reason: frontMatterField(frontmatter, "eval_override"),
    },
    feedback: readFeedback(join(root, "feedback"), p.id).map((f) => {
      const key = feedbackKey(f);
      const by = addressed.get(key);
      return { ...f, ...(from.has(key) ? { drafted_from: true as const } : {}), ...(by ? { addressed_by: by } : {}) };
    }),
    feedback_from: from.size,
  };
}

/** Every proposal, pending first, then newest — the queue you actually work through. */
export function listProposals(dir = proposalsDir(), store = new PromptStore(), root = repoRoot(), graphs: Graph<any>[] = Object.values(GRAPHS)): ProposalView[] {
  if (!existsSync(dir)) return [];
  const views: ProposalView[] = [];
  const addressed = addressedFeedback(dir); // read once for the whole queue
  for (const file of readdirSync(dir)) {
    if (!file.endsWith(".proposal.md")) continue;
    try {
      views.push(viewProposal(dir, file, store, root, graphs, addressed));
    } catch {
      /* a malformed proposal file must not hide the rest of the queue */
    }
  }
  return views.sort((a, b) => {
    if ((a.status === "pending") !== (b.status === "pending")) return a.status === "pending" ? -1 : 1;
    return (b.created ?? "").localeCompare(a.created ?? "");
  });
}

/**
 * Stamp an eval result onto a pending proposal (A3.3's accept gate, made visible). HOW-42:
 * `report` is the path of the full A/B report (paired table, cost, trajectory deltas), so the
 * accept/reject screen can point at the evidence and not only the one-line score. HOW-99:
 * `gate` is the machine-readable A/B result the accept gate reads; every stamp replaces the
 * previous one whole, so a later checklist stamp cannot leave an older A/B gate behind. Only
 * a PENDING proposal may be stamped: a decided one's eval is part of the record of why.
 */
export function stampEval(path: string, score: string, verdict: string, report?: string, gate?: EvalGate): void {
  const p = loadProposal(path);
  if (p.status !== "pending") throw new PromptStoreError(`${p.id} proposal is already ${p.status}; only a pending proposal can be stamped`);
  const fm = p.frontmatter
    .replace(/^eval_score:.*$\n?/m, "")
    .replace(/^eval_verdict:.*$\n?/m, "")
    .replace(/^eval_report:.*$\n?/m, "")
    .replace(/^eval_gate:.*$\n?/m, "");
  const flat = (s: string) => s.replace(/\n/g, " ");
  writeFileSync(
    path,
    `---\n${fm.trimEnd()}\neval_score: ${flat(score)}\neval_verdict: ${flat(verdict)}${report ? `\neval_report: ${report}` : ""}${gate ? `\neval_gate: ${JSON.stringify(gate)}` : ""}\n---\n${p.body}`,
  );
}

/**
 * HOW-99: the newest PENDING proposal for `id` in `dir`, by its `created` stamp — how an eval
 * script finds what to score instead of hard-coding a version that goes stale with the prompt.
 */
export function latestPendingProposal(id: string, dir: string): string | null {
  if (!existsSync(dir)) return null;
  let best: { path: string; created: string } | null = null;
  for (const file of readdirSync(dir)) {
    if (!file.endsWith(".proposal.md")) continue;
    const path = join(dir, file);
    let p: Proposal;
    try {
      p = loadProposal(path);
    } catch {
      continue; // a malformed file is not a candidate
    }
    if (p.id !== id || p.status !== "pending") continue;
    const created = frontMatterField(p.frontmatter, "created") ?? "";
    if (best === null || created.localeCompare(best.created) > 0) best = { path, created };
  }
  return best?.path ?? null;
}

if (import.meta.main) {
  const [cmd, path, ...rest] = process.argv.slice(2);
  const usage = 'usage: proposals.ts accept <path> [--override-eval "<reason>"] | reject <path> <reason>';
  try {
    if (cmd === "accept" && path && (rest.length === 0 || (rest.length === 2 && rest[0] === "--override-eval"))) {
      // EVERY registered graph: validateTemplateReads only checks the graphs it is handed, so
      // a hand-maintained subset here would silently skip the OV-3 guard for the rest
      const v = acceptProposal(path, Object.values(GRAPHS), undefined, rest.length ? { overrideEval: rest[1]! } : {});
      console.log(`accepted → v${v}${rest.length ? " (over its eval)" : ""}`);
    } else if (cmd === "reject" && path && rest.length === 1 && rest[0]) {
      rejectProposal(path, rest[0]);
      console.log("rejected");
    } else {
      console.error(usage);
      process.exit(1);
    }
  } catch (err) {
    // a refusal (eval gate, stale base, undeclared read) is an answer, not a crash
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  }
}
