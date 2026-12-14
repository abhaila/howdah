/**
 * HOW-126: the co-pilot's server half — the one way in (`pressCopilot`, D3, D7), the read model
 * (`copilotView`, D5) and the PNG preview store (CP-2). Runs are real engine runs of
 * question-feature with a scripted turn; the spawn is the seam, so nothing spends tokens.
 */
import { describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { Engine, type Executor } from "../engine/run";
import { commandExecutor } from "../engine/executors/worktree";
import { copilotGenerations } from "../engine/executors/feature-scene";
import { questionFeature, type QuestionFeatureCtx } from "../graphs/question-feature";
import { copilotRunId, copilotTurnProblem, foldCopilotHistory } from "../core/copilot";
import { defineGraph } from "../core/graph";
import { graphHash } from "../engine/graph-pin";
import { featureInput, type SceneElement } from "../core/feature";
import { EventLog, readLog } from "../log/write";
import { deriveSummary } from "./derive";
import { copilotView, pressCopilot } from "./copilot";
import { bindBox, createFeature, featureView, handleFeatureRoute, listFeatures, PREVIEW_MAX_BYTES, saveScene, type FeatureCtx } from "./feature";

const PROMPTS = join(dirname(import.meta.dir), "prompts");
const tmp = () => mkdtempSync(join(tmpdir(), "howdah-copilot-web-"));
const ELEMENTS: SceneElement[] = [
  { id: "e-billing", type: "rectangle", x: 0, y: 0, width: 200, height: 100 },
  { id: "t-billing", type: "text", text: "Billing", containerId: "e-billing", x: 40, y: 40, width: 100, height: 20 },
];
const PNG_BYTES = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from("rest of a png")]);
const PNG = `data:image/png;base64,${PNG_BYTES.toString("base64")}`;

async function setup() {
  const home = tmp();
  const featuresDir = join(home, "features");
  const runsDir = join(home, "runs");
  const r = createFeature(featuresDir, { name: "Invoices", goal: "Bill monthly", workspaces: ["api"] }, ["api"]);
  if (!r.ok) throw new Error(r.error);
  const saved = await saveScene(featuresDir, r.id, { base_hash: null, elements: ELEMENTS, files: {} });
  const hash = (saved.body as { scene_hash: string }).scene_hash;
  bindBox(featuresDir, r.id, { element_id: "e-billing", name: "Billing" });
  const spawned: string[][] = [];
  const answered: Array<{ run: string; node: string; visit: number }> = [];
  const ctx: FeatureCtx = {
    featuresDir, runsDir, workspaceNames: () => ["api"],
    runInfo: (rid) => {
      const p = join(runsDir, rid, "run.jsonl");
      if (!existsSync(p)) return null;
      const s = deriveSummary(rid, readLog(p));
      return { status: s.status, graph: s.graph, name: s.name, goal: s.goal };
    },
    spawnRun: (argv) => void spawned.push(argv),
    answered: (run, ask) => void answered.push({ run, ...ask }),
  };
  return { home, featuresDir, runsDir, id: r.id, hash, ctx, spawned, answered };
}

/** run generation `n` through the real engine to its first question */
async function asking(s: Awaited<ReturnType<typeof setup>>, n = 1, question = "Who finds out when billing fails?") {
  const agent: Executor = async () => ({ status: "succeeded", writes: { "copilot.turn": { question, about: ["e-billing"], kind: "failure-owner", levels: [] }, "copilot.question": question } });
  const dir = join(s.runsDir, copilotRunId(s.id, n));
  const engine = new Engine(questionFeature, { dir, promptsDir: PROMPTS, executors: { agent, command: commandExecutor({ featureScene: { featuresDir: s.featuresDir } }) } });
  await engine.start({ feature: featureInput(s.id, []) });
  return { dir, log: new EventLog(join(dir, "run.jsonl")) };
}

const flag = (argv: string[], name: string) => (argv.includes(name) ? argv[argv.indexOf(name) + 1] : undefined);

describe("pressCopilot: the one way in (D3, D7)", () => {
  test("the first press spawns copilot--<id>--g1 with no workspace, through launchArgs; a second press joins it", async () => {
    const s = await setup();
    const first = pressCopilot(s.ctx, s.id, {});
    expect(first.status).toBe(200);
    expect(first.body).toMatchObject({ ok: true, spawned: true, run_id: copilotRunId(s.id, 1), copilot: { state: "starting", generation: 1 } });
    expect(s.spawned).toHaveLength(1);
    const argv = s.spawned[0]!;
    expect(argv.slice(0, 4)).toEqual(["run", "question-feature", "--id", copilotRunId(s.id, 1)]);
    expect(argv).not.toContain("--workspace");
    expect(argv).not.toContain("--dir");
    expect(flag(argv, "--name")).toBe("Co-pilot · Invoices");
    expect(argv).toContain(`feature=${featureInput(s.id, [])}`);
    expect(argv.some((a) => a.startsWith("opening_answer="))).toBe(false);
    // a double press, or a second tab
    expect(pressCopilot(s.ctx, s.id, {}).body).toMatchObject({ spawned: false, run_id: copilotRunId(s.id, 1) });
    expect(s.spawned).toHaveLength(1);
  });

  test("a claim whose run never started is spawned again, on the same id", async () => {
    const s = await setup();
    pressCopilot(s.ctx, s.id, {});
    const later = Date.now() + 61_000;
    expect(pressCopilot(s.ctx, s.id, {}, later).body).toMatchObject({ spawned: true, run_id: copilotRunId(s.id, 1) });
    expect(s.spawned.map((a) => flag(a, "--id"))).toEqual([copilotRunId(s.id, 1), copilotRunId(s.id, 1)]);
  });

  test("a press on a standing question is a look-again; Send is an answer — each a reply, and the run is woken", async () => {
    const s = await setup();
    const g1 = await asking(s);
    expect(copilotView(s.ctx, s.id)).toMatchObject({ state: "asking", stale: false, ask: { question: "Who finds out when billing fails?", about: ["e-billing"], kind: "failure-owner", visit: 1, scene_hash: s.hash } });
    const r = pressCopilot(s.ctx, s.id, {});
    expect(r.status).toBe(200);
    const resolved = readLog(join(g1.dir, "run.jsonl")).findLast((e) => e.type === "attention-resolved")!;
    expect(resolved).toMatchObject({ node: "copilot.turn", visit: 1, source: "operator", answer: { kind: "look-again", typed: "", drawn: "" } });
    expect(s.answered).toEqual([{ run: copilotRunId(s.id, 1), node: "copilot.turn", visit: 1 }]);
    expect(s.spawned).toEqual([]);
  });

  test("Send carries the typed words; Skip carries none; a malformed answer is a 400", async () => {
    const s = await setup();
    const g1 = await asking(s);
    expect(pressCopilot(s.ctx, s.id, { answer: { kind: "answer", typed: "The finance team" } }).status).toBe(200);
    expect(readLog(join(g1.dir, "run.jsonl")).findLast((e) => e.type === "attention-resolved")).toMatchObject({ answer: { kind: "answer", typed: "The finance team", drawn: "" } });
    expect(pressCopilot(s.ctx, s.id, { answer: { kind: "answer", typed: "  " } }).status).toBe(400);
    expect(pressCopilot(s.ctx, s.id, { answer: { kind: "shout" } }).status).toBe(400);
  });

  const stale: Array<[string, (log: EventLog) => void]> = [
    ["finished", (log) => log.append({ type: "run-finished", outcome: "success" })],
    ["aborted", (log) => log.append({ type: "run-finished", outcome: "aborted" })],
    ["parked engine-error", (log) => log.append({ type: "attention-raised", node: "copilot.turn", visit: 2, reason: "crashing", code: "engine-error" })],
    ["parked graph-changed", (log) => log.append({ type: "attention-raised", node: "feature.scene", visit: 2, reason: "changed", code: "graph-changed" })],
  ];
  for (const [what, make] of stale) {
    test(`a generation ${what} is stale: a press starts g2, and the history is carried`, async () => {
      const s = await setup();
      const g1 = await asking(s);
      pressCopilot(s.ctx, s.id, { answer: { kind: "answer", typed: "Finance" } }); // an exchange to carry
      make(g1.log);
      expect(copilotView(s.ctx, s.id)).toMatchObject({ stale: true });
      const r = pressCopilot(s.ctx, s.id, {});
      expect(r.body).toMatchObject({ spawned: true, run_id: copilotRunId(s.id, 2), copilot: { generation: 2, state: "starting" } });
      expect(flag(s.spawned[0]!, "--id")).toBe(copilotRunId(s.id, 2));
      const v = copilotView(s.ctx, s.id)!;
      expect(v.history.exchanges.map((x) => [x.generation, x.question, x.answer?.typed])).toEqual([[1, "Who finds out when billing fails?", "Finance"]]);
    });
  }

  test("a generation pinned to an older graph is stale; an answer sent to it opens g2 and rings nothing (D7)", async () => {
    const s = await setup();
    const g1 = await asking(s);
    const path = join(g1.dir, "run.jsonl");
    const lines = readFileSync(path, "utf8").split("\n");
    lines[0] = lines[0]!.replace(/"graph_hash":"[0-9a-f]+"/, `"graph_hash":"${"f".repeat(64)}"`);
    writeFileSync(path, lines.join("\n"));
    const before = readFileSync(path, "utf8");
    expect(copilotView(s.ctx, s.id)).toMatchObject({ state: "asking", stale: true });
    const r = pressCopilot(s.ctx, s.id, { answer: { kind: "skip" } });
    expect(r.body).toMatchObject({ spawned: true, run_id: copilotRunId(s.id, 2) });
    expect(flag(s.spawned[0]!, "-i")).toBeDefined();
    expect(s.spawned[0]).toContain(`opening_answer=${JSON.stringify({ kind: "skip", typed: "", drawn: "" })}`);
    // the old generation is not answered (no resume, no graph-changed park) and nothing is woken
    expect(readFileSync(path, "utf8")).toBe(before);
    expect(s.answered).toEqual([]);
  });

  test("HOW-130: a generation on the REAL pre-levels graph is stale; an answer opens g2 quietly, and g2's level is earned from it (D7)", async () => {
    const s = await setup();
    // question-feature as HOW-126 shipped it: no copilot.answer write on feature.scene, no read on copilot.turn
    const d = questionFeature.def;
    const sceneNode = d.nodes["feature.scene"] as { writes: Record<string, unknown> };
    const turnNode = d.nodes["copilot.turn"] as { reads: string[] };
    const { "copilot.answer": _dropped, ...oldWrites } = sceneNode.writes;
    const oldGraph = defineGraph<QuestionFeatureCtx>({
      ...d,
      nodes: {
        ...d.nodes,
        "feature.scene": { ...d.nodes["feature.scene"]!, writes: oldWrites } as never,
        "copilot.turn": { ...d.nodes["copilot.turn"]!, reads: turnNode.reads.filter((k) => k !== "copilot.answer") } as never,
      },
    } as never);
    expect(graphHash(oldGraph)).not.toBe(graphHash(questionFeature));

    const q1 = "Who finds out when billing fails?";
    const command = commandExecutor({ featureScene: { featuresDir: s.featuresDir } });
    const g1dir = join(s.runsDir, copilotRunId(s.id, 1));
    const old = new Engine(oldGraph, { dir: g1dir, promptsDir: PROMPTS, executors: { command, agent: async () => ({ status: "succeeded", writes: { "copilot.turn": { question: q1, about: [], kind: "failure-owner", levels: [] }, "copilot.question": q1 } }) } });
    expect(await old.start({ feature: featureInput(s.id, []) })).toMatchObject({ state: "parked", code: "awaiting-answer" });
    const g1path = join(g1dir, "run.jsonl");
    const before = readFileSync(g1path, "utf8");
    expect(copilotView(s.ctx, s.id)).toMatchObject({ generation: 1, state: "asking", stale: true });

    const typed = "The finance team gets an email from Billing";
    const r = pressCopilot(s.ctx, s.id, { answer: { kind: "answer", typed } });
    expect(r.body).toMatchObject({ spawned: true, run_id: copilotRunId(s.id, 2) });
    const opening = JSON.stringify({ kind: "answer", typed, drawn: "" });
    expect(s.spawned[0]).toContain(`opening_answer=${opening}`);
    expect(readFileSync(g1path, "utf8")).toBe(before); // g1 untouched: no reply, no resume, no graph-changed park
    expect(s.answered).toEqual([]);

    // g2 runs on the current graph with the opening answer, and earns a level from it
    const level = { slug: "billing", level: 1, quote: "gets an email from Billing" };
    let reads: Record<string, unknown> = {};
    const g2dir = join(s.runsDir, copilotRunId(s.id, 2));
    const fresh = new Engine(questionFeature, { dir: g2dir, promptsDir: PROMPTS, executors: { command, agent: async (a) => {
      reads = a.reads;
      return { status: "succeeded", writes: { "copilot.turn": { question: "Q2", about: [], kind: "how-we-know", levels: [level] }, "copilot.question": "Q2" } };
    } } });
    expect(await fresh.start({ feature: featureInput(s.id, []), opening_answer: opening })).toMatchObject({ state: "parked", code: "awaiting-answer" });
    expect(reads["copilot.answer"]).toEqual({ kind: "answer", typed, drawn: "" });
    expect(copilotTurnProblem({ "copilot.turn": { question: "Q2", about: [], kind: "how-we-know", levels: [level] }, "copilot.question": "Q2" }, reads)).toBeNull();

    const v = copilotView(s.ctx, s.id)!;
    expect(v).toMatchObject({ generation: 2, state: "asking", stale: false });
    expect(v.history.exchanges.map((x) => [x.generation, x.question, x.answer?.typed ?? null])).toEqual([[1, q1, typed], [2, "Q2", null]]);
    expect(v.history.levels).toEqual({ billing: { level: 1, quote: level.quote, generation: 2, visit: 1 } });
    // nothing rang: every park in either generation is the quiet, page-scoped question
    for (const dir of [g1dir, g2dir]) {
      const raised = readLog(join(dir, "run.jsonl")).filter((e) => e.type === "attention-raised");
      expect(raised.length).toBeGreaterThan(0);
      for (const e of raised) expect(e).toMatchObject({ code: "awaiting-answer", page_scoped: true });
      expect(readLog(join(dir, "run.jsonl")).some((e) => e.type === "attention-raised" && e.code === "graph-changed")).toBe(false);
    }
  });

  test("while it runs a press joins it; parked on anything else it is a 409 with the park's remedy", async () => {
    const s = await setup();
    const g1 = await asking(s);
    pressCopilot(s.ctx, s.id, { answer: { kind: "skip" } });
    g1.log.append({ type: "node-started", node: "feature.scene", visit: 2 } as never);
    expect(copilotView(s.ctx, s.id)).toMatchObject({ state: "running" });
    expect(pressCopilot(s.ctx, s.id, {}).body).toMatchObject({ spawned: false });
    g1.log.append({ type: "attention-raised", node: "copilot.turn", visit: 2, reason: "not logged in", code: "harness-unauthenticated" });
    const v = copilotView(s.ctx, s.id)!;
    expect(v).toMatchObject({ state: "parked", stale: false, park: { code: "harness-unauthenticated", retry: false } });
    expect(v.park!.label).toBeTruthy();
    const r = pressCopilot(s.ctx, s.id, {});
    expect(r.status).toBe(409);
    expect((r.body as { error: string }).error).toContain(v.park!.title);
    expect(s.spawned).toEqual([]);
  });

  test("a closed feature takes no question", async () => {
    const s = await setup();
    const res = await handleFeatureRoute(new Request(`http://localhost/api/features/${s.id}/close`, { method: "POST" }), new URL(`http://localhost/api/features/${s.id}/close`), s.ctx);
    expect(res!.status).toBe(200);
    expect(pressCopilot(s.ctx, s.id, {}).status).toBe(409);
    expect(s.spawned).toEqual([]);
  });

  test("POST /api/features/:id/copilot is the route", async () => {
    const s = await setup();
    const url = `http://localhost/api/features/${s.id}/copilot`;
    const res = await handleFeatureRoute(new Request(url, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" }), new URL(url), s.ctx);
    expect(res!.status).toBe(200);
    expect(await res!.json()).toMatchObject({ ok: true, spawned: true, run_id: copilotRunId(s.id, 1) });
  });
});

describe("the read model", () => {
  test("the co-pilot is not a build run: out of runs, phase, waiting and the Features list — and its history is the turn's fold (D5)", async () => {
    const s = await setup();
    await asking(s);
    const view = featureView(s.ctx, s.id);
    expect(view.runs).toEqual([]);
    expect(view.waiting).toEqual([]);
    expect(view.notOnBox).toEqual([]);
    expect(view.phase.kind).toBe("drawing");
    expect(view.copilot).toMatchObject({ run_id: copilotRunId(s.id, 1), state: "asking" });
    expect(view.copilot!.history).toEqual(foldCopilotHistory(copilotGenerations(s.runsDir, s.id)));
    expect(listFeatures(s.ctx).find((f) => f.id === s.id)).toMatchObject({ rollup: null, waiting: 0 });
  });

  test("before the first press there is no co-pilot", async () => {
    const s = await setup();
    expect(featureView(s.ctx, s.id).copilot).toBeNull();
  });
});

describe("the PNG preview (CP-2)", () => {
  const put = (s: Awaited<ReturnType<typeof setup>>, hash: string, body: unknown) => {
    const url = `http://localhost/api/features/${s.id}/previews/${hash}`;
    return handleFeatureRoute(new Request(url, { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }), new URL(url), s.ctx);
  };

  test("stored once, by the hash of a scene this feature saved", async () => {
    const s = await setup();
    const first = await put(s, s.hash, { dataURL: PNG });
    expect(first!.status).toBe(200);
    expect(await first!.json()).toEqual({ ok: true, stored: true });
    const file = join(s.featuresDir, s.id, "previews", `${s.hash}.png`);
    expect(readFileSync(file)).toEqual(PNG_BYTES);
    expect(await (await put(s, s.hash, { dataURL: PNG }))!.json()).toEqual({ ok: true, stored: false });
  });

  test("refused: an unknown scene 404, not a PNG 400, over the cap 413", async () => {
    const s = await setup();
    expect((await put(s, "a".repeat(64), { dataURL: PNG }))!.status).toBe(404);
    expect((await put(s, "nothex", { dataURL: PNG }))!.status).toBe(400);
    expect((await put(s, s.hash, { dataURL: `data:image/png;base64,${Buffer.from("GIF89a....").toString("base64")}` }))!.status).toBe(400);
    expect((await put(s, s.hash, {}))!.status).toBe(400);
    const big = Buffer.concat([PNG_BYTES, Buffer.alloc(PREVIEW_MAX_BYTES)]);
    expect((await put(s, s.hash, { dataURL: `data:image/png;base64,${big.toString("base64")}` }))!.status).toBe(413);
    expect(existsSync(join(s.featuresDir, s.id, "previews", `${s.hash}.png`))).toBe(false);
  });
});

