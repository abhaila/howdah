#!/usr/bin/env bun
/**
 * HOW-115, R11: the plan-feature eval — `plan.propose` given a FEATURE, over spike S3's three
 * drawn features (reviser/eval/cases/plan-feature/, docs/designs/feature-canvas-s3.md).
 *
 *   bun reviser/eval/plan-feature.eval.ts --score-only            all three cases
 *   bun reviser/eval/plan-feature.eval.ts --score-only 02         the cases whose name contains "02"
 *
 * Each case renders the REAL prompt the way a run does: the pinned body with its includes
 * (expandIncludes), render v2 with the run's context cap, the outputs suffix (assemblePrompt).
 * Its context is what plan-feature would hold at plan.propose:
 *
 *   goal      the goal as DRAWN (feature.json — 01's is wrong on purpose; S3 kept it)
 *   work      planWork()'s text over the drawing, then the ticket's "In plain words" paragraph
 *   feature   planFeatureInput()'s shape over feature.json — what claimAndLaunchPlan sends
 *   map.*     map:extract over the repo AT THE COMMIT BEFORE THE TICKET'S PR (scoring.json
 *             `base_commit`), checked out detached in a throwaway worktree, so the planner reads
 *             the code the work started from rather than the fix
 *   plan.feedback  [] (a first draft)
 *
 * and runs it through the real `claude` CLI in plan mode (read-only) in that worktree. The
 * answer is scored by plan-feature-score.ts (pure; pinned by plan-feature.eval.test.ts). The
 * first scored run is recorded as plan-feature.baseline.json; later runs print the delta.
 *
 * It spends tokens, so it NEVER runs in `bun test` and refuses with HOWDAH_STUB set; without
 * --score-only it only prints usage.
 */
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { readdirSync } from "node:fs";
import { extract } from "../../map/extract";
import { assemble } from "../../map/assemble";
import { MapStore } from "../../map/store";
import { proposerMapText } from "../../engine/executors/map";
import { parseOutputs } from "../../engine/executors/outputs";
import { DEFAULT_CONTEXT_CAP, RENDER_VERSION, SUFFIX_VERSION, assemblePrompt, expandIncludes, renderTemplate, splitFrontMatter } from "../../core/template";
import { emptyFeature, planFeatureInput, planWork, type FeatureState, type Revision } from "../../core/feature";
import { passes, scorePlan, totals, type CaseFeature, type CaseScoring, type PlanScore, type ReferenceRow, type Totals } from "./plan-feature-score";

const HERE = dirname(new URL(import.meta.url).pathname);
const ROOT = join(HERE, "..", "..");
export const CASES_DIR = join(HERE, "cases", "plan-feature");
export const BASELINE_PATH = join(HERE, "plan-feature.baseline.json");
/** the one workspace these tickets were built in */
export const WORKSPACE = "howdah";

export interface PlanCase {
  name: string;
  dir: string;
  feature: { title: string; goal: string; boxes: Array<{ slug: string; name: string }>; links: Array<{ from: string; to: string; label: string | null }> };
  plainWords: string;
  scoring: CaseScoring & { base_commit: string; why: string };
  reference: ReferenceRow[];
}

export function loadCases(filter?: string): PlanCase[] {
  return readdirSync(CASES_DIR, { withFileTypes: true })
    .filter((d) => d.isDirectory() && (!filter || d.name.includes(filter)))
    .map((d) => {
      const dir = join(CASES_DIR, d.name);
      const read = (f: string) => readFileSync(join(dir, f), "utf8");
      return {
        name: d.name, dir,
        feature: JSON.parse(read("feature.json")),
        plainWords: read("plain-words.md").trim(),
        scoring: JSON.parse(read("scoring.json")),
        reference: (JSON.parse(read("reference-tagging.json")) as { rows: ReferenceRow[] }).rows,
      };
    })
    .sort((a, b) => a.name.localeCompare(b.name));
}

/** the case's drawing as an approved FeatureState: what planFeatureInput and planWork read */
export function caseState(c: PlanCase): { state: FeatureState; revision: Revision } {
  const boxes = c.feature.boxes.map((b, i) => ({ slug: b.slug, name: b.name, element_id: `e-${i}` }));
  const links = c.feature.links.map((l, i) => ({ element_id: `l-${i}`, from: l.from, to: l.to }));
  const revision: Revision = { revision: 1, scene_hash: "eval", boxes, links, at: "2026-12-13T00:00:00Z" };
  const state: FeatureState = { ...emptyFeature(), name: c.feature.title, goal: c.feature.goal, workspaces: [WORKSPACE], boxes, links: links.map((l) => l.element_id), revisions: [revision] };
  return { state, revision };
}

export function caseFeature(c: PlanCase): CaseFeature {
  return { boxes: c.feature.boxes, workspaces: [WORKSPACE] };
}

/** the context plan.propose would hold, minus the map (which needs the repo) */
export function caseContext(c: PlanCase): { goal: string; work: string; feature: string } {
  const id = `eval-${c.name}`;
  const { state, revision } = caseState(c);
  return {
    goal: c.feature.goal,
    work: `${planWork(state, id, revision)}\n\n${c.plainWords}`,
    feature: JSON.stringify(planFeatureInput(state, id, revision)),
  };
}

export function renderPropose(values: Record<string, unknown>): string {
  const bodyOf = (id: string) => splitFrontMatter(readFileSync(join(ROOT, "prompts", `${id}.md`), "utf8")).body;
  const { text: body } = expandIncludes(bodyOf("plan.propose"), bodyOf, ["plan.propose"]);
  const { text } = renderTemplate(body, (k) => {
    if (!(k in values)) throw new Error(`plan.propose reads ${k}, which the eval does not supply`);
    return values[k];
  }, { version: RENDER_VERSION, cap: DEFAULT_CONTEXT_CAP, exempt: new Set(["goal", "work", "feature"]) });
  return assemblePrompt({ body: text, skills: [], outputKeys: ["plan.slices"], suffixVersion: SUFFIX_VERSION });
}

function git(args: string[], cwd = ROOT): string {
  const r = Bun.spawnSync(["git", ...args], { cwd, stdout: "pipe", stderr: "pipe" });
  if (r.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${new TextDecoder().decode(r.stderr).trim()}`);
  return new TextDecoder().decode(r.stdout).trim();
}

function askClaude(prompt: string, cwd: string): unknown {
  const r = Bun.spawnSync(["claude", "-p", "--output-format", "text", "--permission-mode", "plan"], {
    cwd, stdin: new TextEncoder().encode(prompt), stdout: "pipe", stderr: "pipe", env: { ...process.env },
  });
  const text = new TextDecoder().decode(r.stdout);
  if (r.exitCode !== 0) throw new Error(`claude failed (${r.exitCode}): ${new TextDecoder().decode(r.stderr).slice(0, 300)}`);
  const parsed = parseOutputs(text, ["plan.slices"]);
  return parsed.ok ? parsed.writes["plan.slices"] : { unparseable: parsed.problem, tail: text.slice(-600) };
}

async function runCase(c: PlanCase): Promise<{ name: string; score: PlanScore; plan: unknown }> {
  const sha = git(["rev-parse", c.scoring.base_commit]);
  const wt = mkdtempSync(join(tmpdir(), `howdah-plan-eval-${c.name}-`));
  git(["worktree", "add", "--detach", "--quiet", wt, sha]);
  try {
    const store = new MapStore();
    const { manifest, manifestHash } = await extract({ repoDir: wt, store });
    const map = assemble(manifest, store);
    const ctx = caseContext(c);
    const { text } = proposerMapText(map, ctx.goal, ctx.work);
    const prompt = renderPropose({
      ...ctx,
      "map.base": { manifest_hash: manifestHash, fingerprint: null, commit: sha },
      "map.neighbourhood": text,
      "plan.feedback": [],
    });
    console.log(`\n== ${c.name} at ${sha.slice(0, 7)} (${map.entities.length} entities, ${prompt.length} chars)`);
    const plan = askClaude(prompt, wt);
    return { name: c.name, score: scorePlan(plan, caseFeature(c), c.scoring, c.reference), plan };
  } finally {
    git(["worktree", "remove", "--force", wt]);
    rmSync(wt, { recursive: true, force: true });
  }
}

export function baselineStatus(path = BASELINE_PATH): string {
  if (!existsSync(path)) return "no baseline yet — run with --score-only to record one (it spends tokens)";
  const b = JSON.parse(readFileSync(path, "utf8")) as Totals & { recorded_at: string };
  return `baseline (${b.recorded_at}): passed ${b.passed}/${b.cases} · valid ${b.valid_pct}% · coverage ${b.coverage_pct}% · qa ${b.qa_pct}% · unknown slugs ${b.unknown_slugs}`;
}

if (import.meta.main) {
  const argv = process.argv.slice(2);
  if (!argv.includes("--score-only")) {
    console.error("usage: bun reviser/eval/plan-feature.eval.ts --score-only [<case filter>]");
    console.error("runs the real claude CLI (spends tokens) on the stock plan.propose prompt with each S3 feature, and scores it");
    console.error(baselineStatus());
    process.exit(2);
  }
  if (process.env.HOWDAH_STUB) {
    console.error("HOWDAH_STUB is set: this eval runs real agents and spends tokens — unset it to run");
    process.exit(2);
  }
  const filter = argv.find((a) => !a.startsWith("--"));
  const results: Array<{ name: string; score: PlanScore; plan: unknown }> = [];
  for (const c of loadCases(filter)) results.push(await runCase(c));
  for (const { name, score: s } of results) {
    console.log(`\n${name}: ${passes(s) ? "PASS" : "FAIL"}`);
    console.log(`  valid ${s.valid ? "yes" : "no"} · ${s.slices} slices (${s.none} on no box) · coverage ${s.covered}/${s.total} · qa_case ${s.qa}/${s.slices} · unknown slugs ${s.unknown.length ? s.unknown.join(", ") : "none"}`);
    console.log(`  covered: ${Object.entries(s.how).map(([k, v]) => `${k} (${v})`).join(", ") || "nothing"}${s.uncovered.length ? ` · UNCOVERED: ${s.uncovered.join(", ")}` : ""}`);
    console.log(`  reference overlap (info): plan changes ${s.referenceOverlap.plan.join(", ") || "none"}; S3's agent worked in ${s.referenceOverlap.reference.join(", ") || "none"}`);
    for (const e of s.errors.slice(0, 5)) console.log(`    - ${e}`);
  }
  const now = totals(results.map((r) => r.score));
  console.log(`\nSCORE: passed ${now.passed}/${now.cases} · valid ${now.valid_pct}% · coverage ${now.coverage_pct}% · qa ${now.qa_pct}% · unknown slugs ${now.unknown_slugs} · slices on no box ${now.none_slices}`);
  const out = join(tmpdir(), `howdah-plan-feature-eval-${Date.now()}.json`);
  writeFileSync(out, JSON.stringify(results, null, 2));
  console.log(`plans and scores → ${out}`);
  if (!filter && !existsSync(BASELINE_PATH)) {
    writeFileSync(BASELINE_PATH, JSON.stringify({ recorded_at: new Date().toISOString(), case_names: results.map((r) => r.name), ...now, per_case: Object.fromEntries(results.map((r) => [r.name, { pass: passes(r.score), covered: `${r.score.covered}/${r.score.total}`, how: r.score.how, qa: `${r.score.qa}/${r.score.slices}`, none: r.score.none, unknown: r.score.unknown, valid: r.score.valid }])) }, null, 2) + "\n");
    console.log(`baseline recorded → ${BASELINE_PATH}`);
  } else if (existsSync(BASELINE_PATH)) {
    console.log(baselineStatus());
  }
  process.exit(now.passed === now.cases ? 0 : 1);
}
