/**
 * A review of repairs judges only what the repairs changed (core/graph.ts `reviewsWorkOf`).
 *
 * Derived from the log, never cached: the scope starts at the commit the EARLIEST reviewed step
 * started from since this review step last judged (its last succeeded visit — a visit that
 * failed before answering judged nothing). The commit is the `reconciled` probe the engine
 * logged before that step's `node-started`, so a streak of repair visits (one timed out, the
 * next continued) is one scope, and a jump straight into the review with no repair since the
 * last verdict yields none — no briefing rather than a guessed range. Logged on the render as
 * `repair_scope`, so prompts/library.ts rebuilds the same words.
 *
 * HOW-87: a repair may REBASE (delivery.resolve_conflicts prefers it), after which the start
 * commit is no longer an ancestor of HEAD and `git diff <start>` carries every upstream commit
 * the rebase pulled in. Whether that happened is a fact about git now, not about the log, so it
 * is OBSERVED at render (`rebaseOf`: `merge-base --is-ancestor`, then the merge-bases of the
 * start and of HEAD with the run's target) and logged on `repair_scope.rebase` beside the scope
 * — reconstruction re-words it from the log and never re-asks git. The start commit itself
 * stays derived. When git cannot answer, or no target resolves, the scope is returned
 * unchanged: the v9 wording, never a guessed range.
 */
import { dirname } from "node:path";
import type { LoggedEvent } from "../log/events";
import type { RepairScope } from "../core/template";
import { remoteDefaultBranch, revParse, sh, trackedBaseRef } from "./executors/git";
import { readWorktreeRecord } from "./executors/worktree-record";

/**
 * The git the engine observed just before the `node-started` at `startIndex` — the `reconciled`
 * probe logged for that node between the previous `node-started` and this one. Undefined when
 * no such probe exists (no reconciler, or a log written before it). Shared with HOW-75's
 * `repair:changed` (engine/executors/repair-check.ts), so "where did this step start" is
 * derived one way.
 */
export function startObservation(events: readonly LoggedEvent[], startIndex: number): Extract<LoggedEvent, { type: "reconciled" }>["git"] | undefined {
  const start = events[startIndex];
  if (start?.type !== "node-started") return undefined;
  for (let i = startIndex - 1; i >= 0; i--) {
    const e = events[i]!;
    if (e.type === "node-started") return undefined;
    if (e.type === "reconciled" && e.node === start.node) return e.git;
  }
  return undefined;
}

export function repairScope(events: readonly LoggedEvent[], reviewNode: string, reviewed: readonly string[]): RepairScope | undefined {
  const judged = events.findLastIndex((e) => e.type === "node-finished" && e.node === reviewNode && e.status === "succeeded");
  const set = new Set(reviewed);
  const since = events.findIndex((e, i) => i > judged && e.type === "node-started" && set.has(e.node));
  if (since === -1) return undefined;
  const start = events[since] as Extract<LoggedEvent, { type: "node-started" }>;
  const git = startObservation(events, since);
  const head = git?.head;
  const branch = git?.branch;
  if (typeof head !== "string" || head === "") return undefined;
  return { node: start.node, visit: start.visit, sha: head, ...(typeof branch === "string" && branch !== "" ? { branch } : {}) };
}

/**
 * HOW-87: the scope with `rebase` filled in when the repair rewrote history under its start
 * commit — `target` is the ref the branch tracks (the worktree's recorded base, else origin's
 * default branch), `oldBase`/`newBase` the merge-bases of the start commit and of HEAD with it.
 * Unchanged when the start is an ancestor of HEAD (an ordinary repair), or when anything cannot
 * be decided.
 */
export function rebaseOf(scope: RepairScope, opts: { cwd: string | undefined; target?: string | undefined }): RepairScope {
  const { cwd } = opts;
  if (cwd === undefined) return scope;
  const anc = sh(["git", "merge-base", "--is-ancestor", scope.sha, "HEAD"], cwd);
  if (anc.code !== 1) return scope; // 0: an ancestor, nothing to explain; anything else: git could not say
  const tracked = opts.target && opts.target !== "HEAD" ? trackedBaseRef(cwd, opts.target) : undefined;
  const target = tracked && revParse(cwd, tracked)
    ? tracked
    : (() => { const d = remoteDefaultBranch(cwd); return d ? `origin/${d.branch}` : undefined; })();
  if (target === undefined) return scope;
  const mergeBase = (a: string): string | null => {
    const r = sh(["git", "merge-base", a, target], cwd);
    return r.code === 0 ? r.stdout.trim() || null : null;
  };
  const oldBase = mergeBase(scope.sha);
  const newBase = mergeBase("HEAD");
  if (oldBase === null || newBase === null) return scope;
  return { ...scope, rebase: { target, oldBase, newBase } };
}

/** What the engine logs as a review's `repair_scope`: derived from the log, then the rebase observed in git. */
export function scopeForReview(
  events: readonly LoggedEvent[], reviewNode: string, reviewed: readonly string[],
  opts: { cwd: string | undefined; logPath: string },
): RepairScope | undefined {
  const scope = repairScope(events, reviewNode, reviewed);
  if (scope === undefined) return undefined;
  return rebaseOf(scope, { cwd: opts.cwd, target: readWorktreeRecord(dirname(opts.logPath))?.base });
}
