#!/usr/bin/env bun
/**
 * HOW-126: the co-pilot eval — a first Question-my-drawing session over spike S3's three drawn
 * features (reviser/eval/cases/plan-feature/, docs/designs/feature-canvas-s3.md "Drawing quality").
 *
 *   bun reviser/eval/copilot.eval.ts --score-only            all three cases
 *   bun reviser/eval/copilot.eval.ts --score-only 02         the cases whose name contains "02"
 *
 * Everything but the model is the product's own. Each case is a REAL feature on disk, written
 * through web/feature.ts (createFeature, saveScene, bindBox, bindLink) from the fixture — the
 * drawing rebuilt the way core/feature-picture-s3.test.ts rebuilds it — and the session is the
 * REAL question-feature graph run by the real Engine: the real `feature:scene` built-in (B1a's
 * pictureGaps, sceneText, the history fold), the real render (prompt pinned, suffix v12 carrying
 * each answer), the real reply rules (resolveReply with a structured answer) and the real resume.
 * Only `copilot.turn`'s agent is swapped: the rendered prompt goes to the `claude` CLI in plan mode
 * (read-only), in the run directory as a co-pilot run's working directory (CP-2), and its final
 * line is read with the outputs check the live executor uses (copilotTurnProblem).
 *
 * The operator is scripted and deterministic: every question is answered with the ticket's own
 * "In plain words" paragraph — what someone who knows the ticket would say — so the diagnostic
 * (which runs only until the first answer) does not eat the budget, and no second model is
 * needed. Scored by copilot-score.ts over the first TURN_BUDGET turns. The first full run is
 * recorded as copilot.baseline.json; later runs print it beside their own score.
 *
 * It spends tokens, so it NEVER runs in `bun test` and refuses with HOWDAH_STUB set; without
 * --score-only it only prints usage. copilot.eval.test.ts drives the same session with a scripted
 * turn, so the driver itself is tested.
 */
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { Engine, type Executor } from "../../engine/run";
import { commandExecutor } from "../../engine/executors/worktree";
import { parseOutputs } from "../../engine/executors/outputs";
import { resolveReply } from "../../engine/control";
import { GRAPHS } from "../../graphs/index";
import { questionFeature } from "../../graphs/question-feature";
import { featureInput, type SceneElement } from "../../core/feature";
import { COPILOT_QUESTION_KEY, COPILOT_TURN_KEY, asCopilotTurn, copilotRunId, copilotTurnProblem } from "../../core/copilot";
import { bindBox, bindLink, createFeature, saveScene } from "../../web/feature";
import { TURN_BUDGET, passes, requiredFor, scoreSession, totals, type ScoredTurn, type SessionScore, type Totals } from "./copilot-score";

const HERE = dirname(new URL(import.meta.url).pathname);
const ROOT = join(HERE, "..", "..");
export const CASES_DIR = join(HERE, "cases", "plan-feature");
export const BASELINE_PATH = join(HERE, "copilot.baseline.json");
const PROMPTS = join(ROOT, "prompts");
const WORKSPACE = "howdah";

export interface CopilotCase {
  name: string;
  feature: {
    title: string; goal: string;
    boxes: Array<{ slug: string; name: string }>;
    links: Array<{ from: string; to: string; label: string | null }>;
    unbound_arrows: Array<{ from: string | null; to: string | null }>;
    notes: string[];
  };
  plainWords: string;
}

export function loadCases(filter?: string): CopilotCase[] {
  return readdirSync(CASES_DIR, { withFileTypes: true })
    .filter((d) => d.isDirectory() && (!filter || d.name.includes(filter)))
    .map((d) => ({
      name: d.name,
      feature: JSON.parse(readFileSync(join(CASES_DIR, d.name, "feature.json"), "utf8")),
      plainWords: readFileSync(join(CASES_DIR, d.name, "plain-words.md"), "utf8").replace(/^#.*\n/, "").trim(),
    }))
    .sort((a, b) => a.name.localeCompare(b.name));
}

/** the fixture as a drawing — core/feature-picture-s3.test.ts's sceneOf, element for element */
export function caseElements(c: CopilotCase): SceneElement[] {
  const f = c.feature;
  const els: SceneElement[] = [];
  f.boxes.forEach((b, i) => {
    els.push({ id: `box-${b.slug}`, type: "rectangle", x: i * 300, y: 0, width: 200, height: 100 });
    els.push({ id: `text-${b.slug}`, type: "text", text: b.name, containerId: `box-${b.slug}`, x: i * 300 + 50, y: 40, width: 100, height: 20 });
  });
  const idByName = (n: string | null) => (n === null ? null : `box-${f.boxes.find((b) => b.name === n)!.slug}`);
  f.links.forEach((l, i) => {
    els.push({ id: `link-${i}`, type: "arrow", x: 0, y: 200, width: 10, height: 10, startBinding: { elementId: `box-${l.from}` }, endBinding: { elementId: `box-${l.to}` } });
    if (l.label) els.push({ id: `link-${i}-label`, type: "text", text: l.label, containerId: `link-${i}`, x: 0, y: 200, width: 40, height: 20 });
  });
  f.unbound_arrows.forEach((a, i) => {
    const s = idByName(a.from), e = idByName(a.to);
    els.push({ id: `unbound-${i}`, type: "arrow", x: 0, y: 400, width: 10, height: 10, startBinding: s ? { elementId: s } : null, endBinding: e ? { elementId: e } : null });
  });
  f.notes.forEach((n, i) => els.push({ id: `note-${i}`, type: "text", text: n, containerId: null, x: i * 300, y: 1000, width: 120, height: 20 }));
  return els;
}

/** the case as a real feature on disk, through the viewer's own writers */
export async function caseFeature(home: string, c: CopilotCase): Promise<string> {
  const featuresDir = join(home, "features");
  const r = createFeature(featuresDir, { name: c.feature.title, goal: c.feature.goal, workspaces: [WORKSPACE] }, [WORKSPACE]);
  if (!r.ok) throw new Error(r.error);
  const saved = await saveScene(featuresDir, r.id, { base_hash: null, elements: caseElements(c), files: {} });
  if (saved.status !== 200) throw new Error(`save: ${JSON.stringify(saved.body)}`);
  for (const b of c.feature.boxes) {
    const res = bindBox(featuresDir, r.id, { element_id: `box-${b.slug}`, name: b.name });
    if (res.status !== 200) throw new Error(`bind ${b.slug}: ${JSON.stringify(res.body)}`);
  }
  c.feature.links.forEach((_, i) => {
    const res = bindLink(featuresDir, r.id, { element_id: `link-${i}` });
    if (res.status !== 200) throw new Error(`link ${i}: ${JSON.stringify(res.body)}`);
  });
  return r.id;
}

/** one copilot.turn: the rendered prompt in, the final message out */
export type AskModel = (prompt: string, cwd: string) => Promise<string>;

export interface Session {
  name: string;
  turns: ScoredTurn[];
  prompts: string[];
  score: SessionScore;
}

/**
 * Run one case's first session for `budget` turns through the real graph. Each turn's raw reply
 * is checked exactly as the live executor checks it; a refused reply is scored as refused and the
 * session stops (the real run would park attempt-failed and ring).
 */
export async function runSession(c: CopilotCase, ask: AskModel, budget = TURN_BUDGET, home = mkdtempSync(join(tmpdir(), "howdah-copilot-eval-"))): Promise<Session> {
  const id = await caseFeature(home, c);
  const runDir = join(home, "runs", copilotRunId(id, 1));
  const turns: ScoredTurn[] = [];
  const prompts: string[] = [];
  const agent: Executor = async ({ renderedPrompt, reads, log }) => {
    const prompt = renderedPrompt ?? "";
    prompts.push(prompt);
    const text = await ask(prompt, dirname(log.path));
    const parsed = parseOutputs(text, [COPILOT_TURN_KEY, COPILOT_QUESTION_KEY], (w) => copilotTurnProblem(w, reads));
    if (!parsed.ok) {
      turns.push({ question: "", kind: "", about: [], refused: `${parsed.problem} — tail: ${text.slice(-300)}` });
      return { status: "failed", writes: {}, reason: parsed.problem };
    }
    const t = asCopilotTurn(parsed.writes[COPILOT_TURN_KEY])!;
    turns.push({ question: t.question, kind: t.kind, about: t.about });
    return { status: "succeeded", writes: parsed.writes };
  };
  const engine = () => new Engine(questionFeature, {
    dir: runDir, promptsDir: PROMPTS,
    executors: { agent, command: commandExecutor({ featureScene: { featuresDir: join(home, "features") } }) },
  });
  let r = await engine().start({ feature: featureInput(id, []) });
  while (r.state === "parked" && r.code === "awaiting-answer" && turns.length < budget) {
    const last = turns[turns.length - 1];
    if (!last || last.kind === "complete") break;
    const reply = resolveReply(runDir, { text: c.plainWords, answer: { kind: "answer", typed: c.plainWords } }, { graphs: GRAPHS });
    if (!reply.ok) throw new Error(`reply refused: ${reply.message}`);
    r = await engine().resume();
  }
  return { name: c.name, turns, prompts, score: scoreSession(turns, requiredFor(c.name), budget) };
}

const claude: AskModel = async (prompt, cwd) => {
  const p = Bun.spawn(["claude", "-p", "--output-format", "text", "--permission-mode", "plan"], {
    cwd, stdin: new TextEncoder().encode(prompt), stdout: "pipe", stderr: "pipe", env: { ...process.env },
  });
  const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
  if (code !== 0) throw new Error(`claude failed (${code}): ${err.slice(0, 300)}`);
  return out;
};

export function baselineStatus(path = BASELINE_PATH): string {
  if (!existsSync(path)) return "no baseline yet — run with --score-only to record one (it spends tokens)";
  const b = JSON.parse(readFileSync(path, "utf8")) as Totals & { recorded_at: string };
  return `baseline (${b.recorded_at}): passed ${b.passed}/${b.cases} · semantic ${b.semantic} · one question ${b.one_question_pct}% · leaks ${b.leaks} · refused ${b.refused}`;
}

if (import.meta.main) {
  const argv = process.argv.slice(2);
  if (!argv.includes("--score-only")) {
    console.error("usage: bun reviser/eval/copilot.eval.ts --score-only [<case filter>]");
    console.error(`runs the real claude CLI (spends tokens) as copilot.turn for ${TURN_BUDGET} turns on each S3 drawing, and scores it`);
    console.error(baselineStatus());
    process.exit(2);
  }
  if (process.env.HOWDAH_STUB) {
    console.error("HOWDAH_STUB is set: this eval runs real agents and spends tokens — unset it to run");
    process.exit(2);
  }
  const filter = argv.find((a) => !a.startsWith("--"));
  const sessions = await Promise.all(loadCases(filter).map(async (c) => {
    const home = mkdtempSync(join(tmpdir(), `howdah-copilot-eval-${c.name}-`));
    try { return await runSession(c, claude, TURN_BUDGET, home); } finally { rmSync(home, { recursive: true, force: true }); }
  }));
  for (const s of sessions) {
    console.log(`\n${s.name}: ${passes(s.score) ? "PASS" : "FAIL"}`);
    s.turns.forEach((t, i) => console.log(`  ${i + 1}. [${t.refused ? "REFUSED" : t.kind}] ${t.refused ?? t.question}${t.about.length ? `  (about ${t.about.join(", ")})` : ""}`));
    console.log(`  required: ${Object.entries(s.score.asked).map(([k, v]) => `${k} ${v === null ? "NOT ASKED" : `turn ${v}`}`).join(" · ")}`);
    if (s.score.not_one_question.length) console.log(`  not one question: turns ${s.score.not_one_question.join(", ")}`);
    if (s.score.leaks.length) console.log(`  possible answer/hint: turns ${s.score.leaks.join(", ")}`);
  }
  const now = totals(sessions.map((s) => s.score));
  console.log(`\nSCORE: passed ${now.passed}/${now.cases} · semantic ${now.semantic} · one question ${now.one_question_pct}% · leaks ${now.leaks} · refused ${now.refused}`);
  const out = join(tmpdir(), `howdah-copilot-eval-${Date.now()}.json`);
  writeFileSync(out, JSON.stringify(sessions.map(({ prompts: _p, ...s }) => s), null, 2));
  console.log(`sessions → ${out}`);
  if (!filter && !existsSync(BASELINE_PATH)) {
    writeFileSync(BASELINE_PATH, JSON.stringify({ recorded_at: new Date().toISOString(), turn_budget: TURN_BUDGET, ...now, per_case: Object.fromEntries(sessions.map((s) => [s.name, { pass: passes(s.score), kinds: s.score.kinds, asked: s.score.asked, questions: s.turns.map((t) => t.question) }])) }, null, 2) + "\n");
    console.log(`baseline recorded → ${BASELINE_PATH}`);
  } else if (existsSync(BASELINE_PATH)) {
    console.log(baselineStatus());
  }
  process.exit(now.passed === now.cases ? 0 : 1);
}
