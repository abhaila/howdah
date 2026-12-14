/**
 * HOW-130 — the co-pilot's levels check over the fake claude wire, on the REAL question-feature
 * graph with the REAL feature:scene over a feature on disk: a level whose quote the operator never
 * typed is REFUSED, the one same-session repair turn names why, and a corrected level is accepted
 * and folded into the next turn's `copilot.history`. A repair that is still wrong fails the
 * attempt, and that park RINGS — only `awaiting-answer` is page-scoped (D4).
 */
import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { Engine } from "../run";
import { claudeExecutor } from "./claude";
import { commandExecutor } from "./worktree";
import { resolveReply } from "../control";
import { questionFeature } from "../../graphs/question-feature";
import { GRAPHS } from "../../graphs/index";
import { copilotRunId, type CopilotHistory } from "../../core/copilot";
import { featureInput, type SceneElement } from "../../core/feature";
import { isPageScoped } from "../../core/page-scope";
import { bindBox, createFeature, saveScene } from "../../web/feature";
import { readLog } from "../../log/write";

const FAKE = join(import.meta.dir, "fake-claude.ts");
const PROMPTS = join(dirname(dirname(import.meta.dir)), "prompts");
const ENV = ["FAKE_CLAUDE_SCRIPT", "FAKE_CLAUDE_REPAIR_OUTPUTS", "FAKE_CAPTURE", "FAKE_CLAUDE_ASK", "FAKE_CLAUDE_RATELIMIT"];
afterEach(() => { for (const k of ENV) delete process.env[k]; });

const ELEMENTS: SceneElement[] = [
  { id: "e-billing", type: "rectangle", x: 0, y: 0, width: 200, height: 100 },
  { id: "t-billing", type: "text", text: "Billing", containerId: "e-billing", x: 40, y: 40, width: 100, height: 20 },
];
const TYPED = "Billing retries the charge three times, then emails the customer";
const Q1 = "What does Billing do when a charge fails?";
const Q2 = "Who finds out when the email bounces?";
const turn = (question: string, levels: unknown[]) => ({ "copilot.turn": { question, about: [], kind: "failure-owner", levels }, "copilot.question": question });

async function setup(repair: unknown[]) {
  const home = mkdtempSync(join(tmpdir(), "howdah-copilot-levels-"));
  const featuresDir = join(home, "features");
  const f = createFeature(featuresDir, { name: "Invoices", goal: "Bill monthly", workspaces: ["api"] }, ["api"]);
  if (!f.ok) throw new Error(f.error);
  expect((await saveScene(featuresDir, f.id, { base_hash: null, elements: ELEMENTS, files: {} })).status).toBe(200);
  expect(bindBox(featuresDir, f.id, { element_id: "e-billing", name: "Billing" }).status).toBe(200);

  const runDir = join(home, "runs", copilotRunId(f.id, 1));
  const script = join(home, "script.json");
  writeFileSync(script, JSON.stringify({ turns: [
    { match: "copilot.turn", outputs: turn(Q1, []) },
    // the second turn forges a quote the operator never typed
    { match: "copilot.turn", outputs: turn(Q2, [{ slug: "billing", level: 1, quote: "Billing refunds the customer at once" }]) },
  ] }));
  const capture = join(home, "capture.jsonl");
  Object.assign(process.env, {
    FAKE_CLAUDE_SCRIPT: script, FAKE_CAPTURE: capture, FAKE_CLAUDE_ASK: "0", FAKE_CLAUDE_RATELIMIT: "0",
    FAKE_CLAUDE_REPAIR_OUTPUTS: JSON.stringify(turn(Q2, repair)),
  });
  const engine = () => new Engine(questionFeature, {
    dir: runDir, promptsDir: PROMPTS,
    executors: {
      agent: claudeExecutor({ attentionDir: join(home, "attention"), binary: FAKE, askPollMs: 20, notifiers: [] }),
      command: commandExecutor({ featureScene: { featuresDir } }),
    },
  });
  expect(await engine().start({ feature: featureInput(f.id, []) })).toMatchObject({ state: "parked", code: "awaiting-answer", reason: Q1 });
  expect(resolveReply(runDir, { text: "", answer: { kind: "answer", typed: TYPED, drawn: "an arrow from Billing to Email" } }, { graphs: GRAPHS })).toMatchObject({ ok: true });
  const captured = () => readFileSync(capture, "utf8").trim().split("\n").map((l) => JSON.parse(l) as string);
  return { engine, runDir, captured };
}

describe("HOW-130: a level's quote is checked against the typed answer, through the repair turn", () => {
  test("a forged quote is refused, the repair names it, and the corrected level is accepted and reaches the next turn", async () => {
    const { engine, runDir, captured } = await setup([{ slug: "billing", level: 1, quote: "retries the charge three times" }]);
    expect(await engine().resume()).toMatchObject({ state: "parked", code: "awaiting-answer", reason: Q2 });
    const repair = captured().at(-1)!;
    expect(repair).toStartWith("Your outputs object was refused");
    expect(repair).toContain("copilot.turn.levels[0].quote is not in the operator's typed answer");
    const events = readLog(join(runDir, "run.jsonl"));
    const finished = events.filter((e) => e.type === "node-finished" && e.node === "copilot.turn");
    expect(finished.at(-1)).toMatchObject({ status: "succeeded", writes: { "copilot.turn": { levels: [{ slug: "billing", level: 1, quote: "retries the charge three times" }] } } });
    // the turn read the answer it was checked against
    const scene = events.filter((e) => e.type === "node-finished" && e.node === "feature.scene").at(-1)!;
    expect(scene).toMatchObject({ writes: { "copilot.answer": { kind: "answer", typed: TYPED } } });

    // the next feature:scene folds the accepted level into copilot.history
    expect(resolveReply(runDir, { text: "", answer: { kind: "skip", typed: "", drawn: "" } }, { graphs: GRAPHS })).toMatchObject({ ok: true });
    await engine().resume();
    const later = readLog(join(runDir, "run.jsonl")).filter((e) => e.type === "node-finished" && e.node === "feature.scene").at(-1)!;
    const history = (later as { writes: Record<string, unknown> }).writes["copilot.history"] as CopilotHistory;
    expect(history.levels.billing).toMatchObject({ level: 1, quote: "retries the charge three times" });
    expect((later as { writes: Record<string, unknown> }).writes["copilot.answer"]).toMatchObject({ kind: "skip" });
  }, 30_000);

  test("a repair that quotes the drawn part is still refused: the attempt fails and the park RINGS", async () => {
    const { engine, runDir, captured } = await setup([{ slug: "billing", level: 1, quote: "an arrow from Billing to Email" }]);
    const res = await engine().resume();
    expect(res).toMatchObject({ state: "parked", node: "copilot.turn" });
    expect(res.state === "parked" && res.code).not.toBe("awaiting-answer");
    expect((res as { reason: string }).reason).toContain("drawn part of the answer, which is never evidence");
    expect(captured().at(-1)!).toContain("is not in the operator's typed answer");
    const events = readLog(join(runDir, "run.jsonl"));
    expect(events.filter((e) => e.type === "node-finished" && e.node === "copilot.turn").at(-1)).toMatchObject({ status: "failed", writes: {} });
    const raised = events.findLast((e) => e.type === "attention-raised")!;
    expect(isPageScoped(raised as { page_scoped?: boolean })).toBe(false);
  }, 30_000);
});
