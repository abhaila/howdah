/**
 * Precision and recall of the syntactic tier, per edge kind, against the compiler tier — HOW-103.
 *
 * Nobody had measured the map. This scores what tree-sitter + `map/ts-resolve.ts` produce against
 * what the TypeScript checker says (`map/compiler.ts`), restricted to the files the compiler
 * covered, and CI prints the table (`.github/workflows/ci.yml`, "Map precision/recall"):
 *
 *   - `import`          block → block edges, the map's own semantics (self-edges dropped);
 *   - `import (module)` one row per import/export-from STATEMENT, `file:line:specifier` → the file
 *                       it names. This measures the resolver itself, and it is the row that means
 *                       something on a repo that is mostly one block (howdah);
 *   - `call`            function → function call edges.
 *
 * A ratio with an empty denominator is `n/a` — never 1, never 0. A syntactic edge marked
 * `ambiguous` is counted in its own column, not as a hit. `route-handler` and `fe-be` are listed
 * as not measured: there is no compiler oracle for Kotlin routes or HTTP joins here.
 *
 * The CLI ALWAYS extracts into a throwaway `--store` (the ticket's caution: `howdah map` defaults
 * to `$HOWDAH_HOME/maps`). `bun map/score.ts <repo-dir> | --fixture ts-workspace [--json]
 * [--exclude <path-prefix>]…`; exit 1 when the compiler tier is unavailable.
 */

import { appendFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { assemble } from "./assemble";
import { compilerTier, moduleKey, type CompilerTier } from "./compiler";
import { extract } from "./extract";
import { edgeKey } from "./keys";
import { MapStore } from "./store";
import { manifestTsResolver } from "./ts-resolve";
import type { AssembledMap, Edge, EdgeKind, Manifest } from "./types";

export interface ScoreRow {
  kind: string;
  tp: number;
  fp: number;
  fn: number;
  /** Syntactic edges marked ambiguous: never verified, so neither a hit nor a miss. */
  ambiguous: number;
  precision: number | null;
  recall: number | null;
  fpExamples: string[];
  fnExamples: string[];
}

export interface ScoreReport {
  repo: string;
  available: true;
  covered: number;
  notCovered: number;
  projects: string[];
  rows: ScoreRow[];
  notMeasured: { kind: EdgeKind; why: string }[];
}

export type ScoreResult = ScoreReport | { repo: string; available: false; reason: string };

const EXAMPLES = 5;

/** Score one kind: `syntactic` items (key + ambiguous) against the compiler's key set. */
export function scoreSets(kind: string, syntactic: { key: string; ambiguous?: boolean }[], compiler: ReadonlySet<string>): ScoreRow {
  const mine = new Set<string>();
  const ambiguousKeys = new Set<string>();
  for (const s of syntactic) (s.ambiguous === true ? ambiguousKeys : mine).add(s.key);
  const fp = [...mine].filter((k) => !compiler.has(k)).sort();
  const fn = [...compiler].filter((k) => !mine.has(k) && !ambiguousKeys.has(k)).sort();
  const tp = mine.size - fp.length;
  const ratio = (n: number, d: number): number | null => (d === 0 ? null : n / d);
  return {
    kind,
    tp,
    fp: fp.length,
    fn: fn.length,
    ambiguous: ambiguousKeys.size,
    precision: ratio(tp, tp + fp.length),
    recall: ratio(tp, tp + fn.length),
    fpExamples: fp.slice(0, EXAMPLES),
    fnExamples: fn.slice(0, EXAMPLES),
  };
}

function fileOfEvidence(evidence: string): string {
  const i = evidence.lastIndexOf(":");
  return i < 0 ? evidence : evidence.slice(0, i);
}

/** The pure part: score a map (and its manifest's TS imports) against a compiler tier. */
export function scoreAgainst(
  repo: string,
  map: AssembledMap,
  imports: { file: string; line: number; source: string; resolved: string | null }[],
  compiler: CompilerTier,
  exclude: string[] = [],
): ScoreReport {
  const covered = new Set([...compiler.covered].filter((f) => !exclude.some((x) => f.startsWith(x))));
  const blockOf = new Map(map.files.map((f) => [f.path, f.block]));
  const isCovered = (e: Edge) => covered.has(fileOfEvidence(e.evidence));

  // import (module)
  const synModules = imports.filter((i) => covered.has(i.file) && i.resolved !== null).map((i) => ({ key: `${moduleKey(i.file, i.line, i.source)} → ${i.resolved}` }));
  const compModules = new Set<string>();
  const compBlocks = new Set<string>();
  for (const [k, target] of compiler.modules) {
    if (target === null) continue;
    const file = k.slice(0, k.indexOf(":"));
    if (!covered.has(file)) continue;
    compModules.add(`${k} → ${target}`);
    const from = blockOf.get(file);
    const to = blockOf.get(target);
    if (from !== undefined && to !== undefined && from !== to) compBlocks.add(edgeKey(from, to, "import"));
  }
  const synBlocks = map.edges.filter((e) => e.kind === "import" && isCovered(e)).map((e) => ({ key: e.key, ...(e.ambiguous === true ? { ambiguous: true } : {}) }));
  const synCalls = map.edges.filter((e) => e.kind === "call" && isCovered(e)).map((e) => ({ key: e.key, ...(e.ambiguous === true ? { ambiguous: true } : {}) }));
  const compCalls = new Set(compiler.calls.filter((c) => covered.has(fileOfEvidence(c.evidence))).map((c) => c.key));

  return {
    repo,
    available: true,
    covered: covered.size,
    notCovered: compiler.notCovered.length,
    projects: compiler.projects,
    rows: [scoreSets("import", synBlocks, compBlocks), scoreSets("import (module)", synModules, compModules), scoreSets("call", synCalls, compCalls)],
    notMeasured: [
      { kind: "route-handler", why: "no compiler oracle for this kind (Kotlin routes)" },
      { kind: "fe-be", why: "no compiler oracle for this kind (HTTP joins)" },
    ],
  };
}

/** Every TS import statement in the manifest, with what the syntactic resolver says it names. */
export function syntacticImports(manifest: Manifest, store: MapStore): { file: string; line: number; source: string; resolved: string | null }[] {
  const resolver = manifestTsResolver(manifest, (p) => store.readBlob(manifest.buildManifests[p] ?? ""));
  const out: { file: string; line: number; source: string; resolved: string | null }[] = [];
  for (const [file, key] of Object.entries(manifest.files)) {
    const obj = store.readObject(key);
    if (obj === null) continue;
    for (const imp of obj.facts.imports) {
      if (imp.source === undefined) continue;
      const r = resolver.resolve(file, imp.source);
      out.push({ file, line: imp.line, source: imp.source, resolved: r.ok ? r.path : null });
    }
  }
  return out;
}

/** Extract `repoDir`'s working tree into a scratch store, run the compiler tier, score. */
export async function scoreRepo(repoDir: string, opts: { exclude?: string[]; label?: string } = {}): Promise<ScoreResult> {
  const label = opts.label ?? repoDir;
  const storeDir = mkdtempSync(join(tmpdir(), "howdah-map-score-"));
  try {
    const store = new MapStore(storeDir);
    const { manifest } = await extract({ repoDir, store });
    const map = assemble(manifest, store);
    const tsconfigs = Object.keys(manifest.buildManifests).filter((p) => /(^|\/)tsconfig(\.[^/]*)?\.json$/.test(p));
    const compiler = await compilerTier(repoDir, map, tsconfigs);
    if (!compiler.available) return { repo: label, available: false, reason: compiler.reason };
    return scoreAgainst(label, map, syntacticImports(manifest, store), compiler, opts.exclude ?? []);
  } finally {
    rmSync(storeDir, { recursive: true, force: true });
  }
}

const pct = (x: number | null): string => (x === null ? "n/a" : `${(x * 100).toFixed(1)}%`);

export function formatScore(r: ScoreResult): string {
  if (!r.available) return `### Map precision/recall — ${r.repo}\n\n${r.reason}\n`;
  const lines = [
    `### Map precision/recall — ${r.repo}`,
    "",
    `Syntactic tier vs the TypeScript compiler, over ${r.covered} TS file(s) a tsconfig project covers (${r.notCovered} not covered; projects: ${r.projects.join(", ") || "none"}).`,
    "",
    "| edge kind | precision | recall | tp | fp | fn | ambiguous |",
    "|---|---|---|---|---|---|---|",
    ...r.rows.map((x) => `| ${x.kind} | ${pct(x.precision)} | ${pct(x.recall)} | ${x.tp} | ${x.fp} | ${x.fn} | ${x.ambiguous} |`),
    ...r.notMeasured.map((x) => `| ${x.kind} | not measured | — | — | — | — | — |`),
    "",
    ...r.notMeasured.map((x) => `- \`${x.kind}\`: not measured — ${x.why}.`),
  ];
  for (const x of r.rows) {
    if (x.fpExamples.length > 0) lines.push(`- \`${x.kind}\` false positives (syntactic only): ${x.fpExamples.map((e) => `\`${e}\``).join(", ")}`);
    if (x.fnExamples.length > 0) lines.push(`- \`${x.kind}\` misses (compiler only): ${x.fnExamples.map((e) => `\`${e}\``).join(", ")}`);
  }
  return lines.join("\n") + "\n";
}

if (import.meta.main) {
  const argv = process.argv.slice(2);
  const json = argv.includes("--json");
  const exclude: string[] = [];
  let fixture: string | undefined;
  let repo: string | undefined;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--json") continue;
    else if (a === "--exclude") exclude.push(argv[++i] ?? "");
    else if (a === "--fixture") fixture = argv[++i];
    else if (a !== undefined && !a.startsWith("--")) repo = a;
    else {
      console.error(`unknown argument ${a}`);
      process.exit(2);
    }
  }
  let result: ScoreResult;
  if (fixture !== undefined) {
    if (fixture !== "ts-workspace") {
      console.error(`unknown fixture ${fixture} (known: ts-workspace)`);
      process.exit(2);
    }
    const { tsWorkspaceRepo } = await import("./testkit");
    result = await scoreRepo(tsWorkspaceRepo().dir, { exclude, label: "fixture ts-workspace" });
  } else if (repo !== undefined) {
    result = await scoreRepo(resolve(repo), { exclude });
  } else {
    console.error("usage: bun map/score.ts <repo-dir> | --fixture ts-workspace [--json] [--exclude <path-prefix>]...");
    process.exit(2);
  }
  const text = formatScore(result);
  console.log(json ? JSON.stringify(result, null, 2) : text);
  const summary = process.env.GITHUB_STEP_SUMMARY;
  if (summary !== undefined && summary !== "") appendFileSync(summary, text + "\n");
  process.exit(result.available ? 0 : 1);
}
