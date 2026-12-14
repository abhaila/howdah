/**
 * HOW-64 (HOW-56 T5; decisions 1A, 6A, E) — the draft-graph run over the fake wire: a clean
 * draft is published, a refused one is repaired in the same session, one refused twice parks
 * quoting every problem word for word, and a reply re-runs the step in a FRESH session. Plus the
 * outputs dispatch itself, which fails CLOSED without a catalog or a prompt reader.
 *
 * HOW-136: the agent WRITES files (graph.dot plus a Markdown file per agent step) and what is
 * PUBLISHED is the draft read out of them — so every answer below is a files draft
 * (`writtenDraft`) and every published write is still `cleanDraft()`.
 *
 * THIS FILE MUST LOAD ON MAIN AS IT WAS BEFORE HOW-136. It is the ticket's reproduction file
 * (HOW-85), and `verify:run` places HEAD's copy of it, alone, on the merge-base and runs it there
 * — so it may import from core/fixtures/graph-draft.ts ONLY the names that fixture exported before
 * this ticket (CATALOG, EDGE_CASES, cleanDraft, materialiseFake, renamed), and nothing from a
 * module the ticket added (core/graph-draft-dot.ts). A missing export is a SyntaxError at load,
 * which is not a reproduction. Tests that need the files fixtures (FILES_EDGE_CASES) live in
 * draft-graph-files.test.ts. Exactly ONE test name here contains the ticket's id: the repro
 * command selects by it.
 *
 * The real `draftGraph` runs, with a command executor that publishes a fixed catalog
 * (core/fixtures/graph-draft.ts) — graphs:catalog itself is pinned in catalog.test.ts.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Engine, type Executor } from "../run";
import { claudeExecutor } from "./claude";
import { checkWrites, graphDraftProblem } from "./outputs";
import { liveExecutors } from "./index";
import { draftGraph } from "../../graphs/draft-graph";
import { GRAPHS } from "../../graphs/index";
import { defineGraph } from "../../core/graph";
import { resolveReply } from "../control";
import { readLog } from "../../log/write";
import { CATALOG, EDGE_CASES, cleanDraft, materialiseFake } from "../../core/fixtures/graph-draft";

const FAKE = join(import.meta.dir, "fake-claude.ts");
const PROMPTS = join(import.meta.dir, "..", "..", "prompts");
const ENV = ["FAKE_CLAUDE_SCRIPT", "FAKE_CLAUDE_REPAIR_OUTPUTS", "FAKE_CAPTURE", "FAKE_CLAUDE_ARGV", "FAKE_CLAUDE_ASK", "FAKE_CLAUDE_RATELIMIT"];
afterEach(() => { for (const k of ENV) delete process.env[k]; });

// The clean draft AS THE AGENT WRITES IT. These three repeat the fixture's `cleanDraftFiles`,
// `renamedFiles` and `withDotLine` on purpose (see the header: this file may not import them).
// Each copy is held to `cleanDraft()` by a test — this file's first one, and
// core/graph-draft-dot.test.ts for the fixture's — so they cannot drift unseen.
type Written = { files: Record<string, string>; copies: Record<string, string>; based_on: string; notes: string };

function writtenDraft(): Written {
  return {
    files: {
      "graph.dot": [
        'digraph "quick-review" {',
        '  description = "quick-task, then a read-only review of its summary"',
        "  permission_mode = auto",
        '  inputs = "goal"',
        "",
        '  "field:goal" [shape=note, kind=text, scope=sticky]',
        '  "field:summary" [shape=note, kind=text, scope=sticky]',
        '  "field:verdict" [shape=note, kind=text, scope=sticky]',
        "",
        "  start [shape=Mdiamond]",
        "",
        '  "quick-review.work" [prompt="work.md"]',
        '  "quick-review.review" [prompt="review.md", read_only=true]',
        "  done [shape=Msquare, outcome=success]",
        "",
        '  start -> "quick-review.work"',
        '  "quick-review.work" -> "quick-review.review"',
        '  "quick-review.review" -> done',
        "}",
        "",
      ].join("\n"),
      "work.md": "---\nid: quick-review.work\nwrites: [summary]\n---\n",
      "review.md": "---\nid: quick-review.review\nwrites: [verdict]\n---\nCheck this summary and give a verdict: {{ context.summary }}\n",
    },
    copies: { "work.md": "quick-task.work" },
    based_on: "quick-task",
    notes: "Adds a read-only review after quick-task's work step.",
  };
}

/** the written draft under another name — "quick-task" is taken in CATALOG */
function renamedWritten(name: string): Written {
  const d = writtenDraft();
  for (const f of Object.keys(d.files)) d.files[f] = d.files[f]!.replaceAll("quick-review", name);
  return d;
}

/** the written draft with one line of graph.dot replaced (matched by what it contains) */
function withDotLine(containing: string, line: string): Written {
  const d = writtenDraft();
  d.files["graph.dot"] = d.files["graph.dot"]!.split("\n").map((l) => (l.includes(containing) ? line : l)).join("\n");
  return d;
}

const publishCatalog: Executor = async () => ({ status: "succeeded", writes: { "graphs.catalog": CATALOG } });

/** draft-graph over the fake: `answers` are the first answer of each spawn, `repair` the repair turn's */
function setup(answers: unknown[], repair?: unknown) {
  const dir = mkdtempSync(join(tmpdir(), "howdah-draft-"));
  const script = join(dir, "script.json");
  writeFileSync(script, JSON.stringify({ turns: answers.map((a) => ({ match: "graph.draft", outputs: { "graph.draft": a } })) }));
  const capture = join(dir, "capture.jsonl");
  const argv = join(dir, "argv.jsonl");
  Object.assign(process.env, { FAKE_CLAUDE_SCRIPT: script, FAKE_CAPTURE: capture, FAKE_CLAUDE_ARGV: argv, FAKE_CLAUDE_ASK: "0", FAKE_CLAUDE_RATELIMIT: "0" });
  if (repair !== undefined) process.env.FAKE_CLAUDE_REPAIR_OUTPUTS = JSON.stringify({ "graph.draft": repair });
  const engine = () => new Engine(draftGraph, {
    dir, promptsDir: PROMPTS,
    executors: {
      command: publishCatalog,
      agent: claudeExecutor({ attentionDir: join(dir, "a"), binary: FAKE, askPollMs: 20, notifiers: [], materialise: materialiseFake }),
    },
  });
  const turns = () => readFileSync(capture, "utf8").trim().split("\n").map((l) => JSON.parse(l) as string);
  const sessions = () => readFileSync(argv, "utf8").trim().split("\n").map((l) => {
    const a = JSON.parse(l) as string[];
    return a[a.indexOf("--session-id") + 1];
  });
  const finished = () => readLog(join(dir, "run.jsonl")).filter((e) => e.type === "node-finished" && e.node === "graph.draft");
  return { dir, engine, turns, sessions, finished };
}

const reasonOf = (r: unknown) => (r as { reason: string }).reason;

describe("draft-graph: catalog → agent drafts → checked, repaired once, parks if refused twice", () => {
  // HOW-136: the drafter writes a graph directory — graph.dot plus one Markdown file per agent
  // step, a copied step as an empty-bodied file named in `copies` — and what is PUBLISHED is still
  // the parsed { spec, prompts, based_on, notes }, so the card, the review page and the diff read
  // what they always read.
  test("HOW-136: a draft written as DOT plus Markdown is published as the parsed spec, with no repair turn", async () => {
    const { engine, turns, finished } = setup([writtenDraft()]);
    expect(await engine().start({ intent: "like quick-task but with a review step" })).toEqual({ state: "finished", outcome: "success" });
    expect(turns()).toHaveLength(1);
    expect(turns()[0]).toContain("like quick-task but with a review step");
    expect(turns()[0]).toContain('"takenNames"'); // the catalog reached the drafter
    const done = finished();
    expect(done).toEqual([expect.objectContaining({ status: "succeeded", writes: { "graph.draft": cleanDraft() } })]);
    expect("files" in (done[0] as unknown as { writes: Record<string, Record<string, unknown>> }).writes["graph.draft"]!).toBe(false);
  }, 20_000);

  test("a file that does not parse goes back through the SAME session's repair turn with file:line, and the fix is published", async () => {
    const broken = withDotLine("read_only=true", '  "quick-review.review" [prompt="review.md", readonly=true]');
    const { engine, turns, sessions, finished } = setup([broken], writtenDraft());
    expect(await engine().start({ intent: "i" })).toEqual({ state: "finished", outcome: "success" });
    const repair = turns().at(-1)!;
    expect(repair).toStartWith("Your outputs object was refused");
    expect(repair).toContain('- graph.dot:13: unknown attribute "readonly"');
    expect(sessions()).toHaveLength(1);
    expect(finished()).toEqual([expect.objectContaining({ status: "succeeded", writes: { "graph.draft": cleanDraft() } })]);
  }, 20_000);

  test("a file that does not parse twice parks quoting the file:line, and nothing is published", async () => {
    const broken = () => {
      const d = writtenDraft();
      d.files["review.md"] = "---\nid: quick-review.review\nwrites: [verdict\n---\nCheck {{ context.summary }}\n";
      return d;
    };
    const { engine, finished } = setup([broken()], broken());
    const res = await engine().start({ intent: "i" });
    expect(res).toMatchObject({ state: "parked", node: "graph.draft" });
    expect(reasonOf(res)).toContain("output contract violation: the draft cannot be saved:\n- review.md:3: an inline list opened with `[` is not closed");
    expect(finished()).toEqual([expect.objectContaining({ status: "failed", writes: {} })]);
  }, 20_000);

  test("a refused draft is repaired in the same session: the repair names the problem, the fix is published", async () => {
    const { engine, turns, sessions, finished } = setup([renamedWritten("quick-task")], writtenDraft());
    expect(await engine().start({ intent: "i" })).toEqual({ state: "finished", outcome: "success" });
    const repair = turns().at(-1)!;
    expect(repair).toStartWith("Your outputs object was refused");
    expect(repair).toContain(EDGE_CASES["name taken"]!.says);
    expect(sessions()).toHaveLength(1); // one spawn, one session: the repair is a second turn of it
    expect(finished()).toEqual([expect.objectContaining({ status: "succeeded", writes: { "graph.draft": cleanDraft() } })]);
  }, 20_000);

  test("a draft refused twice parks with every problem quoted word for word, and nothing is published", async () => {
    // rule problems over the PARSED spec are still all reported at once
    const twice = renamedWritten("quick-task");
    twice.files["graph.dot"] = twice.files["graph.dot"]!.replace("  done [shape=Msquare, outcome=success]", '  done [shape=Msquare, outcome=success]\n  ask [proposal=p, base=b, decision=d, feedback=f, redesign_to="quick-task.work"]');
    const { engine, finished } = setup([renamedWritten("quick-task")], twice);
    const res = await engine().start({ intent: "i" });
    expect(res).toMatchObject({ state: "parked", node: "graph.draft" });
    const reason = reasonOf(res);
    expect(reason).toContain("output contract violation: the draft cannot be saved:");
    expect(reason).toContain(`- ${EDGE_CASES["name taken"]!.says}`);
    expect(reason).toContain("- **ask** is an approval step. A drafted graph cannot contain one — remove it; Save is the approval for a draft.");
    expect(finished()).toEqual([expect.objectContaining({ status: "failed", writes: {} })]);
  }, 20_000);

  test("a reply after the park re-runs the step as visit 2 in a FRESH session, and a valid draft publishes", async () => {
    const { dir, engine, sessions, finished } = setup([renamedWritten("quick-task"), writtenDraft()], renamedWritten("quick-task"));
    expect(await engine().start({ intent: "i" })).toMatchObject({ state: "parked", node: "graph.draft" });
    delete process.env.FAKE_CLAUDE_REPAIR_OUTPUTS;
    expect(resolveReply(dir, "pick a name nobody has", { graphs: GRAPHS })).toMatchObject({ ok: true, node: "graph.draft", visit: 1 });
    expect(await engine().resume()).toEqual({ state: "finished", outcome: "success" });
    const s = sessions();
    expect(s).toHaveLength(2);
    expect(new Set(s).size).toBe(2);
    expect(finished().map((e) => (e as { visit: number; status: string }).visit)).toEqual([1, 2]);
    expect(finished().at(-1)).toMatchObject({ status: "succeeded", writes: { "graph.draft": cleanDraft() } });
  }, 30_000);

  test("a step that writes graph.draft without reading graphs.catalog parks: catalog not available to this step", async () => {
    const { dir } = setup([writtenDraft()]);
    const graph = defineGraph<{ intent: string; "graph.draft": unknown }>({
      name: "blind-draft", entry: "draft", inputs: ["intent"],
      nodes: {
        draft: { kind: "agent", prompt: "quick-task.work" as never, reads: ["intent"], writes: { "graph.draft": { scope: "sticky" } }, readOnly: true },
        done: { kind: "terminal", outcome: "success" },
      },
      edges: [{ from: "draft", to: "done" }],
    });
    const prompts = mkdtempSync(join(tmpdir(), "howdah-draft-p-"));
    writeFileSync(join(prompts, "quick-task.work.md"), "---\nid: quick-task.work\nversion: 1\n---\nDraft {{ context.intent }}.\n");
    const engine = new Engine(graph, {
      dir, promptsDir: prompts,
      executors: { agent: claudeExecutor({ attentionDir: join(dir, "a"), binary: FAKE, askPollMs: 20, notifiers: [], materialise: materialiseFake }) },
    });
    const res = await engine.start({ intent: "i" });
    expect(res).toMatchObject({ state: "parked", node: "draft" });
    expect(reasonOf(res)).toContain("catalog not available to this step");
  }, 20_000);
});

describe("the outputs dispatch for graph.draft fails closed", () => {
  const reads = { "graphs.catalog": CATALOG, intent: "i" };

  test("a clean draft is accepted, and what is published is the draft read from its files", () => {
    expect(checkWrites({ "graph.draft": writtenDraft() }, reads, { materialise: materialiseFake })).toEqual({ publish: { "graph.draft": cleanDraft() } });
    expect(graphDraftProblem(writtenDraft(), reads, { materialise: materialiseFake })).toBeNull();
  });

  test("no graphs.catalog among the reads: refused, never published unchecked", () => {
    expect(checkWrites({ "graph.draft": writtenDraft() }, { intent: "i" }, { materialise: materialiseFake })).toStartWith("catalog not available to this step");
  });

  test("a catalog that is not shaped like one is the same refusal", () => {
    for (const bad of [null, "catalog", { graphs: [] }, { takenNames: [], graphs: [{ name: "x" }] }])
      expect(graphDraftProblem(writtenDraft(), { "graphs.catalog": bad }, { materialise: materialiseFake })).toStartWith("catalog not available to this step");
  });

  test("an installation that wired no prompt reader cannot judge a copy, so it refuses", () => {
    expect(checkWrites({ "graph.draft": writtenDraft() }, reads)).toBe(
      "this installation cannot read prompt bodies to check a graph.draft — it did not wire one",
    );
  });

  test("a refusal lists every problem on its own line", () => {
    expect(checkWrites({ "graph.draft": renamedWritten("quick-task") }, reads, { materialise: materialiseFake })).toBe(
      `the draft cannot be saved:\n- ${EDGE_CASES["name taken"]!.says}`,
    );
  });

  test("a write that is not a draft is untouched", () => {
    expect(checkWrites({ summary: "anything" }, {}, {})).toBeNull();
  });
});

describe("the live registry wires graphs:catalog and the prompt reader", () => {
  test("a graphs:catalog node no longer fails with 'did not wire one' when deps.catalog is given", async () => {
    const dir = mkdtempSync(join(tmpdir(), "howdah-draft-live-"));
    const registry = async () => ({ graphs: { "quick-task": GRAPHS["quick-task"]! }, source: { "quick-task": "builtin" as const }, problems: [] });
    const live = liveExecutors({ attentionDir: join(dir, "a"), catalog: { registry } });
    const graph = defineGraph<{ "graphs.catalog": unknown }>({
      name: "just-catalog", entry: "cat", inputs: [],
      nodes: {
        cat: { kind: "command", run: "graphs:catalog", writes: { "graphs.catalog": { scope: "sticky" } } },
        done: { kind: "terminal", outcome: "success" },
      },
      edges: [{ from: "cat", to: "done" }],
    });
    const engine = new Engine(graph, { dir, promptsDir: PROMPTS, executors: live });
    expect(await engine.start({})).toEqual({ state: "finished", outcome: "success" });
    const done = readLog(join(dir, "run.jsonl")).find((e) => e.type === "node-finished" && e.node === "cat") as { writes: Record<string, { takenNames: string[] }> };
    expect(done.writes["graphs.catalog"]!.takenNames).toContain("quick-task");
  }, 20_000);
});
