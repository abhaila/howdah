/**
 * HOW-82 — `pr:auto-merge`: the harness, not an agent, turns on the forge's own auto-merge, and
 * only on an open PR whose base is the default branch. Never a direct merge (no `gh pr merge` at
 * all, and a mergeable-now PR is skipped), never on a stacked PR, never re-enabled after a human
 * switched it off, and a refusal leaves the PR for a human rather than failing the run.
 */
import { describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { autoMergeBuiltinExecutor, isAutoMergeBuiltin, type AutoMergeBuiltinOpts } from "./auto-merge";
import { decideAutoMerge, mergeMethodEnum, type AutoMergePr } from "../../core/auto-merge";
import { ForgeUnreachableError } from "./git";
import { EventLog } from "../../log/write";
import type { EffectsHandle } from "../run";

const def = { kind: "command", run: "pr:auto-merge", reads: ["publication_summary"], writes: {} } as any;
const PR1 = "https://github.com/o/r/pull/1";
const PR2 = "https://github.com/o/r/pull/2";
const pr = (over: Partial<AutoMergePr> = {}): AutoMergePr => ({ id: "PR_1", url: PR1, state: "OPEN", baseRefName: "main", autoMerge: false, mergeState: "BLOCKED", ...over });

function harness(prs: Record<string, AutoMergePr | null>, opts: { refuse?: string; repoView?: AutoMergeBuiltinOpts["repoView"] } = {}) {
  const enabled: Array<{ id: string; method: string }> = [];
  const effects: Array<[string, string, unknown?]> = [];
  const done = new Set<string>();
  const log = new EventLog(join(mkdtempSync(join(tmpdir(), "howdah-am-")), "run.jsonl"));
  let visitNow = 1;
  // what the engine's handle does (engine/run.ts execute): the proof goes into the log
  const handle: EffectsHandle = {
    claim: (e) => { effects.push(["claim", e]); return done.has(e); },
    done: (e, r) => {
      effects.push(["done", e, r]);
      done.add(e);
      log.append({ type: "side-effect-done", node: "delivery.auto_merge", visit: visitNow, attempt_id: `delivery.auto_merge#${visitNow}`, effect: e, result: r });
    },
  };
  const exec = autoMergeBuiltinExecutor({
    repoView: opts.repoView ?? (() => ({ defaultBranch: "main", mergeMethod: "SQUASH" })),
    prView: (_cwd, ref) => {
      if (!(ref in prs)) throw new Error(`unexpected ref ${ref}`);
      return prs[ref]!;
    },
    enable: (_cwd, id, method) => { enabled.push({ id, method }); return opts.refuse ?? null; },
  });
  const run = (reads: Record<string, unknown>, d = def, visit = 1) =>
    (visitNow = visit, exec)({ nodeId: "delivery.auto_merge", def: d, visit, attemptId: `delivery.auto_merge#${visit}`, cwd: "/repo", runId: "r", log, reads, effects: handle });
  const thread = () => log.read().filter((e) => e.type === "chunk").map((e) => (e.type === "chunk" ? e.content : "")).join("");
  return { run, enabled, effects, thread, prs };
}

describe("decideAutoMerge", () => {
  test("open, on the default branch, not yet requested → enable", () => {
    expect(decideAutoMerge(pr(), "main")).toEqual({ enable: true });
  });
  test("a stacked PR, a closed or merged one, or one already requested → not", () => {
    expect(decideAutoMerge(pr({ baseRefName: "howdah/other" }), "main")).toMatchObject({ enable: false, why: expect.stringContaining("human decision") });
    expect(decideAutoMerge(pr({ state: "MERGED" }), "main").enable).toBe(false);
    expect(decideAutoMerge(pr({ state: "CLOSED" }), "main").enable).toBe(false);
    expect(decideAutoMerge(pr({ autoMerge: true }), "main")).toMatchObject({ enable: false, why: expect.stringContaining("already") });
  });
  test("the repo's default merge method, squash when it says none", () => {
    expect(mergeMethodEnum("MERGE")).toBe("MERGE");
    expect(mergeMethodEnum("rebase")).toBe("REBASE");
    expect(mergeMethodEnum("SQUASH")).toBe("SQUASH");
    expect(mergeMethodEnum(undefined)).toBe("SQUASH");
  });
  test("a PR that could merge right now is never asked — queueing would merge it at once", () => {
    for (const mergeState of ["CLEAN", "HAS_HOOKS", "UNSTABLE", "clean"])
      expect(decideAutoMerge(pr({ mergeState }), "main")).toMatchObject({ enable: false, why: expect.stringContaining("could merge right now") });
    for (const mergeState of ["BLOCKED", "BEHIND", "UNKNOWN", "DIRTY", "", "SOME_FUTURE_STATE"])
      expect(decideAutoMerge(pr({ mergeState }), "main")).toEqual({ enable: true });
    // a stacked base is skipped first, whatever its merge state
    expect(decideAutoMerge(pr({ baseRefName: "howdah/x", mergeState: "CLEAN" }), "main")).toMatchObject({ why: expect.stringContaining("human decision") });
  });
  test("dispatch matches the exact built-in only", () => {
    expect(isAutoMergeBuiltin("pr:auto-merge")).toBe(true);
    expect(isAutoMergeBuiltin("pr:auto-merge-now")).toBe(false);
  });
});

describe("pr:auto-merge", () => {
  test("base == default, BLOCKED, no request → the mutation once, claimed and proven", async () => {
    const h = harness({ [PR1]: pr() });
    expect(await h.run({ publication_summary: `Opened ${PR1}` })).toEqual({ status: "succeeded", writes: {} });
    expect(h.enabled).toEqual([{ id: "PR_1", method: "SQUASH" }]);
    expect(h.effects).toEqual([["claim", `auto-merge:${PR1}:1`], ["done", `auto-merge:${PR1}:1`, { enabled: true }]]);
    expect(h.thread()).toContain("auto-merge enabled");
  });

  test("the repository's merge method is used", async () => {
    const h = harness({ [PR1]: pr() }, { repoView: () => ({ defaultBranch: "main", mergeMethod: "REBASE" }) });
    await h.run({ publication_summary: PR1 });
    expect(h.enabled).toEqual([{ id: "PR_1", method: "REBASE" }]);
  });

  test("base is another branch (stacked) → nothing enabled, and the thread says why", async () => {
    const h = harness({ [PR1]: pr({ baseRefName: "howdah/base-slice" }) });
    expect((await h.run({ publication_summary: PR1 })).status).toBe("succeeded");
    expect(h.enabled).toEqual([]);
    expect(h.effects).toEqual([]);
    expect(h.thread()).toContain("merging it is a human decision");
  });

  test("auto-merge already requested → not called again", async () => {
    const h = harness({ [PR1]: pr({ autoMerge: true }) });
    await h.run({ publication_summary: PR1 });
    expect(h.enabled).toEqual([]);
  });

  test("the PR is not open → not called", async () => {
    for (const state of ["MERGED", "CLOSED"] as const) {
      const h = harness({ [PR1]: pr({ state }) });
      await h.run({ publication_summary: PR1 });
      expect(h.enabled).toEqual([]);
    }
  });

  test("the forge refuses → the step SUCCEEDS, nothing is merged, the refusal is on the record", async () => {
    const h = harness({ [PR1]: pr() }, { refuse: "Pull request is in clean status" });
    expect(await h.run({ publication_summary: PR1 })).toEqual({ status: "succeeded", writes: {} });
    // one call, and it was the queueing mutation — no second attempt of any kind
    expect(h.enabled).toEqual([{ id: "PR_1", method: "SQUASH" }]);
    expect(h.effects.at(-1)).toEqual(["done", `auto-merge:${PR1}:1`, { enabled: false, reason: "Pull request is in clean status" }]);
    expect(h.thread()).toContain("left for a human, never merged directly: Pull request is in clean status");
  });

  test("an unreachable forge THROWS ForgeUnreachableError before anything is claimed", async () => {
    const h = harness({ [PR1]: pr() }, { repoView: () => { throw new ForgeUnreachableError("timeout"); } });
    await expect(h.run({ publication_summary: PR1 })).rejects.toBeInstanceOf(ForgeUnreachableError);
    expect(h.effects).toEqual([]);
    expect(h.enabled).toEqual([]);
  });

  test("PRs in deps.prs are never touched (a stacked run's dependencies)", async () => {
    const h = harness({ [PR2]: pr({ id: "PR_2", url: PR2 }) });
    const d = { ...def, reads: ["publication_summary", "deps.prs"] };
    await h.run({ publication_summary: { pr_urls: [PR1, PR2], primary_pr_url: PR2 }, "deps.prs": [PR1] }, d);
    expect(h.enabled).toEqual([{ id: "PR_2", method: "SQUASH" }]);
    expect(h.thread()).toContain("ignoring 1 dependency PR");
  });

  test("a stack of PRs: only the one whose base is the default branch is enabled", async () => {
    const h = harness({ [PR1]: pr(), [PR2]: pr({ url: PR2, baseRefName: "howdah/bottom" }) });
    await h.run({ publication_summary: { pr_urls: [PR1, PR2], primary_pr_url: PR2 } });
    expect(h.enabled).toEqual([{ id: "PR_1", method: "SQUASH" }]);
  });

  test("a re-visit after a proven enable is a no-op by the effect record", async () => {
    const h = harness({ [PR1]: pr() });
    await h.run({ publication_summary: PR1 });
    await h.run({ publication_summary: PR1 }); // same visit retried: the claim answers "done"
    expect(h.enabled).toHaveLength(1);
  });

  test("refused before the forge is touched: a missing read, or a write it cannot produce", async () => {
    const h = harness({ [PR1]: pr() });
    expect(await h.run({ publication_summary: PR1 }, { ...def, reads: [] })).toMatchObject({ status: "failed", reason: expect.stringContaining('reads "publication_summary"') });
    expect(await h.run({ publication_summary: PR1 }, { ...def, writes: { "pr.state": { scope: "per-visit" } } })).toMatchObject({ status: "failed", reason: expect.stringContaining("publishes nothing") });
    expect(h.enabled).toEqual([]);
  });
  test("a clean default-branch PR → no enable call, nothing claimed, the step succeeds and says why", async () => {
    const h = harness({ [PR1]: pr({ mergeState: "CLEAN" }) });
    expect(await h.run({ publication_summary: PR1 })).toEqual({ status: "succeeded", writes: {} });
    expect(h.enabled).toEqual([]);
    expect(h.effects).toEqual([]);
    expect(h.thread()).toContain("could merge right now (CLEAN)");
    expect(h.thread()).toContain("Left for a human");
  });

  test("a human switched auto-merge off after visit 1 enabled it → visit 2 leaves it off", async () => {
    const h = harness({ [PR1]: pr() });
    await h.run({ publication_summary: PR1 }, def, 1);
    expect(h.enabled).toHaveLength(1);
    // the forge now says auto-merge is off (a human disabled it); the repair cycle re-publishes
    await h.run({ publication_summary: PR1 }, def, 2);
    expect(h.enabled).toHaveLength(1);
    expect(h.thread()).toContain("already turned on once for");
    expect(h.thread()).toContain("left as it is");
  });

  test("visit 1 refused or skipped → visit 2 on a BLOCKED PR still enables, exactly once", async () => {
    // refused on visit 1 (proof recorded as enabled:false) → visit 2 asks again
    let refuse: string | null = "Auto merge is not allowed for this repository";
    const calls: string[] = [];
    const exec2 = autoMergeBuiltinExecutor({
      repoView: () => ({ defaultBranch: "main" }),
      prView: () => pr(),
      enable: (_c, id) => { calls.push(id); return refuse; },
    });
    const log = new EventLog(join(mkdtempSync(join(tmpdir(), "howdah-am-")), "run.jsonl"));
    const handle: EffectsHandle = {
      claim: () => false,
      done: (e, res) => log.append({ type: "side-effect-done", node: "delivery.auto_merge", visit: 1, attempt_id: "x", effect: e, result: res }),
    };
    const go = (visit: number) => exec2({ nodeId: "delivery.auto_merge", def, visit, attemptId: `a#${visit}`, cwd: "/repo", runId: "r", log, reads: { publication_summary: PR1 }, effects: handle });
    await go(1);
    refuse = null;
    await go(2);
    expect(calls).toEqual(["PR_1", "PR_1"]);

    // skipped on visit 1 (clean) → visit 2, now BLOCKED, enables exactly once
    const h = harness({ [PR1]: pr({ mergeState: "CLEAN" }) });
    await h.run({ publication_summary: PR1 }, def, 1);
    expect(h.enabled).toEqual([]);
    h.prs[PR1] = pr({ mergeState: "BLOCKED" });
    await h.run({ publication_summary: PR1 }, def, 2);
    expect(h.enabled).toEqual([{ id: "PR_1", method: "SQUASH" }]);
  });
});

describe("pr:auto-merge through a real gh binary (fake gh on PATH)", () => {
  function fakeGh(mergeState: string) {
    const root = mkdtempSync(join(tmpdir(), "howdah-amgh-"));
    const bin = join(root, "bin");
    mkdirSync(bin);
    const argvLog = join(root, "argv.log");
    const pr = JSON.stringify({ id: "PR_kw1", url: PR1, state: "OPEN", baseRefName: "main", autoMergeRequest: null, mergeStateStatus: mergeState });
    writeFileSync(join(bin, "gh"), `#!/bin/sh
printf '%s\n' "$*" >> '${argvLog}'
case "$1 $2" in
  "repo view") echo '{"defaultBranchRef":{"name":"main"},"viewerDefaultMergeMethod":"SQUASH"}' ;;
  "pr view") echo '${pr}' ;;
  "api graphql") echo '{"data":{"enablePullRequestAutoMerge":{"pullRequest":{"autoMergeRequest":{"enabledAt":"2026-12-13T00:00:00Z"}}}}}' ;;
  *) echo "unexpected gh $*" >&2; exit 2 ;;
esac
`);
    chmodSync(join(bin, "gh"), 0o755);
    const log = new EventLog(join(root, "run.jsonl"));
    const done: Array<[string, unknown]> = [];
    const effects: EffectsHandle = { claim: () => false, done: (e, r) => { done.push([e, r]); } };
    const run = async () => {
      const prior = process.env.PATH;
      process.env.PATH = `${bin}:${prior ?? ""}`;
      try {
        return await autoMergeBuiltinExecutor()({
          nodeId: "delivery.auto_merge", def, visit: 1, attemptId: "delivery.auto_merge#1", cwd: root, runId: "r", log,
          reads: { publication_summary: PR1 }, effects,
        });
      } finally {
        process.env.PATH = prior;
      }
    };
    const calls = () => readFileSync(argvLog, "utf8").trim().split("\n");
    return { run, calls, done };
  }

  test("BLOCKED: the only write is `gh api graphql` with enablePullRequestAutoMerge; `pr merge` never runs", async () => {
    const g = fakeGh("BLOCKED");
    expect(await g.run()).toEqual({ status: "succeeded", writes: {} });
    const calls = g.calls();
    expect(calls.some((c) => /\bpr merge\b/.test(c))).toBe(false);
    const writes = calls.filter((c) => !c.startsWith("repo view") && !c.startsWith("pr view"));
    expect(writes).toHaveLength(1);
    expect(writes[0]).toStartWith("api graphql");
    expect(writes[0]).toContain("enablePullRequestAutoMerge");
    expect(writes[0]).toContain("id=PR_kw1");
    expect(writes[0]).toContain("m=SQUASH");
    expect(g.done).toEqual([[`auto-merge:${PR1}:1`, { enabled: true }]]);
  });

  test("CLEAN: no `api graphql` call at all, and still no `pr merge`", async () => {
    const g = fakeGh("CLEAN");
    expect(await g.run()).toEqual({ status: "succeeded", writes: {} });
    const calls = g.calls();
    expect(calls.some((c) => c.startsWith("api graphql"))).toBe(false);
    expect(calls.some((c) => /\bpr merge\b/.test(c))).toBe(false);
    expect(g.done).toEqual([]);
  });
});
