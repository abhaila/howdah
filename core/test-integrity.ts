/**
 * HOW-83: the mechanical test-integrity check — did this change WEAKEN the suite it is judged by?
 *
 * A "tests" acceptance criterion flips on `verify.result` passing, and `verify:run` runs the
 * suite in the worktree the author edits. So the cheapest way to a green suite is to make the
 * suite smaller: delete the failing test, `.skip` it, drop its assertions, or narrow the test
 * config. A prompt asking the reviewer to notice is the thing HOW-51 already showed does not
 * hold, so this is deterministic code over the diff (base..working tree), with four findings:
 *
 *   deleted-test      a test file deleted, or renamed to a path that is no longer a test file
 *   skipped-test      more skip markers added than removed in a test file (`.skip`, `.todo`,
 *                     `.only` — which silently stops every OTHER test — `xit`, `xdescribe`,
 *                     `@Disabled`, `@Ignore`, pytest skips, `t.Skip(`). In a NEW test file only
 *                     the markers that silence other tests count: a new `.todo` weakens nothing
 *   fewer-assertions  a modified test file whose diff removes more assertion calls than it adds
 *   test-config       a change to a test runner's config (jest/vitest/playwright/mocha/karma/
 *                     pytest.ini), to bunfig.toml's `[test]` section (only that section — an
 *                     unrelated bunfig edit is not flagged), or a test-selection key
 *                     (`testPathIgnorePatterns`, `testMatch`, …) in a config file such as
 *                     package.json
 *
 * It counts, it does not understand: a finding is a reason for a human to look, which is why the
 * operator can waive the row it holds (the existing `acceptance-waived` flow). A heuristic that
 * errs towards flagging is the safe failure here — the cost of a false finding is one waiver, the
 * cost of a missed one is a PR that says "proven" over a suite that was hollowed out.
 *
 * Node-free and dependency-free: the executor (engine/executors/verify.ts) gathers the git
 * facts and hands them in, so the rules are table-tested without a repository.
 */
import type { IntegrityFinding } from "./verify";

export type DiffStatus = "A" | "M" | "D" | "R";

export interface DiffFile {
  status: DiffStatus;
  /** the path at HEAD (for a deletion, the path that was deleted) */
  path: string;
  /** a rename's path at base */
  oldPath?: string;
}

export interface IntegrityInput {
  files: readonly DiffFile[];
  /** a unified diff (`git diff -U0`) of the same range */
  patch: string;
  /** a config file's whole text at base and at HEAD, where only a section of it matters (bunfig.toml) */
  configSections?: ReadonlyArray<{ file: string; before: string; after: string }>;
}

const base = (p: string) => p.slice(p.lastIndexOf("/") + 1);

/** Is this path a test file, by the conventions of the ecosystems Howdah's workspaces use? */
export function isTestFile(path: string): boolean {
  const name = base(path);
  if (/\.(test|spec)\.[cm]?[jt]sx?$/.test(name)) return true;
  if (/(^|\/)(__tests__|tests?|spec|src\/test)\//.test(path) && /\.([cm]?[jt]sx?|py|go|kt|kts|java|rb)$/.test(name)) return true;
  if (/_test\.(go|py)$/.test(name) || /^test_.*\.py$/.test(name)) return true;
  if (/Tests?\.(kt|java)$/.test(name)) return true;
  return false;
}

/** Runner configs where ANY change changes what the suite runs. */
const RUNNER_CONFIG = /^(jest\.config|vitest\.config|vitest\.workspace|playwright\.config|karma\.conf)\.[\w.]+$|^\.mocharc(\.[\w]+)?$|^pytest\.ini$/;

/** Files where a test-selection key may live: package.json and other data/config files. */
const SELECTION_HOST = /(^package\.json$|\.(json|jsonc|toml|ya?ml|ini|cfg)$|config|rc$)/i;
const SELECTION_KEY = /\b(test)?PathIgnorePatterns\b|\btestMatch\b|\btestRegex\b|\btestNamePattern\b|\btestPathPattern\b/;

/** markers that stop THIS test from running */
const SELF_SKIP = [
  /\b(?:it|test|describe|context|suite)\.(?:skip|todo|skipIf|todoIf)\b/g,
  /\bx(?:it|test|describe|context)\s*\(/g,
  /@Disabled\b/g,
  /@Ignore\b/g,
  /@(?:pytest\.mark\.(?:skip|skipif|xfail)|unittest\.skip)\b/g,
  /\bpytest\.skip\s*\(/g,
  /\bt\.Skip(?:Now|f)?\s*\(/g,
];
/** markers that stop every OTHER test from running — counted even in a new file */
const OTHERS_SKIP = [/\b(?:it|test|describe|context|suite)\.only\b/g, /\bf(?:it|describe)\s*\(/g];

const ASSERTION = [/\bexpect\s*\(/g, /\bassert(?:\w*|\.\w+)\s*\(/g, /^\s*assert\s/g, /\.should\b/g];

const count = (lines: readonly string[], patterns: readonly RegExp[]) =>
  lines.reduce((n, l) => n + patterns.reduce((m, re) => m + (l.match(re)?.length ?? 0), 0), 0);

interface FilePatch {
  added: string[];
  removed: string[];
}

const unquote = (p: string) => (p.startsWith('"') && p.endsWith('"') ? p.slice(1, -1) : p);

/** `+`/`-` lines per file, keyed by HEAD path (the base path for a deletion). */
export function parsePatch(patch: string): Map<string, FilePatch> {
  const out = new Map<string, FilePatch>();
  let cur: FilePatch | null = null;
  let oldPath: string | null = null;
  let inHunk = false;
  for (const line of patch.split("\n")) {
    if (line.startsWith("diff --git ")) {
      cur = { added: [], removed: [] };
      oldPath = null;
      inHunk = false;
      // provisional key from the header, replaced by the +++ line when there is one
      const m = /^diff --git a\/(.*) b\/(.*)$/.exec(line);
      if (m?.[2] !== undefined) out.set(m[2], cur);
      continue;
    }
    if (!cur) continue;
    if (!inHunk) {
      if (line.startsWith("--- ")) {
        const p = unquote(line.slice(4));
        oldPath = p === "/dev/null" ? null : p.replace(/^a\//, "");
      } else if (line.startsWith("+++ ")) {
        const p = unquote(line.slice(4));
        const key = p === "/dev/null" ? oldPath : p.replace(/^b\//, "");
        if (key !== null) out.set(key, cur);
      } else if (line.startsWith("@@")) inHunk = true;
      continue;
    }
    if (line.startsWith("@@")) continue;
    if (line.startsWith("+")) cur.added.push(line.slice(1));
    else if (line.startsWith("-")) cur.removed.push(line.slice(1));
  }
  return out;
}

/** The normalised text of a TOML table and its sub-tables (`[test]`, `[test.x]`) — "" when absent. */
export function tomlSection(text: string, table: string): string {
  const lines: string[] = [];
  let inside = false;
  for (const raw of text.split("\n")) {
    const line = raw.trim();
    const header = /^\[\[?\s*([^\]]+?)\s*\]\]?/.exec(line);
    if (header?.[1] !== undefined) {
      inside = header[1] === table || header[1].startsWith(`${table}.`);
      if (inside) lines.push(line);
      continue;
    }
    if (inside && line && !line.startsWith("#")) lines.push(line);
  }
  return lines.join("\n");
}

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

export function checkTestIntegrity(input: IntegrityInput): IntegrityFinding[] {
  const findings: IntegrityFinding[] = [];
  const patches = parsePatch(input.patch);
  const empty: FilePatch = { added: [], removed: [] };

  for (const f of input.files) {
    const p = patches.get(f.path) ?? empty;
    const wasTest = isTestFile(f.oldPath ?? f.path);
    const isTest = isTestFile(f.path);

    if (f.status === "D" && wasTest) {
      findings.push({ kind: "deleted-test", file: f.path, detail: "test file deleted" });
      continue;
    }
    if (f.status === "R" && wasTest && !isTest && f.oldPath) {
      findings.push({ kind: "deleted-test", file: f.oldPath, detail: `test file moved to ${f.path}, which is not a test path` });
      continue;
    }

    if (isTest && f.status !== "D") {
      const markers = f.status === "A" ? OTHERS_SKIP : [...SELF_SKIP, ...OTHERS_SKIP];
      const net = count(p.added, markers) - count(p.removed, markers);
      if (net > 0) findings.push({ kind: "skipped-test", file: f.path, detail: `${plural(net, "test")} newly skipped` });
      if (f.status !== "A") {
        const removed = count(p.removed, ASSERTION);
        const added = count(p.added, ASSERTION);
        if (added < removed)
          findings.push({ kind: "fewer-assertions", file: f.path, detail: `fewer assertions (removed ${removed}, added ${added})` });
      }
      continue;
    }

    const name = base(f.path);
    if (RUNNER_CONFIG.test(name) || (f.oldPath !== undefined && RUNNER_CONFIG.test(base(f.oldPath)))) {
      findings.push({ kind: "test-config", file: f.path, detail: "test runner config changed" });
      continue;
    }
    if (name === "bunfig.toml") {
      const sec = input.configSections?.find((c) => c.file === f.path);
      if (!sec) findings.push({ kind: "test-config", file: f.path, detail: "bunfig.toml changed and its [test] section could not be compared" });
      else if (tomlSection(sec.before, "test") !== tomlSection(sec.after, "test"))
        findings.push({ kind: "test-config", file: f.path, detail: "test config ([test] section) changed" });
      continue;
    }
    if (SELECTION_HOST.test(name) && [...p.added, ...p.removed].some((l) => SELECTION_KEY.test(l)))
      findings.push({ kind: "test-config", file: f.path, detail: "test selection settings changed" });
  }
  return findings;
}
