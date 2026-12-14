/**
 * HOW-87: the unit half of the rebase-aware repair scope — `rebaseOf` leaves the scope alone
 * unless git proves the repair rebased, and never guesses a range. Kept apart from
 * engine/repair-scope.test.ts, the reproduction, so that file imports nothing the base commit
 * lacks and loads (and fails on the bug) there.
 */
import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { rebaseOf } from "./repair-scope";

const git = (cwd: string, ...args: string[]) =>
  spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", ...args], { cwd, encoding: "utf8" }).stdout.trim();

describe("HOW-87: rebaseOf leaves the scope alone unless a rebase is proven", () => {
  const scope = { node: "repair", visit: 1, sha: "0".repeat(40) };
  const repo = (): { cwd: string; first: string } => {
    const cwd = mkdtempSync(join(tmpdir(), "howdah-rs87u-"));
    git(cwd, "init", "-q", "-b", "main");
    writeFileSync(join(cwd, "a.txt"), "a\n");
    git(cwd, "add", "-A"); git(cwd, "commit", "-q", "-m", "init");
    return { cwd, first: git(cwd, "rev-parse", "HEAD").trim() };
  };

  test("no cwd → unchanged", () => {
    expect(rebaseOf(scope, { cwd: undefined })).toBe(scope);
  });

  test("a fast-forward repair (the start is an ancestor of HEAD) → unchanged", () => {
    const { cwd, first } = repo();
    writeFileSync(join(cwd, "b.txt"), "b\n");
    git(cwd, "add", "-A"); git(cwd, "commit", "-q", "-m", "fix");
    const s = { ...scope, sha: first };
    expect(rebaseOf(s, { cwd, target: "main" })).toBe(s);
  });

  test("not an ancestor but no target resolves (no origin, no recorded base) → unchanged", () => {
    const { cwd, first } = repo();
    git(cwd, "commit", "-q", "--amend", "-m", "rewritten");
    const s = { ...scope, sha: first };
    expect(spawnSync("git", ["merge-base", "--is-ancestor", first, "HEAD"], { cwd }).status).toBe(1);
    expect(rebaseOf(s, { cwd })).toBe(s);
    expect(rebaseOf(s, { cwd, target: "HEAD" })).toBe(s);
  });

  test("git cannot answer (an unknown start commit) → unchanged, never a guessed range", () => {
    const { cwd } = repo();
    expect(rebaseOf(scope, { cwd, target: "main" })).toBe(scope);
  });

  test("a recorded base that resolves is the target", () => {
    const { cwd, first } = repo();
    git(cwd, "checkout", "-q", "-b", "feat");
    writeFileSync(join(cwd, "f.txt"), "f\n");
    git(cwd, "add", "-A"); git(cwd, "commit", "-q", "-m", "feat");
    const start = git(cwd, "rev-parse", "HEAD").trim();
    git(cwd, "checkout", "-q", "main");
    writeFileSync(join(cwd, "up.txt"), "u\n");
    git(cwd, "add", "-A"); git(cwd, "commit", "-q", "-m", "up");
    const up = git(cwd, "rev-parse", "HEAD").trim();
    git(cwd, "checkout", "-q", "feat");
    git(cwd, "rebase", "-q", "main");
    expect(rebaseOf({ ...scope, sha: start }, { cwd, target: "main" }).rebase).toEqual({ target: "main", oldBase: first, newBase: up });
  });
});
