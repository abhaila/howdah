/**
 * HOW-143, the render half of the proof: "A workspace set to `linear` must render each prompt
 * byte-identically to today … No rendered hash may move for existing setups."
 *
 * `fixtures/pre-tracker-renders.json` was captured by `capture-tracker-renders.ts` in its own
 * commit, BEFORE any prompt or graph learned about a tracker: every agent prompt of the five
 * graphs the setting reaches, over three cases, with every context key filled and with every key
 * empty. Here the same renders are made on the current tree with the tracker keys supplied the
 * way create_worktree publishes them (core/tracker.ts `trackerFacts`).
 *
 *   LINEAR  every hash equals the fixture, and the key sets are equal. The comparison is total:
 *           no step is excused.
 *   GITHUB  exactly the steps declared in graphs/tracker-additions.ts move, and each of them now
 *           sends the agent to `gh issue`.
 *   NONE    exactly those steps move, none of them (and no other prompt of implement-ticket or
 *           plan-feature — graphs/tracker-none.test.ts) names Linear, and the ticket step is told
 *           to file nothing.
 *
 * The shape half is graphs/spec-equivalence.test.ts.
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { Graph } from "../core/graph";
import { inputDefaults } from "../core/graph";
import { trackerFacts, type Tracker } from "../core/tracker";
import { RENDER_CASES, renderContext, renderHashes, renderNode, type RenderHashes } from "./feature-renders";
import { TRACKER_ADDITIONS, TRACKER_GRAPHS, type TrackerGraph } from "./tracker-additions";
import { implementTicket } from "./implement-ticket";
import { implementStacked } from "./implement-stacked";
import { improveCodebase } from "./improve-codebase";
import { implementSlice } from "./implement-slice";
import { planFeature } from "./plan-feature";

const GRAPHS: Record<TrackerGraph, Graph<any>> = {
  "implement-ticket": implementTicket,
  "implement-stacked": implementStacked,
  "improve-codebase": improveCodebase,
  "implement-slice": implementSlice,
  "plan-feature": planFeature,
};
const BEFORE = JSON.parse(readFileSync(join(import.meta.dir, "fixtures", "pre-tracker-renders.json"), "utf8")) as RenderHashes;

const flat = (h: RenderHashes): Record<string, string> =>
  Object.fromEntries(Object.entries(h).flatMap(([g, nodes]) => Object.entries(nodes).flatMap(([n, row]) => Object.entries(row).map(([k, v]) => [`${g}/${n}/${k}`, v]))));

/** every render hash of the five graphs in a workspace whose tracker is `t` */
const hashesWith = (t: Tracker) => flat(renderHashes(Object.values(GRAPHS), (g) => ({ ...inputDefaults(g.def), ...trackerFacts(t) })));

/** the agent steps whose prompt speaks about a tracker, per graph — from the declared reads */
const declared = (k: string) =>
  TRACKER_GRAPHS.some((g) => Object.keys(TRACKER_ADDITIONS[g].reads).some((n) => GRAPHS[g].def.nodes[n]?.kind === "agent" && k.startsWith(`${g}/${n}/`)));

/** one agent step's first turn, every other key filled, in a workspace whose tracker is `t` */
function rendered(g: Graph<any>, nodeId: string, t: Tracker): string {
  const facts = trackerFacts(t);
  const values = renderContext(g, nodeId, RENDER_CASES[0], "filled", new Set(Object.keys(facts)));
  return renderNode(g, nodeId, values, { ...inputDefaults(g.def), ...facts });
}

describe("HOW-143: a linear workspace renders every prompt byte-identically", () => {
  test("every render hash of the five graphs equals the one captured before the change", () => {
    const before = flat(BEFORE);
    const now = hashesWith("linear");
    expect(Object.keys(now).sort()).toEqual(Object.keys(before).sort());
    expect(Object.keys(before).length).toBeGreaterThan(300);
    expect(Object.keys(before).filter((k) => now[k] !== before[k])).toEqual([]);
  });

  test("the fixture covers every agent step of every graph the tracker reaches", () => {
    expect(Object.keys(BEFORE).sort()).toEqual([...TRACKER_GRAPHS].sort());
    for (const name of TRACKER_GRAPHS) {
      const agents = Object.entries(GRAPHS[name].def.nodes).filter(([, n]) => n.kind === "agent").map(([id]) => id);
      expect({ [name]: Object.keys(BEFORE[name]!).sort() }).toEqual({ [name]: agents.sort() });
    }
  });
});

describe("HOW-143: github and none move exactly the declared steps", () => {
  for (const t of ["github", "none"] as const) {
    test(`${t}: every render of a declared step moves, and nothing else does`, () => {
      const before = flat(BEFORE);
      const now = hashesWith(t);
      const moved = Object.keys(before).filter((k) => now[k] !== before[k]);
      expect(moved.filter((k) => !declared(k))).toEqual([]);
      // the comparison can fail: each declared step really renders differently, filled and blank
      expect(Object.keys(before).filter((k) => declared(k) && now[k] === before[k])).toEqual([]);
      expect(moved.length).toBeGreaterThan(0);
    });
  }

  test("github: each declared step sends the agent to `gh issue`, and names no Linear", () => {
    for (const name of TRACKER_GRAPHS)
      for (const id of Object.keys(TRACKER_ADDITIONS[name].reads)) {
        if (GRAPHS[name].def.nodes[id]?.kind !== "agent") continue;
        const text = rendered(GRAPHS[name], id, "github");
        expect([name, id, text.includes("gh issue")]).toEqual([name, id, true]);
        expect([name, id, /linear/i.test(text)]).toEqual([name, id, false]);
      }
    expect(rendered(implementTicket, "implementation.plan", "github")).toContain("`gh issue view <number> --comments`");
    expect(rendered(implementTicket, "delivery.publish", "github")).toContain("Reading the GitHub issue with `gh issue view` for context is permitted");
    expect(rendered(implementTicket, "complete_ticket", "github")).toContain("`gh issue close <number> --comment`");
    const tickets = rendered(planFeature, "tickets.create", "github");
    expect(tickets).toContain("gh issue list --search");
    expect(tickets).toContain("gh issue create --title");
  });

  test("none: no declared step names Linear or `gh issue`, and the ticket step files nothing", () => {
    for (const name of TRACKER_GRAPHS)
      for (const id of Object.keys(TRACKER_ADDITIONS[name].reads)) {
        if (GRAPHS[name].def.nodes[id]?.kind !== "agent") continue;
        const text = rendered(GRAPHS[name], id, "none");
        expect([name, id, /linear/i.test(text), text.includes("gh issue")]).toEqual([name, id, false, false]);
      }
    const tickets = rendered(planFeature, "tickets.create", "none");
    expect(tickets).toContain("## This workspace has no issue tracker");
    expect(tickets).toContain("File NOTHING.");
    expect(tickets).toContain('`url` is the empty string `""`');
    expect(rendered(implementTicket, "implementation.plan", "none")).toContain("the goal and work scope above are the whole ticket");
    // the publish sentence still reads as one sentence
    expect(rendered(implementTicket, "delivery.publish", "none")).toContain("why it matters now. Derive it from the user supplied goal and work scope.");
    expect(rendered(implementTicket, "delivery.publish", "github")).toContain("draw the context from there. Otherwise derive it from the user supplied goal and work scope.");
  });

  test("linear: the Linear sentences are still there — the blocks did not swallow them", () => {
    const publish = rendered(implementTicket, "delivery.publish", "linear");
    expect(publish).toContain("When the work scope identifies an existing Linear ticket, read that ticket");
    expect(publish).toContain("Reading the Linear ticket or project for context is permitted; do not modify tracker records.");
    expect(publish).not.toContain("gh issue");
    expect(rendered(planFeature, "tickets.create", "linear")).not.toContain("File NOTHING.");
  });
});
