/**
 * B1 (HOW-31, docs/designs/graph-drafting.md): the built-ins are being converted from
 * hand-built `defineGraph` calls to `GraphSpec` literals compiled by `buildGraph`, so every
 * graph in the catalog carries a spec.
 *
 * The conversion is only safe if the compiled `Graph` is INDISTINGUISHABLE from what the
 * hand-written one produced. `fixtures/pre-spec-shapes.json` is `shapeOf` over all eight
 * graphs; the first test here is the regression net for every conversion still to come. A
 * converted graph that changes any observable property fails it.
 *
 * The fixture was REGENERATED once, when `shapeOf` learned that an absent `writes` and an
 * empty one are the same node to the engine (see spec-shape.ts). That is still a faithful
 * pre-conversion snapshot: the graphs already converted at that point were proven identical
 * under the stricter earlier rule, and the rest were untouched, so regenerating from HEAD
 * produced exactly the pre-conversion shapes modulo a normalisation that only widens equality.
 *
 * ONE ENTRY WAS UPDATED DELIBERATELY, 2026-10-12 (HOW-40): implement-ticket gained a
 * `verify.run` step before its local review. That is a behaviour change the ticket asked for,
 * not a conversion, so only the `implement-ticket` entry was rewritten from `shapeOf` — every
 * other graph's entry is byte-identical. HOW-44 (same day) then updated implement-ticket and
 * implement-slice together: create_worktree publishes `worktree.verify_command` and each graph's
 * implement step reads it. The rule still stands for conversions: a diff here that no ticket
 * asked for is a conversion changing behaviour.
 *
 * Each further deliberate change is listed here, and moves only the changed graph's entry, in
 * the SAME commit as the graph edit, with its existing key order kept:
 *   HOW-52  implement-ticket: `implementation.evidence` (evidence:screenshot) runs after
 *           `verify.run`, before every local review, which reads `evidence.items` through the
 *           new `ticket.local_review`.
 *   HOW-51  implement-ticket: `implementation.criteria` opens the acceptance contract,
 *           local_review is read-only and writes `acceptance`, and delivery.publish
 *           `requiresAcceptance`.
 *   HOW-53  implement-ticket, implement-slice, improve-codebase: every review node
 *           (implementation.local_review, delivery.review_repairs) is `readOnly`.
 *   HOW-54  implement-ticket, implement-slice, improve-codebase: the steps that plan or publish
 *           (implementation.plan_review, delivery.publish) declare `changesFiles: false`.
 *   HOW-59  implement-ticket and implement-stacked (through stackedFrom): create_worktree also
 *           publishes `worktree.preview_paths`, and implementation.criteria reads it and
 *           `worktree.verify_command`, so the contract only asks for evidence the run can produce.
 *   HOW-57  plan-feature: the description only — it is now the one way into stacked slices
 *           (implement-stacked is no longer offered in New run), so it says so.
 *   (repair scope) implement-ticket, implement-slice, implement-stacked, improve-codebase:
 *           delivery.review_repairs declares `reviewsWorkOf` (the four code-changing repairs),
 *           so it is briefed to judge the repairs' diff rather than the whole branch again.
 *   HOW-70  implement-ticket, implement-slice, implement-stacked (through stackedFrom),
 *           improve-codebase: delivery.probe_pr also publishes `pr.review_activity` (per-visit),
 *           and delivery.address_reviews reads it — the review comments the probe found new.
 *   HOW-75  implement-ticket, implement-slice, implement-stacked (through stackedFrom),
 *           improve-codebase: resolve_conflicts / fix_ci / address_reviews declare
 *           `changesFiles: false` and route to a new `delivery.repair_check` (repair:changed,
 *           writes `repair.changed` per-visit), which sends an unchanged repair to delivery.wait
 *           and everything else on to review_repairs (implement-slice: delivery.reextract).
 *   HOW-78  implement-ticket and implement-stacked (through stackedFrom): a read-only
 *           `implementation.report` step runs between a passing local_review and
 *           delivery.publish, writing `change_map` (sticky) — the run report's change map.
 *   HOW-72  implement-ticket and implement-stacked (through stackedFrom): delivery.publish no
 *           longer `requiresAcceptance` — a deliberate behaviour change: the criteria stop
 *           gating publish, and the rows still failing are disclosed in the PR instead.
 *   HOW-82  implement-ticket, implement-slice, implement-stacked (through stackedFrom),
 *           improve-codebase: a new
 *           `delivery.auto_merge` command step (pr:auto-merge, reads publication_summary — and
 *           deps.prs when stacked — writes nothing) sits between delivery.publish and the next
 *           step (probe_pr; deps.probe when stacked). The publish agent no longer enables
 *           auto-merge and no agent may run `gh pr merge`; the harness does it by rule.
 *   HOW-84  implement-ticket, implement-slice, implement-stacked (through stackedFrom),
 *           improve-codebase: a new `delivery.verify` command step (verify:run, writes
 *           `verify.result` per-visit) takes repair_check's fallback edge — a changed repair runs
 *           the tests before review_repairs (implement-slice: before delivery.reextract) — and
 *           delivery.review_repairs reads `verify.result`. improve-codebase also gained
 *           implement-ticket's implementation half: `implementation.criteria`, `verify.run`,
 *           `implementation.evidence`, local_review on `ticket.local_review` writing
 *           `acceptance`, create_worktree publishing the verify command and preview paths, and
 *           delivery.publish reading `acceptance`.
 *           implement-stacked's delivery.resolve_restack also goes to delivery.verify rather
 *           than straight to review_repairs.
 *   HOW-85  implement-ticket, implement-stacked (through stackedFrom): a new agent step
 *           `implementation.reproduce` (writes `repro`, sticky; not read-only) sits between
 *           implementation.criteria and implementation.implement, and `verify.run` reads `repro`
 *           so it runs the reproduction test at base and at HEAD. No other entry moved.
 *   HOW-86  implement-ticket and implement-stacked (through stackedFrom): implementation.criteria
 *           runs straight after create_worktree and BEFORE implementation.plan, on the new
 *           `ticket.criteria` prompt, and no longer reads `implementation_plan` — the contract is
 *           written from the ticket, not from the author's plan. improve-codebase is unchanged.
 *   HOW-113 implement-ticket, implement-slice, implement-stacked (through stackedFrom),
 *           improve-codebase: delivery.publish also reads `verify.result`, appended after its
 *           existing reads (before deps.base/deps.prs when stacked), so the PR description
 *           states the harness's own test run. One line per entry; nothing else moved.
 *
 * ONE ENTRY WAS ADDED BY HAND, 2026-10-13 (HOW-57, decision G9): `implement-stacked` is a NEW
 * graph, not a conversion, so it has no pre-conversion shape to be faithful to. Its entry was
 * written from `shapeOf` at the commit that introduced it, inserted in key order, and every
 * existing entry was left byte-identical (the commit's diff of the fixture is insertions only).
 * From here on it is pinned like any other: a change to implement-stacked — including one that
 * arrives through `stackedFrom(implement-ticket)` — moves its entry deliberately or fails here.
 *
 * A SECOND NEW GRAPH, 2026-10-21 (HOW-64, HOW-56 T5): `draft-graph` was born a GraphSpec, so it
 * too was added by hand from `shapeOf`, insertions only, and is pinned like the rest from here.
 *
 * HOW-115 DID NOT TOUCH THIS FIXTURE (R10 (2), docs/designs/feature-canvas.md T11). The feature
 * work changes implement-ticket, implement-stacked and plan-feature, and their current shapes are
 * pinned in the SIBLING `fixtures/feature-shapes.json` instead. Two checks hold the line: each of
 * the three graphs equals its sibling entry, and the sibling entry with exactly the additions
 * declared in graphs/feature-additions.ts taken away equals its entry HERE — so a difference the
 * declaration does not name fails. The file's own hash is pinned below so that "untouched" is
 * asserted, not promised. A later change to one of the three moves its SIBLING entry.
 *
 * HOW-108 DID NOT TOUCH THIS FIXTURE EITHER, by the same pattern. improve-codebase gained
 * `cycleStart: "discover"` and implement-ticket's caps counted per cycle (plan_review 3, publish
 * 5, revise_repairs 3); its current shape is pinned in the sibling
 * `fixtures/cycle-budget-shapes.json`, and that entry with exactly the additions declared in
 * graphs/cycle-budget-additions.ts taken away must equal improve-codebase's entry HERE. A later
 * change to improve-codebase moves its SIBLING entry.
 *
 * A THIRD NEW GRAPH, 2026-12-13 (HOW-126): `question-feature`, the Feature co-pilot, is
 * hand-written and born after the hash above was pinned, so it is pinned in ITS OWN sibling,
 * `fixtures/later-shapes.json` — a graph born later is added there, never here.
 *
 * HOW-117 moved the two implement graphs' SIBLING entries (the QA pair before local_review, the
 * QA prompt copies, two reads each on local_review and publish — all declared in
 * graphs/feature-additions.ts) and added `qa-flow`, a graph BORN in the feature work: it has no
 * entry here and never will, so the registry check below expects the pre-spec names plus
 * FEATURE_BORN, and `qa-flow` is pinned in the sibling fixture alone.
 *
 * HOW-15 DID NOT TOUCH THIS FIXTURE, NOR THE TWO SIBLINGS ABOVE. implement-ticket,
 * implement-stacked, improve-codebase and implement-slice gained the environment contract:
 * create_worktree also publishes `worktree.setup_command` and `worktree.preview_command`, and
 * implementation.implement reads them (improve-codebase's also reads `worktree.verify_command`).
 * Their current shapes are pinned in the sibling `fixtures/environment-shapes.json`; that entry
 * with exactly the additions declared in graphs/environment-additions.ts taken away must equal
 * each graph's PREVIOUS pin — feature-shapes.json (ticket, stacked), cycle-budget-shapes.json
 * (improve-codebase), this file (implement-slice). The two earlier checks compare against the
 * graph with the environment additions taken away, so their siblings stay byte-identical. A
 * later change to one of the four moves its entry in environment-shapes.json.
 *
 * HOW-143 DID NOT TOUCH THIS FIXTURE, NOR ANY SIBLING ABOVE. The optional issue tracker reaches
 * implement-ticket, implement-stacked, improve-codebase, implement-slice and plan-feature:
 * create_worktree also publishes `tracker.linear` / `tracker.github` / `tracker.none` (plan-feature:
 * the last two), and the steps whose prompts speak about a tracker read them — delivery.publish,
 * implementation.plan, complete_ticket, tickets.create, and runs.launch (`tracker.none` only).
 * Their current shapes are pinned in the sibling `fixtures/tracker-shapes.json`; that entry with
 * exactly the additions declared in graphs/tracker-additions.ts taken away must equal each
 * graph's PREVIOUS pin — environment-shapes.json (ticket, stacked, improve-codebase,
 * implement-slice), feature-shapes.json (plan-feature). Every earlier check compares against the
 * graph with the tracker additions taken away, so those siblings stay byte-identical. A later
 * change to one of the five moves its entry in tracker-shapes.json.
 *
 * HOW-130 MOVED `question-feature`'s ENTRY in later-shapes.json: feature.scene publishes `copilot.answer` and copilot.turn reads it (the
 * levels check's evidence), which is also the declared change that moves an old co-pilot to a new
 * generation (D7). The pre-spec fixture is untouched.
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { shapeOf, probeValues } from "./spec-shape";
import { GRAPHS } from "./index";
import { buildGraph, parseGraphSpec } from "../core/graph-spec";
import { createHash } from "node:crypto";
import { FEATURE_BORN, FEATURE_GRAPHS, stripFeatureAdditions } from "./feature-additions";
import { CYCLE_BUDGET_GRAPHS, stripCycleBudgetAdditions } from "./cycle-budget-additions";
import { ENVIRONMENT_GRAPHS, isEnvironmentGraph, stripEnvironmentAdditions } from "./environment-additions";
import { TRACKER_GRAPHS, isTrackerGraph, stripTrackerAdditions } from "./tracker-additions";

type Shape = ReturnType<typeof shapeOf>;
const BEFORE_TEXT = readFileSync(join(import.meta.dir, "fixtures", "pre-spec-shapes.json"), "utf8");
const BEFORE = JSON.parse(BEFORE_TEXT) as Record<string, Shape>;
/** HOW-115: the three graphs the feature work reaches, as they are now */
const FEATURE_SHAPES = JSON.parse(readFileSync(join(import.meta.dir, "fixtures", "feature-shapes.json"), "utf8")) as Record<string, Shape>;
const isFeatureGraph = (name: string): name is (typeof FEATURE_GRAPHS)[number] => (FEATURE_GRAPHS as string[]).includes(name);
/** HOW-108: improve-codebase with per-cycle budgets, as it is now */
const CYCLE_BUDGET_SHAPES = JSON.parse(readFileSync(join(import.meta.dir, "fixtures", "cycle-budget-shapes.json"), "utf8")) as Record<string, Shape>;
const isCycleBudgetGraph = (name: string) => (CYCLE_BUDGET_GRAPHS as string[]).includes(name);
/** HOW-126: graphs born after the pre-spec hash was pinned, each pinned in this sibling instead */
const LATER_SHAPES = JSON.parse(readFileSync(join(import.meta.dir, "fixtures", "later-shapes.json"), "utf8")) as Record<string, Shape>;
const isFeatureBorn = (name: string) => (FEATURE_BORN as readonly string[]).includes(name);
/** HOW-15: the four graphs the environment contract reaches, as they are now */
const ENVIRONMENT_SHAPES = JSON.parse(readFileSync(join(import.meta.dir, "fixtures", "environment-shapes.json"), "utf8")) as Record<string, Shape>;
/** a graph's shape with HOW-15's declared additions taken away — what the earlier pins describe */
const beforeEnvironment = (name: string, shape: Shape): Shape => (isEnvironmentGraph(name) ? stripEnvironmentAdditions(name, shape) : shape);
/** HOW-143: the five graphs the optional issue tracker reaches, as they are now */
const TRACKER_SHAPES = JSON.parse(readFileSync(join(import.meta.dir, "fixtures", "tracker-shapes.json"), "utf8")) as Record<string, Shape>;
/** a graph's shape with HOW-143's declared additions taken away — what every earlier pin describes */
const beforeTracker = (name: string, shape: Shape): Shape => (isTrackerGraph(name) ? stripTrackerAdditions(name, shape) : shape);

describe("B1: converting a built-in to a GraphSpec changes nothing (HOW-31)", () => {
  test("every graph's compiled shape still matches the pre-conversion snapshot", () => {
    // Fails loudly if a conversion drops a write, moves a scope, renames an edge label or
    // reorders edges — the ways a conversion can look right and route wrong.
    expect(Object.keys(GRAPHS).filter((n) => !(n in LATER_SHAPES)).sort()).toEqual([...Object.keys(BEFORE), ...FEATURE_BORN].sort());
    // The name travels INSIDE the compared value so a failure says which graph drifted;
    // bun:test's expect() takes no message argument.
    for (const [name, g] of Object.entries(GRAPHS)) {
      if (name in LATER_SHAPES) continue; // HOW-126: held below against its own sibling
      if (isFeatureBorn(name)) continue; // HOW-117: no pre-spec entry; held against the sibling below
      const before = BEFORE[name];
      expect(before).toBeDefined();
      if (!before) continue; // noUncheckedIndexedAccess: the key check above is the assertion
      if (isFeatureGraph(name)) continue; // HOW-115: held below against the sibling fixture
      if (isCycleBudgetGraph(name)) continue; // HOW-108: likewise
      if (isEnvironmentGraph(name)) continue; // HOW-15: likewise
      if (isTrackerGraph(name)) continue; // HOW-143: likewise
      expect({ [name]: shapeOf(g) }).toEqual({ [name]: before });
    }
  });

  test("HOW-115: the pre-spec fixture is byte-for-byte what it was", () => {
    expect(createHash("sha256").update(BEFORE_TEXT).digest("hex")).toBe("62659ca913e97633f74fd9eab429a2dd89d36e67089ce78a60a8ad6b0e83edd9");
  });

  test("HOW-115: the three feature graphs match the sibling fixture, and differ from the old one by exactly the declared additions", () => {
    expect(Object.keys(FEATURE_SHAPES).sort()).toEqual([...FEATURE_GRAPHS, ...FEATURE_BORN].sort());
    // HOW-117: a graph born in the feature work is pinned by its sibling entry alone
    for (const name of FEATURE_BORN) {
      expect(BEFORE[name]).toBeUndefined();
      expect({ [name]: JSON.parse(JSON.stringify(shapeOf(GRAPHS[name]!))) }).toEqual({ [name]: FEATURE_SHAPES[name]! });
    }
    for (const name of FEATURE_GRAPHS) {
      const now = beforeEnvironment(name, beforeTracker(name, JSON.parse(JSON.stringify(shapeOf(GRAPHS[name]!))) as Shape));
      expect({ [name]: now }).toEqual({ [name]: FEATURE_SHAPES[name]! });
      expect({ [name]: stripFeatureAdditions(name, FEATURE_SHAPES[name]!) }).toEqual({ [name]: BEFORE[name]! });
      // and the declaration is not vacuous: the sibling really differs from the old entry
      expect(Bun.deepEquals(FEATURE_SHAPES[name], BEFORE[name])).toBe(false);
    }
  });

  test("HOW-108: improve-codebase matches its sibling fixture, and differs from the old one by exactly the declared additions", () => {
    expect(Object.keys(CYCLE_BUDGET_SHAPES).sort()).toEqual([...CYCLE_BUDGET_GRAPHS].sort());
    for (const name of CYCLE_BUDGET_GRAPHS) {
      const now = beforeEnvironment(name, beforeTracker(name, JSON.parse(JSON.stringify(shapeOf(GRAPHS[name]!))) as Shape));
      expect({ [name]: now }).toEqual({ [name]: CYCLE_BUDGET_SHAPES[name]! });
      expect({ [name]: stripCycleBudgetAdditions(name, CYCLE_BUDGET_SHAPES[name]!) }).toEqual({ [name]: BEFORE[name]! });
      expect(Bun.deepEquals(CYCLE_BUDGET_SHAPES[name], BEFORE[name])).toBe(false);
    }
  });

  test("HOW-126: a graph born later is pinned in the later sibling, and only there", () => {
    expect(Object.keys(LATER_SHAPES).sort()).toEqual(["question-feature"]);
    for (const [name, shape] of Object.entries(LATER_SHAPES)) {
      expect(BEFORE[name]).toBeUndefined();
      expect(GRAPHS[name]).toBeDefined();
      expect({ [name]: JSON.parse(JSON.stringify(shapeOf(GRAPHS[name]!))) }).toEqual({ [name]: shape });
    }
  });

  test("HOW-15: the four environment graphs match their sibling fixture, and differ from their previous pin by exactly the declared additions", () => {
    expect(Object.keys(ENVIRONMENT_SHAPES).sort()).toEqual([...ENVIRONMENT_GRAPHS].sort());
    const previous = (name: string): Shape =>
      (FEATURE_SHAPES[name] ?? CYCLE_BUDGET_SHAPES[name] ?? BEFORE[name])!;
    for (const name of ENVIRONMENT_GRAPHS) {
      const now = beforeTracker(name, JSON.parse(JSON.stringify(shapeOf(GRAPHS[name]!))) as Shape);
      expect({ [name]: now }).toEqual({ [name]: ENVIRONMENT_SHAPES[name]! });
      expect({ [name]: stripEnvironmentAdditions(name, ENVIRONMENT_SHAPES[name]!) }).toEqual({ [name]: previous(name) });
      // and the declaration is not vacuous: the sibling really differs from the previous pin
      expect(Bun.deepEquals(ENVIRONMENT_SHAPES[name], previous(name))).toBe(false);
    }
  });

  test("HOW-143: the five tracker graphs match their sibling fixture, and differ from their previous pin by exactly the declared additions", () => {
    expect(Object.keys(TRACKER_SHAPES).sort()).toEqual([...TRACKER_GRAPHS].sort());
    const previous = (name: string): Shape => (ENVIRONMENT_SHAPES[name] ?? FEATURE_SHAPES[name])!;
    for (const name of TRACKER_GRAPHS) {
      const now = JSON.parse(JSON.stringify(shapeOf(GRAPHS[name]!))) as Shape;
      expect({ [name]: now }).toEqual({ [name]: TRACKER_SHAPES[name]! });
      expect({ [name]: stripTrackerAdditions(name, TRACKER_SHAPES[name]!) }).toEqual({ [name]: previous(name) });
      // and the declaration is not vacuous: the sibling really differs from the previous pin
      expect(Bun.deepEquals(TRACKER_SHAPES[name], previous(name))).toBe(false);
    }
  });

  test("every registered graph validates", () => {
    // the reason travels with the name: a graph that validates alone and not after another
    // file ran (one shared GRAPHS registry per bun process) is undebuggable from a bare name
    const broken = Object.entries(GRAPHS).flatMap(([name, g]) => {
      try { g.validate(); return []; } catch (e) { return [`${name}: ${e instanceof Error ? e.message : String(e)}`]; }
    });
    expect(broken).toEqual([]);
  });

  test("a converted graph carries its spec back for an exact round trip", () => {
    // What items 3 and 5 of the plan need, and what graphs/builder.ts refuses to infer.
    expect(GRAPHS["write-doc"]!.def.spec).toBeDefined();
    expect(GRAPHS["write-doc"]!.def.spec!.name).toBe("write-doc");
  });

  test("write-doc's compiled conditions route exactly as the hand-written tests did", () => {
    // Structure can match while routing differs: the old form was an arbitrary `test`
    // function, the new one is compilePredicate over a Predicate.
    const g = GRAPHS["write-doc"]!;
    const edge = (to: string) => g.def.edges.find((e) => e.from === "doc.review" && e.to === to)!;
    const revise = edge("doc.revise").condition!;
    const done = edge("done").condition!;

    expect(revise.test({ review_verdict: "reject" } as any)).toBe(true);
    expect(done.test({ review_verdict: "pass" } as any)).toBe(true);
    expect(revise.test({ review_verdict: "pass" } as any)).toBe(false);
    expect(done.test({ review_verdict: "reject" } as any)).toBe(false);

    // Orbital semantics: an unmatched value matches NO condition and parks the run. Neither
    // branch may quietly become a catch-all.
    for (const v of probeValues(g)) {
      if (v.review_verdict === "reject" || v.review_verdict === "pass") continue;
      expect([v, revise.test(v as any), done.test(v as any)]).toEqual([v, false, false]);
    }
  });

  test("improve-codebase's worktree.clean branch is STRICT, which the hand-written test was not", () => {
    // The one semantic change the B1 conversion makes, recorded deliberately. The old edge
    // was `test: (v) => v["worktree.clean"]` — truthy — and `is-true` compiles to `=== true`.
    // Unreachable in practice: every write site in engine/executors/worktree.ts (:75, :81,
    // :87, :93) publishes a literal boolean. Where they WOULD differ, strict is the better
    // answer, because routing on a value nothing declared is the guess this engine refuses to
    // make: no edge matches, and the run parks.
    const clean = GRAPHS["improve-codebase"]!.def.edges.find((e) => e.from === "cleanup" && e.to === "discover")!.condition!;
    expect(clean.test({ "worktree.clean": true } as any)).toBe(true);
    expect(clean.test({ "worktree.clean": false } as any)).toBe(false);
    for (const truthyButNotTrue of ["yes", 1, [], {}, "false"]) {
      expect([truthyButNotTrue, clean.test({ "worktree.clean": truthyButNotTrue } as any)]).toEqual([truthyButNotTrue, false]);
    }
  });

  test("implement-ticket routes every PR state where it always did", () => {
    // The most-used graph here (10 of 14 runs on disk), and the one whose delivery half was
    // inlined out of graphs/delivery.ts rather than transcribed from a sibling. MERGED goes to
    // complete_ticket, NOT to cleanup as it does in improve-codebase — the two halves differ and
    // a copy-paste between them would land here.
    const edges = GRAPHS["implement-ticket"]!.def.edges.filter((e) => e.from === "delivery.probe_pr" && e.condition);
    const routeFor = (state: string) => {
      const hits = edges.filter((e) => e.condition!.test({ "pr.state": state } as any));
      expect([state, hits.length]).toEqual([state, 1]);
      return hits[0]!.to;
    };
    expect(routeFor("MERGED")).toBe("complete_ticket");
    expect(routeFor("CLOSED")).toBe("cleanup_closed");
    expect(routeFor("CONFLICTS")).toBe("delivery.resolve_conflicts");
    expect(routeFor("CHANGES_REQUIRED")).toBe("delivery.address_reviews");
    expect(routeFor("CI_FAILED")).toBe("delivery.fix_ci");
    expect(edges.filter((e) => e.condition!.test({ "pr.state": "OPEN" } as any))).toEqual([]);

    // Both cleanup paths are strict on worktree.clean, as improve-codebase is.
    for (const from of ["cleanup_merged", "cleanup_closed"]) {
      const c = GRAPHS["implement-ticket"]!.def.edges.find((e) => e.from === from && e.condition)!.condition!;
      expect([from, c.test({ "worktree.clean": true } as any)]).toEqual([from, true]);
      expect([from, c.test({ "worktree.clean": "yes" } as any)]).toEqual([from, false]);
    }
  });

  test("probe_pr's five PR states keep their routing order after the weight offset", () => {
    // compileEdges derives weight as `count - i`, so probe_pr's hand-written 6..2 became
    // 5..1. Only the ORDER is observable (engine/run.ts:708 takes the max), so this pins the
    // order rather than the numbers: each state routes where it always did, and exactly one
    // condition fires per state.
    const edges = GRAPHS["improve-codebase"]!.def.edges.filter((e) => e.from === "delivery.probe_pr" && e.condition);
    const routeFor = (state: string) => {
      const hits = edges.filter((e) => e.condition!.test({ "pr.state": state } as any));
      expect([state, hits.length]).toEqual([state, 1]);
      return hits[0]!.to;
    };
    expect(routeFor("MERGED")).toBe("cleanup");
    expect(routeFor("CLOSED")).toBe("cleanup");
    expect(routeFor("CONFLICTS")).toBe("delivery.resolve_conflicts");
    expect(routeFor("CHANGES_REQUIRED")).toBe("delivery.address_reviews");
    expect(routeFor("CI_FAILED")).toBe("delivery.fix_ci");
    // OPEN is a legitimate probe:pr answer with no condition: it falls to the wait edge.
    expect(edges.filter((e) => e.condition!.test({ "pr.state": "OPEN" } as any))).toEqual([]);
  });
});

describe("a drafted built-in compiles to the same graph (HOW-56 T3)", () => {
  test("every GraphSpec built-in, with `drafted` added and re-parsed, has an unchanged shape", () => {
    // the provenance is part of the artifact and never of the Graph: what a drafted graph DOES
    // is exactly what its spec says, whoever wrote it
    const specced = Object.entries(GRAPHS).filter(([, g]) => g.def.spec !== undefined);
    expect(specced.length).toBeGreaterThan(0);
    for (const [name, g] of specced) {
      const parsed = parseGraphSpec(JSON.parse(JSON.stringify({ ...g.def.spec!, drafted: { run: "r", draftHash: "c53:00000000000000" } })));
      expect([name, parsed.ok]).toEqual([name, true]);
      if (!parsed.ok) continue;
      expect([name, parsed.spec.drafted?.run]).toEqual([name, "r"]);
      expect({ [name]: shapeOf(buildGraph(parsed.spec)) }).toEqual({ [name]: shapeOf(g) });
    }
  });
});
