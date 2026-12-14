/**
 * HOW-102 — an agent's outputs are checked against their FIELD's type and choices, not only
 * for presence. A builder graph whose `verdict` is a choice of pass/reject, with an
 * "Otherwise" route beside the two conditional ones, used to take Otherwise when the agent
 * wrote "PASS" — and that route can lead to publish. The wrong value must instead get the
 * existing same-session repair turn (engine/executors/outputs.ts buildRepairInstruction), and a
 * repair that is still wrong must fail the attempt (and park) rather than fall to Otherwise.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Engine } from "../run";
import { claudeExecutor } from "./claude";
import { buildGraph, type GraphSpec } from "../../core/graph-spec";
import { readLog } from "../../log/write";
import { reconstructRender } from "../../prompts/library";
import { checkWrites } from "./outputs";
import { outputTypesFor } from "../../core/output-types";
import { SUFFIX_VERSION } from "../../core/template";

const FAKE = join(import.meta.dir, "fake-claude.ts");
const ENV = ["FAKE_CLAUDE_SCRIPT", "FAKE_CLAUDE_REPAIR_OUTPUTS", "FAKE_CAPTURE", "FAKE_CLAUDE_ASK", "FAKE_CLAUDE_RATELIMIT"];
afterEach(() => { for (const k of ENV) delete process.env[k]; });

const SPEC: GraphSpec = {
  version: 1,
  name: "judged",
  description: "a builder graph whose verdict is a choice, with an Otherwise route",
  fields: [
    { key: "goal", kind: "text", scope: "sticky" },
    { key: "verdict", kind: "choice", scope: "cleared", choices: ["pass", "reject"] },
  ],
  inputs: ["goal"],
  entry: "judge",
  nodes: [
    { id: "judge", kind: "agent", prompt: "judged.judge", reads: ["goal"], writes: ["verdict"] },
    { id: "passed", kind: "terminal", outcome: "success" },
    { id: "rejected", kind: "terminal", outcome: "failed" },
    { id: "published", kind: "terminal", outcome: "success", label: "Otherwise" },
  ],
  edges: [
    { from: "judge", to: "passed", when: { op: "equals", key: "verdict", value: "pass" } },
    { from: "judge", to: "rejected", when: { op: "equals", key: "verdict", value: "reject" } },
    { from: "judge", to: "published" },
  ],
};

function run(first: unknown, repair?: unknown) {
  const dir = mkdtempSync(join(tmpdir(), "howdah-out-types-"));
  const prompts = mkdtempSync(join(tmpdir(), "howdah-out-types-p-"));
  writeFileSync(join(prompts, "judged.judge.md"), "---\nid: judged.judge\nversion: 1\n---\nJudge {{ context.goal }}.\n");
  const script = join(dir, "script.json");
  writeFileSync(script, JSON.stringify({ turns: [{ match: "verdict", outputs: { verdict: first } }] }));
  const capture = join(dir, "capture.jsonl");
  Object.assign(process.env, { FAKE_CLAUDE_SCRIPT: script, FAKE_CAPTURE: capture, FAKE_CLAUDE_ASK: "0", FAKE_CLAUDE_RATELIMIT: "0" });
  if (repair !== undefined) process.env.FAKE_CLAUDE_REPAIR_OUTPUTS = JSON.stringify({ verdict: repair });
  const engine = new Engine(buildGraph(SPEC), {
    dir, promptsDir: prompts,
    executors: { agent: claudeExecutor({ attentionDir: join(dir, "a"), binary: FAKE, askPollMs: 20, notifiers: [] }) },
  });
  return { engine, capture, dir, path: join(dir, "run.jsonl") };
}

const entered = (path: string, node: string) =>
  readLog(path).some((e) => (e.type === "node-started" && e.node === node) || (e.type === "edge-taken" && (e as { to?: string }).to === node));

describe("HOW-102: an output that does not match its field's choices is repaired, not routed to Otherwise", () => {
  test('"PASS" for a pass/reject verdict gets the same-session repair turn, not the Otherwise route', async () => {
    const { engine, capture, path } = run("PASS", "pass");
    const res = await engine.start({ goal: "the change" });
    const turns = readFileSync(capture, "utf8").trim().split("\n").map((l) => JSON.parse(l) as string);
    expect(turns).toHaveLength(2); // the prompt, then ONE repair turn on the same session
    expect(turns.at(-1)!).toStartWith("Your outputs object was refused");
    expect(turns.at(-1)!).toContain("verdict");
    expect(entered(path, "published")).toBe(false);
    expect(entered(path, "passed")).toBe(true);
    expect(res).toEqual({ state: "finished", outcome: "success" });
    expect(readLog(path).find((e) => e.type === "node-finished" && e.node === "judge")).toMatchObject({ status: "succeeded", writes: { verdict: "pass" } });
  }, 20_000);

  test('a repair that still answers "PASS" fails the attempt and parks — Otherwise is never taken', async () => {
    const { engine, path } = run("PASS", "PASS");
    const res = await engine.start({ goal: "the change" });
    expect(res).toMatchObject({ state: "parked", node: "judge" });
    expect((res as { reason: string }).reason).toContain("output contract violation");
    expect(entered(path, "published")).toBe(false);
  }, 20_000);

  test('"pass" the first time needs no repair turn and routes on it', async () => {
    const { engine, capture, path } = run("pass");
    const res = await engine.start({ goal: "the change" });
    const turns = readFileSync(capture, "utf8").trim().split("\n");
    expect(turns).toHaveLength(1);
    expect(res).toEqual({ state: "finished", outcome: "success" });
    expect(entered(path, "passed")).toBe(true);
    expect(entered(path, "published")).toBe(false);
  }, 20_000);

  test("the contract the agent sees lists the field's choices, the render logs them, and it reconstructs VERIFIED", async () => {
    const { engine, capture, dir, path } = run("pass");
    await engine.start({ goal: "the change" });
    const first = JSON.parse(readFileSync(capture, "utf8").trim().split("\n")[0]!) as string;
    expect(first).toContain("Each value must have this type:");
    expect(first).toContain('- verdict: exactly one of "pass", "reject" (a JSON string, spelled exactly as shown)');
    const render = readLog(path).find((e) => e.type === "prompt-rendered");
    expect(render).toMatchObject({ suffix_version: SUFFIX_VERSION, output_types: { verdict: { kind: "choice", choices: ["pass", "reject"] } } });
    expect(render?.type === "prompt-rendered" && reconstructRender(dir, render.rendered_hash)).toMatchObject({ verified: true, text: first });
  }, 20_000);
});

describe("checkWrites (HOW-102): the type check runs first, through the existing refusal path", () => {
  test("a mistyped write is refused before any domain rule, and only when types are given", () => {
    const types = outputTypesFor(SPEC.fields, ["verdict"]);
    expect(checkWrites({ verdict: "PASS" }, {}, { types })).toContain('verdict must be exactly one of "pass", "reject"');
    expect(checkWrites({ verdict: "pass" }, {}, { types })).toBeNull();
    expect(checkWrites({ verdict: "PASS" }, {})).toBeNull(); // no types (hand-written graph): today's behaviour
  });
});
