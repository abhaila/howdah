/**
 * HOW-77: the resolution order the Settings screen renders (core/harnesses.ts
 * HARNESS_RESOLUTION) is the order resolveAgentConfig runs. Each layer is shown to be consulted
 * on its own, and each adjacent pair to resolve to the EARLIER one — so reordering either the
 * list or the resolver fails here, and the page cannot explain an order the code does not run.
 */
import { describe, expect, test } from "bun:test";
import { defineGraph, type AgentConfig } from "../core/graph";
import { HARNESS_RESOLUTION, defaultHarness, type HarnessName, type ResolutionLayer } from "../core/harnesses";
import { resolveAgentConfig } from "./run";

type Id = ResolutionLayer["id"];

function resolveWith(set: Partial<Record<Id, HarnessName>>): string | undefined {
  const step: AgentConfig = set["step-graph"] ? { harness: set["step-graph"] } : {};
  const g = defineGraph<{ goal: string; a: string }>({
    name: "res",
    ...(set["graph-default"] ? { defaults: { harness: set["graph-default"] } } : {}),
    entry: "one",
    inputs: ["goal"],
    nodes: {
      one: { kind: "agent", prompt: "doc.draft", reads: ["goal"], writes: { a: { scope: "sticky" } }, ...step },
      done: { kind: "terminal", outcome: "success" },
    },
    edges: [{ from: "one", to: "done" }],
  });
  const def = g.def.nodes.one;
  if (def?.kind !== "agent") throw new Error("fixture");
  return resolveAgentConfig(g, def, "one", {
    ...(set.fallback ? { fallbackHarness: set.fallback } : {}),
    ...(set["run-override"] ? { overrides: { harness: set["run-override"] } } : {}),
    tuning: {
      ...(set["graph-tuning"] ? { defaults: { harness: set["graph-tuning"] } } : {}),
      ...(set["step-tuning"] ? { nodes: { one: { harness: set["step-tuning"] } } } : {}),
    },
    ...(set["default-harness"] ? { defaultHarness: set["default-harness"] } : {}),
  }).harness;
}

describe("HARNESS_RESOLUTION is resolveAgentConfig's order (HOW-77)", () => {
  const ids = HARNESS_RESOLUTION.map((l) => l.id);

  test("every layer is listed exactly once", () => {
    expect(new Set(ids).size).toBe(7);
  });

  test("each layer, alone, decides the harness", () => {
    for (const id of ids) expect(resolveWith({ [id]: "codex" })).toBe("codex");
  });

  test("each layer beats the one listed after it", () => {
    for (let i = 0; i + 1 < ids.length; i++) {
      const earlier = ids[i]!;
      const later = ids[i + 1]!;
      expect({ pair: `${earlier} over ${later}`, got: resolveWith({ [earlier]: "codex", [later]: "cursor" }) }).toEqual({
        pair: `${earlier} over ${later}`,
        got: "codex",
      });
    }
  });

  test("the last row: HOWDAH_HARNESS beats defaultHarness, which beats the built-in claude", () => {
    expect(defaultHarness("codex", "cursor")).toBe("cursor");
    expect(defaultHarness("codex", undefined)).toBe("codex");
    expect(defaultHarness(undefined, undefined)).toBe("claude");
  });
});
