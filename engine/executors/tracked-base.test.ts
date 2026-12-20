/**
 * A stacked worktree records its base as a bare branch name (`feat-a`). The worktree was built
 * from `origin/feat-a`, so every later reader must resolve the name the same way: a stale LOCAL
 * branch of that name in the operator's clone must not decide the merge-base.
 */
import { describe, expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sh } from "./git";
import { trackedBaseRef } from "./git";
import { resolveBase } from "./verify";

function git(dir: string, ...args: string[]): string {
  const r = sh(["git", ...args], dir);
  if (r.code !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
  return r.stdout.trim();
}

function commit(dir: string, file: string, text: string): string {
  writeFileSync(join(dir, file), text);
  git(dir, "add", file);
  git(dir, "-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "-q", "-m", file);
  return git(dir, "rev-parse", "HEAD");
}

/** origin has main and feat-a; the clone has a stale local feat-a and a run branch on origin/feat-a */
function stackedClone() {
  const origin = mkdtempSync(join(tmpdir(), "howdah-tracked-origin-"));
  git(origin, "init", "-q", "-b", "main");
  const root = commit(origin, "a.txt", "1");
  git(origin, "checkout", "-q", "-b", "feat-a");
  const featTip = commit(origin, "b.txt", "2");
  git(origin, "checkout", "-q", "main");
  const clone = mkdtempSync(join(tmpdir(), "howdah-tracked-clone-"));
  git(clone, "clone", "-q", origin, ".");
  git(clone, "branch", "feat-a", root); // stale: the local branch never moved past the root
  git(clone, "checkout", "-q", "-b", "run", "origin/feat-a");
  commit(clone, "c.txt", "3");
  return { clone, root, featTip };
}

describe("a stacked base resolves to its remote-tracking branch", () => {
  test("trackedBaseRef prefers origin/<branch> for a bare name, and keeps every other ref", () => {
    const { clone } = stackedClone();
    expect(trackedBaseRef(clone, "feat-a")).toBe("origin/feat-a");
    expect(trackedBaseRef(clone, "origin/main")).toBe("origin/main");
    expect(trackedBaseRef(clone, "HEAD")).toBe("HEAD");
    expect(trackedBaseRef(clone, "no-such-branch")).toBe("no-such-branch");
  });

  test("resolveBase takes the merge-base with origin/feat-a, not with the stale local feat-a", () => {
    const { clone, featTip } = stackedClone();
    const resolved = resolveBase(clone, { path: clone, branch: "run", repo: clone, base: "feat-a", base_sha: featTip });
    expect(resolved).toEqual({ sha: featTip, ref: "origin/feat-a" });
  });
});
