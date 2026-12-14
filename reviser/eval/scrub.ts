/**
 * HOW-100: what may leave this machine in a mined eval case. The repo is PUBLIC, so everything the
 * golden-set miner (reviser/eval/mine.ts) writes goes through `scrub`, and the guard test
 * (reviser/eval/golden.test.ts) runs `findPersonal` over every committed golden file.
 *
 *   absolute home paths   /Users/<x>/…, /home/<x>/…     → ~/…
 *   emails                a@b.c                          → <email>
 *   tokens                ghp_/gho_/ghs_/ghu_/github_pat_, sk-…, xox[abpr]-…, `Bearer …`,
 *                         long secrets after token=/key=/secret=/password=   → <token>
 *   Linear workspace      linear.app/<slug>/             → linear.app/<workspace>/
 *   names                 every name in `ctx.names`      → <user>
 *
 * The names come from the machine at mine time (`localNames`: the OS user, git config user.name
 * and its parts, the email's local part, the origin remote's owner) and are NEVER written into
 * the repo — a list of names to scrub would itself be the leak.
 *
 * A PATCH is never edited: a scrubbed diff would no longer apply, and an edited one is no longer
 * the change that was reviewed. The miner skips any case whose patch `scrub` would change.
 */
import { spawnSync } from "node:child_process";
import { userInfo } from "node:os";

export interface ScrubContext {
  /** personal names to remove; matched case-insensitively at word boundaries */
  names: string[];
}

const HOME_PATH = /\/(?:Users|home)\/[A-Za-z0-9._-]+/g;
const EMAIL = /[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}/g;
const TOKENS: RegExp[] = [
  /\b(?:ghp|gho|ghs|ghu|ghr)_[A-Za-z0-9]{20,}\b/g,
  /\bgithub_pat_[A-Za-z0-9_]{20,}\b/g,
  /\bsk-(?:ant-)?[A-Za-z0-9_-]{20,}\b/g,
  /\bxox[abpr]-[A-Za-z0-9-]{10,}\b/g,
  /\bBearer\s+[A-Za-z0-9._~+/=-]{16,}/g,
  /\b(?:token|api[_-]?key|secret|password)=["']?[A-Za-z0-9._~+/=-]{16,}/gi,
];
const LINEAR = /linear\.app\/(?!<workspace>)[A-Za-z0-9_-]+\//g;

function escape(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function nameRegex(names: readonly string[]): RegExp | null {
  const usable = [...new Set(names.map((n) => n.trim()).filter((n) => n.length >= 3))].sort((a, b) => b.length - a.length);
  if (!usable.length) return null;
  return new RegExp(`(?<![A-Za-z0-9])(?:${usable.map(escape).join("|")})(?![A-Za-z0-9])`, "gi");
}

/** `text` with every personal detail the rules above know replaced */
export function scrub(text: string, ctx: ScrubContext): string {
  let out = text.replace(HOME_PATH, "~").replace(LINEAR, "linear.app/<workspace>/").replace(EMAIL, "<email>");
  for (const t of TOKENS) out = out.replace(t, "<token>");
  const names = nameRegex(ctx.names);
  if (names) out = out.replace(names, "<user>");
  return out;
}

/** every personal detail the rules find in `text` — empty when it is safe to commit */
export function findPersonal(text: string, ctx: ScrubContext): string[] {
  const found: string[] = [];
  const add = (re: RegExp) => {
    for (const m of text.matchAll(new RegExp(re.source, re.flags.includes("g") ? re.flags : re.flags + "g"))) found.push(m[0]);
  };
  add(HOME_PATH);
  add(EMAIL);
  for (const t of TOKENS) add(t);
  add(LINEAR);
  const names = nameRegex(ctx.names);
  if (names) add(names);
  return found;
}

function git(args: string[], cwd?: string): string {
  const r = spawnSync("git", args, { cwd, encoding: "utf8" });
  return r.status === 0 ? r.stdout.trim() : "";
}

/**
 * Account names that are not a person (a CI runner, a container's root) — matching them would
 * flag every `runner.pid` in a diff, and they identify nobody.
 */
const GENERIC_ACCOUNTS = new Set(["runner", "root", "ci", "user", "admin", "ubuntu", "build", "builder", "jenkins", "node", "docker", "github", "actions", "github-actions"]);

/** the personal names of whoever is running this, read from the machine — never stored */
export function localNames(repo?: string): string[] {
  const names = new Set<string>();
  const add = (s: string | undefined) => {
    if (s && s.trim().length >= 3 && !GENERIC_ACCOUNTS.has(s.trim().toLowerCase())) names.add(s.trim());
  };
  try {
    add(userInfo().username);
  } catch {
    /* no user info: the other sources still apply */
  }
  const name = git(["config", "user.name"], repo);
  add(name);
  for (const part of name.split(/[\s._-]+/)) add(part);
  const email = git(["config", "user.email"], repo);
  add(email);
  add(email.split("@")[0]);
  const remote = git(["remote", "get-url", "origin"], repo);
  add(remote.match(/github\.com[:/]([^/]+)\//)?.[1]);
  return [...names];
}
