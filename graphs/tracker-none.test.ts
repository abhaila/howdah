/**
 * HOW-143 — the reproduction. A workspace with no issue tracker (`tracker: "none"`) must get
 * agents that are never sent to Linear: "A run with tracker `none` completes implement-ticket
 * and plan-feature without mentioning Linear."
 *
 * Every agent prompt of the two graphs is rendered the way a run sends its first turn
 * (`renderNode`: includes expanded, render v2, the outputs contract assembled on), over a
 * context in which the workspace's tracker is `none`: every `tracker.*` key a step reads is
 * the empty string except `tracker.none`, and every other key is filled, so each remaining
 * `{{#if}}` block renders. No rendered prompt may then name Linear.
 *
 * Before HOW-143 the publish prompt names Linear unconditionally ("When the work scope
 * identifies an existing Linear ticket, read that ticket…"), whatever the workspace has.
 */
import { describe, expect, test } from "bun:test";
import type { Graph } from "../core/graph";
import { inputDefaults } from "../core/graph";
import { RENDER_CASES, renderContext, renderNode } from "./feature-renders";
import { implementTicket } from "./implement-ticket";
import { planFeature } from "./plan-feature";

const CASE = RENDER_CASES[0];

/** the render context of one step in a workspace whose tracker is `none` */
function noneContext(g: Graph<any>, nodeId: string): Record<string, unknown> {
  const values = renderContext(g, nodeId, CASE, "filled");
  for (const k of Object.keys(values)) if (k.startsWith("tracker.")) values[k] = k === "tracker.none" ? "none" : "";
  return values;
}

describe("HOW-143: a workspace with no issue tracker", () => {
  test("no agent prompt of implement-ticket or plan-feature mentions Linear when the tracker is none", () => {
    const naming: string[] = [];
    for (const g of [implementTicket, planFeature] as Array<Graph<any>>) {
      for (const [id, n] of Object.entries(g.def.nodes)) {
        if (n.kind !== "agent") continue;
        const text = renderNode(g, id, noneContext(g, id), inputDefaults(g.def));
        for (const line of text.split("\n")) if (/linear/i.test(line)) naming.push(`${g.def.name}/${id}: ${line.trim().slice(0, 160)}`);
      }
    }
    expect(naming).toEqual([]);
  });
});
