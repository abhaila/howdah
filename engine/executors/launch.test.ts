/**
 * `runs:launch` (HOW-23) — the fan-out built-in, driven through the real command executor so
 * the dispatch is covered too. Nothing here spawns a real engine: the `spawn` seam records
 * argv instead, which is the only safe way to test a step whose job is starting agent runs.
 *
 * The assertions that matter are the ones about NOT launching: a plan and its tickets that do
 * not line up, a workspace nothing could be built in, and a second attempt of a node that
 * already launched. A double launch costs a duplicate PR and a second harness allowance.
 */
import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EventLog } from "../../log/write";
import type { LoggedEvent } from "../../log/events";
import { commandExecutor } from "./worktree";
import { childFeature, childGraph, childRunId, isLaunchBuiltin, launchOrder, LAUNCH_PRODUCES, LAUNCH_READS, type LaunchResult, type WorkspaceLookup } from "./launch";
import { parseRunArgs } from "../../cli/main";
import { parseDeps } from "../../core/stack";
import type { AttemptResult } from "../run";
import type { NodeDef } from "../../core/graph";
import type { Registry } from "../../graphs/registry";
import { featureInput, featureRunTag } from "../../core/feature";

const REPO = "/repos/api";
const WORKSPACES: WorkspaceLookup = { repoNames: () => ["api", "web"], nameFor: (p) => (p === REPO ? "api" : p === "/repos/web" ? "web" : null) };

const slice = (over: Record<string, unknown> = {}) => ({
  id: "add-endpoint",
  title: "Add the endpoint",
  goal: "a caller can POST /things",
  work: "scope: the route and its handler",
  verify: "curl it and see a 201",
  depends_on: [],
  ...over,
});

const ticket = (over: Record<string, unknown> = {}) => ({
  slice_id: "add-endpoint",
  identifier: "HOW-31",
  url: "https://linear.app/h/issue/HOW-31",
  title: "Add the endpoint",
  ...over,
});

const NODE: NodeDef<any> = {
  kind: "command",
  run: "runs:launch",
  reads: ["plan.slices", "tickets"],
  writes: { launched: { scope: "sticky" } },
} as NodeDef<any>;

interface Harness {
  dir: string;
  runsDir: string;
  log: EventLog;
  spawned: string[][];
  events: () => LoggedEvent[];
  run: (reads: Record<string, unknown>, over?: { def?: NodeDef<any>; runId?: string; cwd?: string }) => Promise<AttemptResult>;
}

/**
 * One parent run dir, a recording spawn seam, and the real command executor over both.
 *
 * The seam writes the child's run.jsonl as a real launch would, because half of what this
 * executor does is compare the record with the run directory — a seam that recorded argv and
 * left no run behind would make every re-attempt look like the "recorded but missing" case.
 * `deadSpawn` is that case on purpose: a child that never starts.
 */
function harness(opts: { workspaces?: WorkspaceLookup; overrides?: Record<string, unknown>; deadSpawn?: boolean; inputs?: Record<string, unknown>; registry?: () => Promise<Registry> } = {}): Harness {
  const dir = mkdtempSync(join(tmpdir(), "howdah-launch-"));
  const runsDir = join(dir, "runs");
  const runId = "plan-feature-abc";
  const log = new EventLog(join(runsDir, runId, "run.jsonl"));
  log.append({
    type: "run-started", graph: "plan-feature", inputs: { goal: "g", ...opts.inputs }, pinned_prompts: {},
    cwd: REPO, folder_kind: "repo", ...(opts.overrides ? { overrides: opts.overrides as never } : {}),
  });
  const spawned: string[][] = [];
  const exec = commandExecutor({
    launch: {
      runsDir,
      workspaces: opts.workspaces ?? WORKSPACES,
      ...(opts.registry ? { registry: opts.registry } : {}),
      spawn: (argv) => {
        spawned.push(argv);
        if (!opts.deadSpawn) seedChild(runsDir, flag(argv, "--id")!);
      },
    },
  });
  const done = new Set<string>();
  return {
    dir, runsDir, log, spawned,
    events: () => log.read(),
    run: (reads, over = {}) =>
      exec({
        nodeId: "runs.launch",
        def: over.def ?? NODE,
        visit: 1,
        attemptId: "runs.launch#1",
        runId: over.runId ?? runId,
        cwd: over.cwd ?? REPO,
        log,
        reads,
        effects: {
          // the engine's own handle: claim() answers "already proven done" and otherwise
          // records the intent; done() records the proof
          claim: (effect) => {
            if (done.has(effect)) return true;
            log.append({ type: "side-effect-intent", node: "runs.launch", visit: 1, attempt_id: "runs.launch#1", effect });
            return false;
          },
          done: (effect, result) => {
            done.add(effect);
            log.append({ type: "side-effect-done", node: "runs.launch", visit: 1, attempt_id: "runs.launch#1", effect, result });
          },
        },
      }) as Promise<AttemptResult>,
  };
}

const flag = (argv: string[], name: string): string | undefined => {
  const i = argv.indexOf(name);
  return i === -1 ? undefined : argv[i + 1];
};

const input = (argv: string[], key: string): string | undefined => {
  for (let i = 0; i < argv.length; i++) if (argv[i] === "-i" && argv[i + 1]?.startsWith(`${key}=`)) return argv[i + 1]!.slice(key.length + 1);
  return undefined;
};

/** a child run that already exists on disk — what a re-attempt must see */
function seedChild(runsDir: string, id: string): void {
  mkdirSync(join(runsDir, id), { recursive: true });
  writeFileSync(join(runsDir, id, "run.jsonl"), "");
}

const launched = (r: AttemptResult): LaunchResult => r.writes.launched as LaunchResult;

describe("dispatch", () => {
  test("only `runs:launch` is the built-in", () => {
    expect(isLaunchBuiltin("runs:launch")).toBe(true);
    expect(isLaunchBuiltin("  runs:launch  ")).toBe(true);
    expect(isLaunchBuiltin("runs:launcher")).toBe(false);
    expect(isLaunchBuiltin("bun runs:launch")).toBe(false);
  });
});

describe("the argv a child is launched with", () => {
  test("one implement-ticket run per slice, with the ticket as its work and a deterministic id", async () => {
    const h = harness();
    const r = await h.run({ "plan.slices": { feature: "things end to end", slices: [slice()] }, tickets: { tickets: [ticket()] } });

    expect(r.status).toBe("succeeded");
    expect(h.spawned).toHaveLength(1);
    const argv = h.spawned[0]!;
    expect(argv.slice(0, 2)).toEqual(["run", "implement-ticket"]);
    expect(flag(argv, "--id")).toBe("plan-feature-abc--add-endpoint");
    expect(flag(argv, "--parent")).toBe("plan-feature-abc");
    expect(flag(argv, "--workspace")).toBe("api");
    expect(flag(argv, "--name")).toBe("HOW-31 Add the endpoint");
    expect(argv).not.toContain("--dir"); // --dir would make the child PLAIN, with no worktree
    expect(input(argv, "goal")).toBe("a caller can POST /things (one vertical slice of: things end to end)");
    const work = input(argv, "work")!;
    expect(work).toContain("HOW-31: Add the endpoint");
    expect(work).toContain("https://linear.app/h/issue/HOW-31");
    expect(work).toContain("scope: the route and its handler");
    expect(work).toContain("How to verify:\ncurl it and see a 201");
  });

  test("the child id is the parent's plus the slice id", () => {
    expect(childRunId("plan-feature-abc", "add-endpoint")).toBe("plan-feature-abc--add-endpoint");
  });

  test("a slice's own workspace wins; one without inherits the parent's registered workspace", async () => {
    const h = harness();
    await h.run({
      "plan.slices": { feature: "f", slices: [slice({ id: "api-bit" }), slice({ id: "web-bit", workspace: "web" })] },
      tickets: { tickets: [ticket({ slice_id: "api-bit" }), ticket({ slice_id: "web-bit", identifier: "HOW-32" })] },
    });
    expect(h.spawned.map((a) => flag(a, "--workspace"))).toEqual(["api", "web"]);
  });

  test("a dependency is recorded in the ticket body with its until — the child waits on it (HOW-57)", async () => {
    const h = harness();
    await h.run({
      "plan.slices": { feature: "f", slices: [slice({ id: "base" }), slice({ id: "on-top", depends_on: ["base"] })], out_of_scope: ["the admin UI"] },
      tickets: { tickets: [ticket({ slice_id: "base" }), ticket({ slice_id: "on-top", identifier: "HOW-32" })] },
    });
    const work = input(h.spawned[1]!, "work")!;
    expect(work).toContain("Depends on other slices of this feature (each has its own ticket and PR; this run waits for them): base (until merged)");
    expect(work).toContain("Out of scope for the whole feature: the admin UI");
  });

  // HOW-57 (G11): the graph is chosen per slice, everywhere CHILD_GRAPH used to be
  test("a slice with dependencies runs implement-stacked, with its deps; one without runs implement-ticket, unchanged", async () => {
    const h = harness();
    await h.run({
      "plan.slices": {
        feature: "f",
        slices: [
          slice({ id: "be-1" }),
          slice({ id: "fe-1", workspace: "web", depends_on: [{ slice: "be-1", until: "package" }] }),
          slice({ id: "fe-2", workspace: "web", depends_on: [{ slice: "fe-1", until: "published" }, "be-1"] }),
        ],
      },
      tickets: { tickets: [ticket({ slice_id: "be-1" }), ticket({ slice_id: "fe-1", identifier: "HOW-32" }), ticket({ slice_id: "fe-2", identifier: "HOW-33" })] },
    });
    expect(h.spawned.map((a) => [flag(a, "--id"), a[1]])).toEqual([
      ["plan-feature-abc--be-1", "implement-ticket"],
      ["plan-feature-abc--fe-1", "implement-stacked"],
      ["plan-feature-abc--fe-2", "implement-stacked"],
    ]);
    // implement-ticket's inputs are exactly what they were
    expect(input(h.spawned[0]!, "deps")).toBeUndefined();
    expect(JSON.parse(input(h.spawned[2]!, "deps")!)).toEqual([
      { slice: "fe-1", until: "published", run_id: "plan-feature-abc--fe-1", workspace: "web" },
      { slice: "be-1", until: "merged", run_id: "plan-feature-abc--be-1", workspace: "api" },
    ]);
    // the log records which graph each child runs
    expect(h.events().filter((e) => e.type === "run-spawned").map((e) => (e.type === "run-spawned" ? [e.slice_id, e.graph] : []))).toEqual([
      ["be-1", "implement-ticket"], ["fe-1", "implement-stacked"], ["fe-2", "implement-stacked"],
    ]);
    expect(childGraph({ depends_on: [] })).toBe("implement-ticket");
  });

  test("the deps input survives the argv round trip through the CLI's own parser — '=' and quotes included", async () => {
    const h = harness();
    await h.run({
      "plan.slices": { feature: "f", slices: [slice({ id: "base" }), slice({ id: "top", depends_on: [{ slice: "base", until: "published" }] })] },
      tickets: { tickets: [ticket({ slice_id: "base" }), ticket({ slice_id: "top", identifier: "HOW-32" })] },
    });
    const argv = h.spawned[1]!;
    const parsed = parseRunArgs(argv.slice(1)); // argv[0] is the "run" verb
    expect(parsed.graphName).toBe("implement-stacked");
    expect(parsed.inputs.deps).toBe(input(argv, "deps"));
    const deps = parseDeps(parsed.inputs.deps);
    expect(deps).toEqual({ ok: true, deps: [{ slice: "base", until: "published", run_id: "plan-feature-abc--base", workspace: "api" }] });
    // a value with '=' in it is split at the FIRST '=' only
    expect(parseRunArgs(["g", "-i", `deps=${JSON.stringify([{ slice: "a", note: "x=y \"q\"" }])}`]).inputs.deps).toBe(JSON.stringify([{ slice: "a", note: "x=y \"q\"" }]));
    // and the child ids are unchanged by any of this
    expect(flag(argv, "--id")).toBe(childRunId("plan-feature-abc", "top"));
  });

  test("dependencies launch first, whatever order the plan listed them in", async () => {
    const h = harness();
    await h.run({
      "plan.slices": { feature: "f", slices: [slice({ id: "on-top", depends_on: ["base"] }), slice({ id: "base" })] },
      tickets: { tickets: [ticket({ slice_id: "on-top" }), ticket({ slice_id: "base", identifier: "HOW-32" })] },
    });
    expect(h.spawned.map((a) => flag(a, "--id"))).toEqual(["plan-feature-abc--base", "plan-feature-abc--on-top"]);
  });

  test("the parent's harness and model reach every child; its permission mode does not", async () => {
    const h = harness({ overrides: { harness: "codex", model: "gpt-5", permissionMode: "plan" } });
    await h.run({ "plan.slices": { feature: "f", slices: [slice()] }, tickets: { tickets: [ticket()] } });
    const argv = h.spawned[0]!;
    expect(flag(argv, "--harness")).toBe("codex");
    expect(flag(argv, "--model")).toBe("gpt-5");
    // inheriting `plan` would hand a child a mode in which it cannot edit a file
    expect(argv).not.toContain("--permission-mode");
  });

  test("a title too long to be a run name still launches, labelled with what fits", async () => {
    const h = harness();
    await h.run({
      "plan.slices": { feature: "f", slices: [slice()] },
      tickets: { tickets: [ticket({ title: "x".repeat(200) })] },
    });
    expect(h.spawned).toHaveLength(1);
    expect(flag(h.spawned[0]!, "--name")).toBe("HOW-31");
  });

  test("with no usable label at all the run still starts, named for its slice", async () => {
    const h = harness();
    await h.run({
      "plan.slices": { feature: "f", slices: [slice()] },
      tickets: { tickets: [ticket({ identifier: "H".repeat(200), title: "y".repeat(200) })] },
    });
    expect(h.spawned).toHaveLength(1);
    expect(flag(h.spawned[0]!, "--name")).toBe("add-endpoint");
  });
});

describe("exactly-once", () => {
  test("every launch writes intent before and proof after", async () => {
    const h = harness();
    await h.run({ "plan.slices": { feature: "f", slices: [slice()] }, tickets: { tickets: [ticket()] } });
    const effects = h.events().filter((e) => e.type === "side-effect-intent" || e.type === "side-effect-done");
    expect(effects.map((e) => [e.type, (e as { effect: string }).effect])).toEqual([
      ["side-effect-intent", "launch-run:plan-feature-abc--add-endpoint"],
      ["side-effect-done", "launch-run:plan-feature-abc--add-endpoint"],
    ]);
  });

  test("a child that already has a run dir is skipped, not relaunched", async () => {
    const h = harness();
    seedChild(h.runsDir, "plan-feature-abc--add-endpoint");
    const r = await h.run({
      "plan.slices": { feature: "f", slices: [slice(), slice({ id: "second" })] },
      tickets: { tickets: [ticket(), ticket({ slice_id: "second", identifier: "HOW-32" })] },
    });
    expect(h.spawned.map((a) => flag(a, "--id"))).toEqual(["plan-feature-abc--second"]);
    expect(launched(r).skipped).toEqual([
      { slice_id: "add-endpoint", run_id: "plan-feature-abc--add-endpoint", reason: "run plan-feature-abc--add-endpoint already exists" },
    ]);
    expect(launched(r).launched).toMatchObject([{ slice_id: "second", ticket: "HOW-32", run_id: "plan-feature-abc--second", workspace: "api" }]);
    // nothing was claimed for the skipped one, so it leaves no ambiguous intent behind
    expect(h.events().filter((e) => e.type === "side-effect-intent")).toHaveLength(1);
  });

  test("a second attempt of the same node re-launches nothing", async () => {
    const h = harness();
    const reads = { "plan.slices": { feature: "f", slices: [slice()] }, tickets: { tickets: [ticket()] } };
    await h.run(reads);
    const again = await h.run(reads);
    expect(h.spawned).toHaveLength(1);
    expect(launched(again).launched).toEqual([]);
    expect(launched(again).skipped[0]!.reason).toContain("already exists");
    expect(h.events().filter((e) => e.type === "run-spawned")).toHaveLength(1);
  });

  test("a launch recorded with no run to show for it is REPORTED, not read as launched", async () => {
    // the spawn is detached and unawaited, so "proven done" means "we started it", never
    // "it is running" — a child that died on the way up must not vanish into a benign skip
    const h = harness({ deadSpawn: true });
    const reads = { "plan.slices": { feature: "f", slices: [slice()] }, tickets: { tickets: [ticket()] } };
    await h.run(reads);
    const again = await h.run(reads);

    expect(h.spawned).toHaveLength(1); // not launched again: that could duplicate a slow starter
    expect(launched(again).launched).toEqual([]);
    expect(launched(again).skipped[0]!.reason).toContain("recorded launching plan-feature-abc--add-endpoint, but no run exists");
    // it reaches the thread as well as the write, so the operator sees it without opening Context
    expect(again.reason).toContain("recorded as launched but not found: plan-feature-abc--add-endpoint");
    expect(again.reason).toContain("start each by hand");
    expect(again.status).toBe("succeeded"); // the fan-out that DID happen still stands
    expect(h.events().filter((e) => e.type === "run-spawned")).toHaveLength(1);
  });

  test("a run that really started reports no disagreement at all", async () => {
    const h = harness();
    const reads = { "plan.slices": { feature: "f", slices: [slice()] }, tickets: { tickets: [ticket()] } };
    await h.run(reads);
    expect((await h.run(reads)).reason).toBeUndefined();
  });

  test("one run-spawned per child, naming the slice, the ticket and the workspace", async () => {
    const h = harness();
    await h.run({
      "plan.slices": { feature: "f", slices: [slice(), slice({ id: "second", workspace: "web" })] },
      tickets: { tickets: [ticket(), ticket({ slice_id: "second", identifier: "HOW-32" })] },
    });
    expect(h.events().filter((e) => e.type === "run-spawned")).toMatchObject([
      { node: "runs.launch", visit: 1, child: "plan-feature-abc--add-endpoint", graph: "implement-ticket", slice_id: "add-endpoint", ticket: "HOW-31", workspace: "api" },
      { child: "plan-feature-abc--second", slice_id: "second", ticket: "HOW-32", workspace: "web" },
    ]);
  });
});

describe("nothing is launched until everything checks out", () => {
  const refuses = async (reads: Record<string, unknown>, opts: Parameters<typeof harness>[0] = {}) => {
    const h = harness(opts);
    const r = await h.run(reads);
    expect(r.status).toBe("failed");
    expect(h.spawned).toEqual([]);
    expect(h.events().some((e) => e.type === "side-effect-intent")).toBe(false);
    return r.reason ?? "";
  };

  test("a slice with no ticket fails before the FIRST slice is launched", async () => {
    const reason = await refuses({
      "plan.slices": { feature: "f", slices: [slice(), slice({ id: "second" })] },
      tickets: { tickets: [ticket()] },
    });
    expect(reason).toContain('slice "second" was approved but no ticket was raised for it');
    expect(reason).toContain("nothing was launched");
  });

  test("a ticket for a slice that is not in the plan is refused", async () => {
    const reason = await refuses({
      "plan.slices": { feature: "f", slices: [slice()] },
      tickets: { tickets: [ticket(), ticket({ slice_id: "ghost", identifier: "HOW-99" })] },
    });
    expect(reason).toContain('ticket HOW-99 names slice "ghost", which is not in the approved plan');
  });

  test("two tickets for one slice are refused naming both", async () => {
    const reason = await refuses({
      "plan.slices": { feature: "f", slices: [slice()] },
      tickets: { tickets: [ticket(), ticket({ identifier: "HOW-99" })] },
    });
    expect(reason).toContain("two tickets name slice \"add-endpoint\" (HOW-31 and HOW-99)");
  });

  test("a ticket with no identifier or no url is refused", async () => {
    expect(await refuses({ "plan.slices": { feature: "f", slices: [slice()] }, tickets: { tickets: [ticket({ identifier: "" })] } }))
      .toContain('the ticket for slice "add-endpoint" has no identifier');
    expect(await refuses({ "plan.slices": { feature: "f", slices: [slice()] }, tickets: { tickets: [ticket({ url: "" })] } }))
      .toContain("ticket HOW-31 (slice \"add-endpoint\") has no url");
  });

  test("HOW-143: with no tracker a ticket needs no url, and the child's work prints none — an identifier is still required", async () => {
    const reads = { "plan.slices": { feature: "f", slices: [slice()] }, tickets: { tickets: [ticket({ identifier: "add-endpoint", url: "" })] } };
    // the step must have been TOLD there is no tracker: an empty key is the refusal as before
    expect(await refuses({ ...reads, "tracker.none": "" })).toContain("has no url");
    const h = harness();
    const r = await h.run({ ...reads, "tracker.none": "none" });
    expect(r.status).toBe("succeeded");
    expect(h.spawned).toHaveLength(1);
    const argv = h.spawned[0]!;
    const work = argv.find((a) => a.startsWith("work="))!;
    expect(work.split("\n").slice(0, 2)).toEqual([`work=add-endpoint: ${ticket().title ?? slice().title}`, ""]);
    expect(work).not.toMatch(/linear/i);
    expect(await refuses({ ...reads, "tracker.none": "none", tickets: { tickets: [ticket({ identifier: "", url: "" })] } }))
      .toContain('the ticket for slice "add-endpoint" has no identifier');
  });

  test("tickets that are not the declared shape are refused rather than half-read", async () => {
    expect(await refuses({ "plan.slices": { feature: "f", slices: [slice()] }, tickets: "HOW-31" })).toContain("is not {");
    expect(await refuses({ "plan.slices": { feature: "f", slices: [slice()] }, tickets: { tickets: [{ identifier: "HOW-31" }] } })).toContain("is not {");
  });

  test("a plan that no longer validates is refused with the validator's own words", async () => {
    const reason = await refuses({ "plan.slices": { feature: "f", slices: [slice({ id: "Not A Slug" })] }, tickets: { tickets: [ticket({ slice_id: "Not A Slug" })] } });
    expect(reason).toContain("is not launchable");
    expect(reason).toContain("is not a slug");
  });

  test("an unregistered workspace is refused, naming what IS registered", async () => {
    // the plan validator refuses this first, which is the point: the same fact, one message
    const reason = await refuses({
      "plan.slices": { feature: "f", slices: [slice({ workspace: "mobile" })] },
      tickets: { tickets: [ticket()] },
    });
    expect(reason).toContain('workspace "mobile" is not registered');
  });

  test("a parent whose folder is not a registered workspace cannot lend it to a slice", async () => {
    const h = harness({ workspaces: { repoNames: () => ["api"], nameFor: () => null } });
    const r = await h.run({ "plan.slices": { feature: "f", slices: [slice()] }, tickets: { tickets: [ticket()] } });
    expect(r.status).toBe("failed");
    expect(r.reason).toContain("names no workspace and this run's folder (/repos/api) is not a registered one");
    expect(h.spawned).toEqual([]);
  });

  test("a PLAIN workspace is refused: implement-ticket needs a repo to make a worktree in", async () => {
    const h = harness({ workspaces: { repoNames: () => ["api"], nameFor: () => "notes" } });
    const r = await h.run({ "plan.slices": { feature: "f", slices: [slice()] }, tickets: { tickets: [ticket()] } });
    expect(r.status).toBe("failed");
    expect(r.reason).toContain('would be built in workspace "notes", which is not a registered REPO workspace');
    expect(h.spawned).toEqual([]);
  });

  test("a node that does not declare the keys the built-in reads is refused as a graph bug", async () => {
    const h = harness();
    const def = { kind: "command", run: "runs:launch", reads: ["goal"], writes: { launched: { scope: "sticky" } } } as NodeDef<any>;
    const r = await h.run({ goal: "g" }, { def });
    expect(r.status).toBe("failed");
    expect(r.reason).toContain('runs:launch reads "plan.slices", which this node does not declare');
  });

  /**
   * HOW-23 review, finding 1. `declaredWrites()` throws on a key this built-in cannot produce,
   * and it runs AFTER the loop — so a node declaring one used to start every child and only
   * then park `executor-threw`, with every retry throwing again (the run-dir guard skips the
   * children, so the unknown key is still unproducible). The node could never succeed, having
   * spent N agent runs. What these pin is the SPEND: zero spawns, and no claimed intent.
   */
  describe("a node declaring a fact this built-in cannot produce is refused before any spawn", () => {
    const three = {
      "plan.slices": { feature: "f", slices: [slice(), slice({ id: "second" }), slice({ id: "third" })] },
      tickets: { tickets: [ticket(), ticket({ slice_id: "second", identifier: "HOW-32" }), ticket({ slice_id: "third", identifier: "HOW-33" })] },
    };
    const declaring = (writes: Record<string, unknown>): NodeDef<any> =>
      ({ kind: "command", run: "runs:launch", reads: ["plan.slices", "tickets"], writes } as NodeDef<any>);

    test("an extra key alongside `launched` costs nothing — three slices, zero spawns", async () => {
      const h = harness();
      const r = await h.run(three, { def: declaring({ launched: { scope: "sticky" }, pr: { scope: "sticky" } }) });
      expect(r.status).toBe("failed");
      expect(r.reason).toContain("runs:launch cannot produce pr");
      expect(r.reason).toContain("it publishes only launched");
      expect(r.reason).toContain("NOTHING WAS LAUNCHED");
      expect(h.spawned).toEqual([]);
      expect(h.events().some((e) => e.type === "side-effect-intent")).toBe(false);
    });

    test("a node declaring only the wrong key is refused the same way", async () => {
      const h = harness();
      const r = await h.run(three, { def: declaring({ pr: { scope: "sticky" } }) });
      expect(r.status).toBe("failed");
      expect(r.reason).toContain("runs:launch cannot produce pr");
      expect(h.spawned).toEqual([]);
    });

    test("the refusal is not an accident of ordering — the retry spawns nothing either", async () => {
      const h = harness();
      const def = declaring({ launched: { scope: "sticky" }, pr: { scope: "sticky" } });
      expect((await h.run(three, { def })).status).toBe("failed");
      expect((await h.run(three, { def })).status).toBe("failed");
      expect(h.spawned).toEqual([]);
      expect(h.events().some((e) => e.type === "run-spawned")).toBe(false);
    });

    test("declaring NOTHING is still legal and still launches — the check is symmetric with declaredWrites", async () => {
      const h = harness();
      const r = await h.run(three, { def: declaring({}) });
      expect(r.status).toBe("succeeded");
      expect(r.writes).toEqual({});
      expect(h.spawned.length).toBe(3);
    });

    test("the contract the refusals are written from is the contract the node declares", () => {
      const node = NODE as Extract<NodeDef<any>, { kind: "command" }>;
      expect([...LAUNCH_READS] as string[]).toEqual([...(node.reads ?? [])] as string[]);
      expect([...LAUNCH_PRODUCES] as string[]).toEqual(Object.keys(node.writes ?? {}));
    });
  });
});

describe("launchOrder", () => {
  const s = (id: string, deps: string[] = []) => ({ id, title: "t", goal: "g", work: "w", verify: "v", depends_on: deps.map((slice) => ({ slice, until: "merged" as const })) });

  test("a plan with no dependencies launches exactly as it was written", () => {
    expect(launchOrder([s("a"), s("b"), s("c")]).map((x) => x.id)).toEqual(["a", "b", "c"]);
  });

  test("ties keep declaration order", () => {
    expect(launchOrder([s("top", ["a", "b"]), s("a"), s("b")]).map((x) => x.id)).toEqual(["a", "b", "top"]);
  });

  test("a cycle the validator somehow let through still launches every slice", () => {
    expect(launchOrder([s("a", ["b"]), s("b", ["a"])]).map((x) => x.id).sort()).toEqual(["a", "b"]);
  });

  test("a dependency on a slice that is not in the plan is ignored, not waited for", () => {
    expect(launchOrder([s("a", ["ghost"])]).map((x) => x.id)).toEqual(["a"]);
  });
});

// a parent's `child_graph` input picks the operator's own implement-ticket-shaped graph
describe("child_graph", () => {
  const graph = (inputs: string[]) => ({ def: { inputs } }) as unknown as Registry["graphs"][string];
  const registry = (graphs: Record<string, string[]>) => async (): Promise<Registry> => ({
    graphs: Object.fromEntries(Object.entries(graphs).map(([n, i]) => [n, graph(i)])),
    source: Object.fromEntries(Object.keys(graphs).map((n) => [n, "local" as const])),
    problems: [],
  });
  const DEEP = registry({ deep: ["goal", "work"], "deep-stacked": ["goal", "work", "deps"] });
  const plan = (slices: ReturnType<typeof slice>[]) => ({
    "plan.slices": { feature: "f", slices },
    tickets: { tickets: slices.map((s, i) => ticket({ slice_id: s.id, identifier: `HOW-${40 + i}` })) },
  });
  const twoSlices = () => plan([slice({ id: "be-1" }), slice({ id: "be-2", depends_on: ["be-1"] })]);

  test("a slice runs the named graph, and a dependent slice runs its stacked form", async () => {
    const h = harness({ inputs: { child_graph: "deep" }, registry: DEEP });
    const r = await h.run(twoSlices());
    expect(r.status).toBe("succeeded");
    expect(h.spawned.map((a) => [flag(a, "--id"), a[1]])).toEqual([
      ["plan-feature-abc--be-1", "deep"],
      ["plan-feature-abc--be-2", "deep-stacked"],
    ]);
    expect(input(h.spawned[1]!, "deps")).toBeDefined();
    expect(h.events().filter((e) => e.type === "run-spawned").map((e) => (e.type === "run-spawned" ? e.graph : ""))).toEqual(["deep", "deep-stacked"]);
    expect(childGraph({ depends_on: [] }, "deep")).toBe("deep");
  });

  test("an unknown graph launches nothing", async () => {
    const h = harness({ inputs: { child_graph: "nope" }, registry: DEEP });
    const r = await h.run(twoSlices());
    expect(r.status).toBe("failed");
    expect(r.reason).toContain('no graph is called "nope"');
    expect(r.reason).toContain("NOTHING WAS LAUNCHED");
    expect(h.spawned).toHaveLength(0);
  });

  test("a graph with no stacked form is refused only when a slice depends on another", async () => {
    const flat = registry({ flat: ["goal", "work"] });
    const refused = harness({ inputs: { child_graph: "flat" }, registry: flat });
    const r = await refused.run(twoSlices());
    expect(r.status).toBe("failed");
    expect(r.reason).toContain('"flat" cannot run stacked');
    expect(refused.spawned).toHaveLength(0);

    const fine = harness({ inputs: { child_graph: "flat" }, registry: flat });
    expect((await fine.run(plan([slice({ id: "be-1" })]))).status).toBe("succeeded");
    expect(fine.spawned.map((a) => a[1])).toEqual(["flat"]);
  });

  test("a graph that wants an input no child is given is refused", async () => {
    const h = harness({ inputs: { child_graph: "needy" }, registry: registry({ needy: ["goal", "work", "pull_request"] }) });
    const r = await h.run(plan([slice({ id: "be-1" })]));
    expect(r.status).toBe("failed");
    expect(r.reason).toContain("needs pull_request");
    expect(h.spawned).toHaveLength(0);
  });

  test("without a registry to check it against, a child_graph launches nothing", async () => {
    const h = harness({ inputs: { child_graph: "deep" } });
    const r = await h.run(plan([slice({ id: "be-1" })]));
    expect(r.status).toBe("failed");
    expect(r.reason).toContain("without a graph registry");
    expect(h.spawned).toHaveLength(0);
  });

  test("an empty child_graph is refused rather than read as the default", async () => {
    const h = harness({ inputs: { child_graph: "  " }, registry: DEEP });
    expect((await h.run(plan([slice({ id: "be-1" })]))).status).toBe("failed");
    expect(h.spawned).toHaveLength(0);
  });
});

describe("HOW-115: the children of a feature's plan are tagged the HOW-122 way", () => {
  const FEATURE = JSON.stringify({
    id: "billing-abc123", revision: 1, name: "Billing", goal: "Bill monthly", workspaces: ["api", "web"],
    boxes: [{ slug: "runs", name: "Runs" }, { slug: "notifications", name: "Notifications" }, { slug: "settings", name: "Settings" }],
    links: [], decisions: [], flows: [],
  });
  const QA = { path: "/runs", steps: [{ do: "open a run", expect: "the status reads Waiting" }] };
  const plan = (slices: unknown[]) => ({ feature: "billing", slices, out_of_scope: [], risks: [] });

  test("each child carries featureInput with its slice's boxes marked, and its qa_case", async () => {
    const h = harness({ inputs: { feature: FEATURE } });
    const r = await h.run({
      "plan.slices": plan([
        slice({ id: "notify", workspace: "api", boxes: ["notifications"], neighbours: ["runs"], qa_case: QA }),
        slice({ id: "wiring", workspace: "web", boxes: [], neighbours: [] }),
      ]),
      tickets: { tickets: [ticket({ slice_id: "notify" }), ticket({ slice_id: "wiring", identifier: "HOW-32" })] },
    });
    expect(r.status).toBe("succeeded");
    const [notify, wiring] = h.spawned;
    const tag = (argv: string[]) => featureRunTag({ inputs: { feature: input(argv, "feature") } });
    // read back by the ONE reader, exactly as a HOW-122 run is
    expect(tag(notify!)).toEqual({ feature: "billing-abc123", boxes: ["notifications"] });
    // a slice with no box of its own is on NO box, not on all of them
    expect(tag(wiring!)).toEqual({ feature: "billing-abc123", boxes: [] });
    expect(input(notify!, "feature")).toBe(featureInput("billing-abc123", [
      { slug: "runs", name: "Runs", mine: false, neighbour: true },
      { slug: "notifications", name: "Notifications", mine: true },
      { slug: "settings", name: "Settings", mine: false },
    ]));
    expect(JSON.parse(input(notify!, "qa_case")!)).toEqual(QA);
    expect(input(wiring!, "qa_case")).toBeUndefined();
    // and the CLI parses each back into the run's inputs
    expect(parseRunArgs(notify!.slice(1)).inputs.feature).toBe(input(notify!, "feature"));
  });

  test("a slice naming a box the drawing does not have, or a workspace outside the feature, launches nothing", async () => {
    const h = harness({ inputs: { feature: FEATURE } });
    const r = await h.run({
      "plan.slices": plan([slice({ id: "notify", workspace: "api", boxes: ["billing-page"] })]),
      tickets: { tickets: [ticket({ slice_id: "notify" })] },
    });
    expect(r.status).toBe("failed");
    expect(r.reason).toContain('"billing-page"');
    expect(h.spawned).toEqual([]);
    const missing = await harness({ inputs: { feature: FEATURE } }).run({ "plan.slices": plan([slice({ id: "notify" })]), tickets: { tickets: [ticket({ slice_id: "notify" })] } });
    expect(missing.reason).toContain('every slice must name one of its workspaces');
  });

  test("without a feature the argv is exactly what it was", async () => {
    const h = harness();
    await h.run({ "plan.slices": { feature: "things end to end", slices: [slice({ qa_case: QA })] }, tickets: { tickets: [ticket()] } });
    expect(input(h.spawned[0]!, "feature")).toBeUndefined();
    expect(input(h.spawned[0]!, "qa_case")).toBeUndefined();
    expect(h.spawned[0]!.filter((a) => a === "-i")).toHaveLength(2); // goal and work, nothing else
  });

  test("childFeature: no parent feature, no child feature", () => {
    expect(childFeature({ boxes: ["x"] }, "")).toBeUndefined();
    expect(childFeature({ boxes: ["x"] }, undefined)).toBeUndefined();
  });
});
