import { describe, expect, test } from "bun:test";
import type { RunEvent } from "./events";
import { interventionClean, runInterventions } from "./intervention";
import { outcomesByHash } from "./coalesce";

const raise = (node: string, visit: number, code?: string): RunEvent => ({ type: "attention-raised", node, visit, reason: "r", ...(code ? { code: code as any } : {}) });
const resolve = (node: string, visit: number, source: "operator" | "resume"): RunEvent => ({ type: "attention-resolved", node, visit, reply: source === "resume" ? "resume" : "go", source });

describe("HOW-100 runInterventions", () => {
  test("a run with nothing human in it is clean", () => {
    expect(runInterventions([{ type: "node-started", node: "a", visit: 1 } as RunEvent])).toEqual([]);
  });

  test("each kind is read from its own event, reported in a fixed order", () => {
    const events: RunEvent[] = [
      { type: "acceptance-waived", criterion: "c", reason: "r" } as any,
      { type: "operator-jump", to: "a" },
      { type: "soft-stop-requested", node: "a", visit: 1, by: "operator" },
      { type: "runner-crashed", error: "x" } as any,
      raise("a", 2, "attempt-failed"),
      resolve("a", 2, "operator"),
    ];
    expect(runInterventions(events)).toEqual(["steered", "jumped", "replied", "waived", "infrastructure"]);
  });

  test("gates are the graph working as designed, not rescues", () => {
    expect(runInterventions([raise("approve", 1, "awaiting-approval"), resolve("approve", 1, "operator")])).toEqual([]);
    expect(runInterventions([raise("ask", 1, "awaiting-answer"), resolve("ask", 1, "operator")])).toEqual([]);
    expect(runInterventions([raise("approve", 1, "awaiting-approval"), resolve("approve", 1, "resume")])).toEqual([]);
  });

  test("a permission allow is a reply (strict); a resume retrying a failed step is a rescue too", () => {
    expect(runInterventions([raise("impl", 1), resolve("impl", 1, "operator")])).toEqual(["replied"]);
    expect(runInterventions([raise("impl", 1, "attempt-failed"), resolve("impl", 1, "resume")])).toEqual(["replied"]);
  });

  test("an infrastructure park is infrastructure, however it was answered", () => {
    expect(runInterventions([raise("impl", 1, "harness-unauthenticated"), resolve("impl", 1, "operator")])).toEqual(["infrastructure"]);
    expect(runInterventions([{ type: "side-effect-resolved" } as any])).toEqual(["infrastructure"]);
  });

  test("absent is unknown, never clean", () => {
    expect(interventionClean(undefined)).toBeNull();
    expect(interventionClean([])).toBe(true);
    expect(interventionClean(["jumped"])).toBe(false);
  });

  test("outcomesByHash carries the flag, and an old outcome has none", () => {
    const m = outcomesByHash([
      { seq: 1, ts: "", type: "prompt-outcome", rendered_hash: "h1", node: "a", visit: 1, terminal_outcome: "success", interventions: ["steered"] },
      { seq: 2, ts: "", type: "prompt-outcome", rendered_hash: "h2", node: "b", visit: 1, terminal_outcome: "success" },
    ] as any);
    expect(m.get("h1")!.interventions).toEqual(["steered"]);
    expect(m.get("h2")!.interventions).toBeUndefined();
  });
});
