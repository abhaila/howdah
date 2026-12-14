#!/usr/bin/env bun
/**
 * Howdah reviser v0 — GEPA-method reflective prompt revision as a standalone script.
 * (Eng review D5: script first, graduates to a graph once the engine exists.)
 *
 *   bun reviser/revise.ts <prompt-id> [--instances <file>] [--out <dir>] [--evidence-from <includer-id>] [--root <repo>]
 *
 * Pipeline (one model call, per GEPA: reflect over feedback + evidence, propose a mutation):
 *
 *   prompts/<id>.md ──┐
 *   feedback/<id>.jsonl ──┼──▶ reflection prompt ──▶ `claude -p` ──▶ proposal vN+1
 *   [instances/outcomes] ─┘                                          + unified diff
 *
 * The proposal carries base_version (eng review D7): accept tooling must refuse a stale base.
 * Nothing changes behaviour until a human accepts the diff (shaping R2).
 *
 * Includes (system-map 1c review):
 *   - A prompt that `{{> id }}`-includes others is revised as ITS OWN text only. The model sees
 *     each included prompt's text in a clearly marked read-only block, and is told to keep every
 *     `{{> id }}` line exactly. The proposal records `base_includes` (every included prompt's
 *     version), so accepting it is refused if one of them moved since (prompts/store.ts), and
 *     accepting a revision that changes the include lines is refused unless marked `fork: true`.
 *   - A PARTIAL (`_`-prefixed id, e.g. `slice._design`) is never rendered on its own, so it has no
 *     feedback of its own. Chosen rule: revising one is refused unless `--evidence-from
 *     <includer-id>` names a prompt that includes it; that includer's feedback is the evidence,
 *     and the model is told the feedback judged the includer's renders, of which the partial is
 *     one part. (Aggregating every includer's feedback was rejected: feedback on unrelated parts
 *     of each includer would drown the part the partial owns.)
 *
 * Rejections are negative evidence (HOW-99): every proposal for the same prompt id that a human
 * REJECTED (`status: rejected` under the output dir) goes into the reflection with its diff and
 * the human's reason, as an example of what not to propose again — the newest few, each diff
 * capped. A prompt with no rejections reads exactly as before. And a decided proposal is never
 * overwritten: when `<id>.v<N>.proposal.md` is already accepted or rejected, the new draft is
 * written as `<id>.v<N>.r<k>` (sidecars follow), because the rejection the next round must
 * read is that very file. A PENDING draft of the same base is still replaced, as before.
 *
 * Behavioural evidence (HOW-35): every run under $HOWDAH_HOME/runs that rendered the evidence
 * prompt contributes its node@visit trajectory profile (log/trajectory.ts) — derived by rule,
 * not judged — and the reflection gets a `BEHAVIOURAL EVIDENCE` block summarising them ("in 7
 * of 9 visits this prompt's node ran verification 3+ times after its last edit"). The block is
 * left out entirely when no run has tool data, so a prompt with none reads exactly as before.
 * Retired and held-out evidence (HOW-100): an entry an ACCEPTED proposal was already built from
 * is addressed (prompts/feedback-addressed.ts) and is dropped before reflecting — the script says
 * how many and by which version. Every proposal it drafts lists the entries it DID reflect on as
 * `feedback_from`, which is what makes the next accept retire them. And no feedback entry or
 * trajectory from a run in the golden set's HELD-OUT split (reviser/eval/split.ts) is ever read,
 * because those runs are what an A/B scores the result on.
 *
 * Under HOWDAH_STUB=1 no model is called: the reflection prompt is written next to where the
 * proposal would go and the script exits, which is how the pipeline is tested without tokens.
 */
import { readFileSync, writeFileSync, existsSync, mkdirSync, readdirSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { join, dirname } from "node:path";
import { expandIncludes, frontMatterField, isPartialId, splitFrontMatter } from "../core/template";
import { readLog } from "../log/write";
import { deriveProfile, type TrajectoryProfile, type TrajectoryData } from "../log/trajectory";
import { howdahHome } from "../config/config";
import { addressedFeedback, feedbackKey, type AddressedBy } from "../prompts/feedback-addressed";
import { heldoutRuns } from "./eval/split";

const ROOT = join(dirname(new URL(import.meta.url).pathname), "..");

export interface PromptSource {
  version: number;
  body: string;
  raw: string;
}

export function loadPrompt(id: string, root = ROOT): PromptSource {
  const raw = readFileSync(join(root, "prompts", `${id}.md`), "utf8");
  const m = raw.match(/^---\n([\s\S]*?)\n---\n([\s\S]*)$/);
  if (!m || m[1] === undefined || m[2] === undefined) throw new Error(`prompts/${id}.md has no front-matter`);
  const vm = m[1].match(/^version:\s*(\d+)/m);
  if (!vm || vm[1] === undefined) throw new Error(`prompts/${id}.md front-matter has no version`);
  return { version: Number(vm[1]), body: m[2], raw };
}

export function loadFeedback(id: string, root = ROOT): Array<Record<string, unknown>> {
  const p = join(root, "feedback", `${id}.jsonl`);
  if (!existsSync(p)) return [];
  return readFileSync(p, "utf8")
    .split("\n")
    .filter((l) => l.trim())
    .map((l) => JSON.parse(l));
}

/**
 * HOW-100: the feedback a new revision may reflect on — minus entries an accepted proposal was
 * already built from (`addressed`, with the version that addressed each), minus entries from a
 * held-out run (`heldout`). Pure, so the rule is testable without a repo.
 */
export function usableFeedback(
  feedback: Array<Record<string, unknown>>,
  addressed: Map<string, AddressedBy>,
  heldout: ReadonlySet<string>,
): { kept: Array<Record<string, unknown>>; addressed: Array<{ entry: Record<string, unknown>; by: AddressedBy }>; heldout: number } {
  const kept: Array<Record<string, unknown>> = [];
  const gone: Array<{ entry: Record<string, unknown>; by: AddressedBy }> = [];
  let held = 0;
  for (const f of feedback) {
    if (heldout.has(String(f.run))) {
      held++;
      continue;
    }
    const by = addressed.get(feedbackKey(f as any));
    if (by) gone.push({ entry: f, by });
    else kept.push(f);
  }
  return { kept, addressed: gone, heldout: held };
}

/** A proposal a human rejected — the reviser's negative example (HOW-99). */
export interface RejectedProposal {
  file: string;
  base_version: string | null;
  proposed_version: string | null;
  reason: string;
  rejected_at: string;
  diff: string;
}

/** how many past rejections a reflection carries, and how much of each diff */
export const MAX_REJECTIONS = 5;
export const MAX_REJECTION_DIFF = 6000;

/**
 * Every rejected proposal for `id` in `dir`, newest first (by `rejected_at`), at most
 * MAX_REJECTIONS. Read with the template module's front-matter helpers rather than
 * prompts/proposals.ts, which pulls in the whole graph registry. A malformed file is skipped.
 */
export function loadRejections(id: string, dir: string): RejectedProposal[] {
  if (!existsSync(dir)) return [];
  const out: RejectedProposal[] = [];
  for (const file of readdirSync(dir)) {
    if (!file.endsWith(".proposal.md")) continue;
    let fm: string | null;
    try {
      fm = splitFrontMatter(readFileSync(join(dir, file), "utf8")).frontmatter;
    } catch {
      continue;
    }
    if (frontMatterField(fm, "id") !== id || frontMatterField(fm, "status") !== "rejected") continue;
    const diffPath = join(dir, file.replace(/\.proposal\.md$/, ".diff"));
    let diff = existsSync(diffPath) ? readFileSync(diffPath, "utf8").trimEnd() : "(no diff recorded)";
    if (diff.length > MAX_REJECTION_DIFF) diff = `${diff.slice(0, MAX_REJECTION_DIFF)}\n… (diff cut at ${MAX_REJECTION_DIFF} characters)`;
    out.push({
      file,
      base_version: frontMatterField(fm, "base_version"),
      proposed_version: frontMatterField(fm, "proposed_version"),
      reason: frontMatterField(fm, "rejection_reason") ?? "(no reason recorded)",
      rejected_at: frontMatterField(fm, "rejected_at") ?? "",
      diff,
    });
  }
  return out.sort((a, b) => b.rejected_at.localeCompare(a.rejected_at) || a.file.localeCompare(b.file)).slice(0, MAX_REJECTIONS);
}

/**
 * The file stem a new proposal is written under: `<id>.v<N>`, unless that proposal exists and
 * is already decided — then `<id>.v<N>.r<k>` for the smallest free k ≥ 2, so the decision (and
 * the rejection reason the next round reads) is never overwritten.
 */
export function proposalStem(id: string, proposedVersion: number, dir: string): string {
  const base = `${id}.v${proposedVersion}`;
  const decided = (stem: string) => {
    const p = join(dir, `${stem}.proposal.md`);
    if (!existsSync(p)) return false;
    const status = frontMatterField(splitFrontMatter(readFileSync(p, "utf8")).frontmatter, "status");
    return status !== "pending";
  };
  if (!decided(base)) return base;
  for (let k = 2; ; k++) if (!decided(`${base}.r${k}`)) return `${base}.r${k}`;
}

/** A prompt this one includes: its id, current version and (expanded) text. */
export interface IncludedPrompt {
  id: string;
  version: number;
  text: string;
}

/** Every prompt `body` includes, transitively, in first-use order, with its expanded text. */
export function includedPrompts(id: string, body: string, root = ROOT): IncludedPrompt[] {
  const bodyOf = (i: string) => splitFrontMatter(readFileSync(join(root, "prompts", `${i}.md`), "utf8")).body;
  const { included } = expandIncludes(body, bodyOf, [id]);
  return included.map((i) => ({ id: i, version: loadPrompt(i, root).version, text: expandIncludes(bodyOf(i), bodyOf, [id, i]).text }));
}

/** Where the evidence for revising `id` comes from — itself, or (partials) a named includer. */
export function evidenceSource(id: string, evidenceFrom: string | undefined, root = ROOT): string {
  if (!isPartialId(id)) {
    if (evidenceFrom !== undefined && evidenceFrom !== id) throw new Error(`--evidence-from is only for partials; ${id} has feedback of its own`);
    return id;
  }
  if (evidenceFrom === undefined)
    throw new Error(
      `${id} is a partial: it is never rendered on its own, so it has no feedback of its own to revise from. ` +
        `Run with --evidence-from <includer-id> — a prompt that includes it — to revise it from that prompt's feedback`,
    );
  const includer = loadPrompt(evidenceFrom, root);
  if (!includedPrompts(evidenceFrom, includer.body, root).some((p) => p.id === id))
    throw new Error(`--evidence-from ${evidenceFrom} does not include ${id}, so its feedback says nothing about it`);
  return evidenceFrom;
}

/**
 * HOW-35: the profile of every node@visit, in any run under `home`/runs, that rendered `promptId`
 * (directly, or — for an includer's evidence — as the prompt that did). Visits with no tool data
 * are returned too, as `no-data`, so the summary can say how many there were.
 */
export function loadProfiles(promptId: string, home = howdahHome(), exclude: ReadonlySet<string> = new Set()): TrajectoryProfile[] {
  const runs = join(home, "runs");
  if (!existsSync(runs)) return [];
  const out: TrajectoryProfile[] = [];
  for (const run of readdirSync(runs).sort()) {
    if (exclude.has(run)) continue; // HOW-100: a held-out run is never evidence for the reviser
    const path = join(runs, run, "run.jsonl");
    if (!existsSync(path)) continue;
    const events = readLog(path);
    const seen = new Set<string>();
    for (const e of events) {
      if (e.type !== "prompt-rendered" || e.prompt !== promptId) continue;
      const key = `${e.node}@${e.visit}`;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(deriveProfile(events, e.node, e.visit));
    }
  }
  return out;
}

/**
 * HOW-35: the profiles in sentences a reflection can act on, or undefined when no visit has
 * tool data (the block is then omitted). Counts are "in X of N visits", never percentages of a
 * handful — the reader should see how little evidence there is when there is little.
 */
export function summariseProfiles(profiles: readonly TrajectoryProfile[]): string | undefined {
  const data = profiles.filter((p): p is TrajectoryData => p.status === "ok");
  if (data.length === 0) return undefined;
  const n = data.length;
  const of = (k: number) => `${k} of ${n} visit${n === 1 ? "" : "s"}`;
  const median = (xs: number[]) => {
    const s = [...xs].sort((a, b) => a - b);
    const mid = Math.floor(s.length / 2);
    return s.length % 2 ? s[mid]! : (s[mid - 1]! + s[mid]!) / 2;
  };
  const lines = [
    `${n} visit${n === 1 ? "" : "s"} with tool data${profiles.length > n ? ` (${profiles.length - n} more with none logged)` : ""}.`,
    `Median calls per visit: ${median(data.map((p) => p.calls.inspect))} inspect, ${median(data.map((p) => p.calls.edit))} edit, ${median(data.map((p) => p.calls.verify))} verify, ${median(data.map((p) => p.calls.other))} other.`,
  ];
  const lateVerify = data.filter((p) => (p.verify_after_last_edit ?? 0) >= 3).length;
  if (lateVerify) lines.push(`In ${of(lateVerify)} this prompt's node ran verification 3+ times after its last edit.`);
  const noEdit = data.filter((p) => p.ended_without_edit === true).length;
  if (noEdit) lines.push(`In ${of(noEdit)} it ended without editing any file.`);
  const repatched = data.filter((p) => p.repatch_count > 0).length;
  if (repatched) lines.push(`In ${of(repatched)} it edited a file it had already edited (re-patch).`);
  const looping = data.filter((p) => p.longest_identical_streak >= 5).length;
  if (looping) lines.push(`In ${of(looping)} it repeated one identical call 5+ times in a row.`);
  const abnormal = new Map<string, number>();
  for (const p of data) if (p.termination !== "succeeded" && p.termination !== "failed") abnormal.set(p.termination, (abnormal.get(p.termination) ?? 0) + 1);
  for (const [t, k] of abnormal) lines.push(`${k} visit${k === 1 ? "" : "s"} ended ${t}.`);
  return lines.map((l) => `- ${l}`).join("\n");
}

export function buildReflection(
  id: string,
  version: number,
  body: string,
  feedback: Array<Record<string, unknown>>,
  opts: { instances?: string; included?: IncludedPrompt[]; evidenceFrom?: string; behaviour?: string; rejected?: RejectedProposal[] } = {},
): string {
  const fb = feedback
    .map((f, i) => `FEEDBACK ${i + 1} (run ${f.run}, node ${f.node}@${f.visit}, verdict: ${f.verdict}):\n${f.note}`)
    .join("\n\n");
  const included = opts.included ?? [];
  const includesSection = included.length
    ? `
INCLUDED PROMPTS (read-only context). The current prompt contains \`{{> id }}\` lines; when a run starts, each is replaced by the named prompt's text, shown below. Those are SEPARATE prompts with their own versions and feedback:
- keep every \`{{> id }}\` line in your revision EXACTLY as it is, where it is;
- do not copy included text into your revision, and do not edit it here — a change it needs belongs in a revision of that prompt.
${included.map((p) => `<<<INCLUDED ${p.id} v${p.version}\n${p.text}\nINCLUDED ${p.id}>>>`).join("\n")}
`
    : "";
  const evidenceNote =
    opts.evidenceFrom && opts.evidenceFrom !== id
      ? `\nNOTE: ${id} is a partial — it is only ever rendered inside other prompts. The feedback below judged renders of ${opts.evidenceFrom}, which includes it: act only on the parts of that feedback that concern the text ${id} owns.\n`
      : "";
  const rejected = opts.rejected ?? [];
  const rejectedSection = rejected.length
    ? `\nPREVIOUSLY REJECTED REVISIONS of this prompt (negative examples — a human read each diff and rejected it for the reason given; do not propose these changes again, and make sure your revision does not reintroduce what each reason objects to):
${rejected.map((r) => `<<<REJECTED v${r.base_version ?? "?"}→v${r.proposed_version ?? "?"} (reason: ${r.reason})\n${r.diff}\nREJECTED>>>`).join("\n")}
`
    : "";
  return `You are a prompt engineer improving one prompt in an agent workflow, using the GEPA method: reflect on what the current prompt produced, what the human's feedback says went wrong, and propose ONE revised prompt.

RULES:
- Preserve every existing constraint and behaviour of the current prompt that the feedback does not ask to change. Do not drop instructions, do not reorder sections without cause, do not change the declared outputs.
- Apply the feedback precisely: encode what the human asked for as durable instructions, not as one-off patches.
- Keep the prompt's voice and format consistent with the original.
- Change as little as possible while fully satisfying the feedback.${included.length ? "\n- Keep every `{{> id }}` include line exactly (see INCLUDED PROMPTS)." : ""}${rejected.length ? "\n- Do not repeat a change a human already rejected (see PREVIOUSLY REJECTED REVISIONS)." : ""}

CURRENT PROMPT (id: ${id}, version: ${version}):
<<<PROMPT
${body}
PROMPT>>>
${includesSection}${evidenceNote}
HUMAN FEEDBACK:
${fb}
${rejectedSection}${opts.instances ? `\nRENDERED INSTANCES AND OUTCOMES (evidence):\n${opts.instances}\n` : ""}${opts.behaviour ? `\nBEHAVIOURAL EVIDENCE (derived by rule from the tool calls of past runs of this prompt — what the agent DID, not what it said; weigh it alongside the feedback, and do not invent a change it does not support):\n${opts.behaviour}\n` : ""}
FIRST: in 3-5 bullet lines, reflect on exactly what the feedback demands and where in the prompt it belongs (this is your reasoning, shown to the human).
THEN: output the complete revised prompt between the markers <<<REVISED and REVISED>>> with nothing else inside them.`;
}

/** The proposal file: front-matter (with base_includes when the prompt includes others) + body. */
export function proposalFile(
  id: string,
  version: number,
  included: IncludedPrompt[],
  revised: string,
  created = new Date().toISOString(),
  /** HOW-100: the feedback keys this revision reflected on (prompts/feedback-addressed.ts) */
  feedbackFrom: readonly string[] = [],
): string {
  const baseIncludes = included.length ? `base_includes: ${JSON.stringify(Object.fromEntries(included.map((p) => [p.id, p.version])))}\n` : "";
  const from = feedbackFrom.length ? `feedback_from: ${JSON.stringify(feedbackFrom)}\n` : "";
  return `---\nid: ${id}\nbase_version: ${version}\n${baseIncludes}proposed_version: ${version + 1}\n${from}status: pending\ncreated: ${created}\n---\n${revised}`;
}

function runClaude(prompt: string): string {
  const res = spawnSync("claude", ["-p", "--output-format", "json", "--permission-mode", "plan"], {
    input: prompt,
    encoding: "utf8",
    maxBuffer: 16 * 1024 * 1024,
    timeout: 240_000,
  });
  if (res.status !== 0) throw new Error(`claude -p failed (${res.status}): ${res.stderr?.slice(0, 400)}`);
  const parsed = JSON.parse(res.stdout);
  if (parsed.is_error) throw new Error(`claude returned error: ${String(parsed.result).slice(0, 400)}`);
  return String(parsed.result);
}

function unifiedDiff(a: string, b: string, out: string): string {
  const dir = dirname(out);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, ".a.tmp"), a.endsWith("\n") ? a : a + "\n");
  writeFileSync(join(dir, ".b.tmp"), b.endsWith("\n") ? b : b + "\n");
  const res = spawnSync("diff", ["-u", "--label", "current", "--label", "proposed", join(dir, ".a.tmp"), join(dir, ".b.tmp")], {
    encoding: "utf8",
  });
  return res.stdout ?? "";
}

function parseArgs(argv: string[]) {
  const [id, ...rest] = argv;
  if (!id) {
    console.error("usage: bun reviser/revise.ts <prompt-id> [--instances <file>] [--out <dir>] [--evidence-from <includer-id>]");
    process.exit(2);
  }
  const get = (flag: string) => {
    const i = rest.indexOf(flag);
    return i >= 0 ? rest[i + 1] : undefined;
  };
  const root = get("--root") ?? ROOT;
  return { id, instances: get("--instances"), out: get("--out") ?? join(root, "reviser", "proposals"), evidenceFrom: get("--evidence-from"), root };
}

if (import.meta.main) {
  const { id, instances, out, evidenceFrom, root } = parseArgs(process.argv.slice(2));
  let source: string;
  try {
    source = evidenceSource(id, evidenceFrom, root);
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  }
  const { version, body } = loadPrompt(id, root);
  const included = includedPrompts(id, body, root);
  const all = loadFeedback(source, root);
  const heldout = heldoutRuns(root);
  const usable = usableFeedback(all, addressedFeedback(out), heldout);
  const feedback = usable.kept;
  if (usable.heldout) console.error(`skipped ${usable.heldout} feedback entr${usable.heldout === 1 ? "y" : "ies"} from held-out golden runs (reviser/eval/cases/golden/split.json)`);
  if (usable.addressed.length) {
    const byVersion = new Map<string, number>();
    for (const { by } of usable.addressed) {
      const k = `${by.id} v${by.proposed_version ?? "?"}`;
      byVersion.set(k, (byVersion.get(k) ?? 0) + 1);
    }
    console.error(`dropped ${usable.addressed.length} feedback entr${usable.addressed.length === 1 ? "y" : "ies"} already addressed: ${[...byVersion].map(([k, n]) => `${n} by ${k}`).join(", ")}`);
  }
  if (feedback.length === 0) {
    console.error(all.length ? `every feedback entry for ${source} is addressed or held out — nothing to revise from` : `no feedback recorded for ${source} — nothing to revise from`);
    process.exit(1);
  }
  const instancesText = instances ? readFileSync(instances, "utf8") : undefined;

  const rejected = loadRejections(id, out);
  console.error(
    `revising ${id} v${version} from ${feedback.length} feedback entr${feedback.length === 1 ? "y" : "ies"}${source !== id ? ` on ${source}` : ""}${rejected.length ? ` and ${rejected.length} rejected proposal${rejected.length === 1 ? "" : "s"}` : ""}…`,
  );
  const behaviour = summariseProfiles(loadProfiles(source, howdahHome(), heldout));
  const reflectionPrompt = buildReflection(id, version, body, feedback, { instances: instancesText, included, evidenceFrom: source, behaviour, rejected });
  if (process.env.HOWDAH_STUB) {
    // no tokens: show what the model WOULD have been asked, and stop
    mkdirSync(out, { recursive: true });
    const path = join(out, `${id}.v${version + 1}.reflection-prompt.md`);
    writeFileSync(path, reflectionPrompt);
    console.log(`HOWDAH_STUB: reflection prompt written to ${path}; no model was called`);
    process.exit(0);
  }
  const answer = runClaude(reflectionPrompt);

  const m = answer.match(/<<<REVISED\n?([\s\S]*?)\n?REVISED>>>/);
  if (!m || m[1] === undefined) {
    console.error("model output contained no <<<REVISED>>> block:\n" + answer.slice(0, 800));
    process.exit(1);
  }
  const revised = m[1];
  const reflection = answer.slice(0, answer.indexOf("<<<REVISED")).trim();

  mkdirSync(out, { recursive: true });
  const stem = proposalStem(id, version + 1, out);
  const proposalPath = join(out, `${stem}.proposal.md`);
  writeFileSync(proposalPath, proposalFile(id, version, included, revised, undefined, feedback.map((f) => feedbackKey(f as any))));
  const diff = unifiedDiff(body, revised, proposalPath);
  writeFileSync(join(out, `${stem}.diff`), diff);
  // the reflection is the model's stated reason for the change — the evidence a human judges
  // the diff against, so it is persisted next to the proposal instead of only printed
  writeFileSync(join(out, `${stem}.reflection.md`), reflection + "\n");

  console.log(`REFLECTION:\n${reflection}\n`);
  console.log(`DIFF (current v${version} → proposed v${version + 1}):\n${diff}`);
  console.log(`proposal: ${proposalPath}`);
}
