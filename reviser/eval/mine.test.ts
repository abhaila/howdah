/**
 * HOW-100: the golden-set miner over a fixture home — the workspace filter never reads another
 * workspace's run past its first line, a run's cases land on one side of the split, a mined case
 * has the shape ab.ts runs, and personal details are scrubbed or the case is skipped.
 */
import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mine, personalProblems, renderGolden, splitRuns } from "./mine";
import { loadCases } from "./ab";

const sh = (cwd: string, ...args: string[]) => {
  const r = Bun.spawnSync(args, { cwd, stdout: "pipe", stderr: "pipe", env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" } });
  if (r.exitCode !== 0) throw new Error(new TextDecoder().decode(r.stderr));
  return new TextDecoder().decode(r.stdout).trim();
};
const commit = (cwd: string, msg: string) => {
  sh(cwd, "git", "add", "-A");
  sh(cwd, "git", "-c", "commit.gpgsign=false", "commit", "-q", "-m", msg);
  return sh(cwd, "git", "rev-parse", "HEAD");
};

function fixture() {
  const root = mkdtempSync(join(tmpdir(), "howdah-mine-"));
  const repo = join(root, "repo");
  const other = join(root, "other");
  mkdirSync(repo);
  mkdirSync(other);
  sh(repo, "git", "init", "-q", "-b", "main");
  writeFileSync(join(repo, "a.txt"), "one\n");
  const base = commit(repo, "base");
  sh(repo, "git", "checkout", "-q", "-b", "work");
  writeFileSync(join(repo, "a.txt"), "two\n");
  const h1 = commit(repo, "first try");
  writeFileSync(join(repo, "a.txt"), "three\n");
  const h2 = commit(repo, "after review");
  sh(repo, "git", "checkout", "-q", "main");
  writeFileSync(join(repo, "a.txt"), "three\n");
  mkdirSync(join(repo, "t"));
  writeFileSync(join(repo, "t", "a.test.ts"), "// merged test\n");
  const squash = commit(repo, "the feature (#5)");

  const home = join(root, "home");
  mkdirSync(join(home, "runs"), { recursive: true });
  writeFileSync(join(home, "config.json"), JSON.stringify({ repos: { mine: { path: repo, verifyCommand: "bun test" }, other: { path: other } } }));
  const lines = (events: object[]) => events.map((e, i) => JSON.stringify({ seq: i + 1, ts: "2026-12-01T00:00:00Z", ...e })).join("\n") + "\n";
  const R = "implement-ticket-aaa";
  mkdirSync(join(home, "runs", R));
  writeFileSync(
    join(home, "runs", R, "run.jsonl"),
    lines([
      { type: "run-started", graph: "implement-ticket", inputs: { goal: "add it", work: "see /Users/jdoe/x and https://linear.app/janes/issue/HOW-1 — jdoe" }, cwd: repo },
      { type: "node-finished", node: "implementation.plan", visit: 1, status: "succeeded", writes: { implementation_plan: "the plan" } },
      { type: "node-finished", node: "implementation.implement", visit: 1, status: "succeeded", writes: { implementation_summary: "did it" } },
      { type: "reconciled", node: "implementation.local_review", git: { repo: true, head: h1, uncommitted: 0 }, disagreements: [] },
      { type: "node-started", node: "implementation.local_review", visit: 1, attempt_id: "x" },
      { type: "prompt-rendered", node: "implementation.local_review", visit: 1, prompt: "ticket.local_review", prompt_version: 1, rendered_hash: "h", context_read: {} },
      { type: "node-finished", node: "implementation.local_review", visit: 1, status: "succeeded", writes: { review_verdict: "reject", review_findings: ["wrong"] } },
      { type: "reconciled", node: "implementation.local_review", git: { repo: true, head: h2, uncommitted: 0 }, disagreements: [] },
      { type: "node-started", node: "implementation.local_review", visit: 2, attempt_id: "y" },
      { type: "node-finished", node: "implementation.local_review", visit: 2, status: "succeeded", writes: { review_verdict: "pass", review_findings: [] } },
      { type: "node-finished", node: "delivery.publish", visit: 1, status: "succeeded", writes: { publication_summary: { pr_url: "https://github.com/someone/repo/pull/5" } } },
      { type: "node-finished", node: "delivery.probe_pr", visit: 1, status: "succeeded", writes: { "pr.state": "MERGED" } },
    ]),
  );
  // another workspace's run: a valid first line, then garbage that would throw if it were ever read
  mkdirSync(join(home, "runs", "implement-ticket-zzz"));
  writeFileSync(join(home, "runs", "implement-ticket-zzz", "run.jsonl"), JSON.stringify({ seq: 1, ts: "t", type: "run-started", graph: "g", inputs: { goal: "secret jane@x.io" }, cwd: other }) + "\n{{ not json\n" + JSON.stringify({ seq: 3, ts: "t", type: "run-finished", outcome: "success" }) + "\n");
  return { home, repo, base, h1, h2, squash, R };
}

describe("HOW-100 mine", () => {
  const ctx = { names: ["jdoe", "jane"] };

  test("mines a builder case and a reject + control pair from one run; never reads the other workspace", () => {
    const f = fixture();
    const r = mine({ home: f.home, workspace: "mine", repo: f.repo, mainRef: "main", scrub: ctx });
    expect(r.runsRead).toBe(1);
    expect(r.otherWorkspace).toBe(1);
    expect(r.candidates.some((c) => c.run === "implement-ticket-zzz")).toBe(false);
    expect(r.cases.map((c) => `${c.family}/${c.name}`).sort()).toEqual(["implement/aaa", "local-review/aaa-v1-reject", "local-review/aaa-v2-pass"]);

    const builder = r.cases.find((c) => c.family === "implement")!.case as any;
    expect(builder.repo.sha).toBe(f.base);
    expect(builder.oracle.fromCommit).toEqual({ sha: f.squash, paths: ["t/a.test.ts"] });
    expect(builder.inputs.work).toBe("see ~/x and https://linear.app/<workspace>/issue/HOW-1 — <user>");

    const reject = r.cases.find((c) => c.name === "aaa-v1-reject")!;
    expect((reject.case as any).repo.sha).toBe(f.base);
    expect((reject.case as any).oracle).toEqual({ kind: "review", node: "implementation.local_review", expect: "reject", verdict_only: true });
    expect((reject.case as any).inputs.implementation_plan).toBe("the plan");
    expect(reject.files["change.diff"]).toContain("+two");

    // one run → one side; the rendered set is personal-free and loads through ab.ts
    const sides = new Set(r.cases.map((c) => (c.case as any).split));
    expect(sides.size).toBe(1);
    const files = renderGolden(r, "mine");
    expect(personalProblems(files, ctx)).toEqual([]);
    expect(files["MINED.md"]).toContain("never read): 1");
    const out = mkdtempSync(join(tmpdir(), "howdah-mine-out-"));
    for (const [p, c] of Object.entries(files)) {
      mkdirSync(join(out, p, ".."), { recursive: true });
      writeFileSync(join(out, p), c);
    }
    expect(loadCases(join(out, "local-review")).map((c) => c.name)).toEqual(["aaa-v1-reject", "aaa-v2-pass"]);
  });

  test("a patch carrying a personal detail is skipped, never edited", () => {
    const f = fixture();
    const r = mine({ home: f.home, workspace: "mine", repo: f.repo, mainRef: "main", scrub: { names: ["three"] } });
    expect(r.cases.some((c) => c.name === "aaa-v2-pass")).toBe(false);
    expect(r.candidates.find((c) => c.what === "review @2 (pass)")!.why).toContain("never edited");
  });

  test("an unknown workspace is refused", () => {
    const f = fixture();
    expect(() => mine({ home: f.home, workspace: "nope", scrub: ctx })).toThrow(/not in/);
  });

  test("the split is by run, deterministic, and never leaves a side empty", () => {
    const runs = ["r1", "r2", "r3", "r4", "r5", "r6"];
    const a = splitRuns(runs, 0.5);
    expect(splitRuns([...runs].reverse(), 0.5)).toEqual(a);
    expect([...a.heldout, ...a.train].sort()).toEqual(runs);
    expect(splitRuns(runs, 0).heldout.length).toBe(1);
    expect(splitRuns(runs, 1).train.length).toBe(1);
    // adding a run never moves another across
    const b = splitRuns([...runs, "r7"], 0.5);
    for (const r of a.heldout) expect(b.heldout).toContain(r);
  });
});
