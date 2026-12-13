/**
 * HOW-82: the `pr:auto-merge` built-in's contract — node-free, because core/graph-spec.ts lists
 * it in COMMAND_BUILTINS for the builder, and the decision is pure so it is tested without gh.
 *
 * Enabling auto-merge used to be a sentence in delivery.publish ("enable auto-merge only on a PR
 * whose base is the repository's default branch"), so an agent ran `gh pr merge --auto` — and an
 * agent that can run that can run `gh pr merge`. Worse, `gh pr merge --auto` on a PR that is
 * mergeable NOW (nothing on its base holds it for checks or approval) merges it at once: that is
 * how a stacked PR collapsed into its unprotected base twice (suffix v10's incidents,
 * #14969/#14971 and #15104/#15102). Now no agent may run `gh pr merge` at all
 * (core/harnesses.ts MERGE_DENY), and this step does the one thing the prompt asked for, by rule:
 * QUEUE the forge's own auto-merge on an open PR whose base is the default branch, and nothing
 * else.
 *
 * Two guards keep "queue" from ever becoming "merge", so neither alone has to be right:
 *  - this rule refuses a PR whose `mergeStateStatus` says it would merge at once (MERGE_NOW), and
 *  - the executor never shells to `gh pr merge`; it calls the `enablePullRequestAutoMerge`
 *    mutation, which only ever queues and refuses a mergeable-now PR ("clean status").
 */

export const AUTO_MERGE_BUILTIN = "pr:auto-merge";
export const AUTO_MERGE_NODE = "delivery.auto_merge";
/** the publish's summary names the PRs; it publishes nothing (what it did is in the transcript) */
export const AUTO_MERGE_READS = ["publication_summary"] as const;
export const AUTO_MERGE_PRODUCES = [] as const;

/** what the step needs to know about one PR, as `gh pr view` reports it */
export interface AutoMergePr {
  /** the GraphQL node id the mutation addresses */
  id: string;
  url: string;
  state: "OPEN" | "MERGED" | "CLOSED";
  baseRefName: string;
  /** the forge already has an auto-merge request on it */
  autoMerge: boolean;
  /** `mergeStateStatus`: CLEAN, BLOCKED, BEHIND, … — "" when the forge did not say */
  mergeState: string;
}

/**
 * Merge states in which the PR could be merged right now, so queueing auto-merge would merge it
 * at once. A state not listed (BLOCKED, BEHIND, UNKNOWN, DIRTY, a future value) is NOT treated as
 * mergeable-now; the mutation is still the second guard.
 */
export const MERGE_NOW_STATES: readonly string[] = ["CLEAN", "HAS_HOOKS", "UNSTABLE"];

export type AutoMergeDecision = { enable: true } | { enable: false; why: string };

/**
 * Enable auto-merge on this PR? Only an open PR, based on the default branch, that does not have
 * it already and that would not merge the moment it is asked. A PR on another PR's branch is a
 * stack: merging it is a human decision, always.
 */
export function decideAutoMerge(pr: AutoMergePr, defaultBranch: string): AutoMergeDecision {
  if (pr.state !== "OPEN") return { enable: false, why: `${pr.url} is ${pr.state.toLowerCase()} — nothing to enable` };
  if (pr.baseRefName !== defaultBranch)
    return { enable: false, why: `${pr.url} is based on ${pr.baseRefName}, not ${defaultBranch} — a stacked PR; merging it is a human decision` };
  if (pr.autoMerge) return { enable: false, why: `${pr.url} already has auto-merge enabled` };
  if (MERGE_NOW_STATES.includes(pr.mergeState.toUpperCase()))
    return {
      enable: false,
      why: `${pr.url} could merge right now (${pr.mergeState.toUpperCase()}): nothing on ${defaultBranch} holds it for checks or approval, so turning on auto-merge would merge it. Left for a human.`,
    };
  return { enable: true };
}

export type MergeMethod = "MERGE" | "SQUASH" | "REBASE";

/** the mutation's `PullRequestMergeMethod`: the repository's own default merge method, else squash */
export function mergeMethodEnum(method: string | undefined): MergeMethod {
  switch ((method ?? "").toUpperCase()) {
    case "MERGE": return "MERGE";
    case "REBASE": return "REBASE";
    default: return "SQUASH";
  }
}
