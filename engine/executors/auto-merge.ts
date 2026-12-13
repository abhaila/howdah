/**
 * `pr:auto-merge` — HOW-82's deterministic step: after every publish, QUEUE the FORGE'S OWN
 * auto-merge (which waits for required checks, approvals and the merge queue) on each PR of this
 * run whose base is the repository's default branch. The rule is core/auto-merge.ts
 * decideAutoMerge; this file is the gh half.
 *
 * Why a step after publish, and not part of `probe:pr`: the probe polls every five minutes, so it
 * would re-enable an auto-merge a human switched off, and it would enable it on a stacked PR the
 * moment `git:restack` retargets it onto the default branch — turning a human decision into an
 * automatic one. After publish is exactly where the publish agent used to do it. For the same
 * reason a repair cycle (re-publish → this step again) does not re-enable it either: once this
 * run has turned auto-merge ON for a PR — read from the log, never a sidecar — a later visit
 * leaves that PR alone. A refusal or a skip is not final, so a repository that gains branch
 * protection mid-run is still served on the next publish.
 *
 * What it never does: merge. `gh pr merge --auto` is forbidden here as it is to every agent
 * (core/harnesses.ts MERGE_DENY): on a PR that is mergeable NOW it merges at once — suffix v10's
 * incidents, a stacked PR collapsing into an unprotected base. So there are two guards:
 *  1. decideAutoMerge skips a PR whose `mergeStateStatus` is CLEAN / HAS_HOOKS / UNSTABLE — it
 *     would merge the moment it was asked — and leaves it for a human;
 *  2. the write is the GraphQL `enablePullRequestAutoMerge` mutation, never `gh pr merge`: the
 *     API only ever queues, and answers a mergeable-now PR (a race after the read) with an error.
 * A forge that refuses (auto-merge disabled on the repo, "clean status") is noted and the step
 * SUCCEEDS with the PR left for a human. Publication already happened; a PR waiting on a person
 * is the safe failure.
 *
 * Exactly-once: the observed `autoMergeRequest` makes a re-visit a no-op, and the write is
 * wrapped in `effects.claim/done` keyed by PR and visit, with its outcome — enabled or refused —
 * always recorded as done, so only a death mid-call is ambiguous (and parks for resolve-effect).
 * The reads before the claim throw `ForgeUnreachableError`, which the engine retries (HOW-69,
 * engine/run.ts FORGE_READ_BUILTINS): nothing has been written yet, so a retry is safe.
 */
import { dirname } from "node:path";
import type { AttemptResult, Executor, ExecArgs } from "../run";
import { readWorktreeRecord } from "./worktree-record";
import { ForgeUnreachableError, sh } from "./git";
import { publicationPrRefs } from "./worktree";
import {
  AUTO_MERGE_BUILTIN, AUTO_MERGE_PRODUCES, AUTO_MERGE_READS, decideAutoMerge, mergeMethodEnum, type AutoMergePr, type MergeMethod,
} from "../../core/auto-merge";

export { AUTO_MERGE_BUILTIN } from "../../core/auto-merge";

export function isAutoMergeBuiltin(run: string): boolean {
  return run.trim() === AUTO_MERGE_BUILTIN;
}

/** the repository's default branch and the viewer's default merge method; unreachable THROWS */
export type RepoMergeView = (cwd: string) => { defaultBranch: string; mergeMethod?: string };
/** one PR as the rule needs it; null = no such PR; unreachable THROWS */
export type AutoMergePrView = (cwd: string, ref: string) => AutoMergePr | null;
/** the `enablePullRequestAutoMerge` mutation on a PR node id; the forge's refusal text, or null when it was enabled */
export type EnableAutoMerge = (cwd: string, prNodeId: string, method: MergeMethod) => string | null;

/** the one write: queue auto-merge. The API never merges here — it refuses a mergeable-now PR. */
export const ENABLE_AUTO_MERGE_MUTATION =
  "mutation($id:ID!,$m:PullRequestMergeMethod!){enablePullRequestAutoMerge(input:{pullRequestId:$id,mergeMethod:$m}){pullRequest{autoMergeRequest{enabledAt}}}}";

const unreachable = (r: { code: number; stderr: string }, what: string) =>
  new ForgeUnreachableError(r.stderr.trim().slice(0, 200) || `${what} exited ${r.code}`);

export const ghRepoMergeView: RepoMergeView = (cwd) => {
  const r = sh(["gh", "repo", "view", "--json", "defaultBranchRef,viewerDefaultMergeMethod"], cwd, 60_000);
  if (r.code !== 0) throw unreachable(r, "gh repo view");
  let j: { defaultBranchRef?: { name?: string }; viewerDefaultMergeMethod?: string };
  try {
    j = JSON.parse(r.stdout);
  } catch {
    throw new ForgeUnreachableError(`gh repo view answered something that is not JSON: ${r.stdout.trim().slice(0, 120)}`);
  }
  const defaultBranch = j.defaultBranchRef?.name ?? "";
  if (!defaultBranch) throw new ForgeUnreachableError("gh repo view reported no default branch");
  return { defaultBranch, ...(j.viewerDefaultMergeMethod ? { mergeMethod: j.viewerDefaultMergeMethod } : {}) };
};

export const ghAutoMergePrView: AutoMergePrView = (cwd, ref) => {
  const r = sh(["gh", "pr", "view", ref, "--json", "id,url,state,baseRefName,autoMergeRequest,mergeStateStatus"], cwd, 60_000);
  if (r.code !== 0) {
    if (/no pull requests? found/i.test(r.stderr + r.stdout)) return null;
    throw unreachable(r, "gh pr view");
  }
  let j: { id?: string; url: string; state: string; baseRefName: string; autoMergeRequest?: unknown; mergeStateStatus?: string };
  try {
    j = JSON.parse(r.stdout);
  } catch {
    throw new ForgeUnreachableError(`gh pr view answered something that is not JSON: ${r.stdout.trim().slice(0, 120)}`);
  }
  const state = j.state === "MERGED" || j.state === "CLOSED" ? j.state : "OPEN";
  return {
    id: j.id ?? "",
    url: j.url,
    state,
    baseRefName: j.baseRefName,
    autoMerge: j.autoMergeRequest !== null && j.autoMergeRequest !== undefined,
    mergeState: j.mergeStateStatus ?? "",
  };
};

export const ghEnableAutoMerge: EnableAutoMerge = (cwd, prNodeId, method) => {
  // never `gh pr merge --auto`: on a mergeable-now PR that merges at once (see the header)
  const r = sh(["gh", "api", "graphql", "-f", `query=${ENABLE_AUTO_MERGE_MUTATION}`, "-F", `id=${prNodeId}`, "-F", `m=${method}`], cwd, 60_000);
  if (r.code !== 0) return (r.stderr.trim() || r.stdout.trim() || `gh exited ${r.code}`).slice(0, 300);
  try {
    const j = JSON.parse(r.stdout) as {
      data?: { enablePullRequestAutoMerge?: { pullRequest?: { autoMergeRequest?: unknown } } };
      errors?: Array<{ message?: string }>;
    };
    if (j.data?.enablePullRequestAutoMerge?.pullRequest?.autoMergeRequest) return null;
    const why = (j.errors ?? []).map((e) => e.message).filter(Boolean).join("; ");
    return (why || `the forge answered without an auto-merge request: ${r.stdout.trim()}`).slice(0, 300);
  } catch {
    return `the forge answered something that is not JSON: ${r.stdout.trim().slice(0, 200)}`;
  }
};

/**
 * Has this run already turned auto-merge ON for `url`, on any earlier visit of this node? Derived
 * from the log's `side-effect-done` proofs — only an `enabled: true` outcome counts, so a refusal
 * or a skip never blocks a later visit.
 */
export function enabledBefore(log: ExecArgs["log"], nodeId: string, url: string): boolean {
  const prefix = `auto-merge:${url}:`;
  return log.read().some((e) =>
    e.type === "side-effect-done" && e.node === nodeId && e.effect.startsWith(prefix) &&
    typeof e.result === "object" && e.result !== null && (e.result as { enabled?: unknown }).enabled === true);
}

export interface AutoMergeBuiltinOpts {
  repoView?: RepoMergeView;
  prView?: AutoMergePrView;
  enable?: EnableAutoMerge;
}

type Failed = AttemptResult & { status: "failed" };
const failed = (reason: string): Failed => ({ status: "failed", writes: {}, reason });

export function autoMergeBuiltinExecutor(opts: AutoMergeBuiltinOpts = {}): Executor {
  return async (args) => {
    const { def, nodeId, visit, log, reads, effects, cwd } = args;
    if (def.kind !== "command") throw new Error(`${AUTO_MERGE_BUILTIN} on a non-command node`);
    const refused = precheck(def);
    if (refused) return refused;

    let index = 0;
    const chunk = (kind: "tool_call" | "tool_result" | "text", content: string) =>
      log.append({ type: "chunk", node: nodeId, visit, turn: 1, index: index++, kind, content: `${content}\n` });
    const record = readWorktreeRecord(dirname(log.path));
    const repo = record?.repo ?? cwd;
    if (!repo) return failed(`${AUTO_MERGE_BUILTIN} needs a repository to work in, and this run has none`);

    // the same rule as probe:pr: a stacked run's summary may cite the PRs it is stacked on —
    // those are its dependencies', never this run's to touch
    const foreign = new Set(Array.isArray(reads["deps.prs"]) ? (reads["deps.prs"] as unknown[]).filter((u): u is string => typeof u === "string") : []);
    const refs = publicationPrRefs(reads.publication_summary).filter((r) => !foreign.has(r));
    if (foreign.size) chunk("text", `ignoring ${foreign.size} dependency PR${foreign.size === 1 ? "" : "s"} (deps.prs)`);
    const prRefs = refs.length > 0 ? refs : record?.branch ? [record.branch] : [];
    if (prRefs.length === 0) {
      chunk("text", "the publish named no PR and this run has no branch — nothing to enable auto-merge on");
      return { status: "succeeded", writes: {} };
    }

    // every read first, so an unreachable forge throws before anything is claimed or written
    chunk("tool_call", "gh repo view --json defaultBranchRef,viewerDefaultMergeMethod");
    const { defaultBranch, mergeMethod } = (opts.repoView ?? ghRepoMergeView)(repo);
    const method = mergeMethodEnum(mergeMethod);
    chunk("tool_result", `default branch ${defaultBranch}; merge method ${method.toLowerCase()}`);
    const prs: AutoMergePr[] = [];
    for (const ref of prRefs) {
      chunk("tool_call", `gh pr view ${ref}`);
      const pr = (opts.prView ?? ghAutoMergePrView)(repo, ref);
      if (pr === null) {
        chunk("tool_result", `no PR for "${ref}" — nothing to enable`);
        continue;
      }
      chunk("tool_result", `${pr.state} ${pr.url} → ${pr.baseRefName}${pr.mergeState ? ` [${pr.mergeState}]` : ""}${pr.autoMerge ? " (auto-merge on)" : ""}`);
      prs.push(pr);
    }

    for (const pr of prs) {
      if (enabledBefore(log, nodeId, pr.url)) {
        chunk("text", `auto-merge was already turned on once for ${pr.url} in this run; a human may have switched it off since, so it is left as it is`);
        continue;
      }
      const decision = decideAutoMerge(pr, defaultBranch);
      if (!decision.enable) {
        chunk("text", decision.why);
        continue;
      }
      if (!pr.id) {
        chunk("text", `the forge reported no node id for ${pr.url}, so auto-merge cannot be queued — left for a human`);
        continue;
      }
      const effect = `auto-merge:${pr.url}:${visit}`;
      if (effects.claim(effect)) {
        chunk("text", `auto-merge was already enabled on ${pr.url} (${effect})`);
        continue;
      }
      chunk("tool_call", `enablePullRequestAutoMerge ${pr.url} (${method.toLowerCase()})`);
      const error = (opts.enable ?? ghEnableAutoMerge)(repo, pr.id, method);
      effects.done(effect, error === null ? { enabled: true } : { enabled: false, reason: error });
      chunk(
        "tool_result",
        error === null
          ? `auto-merge enabled on ${pr.url}: the forge merges it once its required checks, approvals and merge queue allow`
          : `the forge refused auto-merge on ${pr.url} — left for a human, never merged directly: ${error}`,
      );
    }
    return { status: "succeeded", writes: {} };
  };
}

/** The node's declaration, checked before the forge is touched. */
function precheck(def: Extract<ExecArgs["def"], { kind: "command" }>): Failed | null {
  const declared = (def.reads ?? []) as readonly string[];
  for (const key of AUTO_MERGE_READS)
    if (!declared.includes(key))
      return failed(`${AUTO_MERGE_BUILTIN} reads "${key}", which this node does not declare (it declares: ${declared.join(", ") || "nothing"})`);
  const producible = AUTO_MERGE_PRODUCES as readonly string[];
  const wrong = Object.keys(def.writes ?? {}).filter((k) => !producible.includes(k));
  if (wrong.length) return failed(`${AUTO_MERGE_BUILTIN} publishes nothing — it cannot produce ${wrong.join(", ")}`);
  return null;
}
