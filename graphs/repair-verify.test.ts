/**
 * HOW-84: no repair after publish goes out without running verify again. Before this,
 * fix_ci / resolve_conflicts / address_reviews went repair_check → review_repairs → publish with
 * no `verify:run` in between, and the repair reviewer read only the diff — a conflict resolution
 * that broke behaviour was pushed with auto-merge on and CI the only safety net.
 *
 * The property is structural, so it is checked on the graph itself: from every repair a probe
 * (or, stacked, a restack conflict) sends the run to, every path to `delivery.publish` passes
 * through a node that runs `verify:run`. The search walks the compiled `def.edges` — what the
 * engine routes on — and refuses to step onto a verify node, so "publish is unreachable" is
 * exactly "every path is verified". It is run against a copy with the old edge restored, to
 * prove it would have caught the defect.
 *
 * revise_repairs → publish is deliberately NOT counted (f8c8d96: a rejected repair is revised
 * once and published). revise_repairs is reached only from review_repairs, which every repair
 * reaches only through verify, so the repair it revises was verified; re-verifying the revision
 * itself is a follow-up. implement-slice already re-checks it against the map.
 */
import { describe, expect, test } from "bun:test";
import type { Graph } from "../core/graph";
import { buildGraph } from "../core/graph-spec";
import { VERIFY_BUILTIN } from "../core/verify";
import { GRAPHS } from "./index";
import { NO_CHANGE_REPAIRS, REPAIR_CHECK_NODE } from "./delivery";
import { spec as implementTicketSpec } from "./implement-ticket";

const PUBLISH = "delivery.publish";
const GUARDED = ["implement-ticket", "implement-stacked", "implement-slice", "improve-codebase"] as const;

const runsVerify = (g: Graph<any>, id: string): boolean => {
  const n = g.def.nodes[id];
  return n?.kind === "command" && n.run === VERIFY_BUILTIN;
};

/** The repairs whose work must be verified before publish: the probe-driven three, plus a stacked run's restack resolution. */
const repairsOf = (g: Graph<any>): string[] =>
  [...NO_CHANGE_REPAIRS, "delivery.resolve_restack"].filter((id) => g.def.nodes[id] !== undefined);

/** A path from `from` to `to` that never steps onto a verify:run node, or null. */
function unverifiedPath(g: Graph<any>, from: string, to: string): string[] | null {
  const prev = new Map<string, string | null>([[from, null]]);
  const queue = [from];
  while (queue.length > 0) {
    const at = queue.shift()!;
    if (at === to) {
      const path: string[] = [];
      for (let n: string | null | undefined = at; n != null; n = prev.get(n)) path.unshift(n);
      return path;
    }
    for (const e of g.def.edges) {
      if (e.from !== at || prev.has(e.to) || runsVerify(g, e.to)) continue;
      prev.set(e.to, at);
      queue.push(e.to);
    }
  }
  return null;
}

/** Any path from `from` to `to` (verify nodes allowed), or null. */
function anyPath(g: Graph<any>, from: string, to: string, via: string): boolean {
  const reach = (a: string, b: string): boolean => {
    const seen = new Set([a]);
    const queue = [a];
    while (queue.length > 0) {
      const at = queue.shift()!;
      if (at === b) return true;
      for (const e of g.def.edges) if (e.from === at && !seen.has(e.to)) (seen.add(e.to), queue.push(e.to));
    }
    return false;
  };
  return reach(from, via) && reach(via, to);
}

describe("every path from a repair to publish passes through verify:run (HOW-84)", () => {
  for (const name of GUARDED) {
    test(name, () => {
      const g = GRAPHS[name];
      expect(g).toBeDefined();
      if (!g) return;
      const repairs = repairsOf(g);
      expect(repairs.length).toBeGreaterThanOrEqual(NO_CHANGE_REPAIRS.length);
      for (const repair of repairs) {
        // the name travels in the value, so a failure says which repair leaks and by which path
        expect({ [repair]: unverifiedPath(g, repair, PUBLISH) }).toEqual({ [repair]: null });
        // and the repair does still reach publish — through delivery.verify
        expect({ [repair]: anyPath(g, repair, PUBLISH, "delivery.verify") }).toEqual({ [repair]: true });
      }
      expect(runsVerify(g, "delivery.verify")).toBe(true);
    });
  }

  test("an unchanged repair still waits for the PR, with no verify and no review (HOW-75 kept)", () => {
    for (const name of GUARDED) {
      const g = GRAPHS[name]!;
      const out = g.def.edges.filter((e) => e.from === REPAIR_CHECK_NODE);
      expect({ [name]: out.map((e) => `${e.to}${e.condition ? ` [${e.condition.label}]` : ""}`) }).toEqual({
        [name]: ["delivery.wait [repair.changed == false]", "delivery.verify"],
      });
    }
  });

  test("the repair reviewer reads the verify result in every guarded graph", () => {
    for (const name of GUARDED) {
      const n = GRAPHS[name]!.def.nodes["delivery.review_repairs"];
      expect({ [name]: n?.kind === "agent" && n.reads?.includes("verify.result") }).toEqual({ [name]: true });
    }
  });

  test("the search catches the pre-HOW-84 shape: repair_check straight to review_repairs", () => {
    const old = buildGraph({
      ...implementTicketSpec,
      edges: implementTicketSpec.edges.flatMap((e) =>
        e.from === "delivery.verify" ? [] : e.from === REPAIR_CHECK_NODE && e.to === "delivery.verify" ? [{ ...e, to: "delivery.review_repairs" }] : [e]),
    });
    expect(unverifiedPath(old, "delivery.fix_ci", PUBLISH)).toEqual(["delivery.fix_ci", REPAIR_CHECK_NODE, "delivery.review_repairs", PUBLISH]);
  });
});
