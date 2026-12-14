/**
 * HOW-115, the additive proof (R10 narrowed by R13, docs/designs/feature-canvas.md T11).
 *
 * Three things, each one a sentence of the ticket:
 *
 *   1. WITHOUT A FEATURE, EVERY PROMPT RENDERS AS BEFORE. `fixtures/pre-feature-renders.json` was
 *      captured (commit fdf1fd0) before any prompt or graph was touched; every agent prompt of the
 *      three graphs, over three cases, with every context key filled and with every key empty, is
 *      hashed again here with the optional inputs at their defaults. R13 allows
 *      `delivery.publish` and `ticket.local_review` to differ by exactly the QA section — that
 *      section is 3a's, so this change makes no difference to either and the comparison is total.
 *   2. THE SHAPE CHANGE IS EXACTLY WHAT WAS DECLARED: graphs/spec-equivalence.test.ts.
 *   3. A RUN LOG FROM BEFORE THE CHANGE RESUMES. A run is started on the graph as it was (the
 *      current one with the declared additions taken away — its hash is checked against the
 *      pre-spec fixture, so it is the graph that really ran), parked, then resumed on the current
 *      graph: it parks `graph-changed` naming only the additions, `--graph current` is accepted
 *      (the optional inputs seed their defaults, so nothing the new graph reads is missing), and
 *      the resumed run carries on with `feature` read as "".
 *
 * HOW-117 extended all three: the new agent step `qa.run` is the only render key the old fixture
 * does not have (it is a step that did not exist); with no `qa_case`, local_review and publish —
 * now on the QA copies of their prompts — still render byte-identically; WITH a case exactly those
 * two move in the implement graphs; and the old log parks naming only the declared steps and routes.
 *
 * HOW-15 (the environment contract) moved implementation.implement's prompt to v3, which tells
 * the build step the workspace's setup, verify and preview commands — each inside an `{{#if}}`.
 * So exactly the `filled` renders of implement-ticket's and implement-stacked's
 * implementation.implement move (every key is filled there, so the blocks render), and EVERY
 * `blank` render stays byte-identical: a workspace with no contract hears nothing new. The
 * fixture is not recaptured; the moved keys are declared below. "The graph as it was" also takes
 * HOW-15's declared shape additions away (graphs/environment-additions.ts).
 *
 * HOW-143 (the optional issue tracker) wrapped the prompts' tracker wording in `{{#if}}` blocks
 * over three context keys. Every render here is made as a LINEAR workspace publishes them
 * (`trackerFacts("linear")`), which is what a workspace registered before the setting is, so the
 * fixture stays total and unrecaptured; graphs/tracker-additive.test.ts holds the other two
 * settings. "The graph as it was" takes HOW-143's declared additions away as well
 * (graphs/tracker-additions.ts), and the `graph-changed` diff may name those steps.
 */
import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Graph, inputDefaults, type GraphDef } from "../core/graph";
import { buildGraph, type GraphSpec } from "../core/graph-spec";
import { Engine, type AttemptResult, type ExecArgs } from "../engine/run";
import { chooseGraph, describeShapeChange, graphShape, migrationProblems, readPinnedShape, resumeGraph } from "../engine/graph-pin";
import { jumpMissingReads } from "../engine/control";
import { replayState } from "../engine/replay";
import { readLog } from "../log/write";
import { renderHashes } from "./feature-renders";
import { FEATURE_ADDITIONS, FEATURE_GRAPHS, contiguousAt } from "./feature-additions";
import { ENVIRONMENT_ADDITIONS, isEnvironmentGraph } from "./environment-additions";
import { TRACKER_ADDITIONS, dropTrackerReads } from "./tracker-additions";
import { trackerFacts } from "../core/tracker";
import { implementTicket } from "./implement-ticket";
import { implementStacked } from "./implement-stacked";
import { planFeature } from "./plan-feature";

const GRAPHS = { "implement-ticket": implementTicket, "implement-stacked": implementStacked, "plan-feature": planFeature } as const;
/** graph/node/case-variant → hash, one level */
const flat = (h: Record<string, Record<string, Record<string, string>>>): Record<string, string> =>
  Object.fromEntries(Object.entries(h).flatMap(([g, nodes]) => Object.entries(nodes).flatMap(([n, row]) => Object.entries(row).map(([k, v]) => [`${g}/${n}/${k}`, v]))));
/** a git work tree with one commit — an approval step binds to its fingerprint */
function gitRepo(): string {
  const dir = mkdtempSync(join(tmpdir(), "howdah-additive-repo-"));
  for (const args of [["init", "-q"], ["-c", "user.email=t@t", "-c", "user.name=t", "commit", "-q", "--allow-empty", "-m", "init"]])
    expect(Bun.spawnSync(["git", ...args], { cwd: dir }).exitCode).toBe(0);
  return dir;
}
/** HOW-143: a run's optional inputs at their defaults, in a workspace whose tracker is linear */
const linearDefaults = (g: Graph<any>) => ({ ...inputDefaults(g.def), ...trackerFacts("linear") });
const fixture = (f: string) => JSON.parse(readFileSync(join(import.meta.dir, "fixtures", f), "utf8"));

/** HOW-15: the renders the environment contract moves — the filled build-step renders, where its blocks render */
const how15 = (k: string) => /^implement-(ticket|stacked)\/implementation\.implement\/[^/]+\/filled$/.test(k);

describe("HOW-115: without a feature, every prompt renders byte-identically", () => {
  test("every render hash equals the one captured before the change", () => {
    const before = fixture("pre-feature-renders.json");
    const now = renderHashes(Object.values(GRAPHS), linearDefaults);
    // HOW-117: a step the feature work ADDED has no render to compare — and is the only new key
    const added = (k: string) => Object.entries(FEATURE_ADDITIONS).some(([g, a]) => (a.splice?.nodes ?? []).some((n) => k.startsWith(`${g}/${n}/`)));
    expect(Object.keys(flat(now)).filter((k) => !added(k)).sort()).toEqual(Object.keys(flat(before)).sort());
    expect(Object.keys(flat(now)).filter(added).every((k) => k.includes("/qa.run/"))).toBe(true);
    const moved = Object.keys(flat(before)).filter((k) => flat(now)[k] !== flat(before)[k]);
    // HOW-15: only the filled build-step renders, where the environment blocks now render
    expect(moved.filter((k) => !how15(k))).toEqual([]);
    expect(moved.length).toBe(2 * 3);
  });

  test("and the same contexts WITH a feature do render differently — the comparison can fail", () => {
    const before = flat(fixture("pre-feature-renders.json"));
    const withFeature = flat(renderHashes([planFeature], (g) => ({ ...linearDefaults(g), feature: '{"id":"f","boxes":[]}' })));
    const moved = Object.keys(withFeature).filter((k) => withFeature[k] !== before[k]);
    // every plan.propose / tickets.create render moves, and nothing else
    expect(moved.length).toBe(2 * 3 * 2);
    expect(moved.every((k) => k.startsWith("plan-feature/plan.propose/") || k.startsWith("plan-feature/tickets.create/"))).toBe(true);
  });

  test("HOW-117: WITH a QA case, exactly local_review and publish move in the implement graphs (R13)", () => {
    const before = flat(fixture("pre-feature-renders.json"));
    const qaCase = JSON.stringify({ path: "/", steps: [{ do: "open it", expect: "it opens" }] });
    const withCase = flat(renderHashes([implementTicket, implementStacked], (g) => ({ ...linearDefaults(g), qa_case: qaCase })));
    const moved = Object.keys(before).filter((k) => k in withCase && withCase[k] !== before[k] && !how15(k));
    expect(moved.length).toBe(2 * 2 * 3 * 2); // two graphs × two steps × three cases × two variants
    expect(moved.every((k) => /^implement-(ticket|stacked)\/(implementation\.local_review|delivery\.publish)\//.test(k))).toBe(true);
  });
});

/** the graph as it was before HOW-115: the declared additions taken away from its definition */
function graphBefore(name: (typeof FEATURE_GRAPHS)[number]): Graph<any> {
  const add = FEATURE_ADDITIONS[name];
  // HOW-15's declared additions come off too: the graph that ran before HOW-115 had neither
  const env = isEnvironmentGraph(name) ? ENVIRONMENT_ADDITIONS[name] : { reads: {}, writes: {} };
  // HOW-143's too — taken off first, because its reads were appended last
  const tracker = TRACKER_ADDITIONS[name];
  const cur = GRAPHS[name] as Graph<any>;
  const dropReads = (id: string, reads0: readonly string[] | undefined) => {
    const reads = reads0 ? dropTrackerReads(name, id, reads0) : reads0;
    const keys = add.reads[id];
    const at = keys && reads ? contiguousAt(reads, keys) : -1;
    return keys && reads && at >= 0 ? [...reads.slice(0, at), ...reads.slice(at + keys.length)] : reads;
  };
  const dropEnvReads = (id: string, reads: readonly string[] | undefined) => {
    const keys = env.reads[id];
    return keys && reads ? reads.slice(0, reads.length - keys.length) : reads;
  };
  const spec = cur.def.spec;
  if (spec) {
    const fieldsAdded = new Set([...Object.keys(add.optionalInputs), ...(add.fields ?? []), ...Object.values(env.writes).flat(), ...Object.values(tracker.writes).flat()]);
    const spliced = new Set(add.splice?.nodes ?? []);
    const { optionalInputs: _o, ...rest } = spec;
    const old: GraphSpec = {
      ...rest,
      fields: spec.fields.filter((f) => !fieldsAdded.has(f.key)),
      nodes: spec.nodes
        .filter((n) => !spliced.has(n.id))
        .map((n0) => {
          let n = n0;
          if ("reads" in n && env.reads[n.id]) n = { ...n, reads: dropEnvReads(n.id, n.reads) } as typeof n;
          if ("writes" in n && env.writes[n.id]) n = { ...n, writes: n.writes.filter((k) => !env.writes[n0.id]!.includes(k)) } as typeof n;
          if ("writes" in n && tracker.writes[n.id]) n = { ...n, writes: n.writes.filter((k) => !tracker.writes[n0.id]!.includes(k)) } as typeof n;
          const prompt = n.kind === "agent" ? add.prompts?.[n.id]?.was : undefined;
          const reads = "reads" in n && (add.reads[n.id] || tracker.reads[n.id]) ? { reads: dropReads(n.id, n.reads) } : {};
          return { ...n, ...reads, ...(prompt ? { prompt } : {}) };
        }) as GraphSpec["nodes"],
      edges: add.splice
        ? spec.edges.flatMap((e) => (e.from === add.splice!.after && e.to === add.splice!.nodes[0] ? [{ from: e.from, to: add.splice!.before }] : spliced.has(e.from) || spliced.has(e.to) ? [] : [e]))
        : spec.edges,
    };
    return buildGraph(old);
  }
  const { optionalInputs: _o, ...def } = cur.def as GraphDef<any>;
  const nodes = Object.fromEntries(
    Object.entries(def.nodes)
      .filter(([id]) => id !== add.entry?.added)
      .map(([id, n]) => [id, add.reads[id] || tracker.reads[id] ? { ...n, reads: dropReads(id, (n as { reads?: string[] }).reads) } : n])
      // HOW-143: the hand-written graph's create_worktree declared no writes at all before
      .map(([id, n]) => {
        if (!tracker.writes[id as string]) return [id, n];
        const { writes, ...rest } = n as { writes?: Record<string, unknown> };
        const left = Object.fromEntries(Object.entries(writes ?? {}).filter(([k]) => !tracker.writes[id as string]!.includes(k)));
        return [id, Object.keys(left).length ? { ...rest, writes: left } : rest];
      }),
  );
  return new Graph({ ...def, entry: add.entry?.was ?? def.entry, nodes, edges: def.edges.filter((e) => e.from !== add.entry?.added) } as GraphDef<any>);
}

const ok = (writes: Record<string, unknown> = {}): AttemptResult => ({ status: "succeeded", writes });
const failed: AttemptResult = { status: "failed", writes: {} };

describe("HOW-115: a run log from before the change resumes on the changed graph", () => {
  for (const name of FEATURE_GRAPHS) {
    test(`${name}: parks graph-changed naming only the additions, then migrates`, async () => {
      const old = graphBefore(name);
      const { description: _d, ...pinnedBefore } = fixture("pre-spec-shapes.json")[name];
      // HOW-139: the fixture holds each step's reads in DECLARED order, which is the v1 shape
      expect(JSON.parse(JSON.stringify(graphShape(old, 1)))).toEqual(pinnedBefore);

      const dir = mkdtempSync(join(tmpdir(), `howdah-additive-${name}-`));
      const cwd = gitRepo();
      // the old run: its first step fails, so it parks there
      const failFirst = { worktree: async () => failed, command: async () => failed };
      const first = new Engine(old, { dir, cwd, executors: failFirst });
      expect(await first.start({ goal: "g", work: "w", deps: "{}" })).toMatchObject({ state: "parked", node: old.def.entry, code: "attempt-failed" });

      const current = GRAPHS[name] as Graph<any>;
      const resumed = await new Engine(current, { dir, cwd, executors: failFirst }).resume();
      expect(resumed).toMatchObject({ state: "parked", code: "graph-changed" });
      const tracker = TRACKER_ADDITIONS[name];
      const lines = describeShapeChange(readPinnedShape(dir), graphShape(current));
      const allowed = (l: string) =>
        l.startsWith("optional input added: ") ||
        Object.keys(FEATURE_ADDITIONS[name].reads).some((id) => l.startsWith(`step changed: ${id} (`)) ||
        // HOW-117: the spliced steps, their routes, and the one route they replaced
        (FEATURE_ADDITIONS[name].splice !== undefined && (() => {
          const sp = FEATURE_ADDITIONS[name].splice!;
          const ends = [...sp.nodes, sp.after, sp.before];
          const route = (rest: string) => ends.some((a) => rest.startsWith(`${a} → `)) && ends.some((b) => rest.includes(`→ ${b}`));
          return sp.nodes.some((n) => l === `step added: ${n}`) ||
            (l.startsWith("route added: ") && route(l.slice("route added: ".length))) ||
            l === `route removed: ${sp.after} → ${sp.before}`;
        })()) ||
        // HOW-15: the environment contract's create_worktree writes and implement reads
        (isEnvironmentGraph(name) && [...Object.keys(ENVIRONMENT_ADDITIONS[name].writes), ...Object.keys(ENVIRONMENT_ADDITIONS[name].reads)].some((id) => l.startsWith(`step changed: ${id} (`))) ||
        // HOW-143: the tracker keys create_worktree publishes and the steps that read them
        [...Object.keys(tracker.writes), ...Object.keys(tracker.reads)].some((id) => l.startsWith(`step changed: ${id} (`)) ||
        (FEATURE_ADDITIONS[name].entry !== undefined && (l.startsWith("entry step: ") || l === `step added: ${FEATURE_ADDITIONS[name].entry!.added}` || l.startsWith(`route added: ${FEATURE_ADDITIONS[name].entry!.added} → `)));
      expect(lines.length).toBeGreaterThan(0);
      expect(lines.filter((l) => !allowed(l))).toEqual([]);
      for (const k of Object.keys(FEATURE_ADDITIONS[name].optionalInputs)) expect(lines).toContain(`optional input added: ${k} (default "")`);

      const events = readLog(join(dir, "run.jsonl"));
      expect(migrationProblems(current, events)).toEqual([]);
      for (const id of Object.keys(FEATURE_ADDITIONS[name].reads)) {
        expect(jumpMissingReads(current, replayState(events), id)).not.toContain("feature");
      }
      expect(chooseGraph(dir, "current", current)).toEqual({ ok: true, appended: true });

      // carried on: the run re-enters where it parked (not the new entry step). plan-feature is
      // driven on to plan.propose, which is shown `feature` as its default
      const seen: ExecArgs[] = [];
      const onward = name === "plan-feature";
      const executors = {
        worktree: async (a: ExecArgs) => (seen.push(a), onward ? ok() : failed),
        command: async (a: ExecArgs) => (seen.push(a), onward ? ok(a.nodeId === "map.extract" ? { "map.base": "b", "map.neighbourhood": "n" } : {}) : failed),
        agent: async (a: ExecArgs) => (seen.push(a), failed),
      };
      const after = await new Engine(current, { dir, cwd, executors }).resume();
      expect(after).toMatchObject({ state: "parked", code: "attempt-failed" });
      expect(seen[0]?.nodeId).toBe(old.def.entry);
      expect(seen.some((a) => a.nodeId === "feature.check_claim")).toBe(false);
      if (name === "plan-feature") {
        const propose = seen.find((a) => a.nodeId === "plan.propose");
        expect(propose?.reads.feature).toBe("");
        expect(propose?.renderedPrompt).not.toContain("This plan is for a feature");
      }
    });
  }

  test("implement-ticket: --graph pinned rebuilds the graph that ran", async () => {
    const old = graphBefore("implement-ticket");
    const dir = mkdtempSync(join(tmpdir(), "howdah-additive-pinned-"));
    await new Engine(old, { dir, executors: { worktree: async () => failed } }).start({ goal: "g", work: "w" });
    expect(await new Engine(implementTicket, { dir, executors: { worktree: async () => failed } }).resume()).toMatchObject({ code: "graph-changed" });
    expect(chooseGraph(dir, "pinned", implementTicket)).toEqual({ ok: true, appended: true });
    const seen: string[] = [];
    const events = readLog(join(dir, "run.jsonl"));
    const graph = resumeGraph(dir, events, implementTicket);
    expect(graphShape(graph)).toEqual(graphShape(old));
    const r = await new Engine(graph, { dir, executors: { worktree: async (a) => (seen.push(a.nodeId), failed), agent: async (a) => (seen.push(a.nodeId), failed) } }).resume();
    expect(r).toMatchObject({ state: "parked", code: "attempt-failed" });
    expect(r).not.toMatchObject({ code: "graph-changed" });
    expect(seen[0]).toBe("create_worktree");
  });
});
