/**
 * HOW-51: the default-FAIL acceptance contract — every criterion starts failing, and only
 * EVIDENCE can flip one.
 *
 * A finished run used to say what it achieved in prose. HOW-14's run ended `done` with a
 * 156-word summary that included "the full suite was not run", and nothing turned that sentence
 * into a visible unmet criterion. cwc's first primitive goes the other way: each criterion is a
 * row that starts `passes: false`, and a hook refuses to flip it until evidence was opened. Its
 * README is blunt that asking nicely in the prompt does not reliably stop an agent calling a
 * feature done after one curl.
 *
 * Howdah enforces it with the graph and the outputs check, not a hook:
 *
 *   WHO   a node that writes `acceptance` must be `readOnly` (core/graph.ts validate) — the
 *         criteria step and the evaluator. A builder that could flip a criterion could also
 *         change the code it is judged on, and the ContextStore already makes an UNDECLARED
 *         write throw, so a build node can neither declare nor sneak the write.
 *   HOW   every write is checked here before it is accepted (engine/executors/outputs.ts
 *         checkWrites); a bad one gets the outputs-repair turn, naming the problem:
 *           - the FIRST write (the criteria step reads no `acceptance`) must be all-failing,
 *             with no evidence — default-FAIL;
 *           - later writes keep every earlier row (same id, same text): a criterion is never
 *             deleted or reworded, only marked `superseded` and replaced by a new row;
 *           - a row that passes names its evidence, and the evidence must be REAL in this run:
 *             `verify.result` only when the tests passed, a screenshot only when it is one of
 *             the files the evidence step captured, a command only with the output it gave.
 *   TELL  HOW-72: the contract is the AGENTS', not a gate on the operator. A row still failing
 *         at publish is DISCLOSED — `notProven()` hands it to the publish step (suffix v11),
 *         which lists it in the PR description under "Not proven by this run", and the run's
 *         Acceptance card shows the same list. It raises no attention. The pressure to meet a
 *         row belongs to the review → repair loop: an unmet, provable row is a legitimate reason
 *         for the reviewer to reject.
 *   GATE  opt-in only (`requiresAcceptance`; no built-in sets it since HOW-72): a gated node
 *         requires every live criterion to pass or to have been WAIVED by a human — a decision
 *         event (`acceptance-waived`), never a flag, so a plain resume never lets a failing
 *         contract through (engine/run.ts requiresGate).
 *
 * A criterion that cannot be checked mechanically ("feels right") has no evidence kind on
 * purpose: it never passes silently — it is disclosed, or (on a gated graph) waived.
 *
 * HOW-59: every row says HOW it will be checked (`check`), decided by the criteria step from
 * what this run can actually produce. It exists because the contract turned into a blocker: a
 * workspace with no verify command and no preview gives the read-only evaluator nothing it may
 * cite, so test- and screen-shaped criteria could never flip, the evaluator rejected for the
 * missing evidence, and the build loop rewrote code that was not wrong. Now:
 *   - `after-publish` rows (PR state, CI, reviewers, merges) are not held at publish — they
 *     cannot be true before it, and the delivery half probes them itself (probe:pr);
 *   - `unprovable()` names the rows this run CANNOT prove (no verify, no screenshots, a human
 *     judgement), so the gate says so in one sentence and one waiver settles them all.
 * `check` is kept like `text`: a later write may not change it. A row without one (a run that
 * pinned the criteria prompt before HOW-59) is gated exactly as before.
 *
 * HOW-83: a green suite proves a tests row only if it is the suite the change was judged by.
 * `verify:run` also runs a mechanical test-integrity check over base..HEAD (core/test-integrity.ts),
 * and while it has findings (a test deleted, newly skipped, assertions removed, the test config
 * narrowed) NO `tests` row may flip, whatever evidence it cites — `verify.result` is refused, and
 * so is a command the evaluator ran itself, or it would just run `bun test` and cite that. The row
 * stays failing, so it is disclosed with the findings as its reason; the operator can waive it
 * (per row, not `--unprovable`: a weakened suite is a real problem, not a can't-prove).
 *
 * HOW-85: on a bug or behaviour ticket a green suite is still not proof the REPORTED bug is
 * fixed. When `verify.result.repro` says a reproduction was required (core/repro.ts), a `tests`
 * row may flip ONLY by citing `verify.result`, and only while the reproduction test failed at
 * base and passed at HEAD (`fail_to_pass`). A command the evaluator ran itself is refused for
 * the same reason as under HOW-83. The row stays failing and is disclosed with the pair's
 * outcome as its reason. A run with no reproduction required behaves exactly as before.
 *
 * HOW-86: a command row is checked against what the evaluator DID, not what it says. The row's
 * command must equal (whitespace collapsed, a `bash -lc` wrapper dropped) a shell call this
 * attempt made, and its output must appear in what that call printed — the executor records both
 * in full from the harness's own events (engine/executors/ran-commands.ts). An evaluator could
 * otherwise cite a command it never ran and an output it invented; with no record the row fails
 * closed. HOW-128: one leading `cd <this attempt's own cwd> &&` is dropped on either side too —
 * a reviewer cited `cd <its worktree> && grep …` for the `grep …` it ran and was refused twice —
 * and nothing else is; a refusal quotes the closest command the step did run. And the criteria are opened from the TICKET, before the author's plan exists
 * (implement-ticket `implementation.criteria`), so the contract is not the plan grading itself.
 *
 * Node-free: the viewer's Acceptance card reads rows through `asAcceptance`.
 */

import type { LoggedEvent } from "../log/events";
import type { NotProven } from "./template";
import { integrityFindings, integritySummary } from "./verify";
import { reproFailToPass, reproRequired, reproSummary } from "./repro";

export const ACCEPTANCE_KEY = "acceptance";

export type AcceptanceSource = "ticket" | "plan";

/** HOW-59: how a criterion will be checked — chosen when the contract is opened */
export const ACCEPTANCE_CHECKS = ["tests", "screenshot", "command", "human", "after-publish"] as const;
export type AcceptanceCheck = (typeof ACCEPTANCE_CHECKS)[number];
const isCheck = (v: unknown): v is AcceptanceCheck => typeof v === "string" && (ACCEPTANCE_CHECKS as readonly string[]).includes(v);

export type AcceptanceEvidence =
  /** the workspace's tests passed (verify:run) — `note` says which tests cover the criterion */
  | { kind: "verify.result"; note?: string }
  /** a screenshot the evidence step captured: `file` is its run-dir path, `evidence/…png` */
  | { kind: "screenshot"; file: string; note?: string }
  /** a command the evaluator ran, and the output that convinced it */
  | { kind: "command"; command: string; output: string };

export interface AcceptanceRow {
  id: string;
  text: string;
  /** `ticket`: a checkbox from the ticket; `plan`: proposed when the ticket had none */
  source: AcceptanceSource;
  passes: boolean;
  evidence: AcceptanceEvidence | null;
  /** replaced by a later row after the plan changed; kept, never deleted (the log is append-only) */
  superseded?: boolean;
  /** HOW-59: how it will be checked; absent on rows written before HOW-59 */
  check?: AcceptanceCheck;
}

const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);

/** The rows a context value holds, or null when it is not an acceptance list at all. */
export function asAcceptance(v: unknown): AcceptanceRow[] | null {
  if (!Array.isArray(v)) return null;
  const rows: AcceptanceRow[] = [];
  for (const r of v) {
    if (!isObj(r) || typeof r.id !== "string" || typeof r.text !== "string" || typeof r.passes !== "boolean") return null;
    rows.push({
      id: r.id,
      text: r.text,
      source: r.source === "ticket" ? "ticket" : "plan",
      passes: r.passes,
      evidence: isObj(r.evidence) ? (r.evidence as unknown as AcceptanceEvidence) : null,
      ...(r.superseded === true ? { superseded: true } : {}),
      ...(isCheck(r.check) ? { check: r.check } : {}),
    });
  }
  return rows;
}

export interface AcceptanceContext {
  /** the value this node read — absent for the step that writes the first list */
  previous?: unknown;
  /** what verify:run published, when the node reads it */
  verify?: unknown;
  /** the screenshot files the evidence step published, when the node reads them */
  evidenceFiles?: readonly string[];
  /**
   * HOW-86: the shell commands this attempt ran and their FULL output (engine/executors/
   * ran-commands.ts). Absent means the executor could not say — and a command row then fails
   * closed, because "could not check" is not "checked".
   */
  commands?: readonly RanCommand[];
  /**
   * HOW-128: the directory this attempt's harness was spawned in. Only with it may a command
   * row's leading `cd <this directory> &&` be read as the same command; absent, nothing is
   * stripped (fail-closed).
   */
  cwd?: string;
}

/** HOW-86: one shell command an agent ran in this attempt, and everything it printed */
export interface RanCommand {
  command: string;
  output: string;
}

/** whitespace collapsed and trimmed — a quoted excerpt may re-flow a line, never change a word */
const squash = (s: string): string => s.replace(/\s+/g, " ").trim();

/**
 * A command as compared: squashed, and without the `bash -lc '…'` wrapper codex sends as one
 * string, so the evaluator may cite what it ran rather than how its harness spawned it.
 */
export function normaliseCommand(command: string): string {
  const c = command.trim();
  const arg = /^(?:\/bin\/)?(?:ba|z)?sh\s+-l?c\s+([\s\S]+)$/.exec(c)?.[1];
  const word = arg === undefined ? undefined : shellWord(arg);
  if (word !== undefined) return squash(word);
  const wrapped = /^(?:\/bin\/)?(?:ba|z)?sh\s+-l?c\s+(['"])([\s\S]*)\1$/.exec(c);
  const inner = wrapped?.[2];
  return squash(inner !== undefined ? inner : c);
}

/**
 * `s` read as exactly ONE POSIX shell word, with its quotes removed — what `sh -c` receives. Codex
 * may switch quotes inside its wrapper (`"… rg '"'^x'"' …"`), so the outer pair alone is not the
 * command. Undefined (and the caller falls back) on unquoted whitespace, an unclosed quote or a
 * trailing backslash; `$` and backticks stay literal, as the agent wrote them.
 */
function shellWord(s: string): string | undefined {
  let out = "";
  let i = 0;
  while (i < s.length) {
    const ch = s[i] as string;
    if (ch === "'") {
      const end = s.indexOf("'", i + 1);
      if (end < 0) return undefined;
      out += s.slice(i + 1, end);
      i = end + 1;
    } else if (ch === '"') {
      i++;
      for (;;) {
        if (i >= s.length) return undefined;
        const d = s[i] as string;
        if (d === '"') break;
        if (d === "\\" && i + 1 < s.length && '$`"\\\n'.includes(s[i + 1] as string)) {
          if (s[i + 1] !== "\n") out += s[i + 1];
          i += 2;
        } else {
          out += d;
          i++;
        }
      }
      i++;
    } else if (ch === "\\") {
      if (i + 1 >= s.length) return undefined;
      if (s[i + 1] !== "\n") out += s[i + 1];
      i += 2;
    } else if (/\s/.test(ch)) {
      return undefined;
    } else {
      out += ch;
      i++;
    }
  }
  return out;
}

const escapeRegExp = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/**
 * HOW-128: an already-normalised command without ONE leading `cd <cwd> && `, where `<cwd>` is
 * this attempt's own working directory — literally, or in one matching pair of quotes, with at
 * most one trailing slash. Nothing else is stripped: no other directory, no subdirectory, no `;`
 * or `||`, no second `cd`, no `~` or realpath, no fuzzy matching. Unchanged with no cwd.
 *
 * Claude's Bash tool can carry a `cd` across calls, so the prefix is not strictly a no-op had the
 * agent moved elsewhere — but the cited output is still checked against what the MATCHED command
 * printed, so the evidence cannot be invented through it.
 */
export function stripOwnCd(command: string, cwd: string | undefined): string {
  if (!cwd) return command;
  const path = escapeRegExp(cwd.replace(/\/+$/, ""));
  const re = new RegExp(`^cd (?:${path}/?|'${path}/?'|"${path}/?") && (?=\\S)`);
  return command.replace(re, "");
}

/** edit distance — used ONLY to word a refusal, never to accept */
function levenshtein(a: string, b: string): number {
  let prev = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    const cur = [i];
    for (let j = 1; j <= b.length; j++)
      cur[j] = Math.min((prev[j] ?? 0) + 1, (cur[j - 1] ?? 0) + 1, (prev[j - 1] ?? 0) + (a[i - 1] === b[j - 1] ? 0 : 1));
    prev = cur;
  }
  return prev[b.length] ?? 0;
}

/** HOW-128: the ran command nearest the cited one (first-run order breaks ties), for the refusal */
function closestRan(cited: string, ran: readonly RanCommand[], cwd: string | undefined): string | undefined {
  const target = cited.slice(0, 300);
  let best: { command: string; d: number } | undefined;
  for (const r of ran) {
    const d = levenshtein(target, stripOwnCd(normaliseCommand(r.command), cwd).slice(0, 300));
    if (!best || d < best.d) best = { command: r.command, d };
  }
  return best?.command;
}

/** HOW-86: why a cited command and output are not what this attempt actually ran, or null */
function commandEvidenceProblem(where: string, command: string, output: string, ran: readonly RanCommand[] | undefined, cwd: string | undefined): string | null {
  if (!ran) return `${where} cites a command, which cannot be checked: this step's tool calls were not available — leave it false`;
  const comparable = (c: string): string => stripOwnCd(normaliseCommand(c), cwd);
  const cmd = comparable(command);
  const same = ran.filter((r) => comparable(r.command) === cmd);
  if (same.length === 0) {
    // HOW-128: name what WAS run, so the same-session repair turn can cite it instead of repeating the error
    const closest = closestRan(cmd, ran, cwd);
    return closest === undefined
      ? `${where} cites command "${clip(command)}", which you did not run in this step — you ran no shell commands in this step; run it, then cite it exactly as you ran it`
      : `${where} cites command "${clip(command)}", which you did not run in this step — the closest command you ran in this step is "${clip(closest)}"; cite exactly a command you ran (or run it first)`;
  }
  const out = squash(output);
  if (!same.some((r) => squash(r.output).includes(out)))
    return `${where} cites output that is not in what "${clip(command)}" printed — quote it verbatim from the tool result`;
  return null;
}

const clip = (s: string): string => (s.length > 120 ? `${s.slice(0, 117)}...` : s);

function evidenceProblem(row: AcceptanceRow, ctx: AcceptanceContext): string | null {
  const ev = row.evidence;
  const where = `criterion "${row.id}"`;
  if (!ev || !isObj(ev)) return `${where} passes but names no evidence — a criterion flips only on evidence (verify.result, a screenshot, or a command and its output); leave it false otherwise`;
  switch (ev.kind) {
    case "verify.result": {
      const outcome = isObj(ctx.verify) ? ctx.verify.outcome : undefined;
      if (outcome !== "pass")
        return `${where} cites verify.result, but the tests did not pass in this run (outcome: ${outcome ?? "no verify result"}) — that is not evidence it is met`;
      const weakened = integrityFindings(ctx.verify);
      if (weakened.length) return weakenedProblem(where, "cites verify.result", weakened);
      return null;
    }
    case "screenshot": {
      if (typeof ev.file !== "string" || !ev.file) return `${where} cites a screenshot with no file`;
      if (!ctx.evidenceFiles?.includes(ev.file))
        return `${where} cites screenshot "${ev.file}", which is not one the evidence step captured in this run (have: ${ctx.evidenceFiles?.length ? ctx.evidenceFiles.join(", ") : "none"})`;
      return null;
    }
    case "command": {
      if (typeof ev.command !== "string" || !ev.command.trim() || typeof ev.output !== "string" || !ev.output.trim())
        return `${where} cites a command without both the command and the output it gave`;
      return commandEvidenceProblem(where, ev.command, ev.output, ctx.commands, ctx.cwd);
    }
    default:
      return `${where} cites evidence of an unknown kind "${String((ev as { kind?: unknown }).kind)}" — use verify.result, screenshot or command`;
  }
}

/** HOW-83: the refusal while the test-integrity check has findings */
function weakenedProblem(where: string, what: string, findings: ReturnType<typeof integrityFindings>): string {
  return `${where} ${what}, but the test-integrity check found the suite weakened (${integritySummary(findings)}) — a weakened suite is not evidence; leave it false (the operator can waive it)`;
}

/**
 * Why this write of `acceptance` must not be accepted, or null when it may. The outputs check
 * calls it for every write; its message is what the repair turn says back to the agent.
 */
export function acceptanceProblem(value: unknown, ctx: AcceptanceContext = {}): string | null {
  const rows = asAcceptance(value);
  if (!rows) return `"acceptance" must be an array of { id, text, source, passes, evidence } rows`;
  // HOW-59: a `check` that is present must be one we know. Absent is allowed — a run that
  // pinned the criteria prompt before HOW-59 never writes one, and must not be refused for it.
  const badCheck = (value as Array<Record<string, unknown>>).find((r) => r.check !== undefined && !isCheck(r.check));
  if (badCheck) return `criterion "${String(badCheck.id)}" has check "${String(badCheck.check)}" — use one of ${ACCEPTANCE_CHECKS.join(", ")}`;
  const ids = new Set<string>();
  for (const r of rows) {
    if (!r.id.trim()) return "every acceptance criterion needs a non-empty id";
    if (ids.has(r.id)) return `acceptance criterion id "${r.id}" appears twice`;
    ids.add(r.id);
    if (!r.text.trim()) return `acceptance criterion "${r.id}" has no text`;
  }
  const previous = ctx.previous === undefined ? null : asAcceptance(ctx.previous);
  if (previous === null) {
    if (rows.length === 0) return "list at least one acceptance criterion — from the ticket's checkboxes, or proposed from the plan when it has none";
    // default-FAIL: the list that opens the contract cannot already be satisfied
    const early = rows.find((r) => r.passes || r.evidence !== null);
    if (early) return `criterion "${early.id}" starts as passing — every criterion must start with passes: false and evidence: null; only the evaluator flips one, on evidence`;
    return null;
  }
  for (const before of previous) {
    const now = rows.find((r) => r.id === before.id);
    if (!now) return `criterion "${before.id}" was removed — criteria are never deleted; mark it superseded and add its replacement as a new row`;
    if (now.text !== before.text) return `criterion "${before.id}" was reworded — keep its text, mark it superseded, and add the new wording as a new row`;
    if (before.superseded && !now.superseded) return `criterion "${before.id}" was superseded and cannot be revived`;
    if (before.check !== undefined && now.check !== before.check)
      return `criterion "${before.id}" changed its check from "${before.check}" to "${now.check ?? "none"}" — keep it; supersede the row if it must be checked another way`;
  }
  const weakened = integrityFindings(ctx.verify);
  for (const r of rows) {
    if (r.passes && !r.superseded) {
      const p = evidenceProblem(r, ctx);
      if (p) return p;
      // HOW-83: whatever it cites — a command the evaluator ran is the same weakened suite
      if (r.check === "tests" && weakened.length) return weakenedProblem(`criterion "${r.id}"`, "is a tests criterion", weakened);
      // HOW-85: on a bug ticket a tests row cites only the reproduction's fail-to-pass pair
      if (r.check === "tests" && reproRequired(ctx.verify)) {
        const where = `criterion "${r.id}"`;
        if (r.evidence?.kind !== "verify.result")
          return `${where} is a tests criterion on a bug ticket, and may cite only verify.result — the reproduction test failing at base and passing at HEAD — not ${r.evidence?.kind ?? "nothing"}; leave it false otherwise`;
        if (!reproFailToPass(ctx.verify))
          return `${where} is a tests criterion on a bug ticket, but the reproduction test did not fail at base and pass at HEAD (${reproSummary(ctx.verify)}) — that is not evidence the reported bug is fixed; leave it false`;
      }
    }
  }
  return null;
}

/**
 * The live criteria that neither pass nor were waived — what holds delivery. An `after-publish`
 * row never holds it (HOW-59): it cannot be true until publication, which is what it would hold.
 */
export function unmetCriteria(rows: readonly AcceptanceRow[], waived: { has(id: string): boolean }): AcceptanceRow[] {
  return rows.filter((r) => !r.superseded && !r.passes && !waived.has(r.id) && r.check !== "after-publish");
}

/** HOW-59: what this run produced that a criterion could cite — each source's outcome and reason */
export interface EvidenceSources {
  /** `integrity`: HOW-83's findings as one line, present only when the suite was weakened */
  verify?: { outcome: string; reason?: string; integrity?: string; repro?: string };
  screenshots?: { outcome: string; reason?: string };
}

function outcomeOf(v: unknown): { outcome: string; reason?: string; integrity?: string; repro?: string } | undefined {
  if (!isObj(v) || typeof v.outcome !== "string") return undefined;
  const weakened = integrityFindings(v);
  return {
    outcome: v.outcome,
    ...(typeof v.reason === "string" ? { reason: v.reason } : {}),
    ...(weakened.length ? { integrity: integritySummary(weakened) } : {}),
    // HOW-85: present only when a reproduction was required and the pair did not hold
    ...(reproRequired(v) && !reproFailToPass(v) ? { repro: reproSummary(v) } : {}),
  };
}

/** HOW-59: the latest verify:run and evidence:screenshot outcomes in the run's log */
export function evidenceSources(events: readonly LoggedEvent[]): EvidenceSources {
  const latest = (key: string) => {
    const e = events.findLast((x) => x.type === "node-finished" && x.status === "succeeded" && key in x.writes);
    return e?.type === "node-finished" ? outcomeOf(e.writes[key]) : undefined;
  };
  const verify = latest("verify.result");
  const screenshots = latest("evidence.items");
  return { ...(verify ? { verify } : {}), ...(screenshots ? { screenshots } : {}) };
}

/**
 * HOW-59: why THIS run cannot prove a row, or null when it could. A test-shaped row needs a
 * verify run that actually ran; a screen-shaped one needs captured screens; a human judgement
 * never has evidence. "Could not" is not "did not": a red suite is a real failure, not this.
 */
export function unprovable(row: AcceptanceRow, sources: EvidenceSources): string | null {
  switch (row.check) {
    case "human":
      return "only a human can judge it";
    case "tests":
      return sources.verify?.outcome === "not-checked"
        ? `it needs the tests, and the tests were never run (${sources.verify.reason ?? "verify: not-checked"})`
        : null;
    case "screenshot":
      return sources.screenshots?.outcome === "not-checked" || sources.screenshots?.outcome === "failed"
        ? `it needs a screenshot, and none was captured (${sources.screenshots.reason ?? `evidence: ${sources.screenshots.outcome}`})`
        : null;
    default:
      return null;
  }
}

/** HOW-51: the criteria an operator waived, by id — from `acceptance-waived` decision events */
export function waivedCriteria(events: readonly LoggedEvent[]): Map<string, { reason: string; at: string }> {
  const out = new Map<string, { reason: string; at: string }>();
  for (const e of events) if (e.type === "acceptance-waived" && !out.has(e.criterion_id)) out.set(e.criterion_id, { reason: e.reason, at: e.ts });
  return out;
}

/** HOW-51: the latest acceptance list in the run, and which node@visit wrote it — or null */
export function latestAcceptance(events: readonly LoggedEvent[]): { rows: AcceptanceRow[]; node: string; visit: number; at: string } | null {
  const e = events.findLast((x) => x.type === "node-finished" && x.status === "succeeded" && ACCEPTANCE_KEY in x.writes);
  if (!e || e.type !== "node-finished") return null;
  const rows = asAcceptance(e.writes[ACCEPTANCE_KEY]);
  return rows ? { rows, node: e.node, visit: e.visit, at: e.ts } : null;
}

/**
 * HOW-72: the live rows this run did not prove — not superseded, not passing, not waived —
 * each with a short plain-words reason. Unlike `unmetCriteria` it INCLUDES `after-publish`
 * rows: they are not met at publish either, and the PR should say they are checked later.
 * Whether a row could never be proved is `unprovable()`'s decision, so "cannot prove" keeps
 * one definition; only the wording here is shorter, because it is read in a PR description.
 * The engine (the publish suffix), and through its log the viewer, both read it from here.
 */
export function notProven(rows: readonly AcceptanceRow[], waived: { has(id: string): boolean }, sources: EvidenceSources): NotProven[] {
  return rows
    .filter((r) => !r.superseded && !r.passes && !waived.has(r.id))
    .map((r) => ({ id: r.id, text: r.text, reason: notProvenReason(r, sources) }));
}

function notProvenReason(row: AcceptanceRow, sources: EvidenceSources): string {
  if (row.check === "after-publish") return "checked after publish";
  // HOW-83: a tests row (or one from before HOW-59, which may be one) over a weakened suite
  if ((row.check === "tests" || row.check === undefined) && sources.verify?.integrity) return `the tests were weakened: ${sources.verify.integrity}`;
  // HOW-85: a bug ticket whose reproduction did not fail at base and pass at HEAD
  if ((row.check === "tests" || row.check === undefined) && sources.verify?.repro)
    return `no reproduction test failed at base and passed at HEAD: ${sources.verify.repro}`;
  if (unprovable(row, sources) !== null) {
    if (row.check === "human") return "only a human can judge it";
    if (row.check === "tests") return "no tests ran in this run";
    if (row.check === "screenshot") return "no screenshot was captured";
  }
  return "the reviewer found no evidence for it";
}

/**
 * HOW-72: does this step disclose the unmet criteria? An agent step that READS `acceptance`
 * without writing it — in the built-ins exactly the publish steps (delivery.publish,
 * stacked.publish), because the criteria step and the evaluator both write it. Reading the
 * contract is already the declaration that a step acts on it, so no flag is needed.
 */
export function disclosesAcceptance(kind: string, reads: readonly string[], writes: readonly string[]): boolean {
  return kind === "agent" && reads.includes(ACCEPTANCE_KEY) && !writes.includes(ACCEPTANCE_KEY);
}
