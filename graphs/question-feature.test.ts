/**
 * question-feature (HOW-126): the co-pilot's graph, and its loop driven through the REAL engine —
 * the real `feature:scene` built-in over a real feature on disk, the real reply rules, and a
 * scripted `copilot.turn` (the only thing faked is the agent: a real one spends tokens).
 *
 * What these pin, from the test plan: the turn parks QUIETLY (`awaiting-answer`, page-scoped); an
 * answer routes through feature:scene before the next turn (R6a), so that turn sees the answer in
 * `copilot.history` and in suffix v12, and its prompt reconstructs VERIFIED; a bare resume re-parks
 * the same question (D2); a long session never meets maxSteps or maxVisits; the scene's PNG is
 * copied only for THIS scene; and a feature that cannot be read rings.
 */
import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { questionFeature } from "./question-feature";
import { GRAPHS } from "./index";
import { Engine, type AttemptResult, type Executor } from "../engine/run";
import { commandExecutor } from "../engine/executors/worktree";
import { resolveReply } from "../engine/control";
import { reconstructRender } from "../prompts/library";
import { isPageScoped } from "../core/page-scope";
import { featureInput, pictureGaps, resolvePicture, foldFeature, unapprovedChanges } from "../core/feature";
import { copilotRunId, copilotTurnProblem, foldCopilotHistory, type CopilotHistory, type FeatureScene } from "../core/copilot";
import { copilotGenerations, readSceneFile } from "../engine/executors/feature-scene";
import { approve, bindBox, bindLink, createFeature, readFeatureEvents, saveScene } from "../web/feature";
import type { LoggedEvent } from "../log/events";
import type { SceneElement } from "../core/feature";

const PROMPTS = join(dirname(import.meta.dir), "prompts");
const tmp = (p: string) => mkdtempSync(join(tmpdir(), p));
const ok = (writes: Record<string, unknown> = {}): AttemptResult => ({ status: "succeeded", writes });

const ELEMENTS: SceneElement[] = [
  { id: "e-billing", type: "rectangle", x: 0, y: 0, width: 200, height: 100 },
  { id: "t-billing", type: "text", text: "Billing", containerId: "e-billing", x: 40, y: 40, width: 100, height: 20 },
  { id: "e-raise", type: "rectangle", x: 300, y: 0, width: 200, height: 100 },
  { id: "t-raise", type: "text", text: "Raise error", containerId: "e-raise", x: 340, y: 40, width: 100, height: 20 },
  { id: "a-1", type: "arrow", x: 200, y: 50, width: 100, height: 0, startBinding: { elementId: "e-billing" }, endBinding: { elementId: "e-raise" } },
  { id: "a-loop", type: "arrow", x: 400, y: 100, width: 10, height: 10, startBinding: { elementId: "e-raise" }, endBinding: { elementId: "e-raise" } },
];

/** a feature on disk with a saved, bound drawing — through web/feature.ts, the real writer */
async function drawnFeature(home: string) {
  const featuresDir = join(home, "features");
  const r = createFeature(featuresDir, { name: "Invoices", goal: "Bill customers monthly", workspaces: ["api"] }, ["api"]);
  if (!r.ok) throw new Error(r.error);
  const saved = await saveScene(featuresDir, r.id, { base_hash: null, elements: ELEMENTS, files: {} });
  const hash = (saved.body as { scene_hash: string }).scene_hash;
  expect(bindBox(featuresDir, r.id, { element_id: "e-billing", name: "Billing" }).status).toBe(200);
  expect(bindBox(featuresDir, r.id, { element_id: "e-raise", name: "Raise error" }).status).toBe(200);
  expect(bindLink(featuresDir, r.id, { element_id: "a-1" }).status).toBe(200);
  return { featuresDir, id: r.id, hash };
}

interface Turn { question: string; about?: string[]; kind?: string; levels?: unknown[] }

function copilotRun(home: string, featureId: string, turns: Turn[], generation = 1) {
  const runsDir = join(home, "runs");
  const runDir = join(runsDir, copilotRunId(featureId, generation));
  const seen: Array<{ node: string; visit: number; prompt: string; reads: Record<string, unknown>; cwd: string | undefined }> = [];
  const queue = [...turns];
  const agent: Executor = async ({ nodeId, visit, renderedPrompt, reads, cwd }) => {
    seen.push({ node: nodeId, visit, prompt: renderedPrompt ?? "", reads, cwd });
    const t = queue.length > 1 ? queue.shift()! : queue[0]!;
    const turn = { question: t.question, about: t.about ?? [], kind: t.kind ?? "how-we-know", levels: t.levels ?? [] };
    return ok({ "copilot.turn": turn, "copilot.question": turn.question });
  };
  const command = commandExecutor({ featureScene: { featuresDir: join(home, "features") } });
  const engine = (maxSteps?: number) => new Engine(questionFeature, {
    dir: runDir, promptsDir: PROMPTS, executors: { agent, command },
    ...(maxSteps !== undefined ? { maxSteps } : {}),
  });
  return { runDir, runsDir, engine, seen, events: (): LoggedEvent[] => engine().log.read() };
}

const answerWith = (runDir: string, answer: object, text = "") => resolveReply(runDir, { text, answer }, { graphs: GRAPHS });
const nodes = (events: LoggedEvent[]) => events.flatMap((e) => (e.type === "node-started" ? [`${e.node}@${e.visit}`] : []));

describe("the graph (CP-1)", () => {
  test("feature:scene → copilot.turn → feature:scene, the turn read-only and asking, visits unlimited", () => {
    const d = questionFeature.def;
    expect(d.name).toBe("question-feature");
    expect(d.entry).toBe("feature.scene");
    expect(d.inputs).toEqual(["feature"]);
    expect(d.optionalInputs).toEqual({ opening_answer: "" });
    expect(d.edges.map((e) => [e.from, e.to, e.condition ? "if" : "always"])).toEqual([["feature.scene", "copilot.turn", "always"], ["copilot.turn", "feature.scene", "always"]]);
    const turn = d.nodes["copilot.turn"]!;
    expect(turn).toMatchObject({ kind: "agent", prompt: "copilot.turn", readOnly: true, awaitsAnswer: true });
    expect(Object.keys((turn as { writes: object }).writes).sort()).toEqual(["copilot.question", "copilot.turn"]);
    expect(d.nodes["feature.scene"]).toMatchObject({ kind: "command", run: "feature:scene", reads: ["feature"] });
    for (const n of Object.values(d.nodes)) expect("maxVisits" in n).toBe(false);
    expect(Object.values(d.nodes).some((n) => n.kind === "worktree")).toBe(false); // CP-2: no repository
  });

  test("only awaiting-answer is page-scoped, and mid-turn asks are refused (D4, D8)", () => {
    expect(questionFeature.def.pageScopedParks).toEqual(["awaiting-answer"]);
    expect(questionFeature.def.midTurnAsks).toBe("refuse");
    expect(() => questionFeature.validateOrThrow()).not.toThrow();
    expect(GRAPHS["question-feature"]).toBe(questionFeature);
  });
});

describe("a session through the real engine", () => {
  test("a turn parks quietly on its question, in a run with no workspace", async () => {
    const home = tmp("howdah-copilot-");
    const f = await drawnFeature(home);
    const run = copilotRun(home, f.id, [{ question: "An arrow starts and ends on Raise error. What happens there?", about: ["a-loop", "e-raise"], kind: "arrow-self-loop" }]);
    const result = await run.engine().start({ feature: featureInput(f.id, []) });
    expect(result).toMatchObject({ state: "parked", node: "copilot.turn", code: "awaiting-answer" });
    const raised = run.events().findLast((e) => e.type === "attention-raised")!;
    expect(isPageScoped(raised as { page_scoped?: boolean })).toBe(true);
    expect(raised).toMatchObject({ reason: "An arrow starts and ends on Raise error. What happens there?", code: "awaiting-answer" });
    // CP-2: no cwd, so the agent works in the run directory, where the picture would be
    expect(run.seen[0]!.cwd).toBeUndefined();
    const started = run.events().find((e) => e.type === "run-started")!;
    expect(started.type === "run-started" && started.cwd).toBeFalsy();
  });

  test("feature.scene is B1a's checks over the saved drawing, the same function; the turn reads it and the history", async () => {
    const home = tmp("howdah-copilot-");
    const f = await drawnFeature(home);
    const run = copilotRun(home, f.id, [{ question: "Q1" }]);
    await run.engine().start({ feature: featureInput(f.id, []) });
    const scene = run.seen[0]!.reads["feature.scene"] as FeatureScene;
    const state = foldFeature(readFeatureEvents(f.featuresDir, f.id));
    const read = readSceneFile(f.featuresDir, f.id, f.hash);
    if (!read.ok) throw new Error(read.reason);
    const picture = resolvePicture(state, read.scene);
    expect(scene.scene_hash).toBe(f.hash);
    expect(scene.gaps).toEqual(pictureGaps(state, read.scene, picture));
    expect(scene.gaps.some((g) => g.kind === "arrow-self-loop")).toBe(true);
    expect(scene.unapproved).toEqual([]);
    expect(scene.picture).toBeNull(); // no preview was uploaded: text only
    expect(scene.text).toContain('- billing: "Billing" [e-billing]');
    expect(scene.element_ids).toContain("a-loop");
    expect(run.seen[0]!.reads["copilot.history"]).toEqual({ levels: {}, exchanges: [], skipped: [], answered: false, asked_kinds: [] });
    // HOW-130: what a level may rate and the answer a quote must come from — none yet
    expect(scene.slugs).toEqual(["billing", "raise-error"]);
    expect(run.seen[0]!.reads["copilot.answer"]).toBeNull();
    expect(run.seen[0]!.prompt).toContain('"scene_hash":"' + f.hash);
  });

  test("an answer routes through feature:scene into the next turn, which sees it in the history and the answer suffix — and reconstructs VERIFIED (R6a, D5)", async () => {
    const home = tmp("howdah-copilot-");
    const f = await drawnFeature(home);
    const run = copilotRun(home, f.id, [{ question: "Who finds out when billing fails?", kind: "failure-owner", about: ["e-billing"] }, { question: "How will you know it works?" }]);
    await run.engine().start({ feature: featureInput(f.id, []) });
    expect(answerWith(run.runDir, { kind: "answer", typed: "The finance team, by email" })).toMatchObject({ ok: true, rendered: true });
    const second = await run.engine().resume();
    expect(second).toMatchObject({ state: "parked", node: "copilot.turn", code: "awaiting-answer", reason: "How will you know it works?" });
    expect(nodes(run.events())).toEqual(["feature.scene@1", "copilot.turn@1", "feature.scene@2", "copilot.turn@2"]);

    const turn2 = run.seen[1]!;
    const history = turn2.reads["copilot.history"] as CopilotHistory;
    expect(history.exchanges).toEqual([expect.objectContaining({ question: "Who finds out when billing fails?", answer: { kind: "answer", typed: "The finance team, by email", drawn: "" } })]);
    expect(history.answered).toBe(true);
    expect(turn2.prompt).toContain("The finance team, by email");

    // the second render is reconstructed from the pinned prompt and proven by its hash
    const rendered = run.events().filter((e) => e.type === "prompt-rendered");
    const last = rendered.at(-1)!;
    expect(last.type === "prompt-rendered" && last.visit).toBe(2);
    const rebuilt = reconstructRender(run.runDir, (last as { rendered_hash: string }).rendered_hash);
    expect(rebuilt?.verified).toBe(true);
    expect(rebuilt?.context_read).toHaveProperty(["copilot.history"]);

    // and the panel's fold over the same logs is the history the turn read (D5: one function)
    expect(foldCopilotHistory(copilotGenerations(run.runsDir, f.id)).exchanges[0]).toEqual(history.exchanges[0]!);
  });

  test("Skip with no words reaches the next turn; a bare resume re-parks the same question (D2)", async () => {
    const home = tmp("howdah-copilot-");
    const f = await drawnFeature(home);
    const run = copilotRun(home, f.id, [{ question: "Q1" }, { question: "Q2" }]);
    await run.engine().start({ feature: featureInput(f.id, []) });
    const bare = await run.engine().resume();
    expect(bare).toMatchObject({ state: "parked", node: "copilot.turn", reason: "Q1" });
    expect(nodes(run.events())).toEqual(["feature.scene@1", "copilot.turn@1"]);
    expect(answerWith(run.runDir, { kind: "skip" })).toMatchObject({ ok: true });
    await run.engine().resume();
    const history = run.seen[1]!.reads["copilot.history"] as CopilotHistory;
    expect(history.skipped).toEqual(["Q1"]);
    expect(history.answered).toBe(false);
  });

  test("a long session never meets maxSteps or maxVisits: each resume takes two steps", async () => {
    const home = tmp("howdah-copilot-");
    const f = await drawnFeature(home);
    const run = copilotRun(home, f.id, [{ question: "Q" }]);
    await run.engine(2).start({ feature: featureInput(f.id, []) });
    for (let i = 0; i < 12; i++) {
      expect(answerWith(run.runDir, { kind: "skip" })).toMatchObject({ ok: true });
      expect(await run.engine(2).resume()).toMatchObject({ state: "parked", code: "awaiting-answer" });
    }
    expect(run.events().filter((e) => e.type === "node-started" && e.node === "copilot.turn")).toHaveLength(13);
  });

  test("the PNG of THIS scene is copied into the run directory; a stale one never is", async () => {
    const home = tmp("howdah-copilot-");
    const f = await drawnFeature(home);
    const previews = join(f.featuresDir, f.id, "previews");
    mkdirSync(previews, { recursive: true });
    writeFileSync(join(previews, `${"0".repeat(64)}.png`), "stale");
    const stale = copilotRun(home, f.id, [{ question: "Q" }]);
    await stale.engine().start({ feature: featureInput(f.id, []) });
    expect((stale.seen[0]!.reads["feature.scene"] as FeatureScene).picture).toBeNull();

    writeFileSync(join(previews, `${f.hash}.png`), "png bytes");
    const run = copilotRun(home, f.id, [{ question: "Q" }], 2);
    await run.engine().start({ feature: featureInput(f.id, []) });
    const picture = (run.seen[0]!.reads["feature.scene"] as FeatureScene).picture!;
    expect(picture).toBe(`scene-${f.hash.slice(0, 12)}.png`);
    expect(readFileSync(join(run.runDir, picture), "utf8")).toBe("png bytes");
    expect(existsSync(join(stale.runDir, picture))).toBe(false);
  });

  test("after an approval, a changed drawing's unapproved changes reach the turn", async () => {
    const home = tmp("howdah-copilot-");
    const f = await drawnFeature(home);
    // the self-loop is not bound, so the picture approves
    expect(approve(f.featuresDir, f.id, { scene_hash: f.hash }).status).toBe(200);
    expect(bindBox(f.featuresDir, f.id, { element_id: "e-raise-2", name: "x" }).status).not.toBe(200); // not in the drawing
    const saved = await saveScene(f.featuresDir, f.id, { base_hash: f.hash, elements: [...ELEMENTS, { id: "e-new", type: "rectangle", x: 0, y: 300, width: 100, height: 50 }], files: {} });
    expect(saved.status).toBe(200);
    expect(bindBox(f.featuresDir, f.id, { element_id: "e-new", name: "Retry queue" }).status).toBe(200);
    const run = copilotRun(home, f.id, [{ question: "Q" }]);
    await run.engine().start({ feature: featureInput(f.id, []) });
    const scene = run.seen[0]!.reads["feature.scene"] as FeatureScene;
    const state = foldFeature(readFeatureEvents(f.featuresDir, f.id));
    const read = readSceneFile(f.featuresDir, f.id, state.latestScene!);
    if (!read.ok) throw new Error(read.reason);
    expect(scene.unapproved).toEqual(unapprovedChanges(state, resolvePicture(state, read.scene)));
    expect(scene.unapproved.map((c) => c.kind)).toContain("box-added");
    expect(scene.text).toContain("Changed since the last approval");
  });

  test("a feature that cannot be read fails the step and RINGS — only awaiting-answer is quiet (CP-5)", async () => {
    const home = tmp("howdah-copilot-");
    const run = copilotRun(home, "ghost-abc123", [{ question: "Q" }]);
    const result = await run.engine().start({ feature: featureInput("ghost-abc123", []) });
    expect(result).toMatchObject({ state: "parked", node: "feature.scene" });
    expect(result.state === "parked" && result.reason).toContain("does not exist");
    const raised = run.events().findLast((e) => e.type === "attention-raised")!;
    expect(isPageScoped(raised as { page_scoped?: boolean })).toBe(false);
    expect(run.seen).toEqual([]);
  });

  test("HOW-130: a turn's levels round-trip — the next turn reads the answer it is checked against, then the level in its history, and reconstructs VERIFIED", async () => {
    const home = tmp("howdah-copilot-");
    const f = await drawnFeature(home);
    const typed = "Billing charges the card on the first of the month";
    const level = { slug: "billing", level: 1, quote: "charges the card on the first" };
    const run = copilotRun(home, f.id, [{ question: "Q1" }, { question: "Q2", levels: [level] }, { question: "Q3" }]);
    await run.engine().start({ feature: featureInput(f.id, []) });
    answerWith(run.runDir, { kind: "answer", typed, drawn: "a Card box" });
    await run.engine().resume();
    const turn2 = run.seen[1]!;
    expect(turn2.reads["copilot.answer"]).toEqual({ kind: "answer", typed, drawn: "a Card box" });
    // the reads the engine gave this turn are exactly enough for the check to judge its levels
    const writes = (levels: unknown[]) => ({ "copilot.turn": { question: "Q2", about: [], kind: "how-we-know", levels }, "copilot.question": "Q2" });
    expect(copilotTurnProblem(writes([level]), turn2.reads)).toBeNull();
    expect(copilotTurnProblem(writes([{ ...level, quote: "a Card box" }]), turn2.reads)).toContain("drawn part");
    expect(copilotTurnProblem(writes([{ ...level, slug: "card" }]), turn2.reads)).toContain("not a box bound");
    expect(copilotTurnProblem(writes([{ ...level, level: 2 }]), turn2.reads)).toContain("at most one step");

    answerWith(run.runDir, { kind: "answer", typed: "on-call gets paged" });
    await run.engine().resume();
    const turn3 = run.seen[2]!;
    expect((turn3.reads["copilot.history"] as CopilotHistory).levels).toEqual({ billing: { level: 1, quote: level.quote, generation: 1, visit: 2 } });
    const last = run.events().filter((e) => e.type === "prompt-rendered").at(-1)!;
    const rebuilt = reconstructRender(run.runDir, (last as { rendered_hash: string }).rendered_hash);
    expect(rebuilt?.verified).toBe(true);
    // the answer reaches the prompt through the answer suffix, not a template reference, so the render is unchanged by the new read
    expect(rebuilt?.context_read).toHaveProperty(["copilot.history"]);
  });
});
