/**
 * stack-base-probe — the base check of a stacked run, as a shell step with no agent.
 *
 * A graph step runs it as `bun <path>/tools/stack-base-probe.ts` in the run's worktree.
 * Its last stdout line is the facts JSON the step writes:
 *   { "deps.base_merged": boolean, "deps.restack": boolean, "pr.approved": boolean }
 *
 * - The base comes from the run's own log, not from the PR. GitHub retargets a stacked PR to
 *   the default branch when its base branch is deleted after a merge, so the PR's base is not
 *   proof that the branch was replayed.
 * - The run id is the worktree folder name ($HOWDAH_HOME/repos/<repo>/worktrees/<runId>).
 * - `deps.restack` is true when the base merged, or when it moved and this run's PR is not
 *   approved (the rule of implement-stacked, decision B).
 * - When it cannot read this run's PR, it reports `pr.approved` true: a wrong "not approved"
 *   re-pushes an approved PR and dismisses its approval.
 * - When GitHub cannot say whether the base merged, it reports no restack and logs the error.
 *   The run polls again after its next wait, so a passing forge error does not park it.
 */
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join } from "node:path";

type Facts = { "deps.base_merged": boolean; "deps.restack": boolean; "pr.approved": boolean };

function sh(args: string[]): { code: number; out: string; err: string } {
  const r = Bun.spawnSync(args, { cwd: process.cwd(), stdout: "pipe", stderr: "pipe" });
  return { code: r.exitCode ?? 1, out: r.stdout.toString().trim(), err: r.stderr.toString().trim() };
}

function say(text: string): void {
  console.log(text);
}

/** The branch this run is stacked on now: the last written `deps.base`, else the launch input. */
export function currentBase(logLines: readonly string[]): string {
  let base = "";
  for (const line of logLines) {
    if (!line.trim()) continue;
    let row: Record<string, unknown>;
    try {
      row = JSON.parse(line);
    } catch {
      continue;
    }
    if (row.type === "run-started") {
      const inputs = row.inputs as Record<string, unknown> | undefined;
      if (typeof inputs?.["deps.base"] === "string") base = inputs["deps.base"] as string;
    }
    if (row.type === "node-finished" && row.status === "succeeded") {
      const writes = row.writes as Record<string, unknown> | undefined;
      if (writes && typeof writes["deps.base"] === "string") base = writes["deps.base"] as string;
    }
  }
  return base;
}

function defaultBranch(): string {
  const r = sh(["git", "symbolic-ref", "--short", "refs/remotes/origin/HEAD"]);
  return r.code === 0 && r.out.startsWith("origin/") ? r.out.slice("origin/".length) : "main";
}

function ownPrApproved(): boolean {
  const branch = sh(["git", "rev-parse", "--abbrev-ref", "HEAD"]).out;
  const r = sh(["gh", "pr", "view", branch, "--json", "reviewDecision", "-q", ".reviewDecision"]);
  if (r.code !== 0) {
    say(`cannot read this run's PR for ${branch}; reporting it as approved, so nothing is re-pushed`);
    return true;
  }
  return r.out === "APPROVED";
}

function main(): Facts {
  const none: Facts = { "deps.base_merged": false, "deps.restack": false, "pr.approved": false };
  const runId = basename(process.cwd());
  const home = process.env.HOWDAH_HOME ?? join(homedir(), ".howdah");
  const logPath = join(home, "runs", runId, "run.jsonl");
  if (!existsSync(logPath)) throw new Error(`no run log at ${logPath}: run this step in the run's worktree`);
  const base = currentBase(readFileSync(logPath, "utf8").split("\n"));
  const target = defaultBranch();
  if (!base || base === target) {
    say(`not stacked (base "${base || "none"}"): nothing to check`);
    return none;
  }

  const approved = ownPrApproved();
  const merged = sh(["gh", "pr", "list", "--head", base, "--state", "merged", "--json", "number", "-q", "length"]);
  if (merged.code !== 0) {
    // a forge error is not a reason to park the run: report "no restack" now, and the next poll asks again
    say(`gh pr list failed for the base ${base} (exit ${merged.code}: ${merged.err.slice(0, 300)}); no restack on this poll`);
    return { ...none, "pr.approved": approved };
  }
  if (Number(merged.out) > 0) {
    say(`the base ${base} merged: restack onto ${target}`);
    return { "deps.base_merged": true, "deps.restack": true, "pr.approved": approved };
  }

  if (sh(["git", "fetch", "--quiet", "origin", base]).code !== 0) {
    say(`origin/${base} cannot be fetched and its PR did not merge: no restack`);
    return { ...none, "pr.approved": approved };
  }
  const contains = sh(["git", "merge-base", "--is-ancestor", `origin/${base}`, "HEAD"]).code === 0;
  const restack = !contains && !approved;
  say(`the base ${base} ${contains ? "did not move" : "moved"}; this PR is ${approved ? "" : "not "}approved; restack: ${restack}`);
  return { "deps.base_merged": false, "deps.restack": restack, "pr.approved": approved };
}

if (import.meta.main) console.log(JSON.stringify(main()));
