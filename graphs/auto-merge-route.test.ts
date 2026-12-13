/**
 * HOW-82 — where auto-merge happens now: every publish in the four delivering graphs goes
 * through `delivery.auto_merge` (pr:auto-merge) before anything probes the PR, and the publish
 * prompt no longer asks an agent to do it.
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { GRAPHS } from "./index";
import { REWIRED_EDGES } from "./implement-stacked";
import { splitFrontMatter } from "../core/template";

const out = (name: string, from: string) => GRAPHS[name]!.def.edges.filter((e) => e.from === from).map((e) => ({ to: e.to, conditional: !!e.condition }));

describe("publish → auto_merge → probe", () => {
  for (const [name, next] of [["implement-ticket", "delivery.probe_pr"], ["implement-slice", "delivery.probe_pr"], ["implement-stacked", "deps.probe"], ["improve-codebase", "delivery.probe_pr"]] as const) {
    test(`${name}: publish goes only to auto_merge, which goes only to ${next}`, () => {
      const g = GRAPHS[name]!;
      expect(g.def.nodes["delivery.auto_merge"]).toMatchObject({ kind: "command", run: "pr:auto-merge" });
      expect(out(name, "delivery.publish")).toEqual([{ to: "delivery.auto_merge", conditional: false }]);
      expect(out(name, "delivery.auto_merge")).toEqual([{ to: next, conditional: false }]);
      expect(() => g.validate()).not.toThrow();
    });
  }

  test("every built-in graph with a publish step routes it through pr:auto-merge (catches the next graph that forgets)", () => {
    const publishing: string[] = [];
    for (const [name, g] of Object.entries(GRAPHS)) {
      for (const [id, node] of Object.entries(g.def.nodes)) {
        const n = node as { kind: string; prompt?: string };
        // HOW-117: the QA copies (`delivery.publish_qa`, `stacked.publish_qa`) are publish steps too
        if (n.kind !== "agent" || !/^(delivery|stacked)\.publish(_qa)?$/.test(n.prompt ?? "")) continue;
        publishing.push(`${name}:${id}`);
        const successors = g.def.edges.filter((e) => e.from === id).map((e) => g.def.nodes[e.to] as { kind: string; run?: string } | undefined);
        expect({ graph: name, publish: id, toAutoMerge: successors.length > 0 && successors.every((s) => s?.kind === "command" && s.run === "pr:auto-merge") })
          .toEqual({ graph: name, publish: id, toAutoMerge: true });
      }
    }
    // not vacuous: the four delivering graphs are all in the walk
    for (const name of ["implement-ticket", "implement-slice", "implement-stacked", "improve-codebase"])
      expect(publishing.some((p) => p.startsWith(`${name}:`))).toBe(true);
  });

  test("implement-stacked's auto_merge reads deps.prs, so a dependency's PR is never touched", () => {
    expect((GRAPHS["implement-stacked"]!.def.nodes["delivery.auto_merge"] as { reads: string[] }).reads).toEqual(["publication_summary", "deps.prs"]);
    expect(REWIRED_EDGES).toContainEqual({ from: "delivery.auto_merge", to: "delivery.probe_pr" });
  });
});

describe("delivery.publish no longer enables auto-merge", () => {
  const body = splitFrontMatter(readFileSync(join(import.meta.dir, "..", "prompts", "delivery.publish.md"), "utf8")).body;

  test("no instruction to enable it, and still never merge", () => {
    expect(body).not.toMatch(/\benable auto-merge (only|on|if)\b/i);
    expect(body).not.toMatch(/gh pr merge/);
    expect(body).not.toMatch(/merge-request status|owns publication and the merge request/i);
    expect(body).toMatch(/Never merge a PR yourself, in any form, and do not enable auto-merge/);
  });
});
