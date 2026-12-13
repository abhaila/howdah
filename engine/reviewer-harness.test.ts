/**
 * HOW-86 — a reviewer does not share the author's blind spots: by default a reviewer step
 * (read-only, writes `review_verdict`) resolves to a harness from ANOTHER family than the
 * author's, the first set-up one in fallback-chain order. One harness set up keeps today's
 * behaviour, and nothing ever lands on a harness that is not set up.
 */
import { describe, expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { defineGraph, independentHarness, isReviewerNode } from "../core/graph";
import { GRAPHS } from "../graphs/index";
import { Engine, resolveAgentConfig, type ReviewerIndependence } from "./run";
import type { HarnessName } from "../core/harnesses";
import { readyHarnesses } from "./executors/harness-failure";

const on = (ready: HarnessName[], more: Partial<ReviewerIndependence> = {}): ReviewerIndependence => ({ enabled: true, ready: () => ready, ...more });
const it = GRAPHS["implement-ticket"]!;
const agent = (id: string) => {
  const def = it.def.nodes[id];
  if (def?.kind !== "agent") throw new Error(`${id} is not an agent step`);
  return def;
};
const resolve = (id: string, layers: Parameters<typeof resolveAgentConfig>[3] = {}) => resolveAgentConfig(it, agent(id), id, layers);

describe("resolveAgentConfig with reviewer independence", () => {
  test("a reviewer resolves to codex when claude and codex are both set up — with no claude model, and still read-only", () => {
    for (const id of ["implementation.local_review", "delivery.review_repairs"]) {
      const cfg = resolve(id, { reviewers: on(["claude", "codex"]) });
      expect(cfg.harness).toBe("codex");
      expect(cfg.model ?? "").not.toMatch(/claude|opus|sonnet|haiku/);
      expect(cfg.permissionMode).toBe("plan");
    }
  });
  test("the author's steps stay on the author's harness", () => {
    for (const id of ["implementation.implement", "implementation.criteria", "implementation.plan"])
      expect(resolve(id, { reviewers: on(["claude", "codex"]) }).harness).toBe("claude");
  });
  test("one harness set up, or the setting off: today's behaviour", () => {
    expect(resolve("implementation.local_review", { reviewers: on(["claude"]) }).harness).toBe("claude");
    expect(resolve("implementation.local_review", { reviewers: on([]) }).harness).toBe("claude");
    expect(resolve("implementation.local_review", { reviewers: { enabled: false, ready: () => ["claude", "codex"] } }).harness).toBe("claude");
    expect(resolve("implementation.local_review").harness).toBe("claude");
  });
  test("a run override is the AUTHOR's harness, so the reviewer moves off it either way", () => {
    expect(resolve("implementation.local_review", { overrides: { harness: "claude" }, reviewers: on(["claude", "codex"]) }).harness).toBe("codex");
    expect(resolve("implementation.local_review", { overrides: { harness: "codex", model: "gpt-5.3-codex" }, reviewers: on(["claude", "codex"]) })).toMatchObject({ harness: "claude", permissionMode: "plan" });
  });
  test("a harness the STEP chose (node tuning) wins", () => {
    const tuning = { nodes: { "implementation.local_review": { harness: "claude" as const } } };
    expect(resolve("implementation.local_review", { tuning, reviewers: on(["claude", "codex"]) }).harness).toBe("claude");
  });
  test("a harness this run has spent is not an alternative", () => {
    expect(resolve("implementation.local_review", { reviewers: on(["claude", "codex"], { spent: new Set(["codex"]) }) }).harness).toBe("claude");
    // claude spent: everything is forced onto codex; claude is no alternative, so the reviewer stays
    expect(resolve("implementation.local_review", { fallbackHarness: "codex", reviewers: on(["claude", "codex"], { spent: new Set(["claude"]) }) }).harness).toBe("codex");
    // …unless a third harness is set up
    expect(resolve("implementation.local_review", { fallbackHarness: "codex", reviewers: on(["claude", "codex", "cursor"], { spent: new Set(["claude"]) }) }).harness).toBe("cursor");
  });
  test("the fallback-chain order picks which other harness", () => {
    expect(resolve("implementation.local_review", { reviewers: on(["claude", "codex", "cursor"], { chain: ["cursor", "codex", "claude"] }) }).harness).toBe("cursor");
  });
});

describe("the helpers", () => {
  test("isReviewerNode: read-only agent steps that write review_verdict", () => {
    expect(isReviewerNode(agent("implementation.local_review"))).toBe(true);
    expect(isReviewerNode(agent("delivery.review_repairs"))).toBe(true);
    expect(isReviewerNode(agent("implementation.criteria"))).toBe(false);
    expect(isReviewerNode(agent("implementation.implement"))).toBe(false);
    const teammate = GRAPHS["review-teammate-pr"]!;
    for (const [, def] of Object.entries(teammate.def.nodes)) expect(isReviewerNode(def)).toBe(false);
  });
  test("independentHarness never offers the author, an internal harness, or one not set up", () => {
    expect(independentHarness("claude", { ready: ["claude", "opencode"] })).toBeUndefined();
    expect(independentHarness("claude", { ready: ["claude", "codex"] })).toBe("codex");
    expect(independentHarness("codex", { ready: ["claude", "codex"] })).toBe("claude");
    expect(independentHarness("claude", { ready: ["codex"], spent: new Set(["codex"]) })).toBeUndefined();
  });
});

describe("readyHarnesses: which harnesses are set up", () => {
  test("logged in by its own probe, never internal, never unknown", () => {
    const probe = (h: string) => (h === "claude" || h === "opencode" ? "in" : h === "codex" ? "in" : "unknown") as "in" | "unknown";
    expect(readyHarnesses(probe, {})).toEqual(["claude", "codex"]);
    expect(readyHarnesses(() => "out", {})).toEqual([]);
  });
  test("HOWDAH_READY_HARNESSES declares the answer instead of probing", () => {
    const never = () => { throw new Error("probed"); };
    expect(readyHarnesses(never, { HOWDAH_READY_HARNESSES: "" })).toEqual([]);
    expect(readyHarnesses(never, { HOWDAH_READY_HARNESSES: "claude, codex,nope,opencode" })).toEqual(["claude", "codex"]);
  });
});

describe("in a run", () => {
  type C = { goal: string; work: string; review_verdict: string };
  const graph = () =>
    defineGraph<C>({
      name: "rev", entry: "author", inputs: ["goal"],
      nodes: {
        author: { kind: "agent", prompt: "doc.draft", reads: ["goal"], writes: { work: { scope: "sticky" } } },
        review: { kind: "agent", prompt: "doc.draft", reads: ["goal", "work"], writes: { review_verdict: { scope: "per-visit" } }, readOnly: true },
        done: { kind: "terminal", outcome: "success" },
      },
      edges: [{ from: "author", to: "review" }, { from: "review", to: "done" }],
    });
  const prompts = () => {
    const dir = mkdtempSync(join(tmpdir(), "howdah-rev-p-"));
    writeFileSync(join(dir, "doc.draft.md"), `---\nid: doc.draft\nversion: 1\n---\nGo {{ context.goal }}.\n`);
    return dir;
  };

  test("the reviewer's prompt-rendered names codex; the author's names claude; ready is asked once", async () => {
    let asked = 0;
    const seen: Record<string, string | undefined> = {};
    const engine = new Engine(graph(), {
      dir: mkdtempSync(join(tmpdir(), "howdah-rev-")),
      promptsDir: prompts(),
      harnesses: { ready: () => (asked++, ["claude", "codex"]) },
      executors: {
        agent: async ({ nodeId, agentConfig }) => {
          seen[nodeId] = agentConfig?.harness;
          return { status: "succeeded", writes: nodeId === "author" ? { work: "w" } : { review_verdict: "PASS" } };
        },
      },
    });
    expect(await engine.start({ goal: "g" })).toEqual({ state: "finished", outcome: "success" });
    expect(seen).toEqual({ author: "claude", review: "codex" });
    const rendered = engine.log.read().filter((e) => e.type === "prompt-rendered") as Array<{ node: string; harness?: string }>;
    expect(rendered.map((e) => [e.node, e.harness])).toEqual([["author", "claude"], ["review", "codex"]]);
    expect(asked).toBe(1);
  });

  test("independentReviewers: false keeps the reviewer on the author's harness", async () => {
    const seen: Record<string, string | undefined> = {};
    const engine = new Engine(graph(), {
      dir: mkdtempSync(join(tmpdir(), "howdah-rev-off-")),
      promptsDir: prompts(),
      harnesses: { independentReviewers: false, ready: () => ["claude", "codex"] },
      executors: {
        agent: async ({ nodeId, agentConfig }) => {
          seen[nodeId] = agentConfig?.harness;
          return { status: "succeeded", writes: nodeId === "author" ? { work: "w" } : { review_verdict: "PASS" } };
        },
      },
    });
    await engine.start({ goal: "g" });
    expect(seen.review).toBe("claude");
  });

  test("a reviewer whose codex allowance runs out hops back to claude", async () => {
    const seen: Array<[string, number, string | undefined]> = [];
    const engine = new Engine(graph(), {
      dir: mkdtempSync(join(tmpdir(), "howdah-rev-hop-")),
      promptsDir: prompts(),
      harnesses: { ready: () => ["claude", "codex"] },
      executors: {
        agent: async ({ nodeId, visit, agentConfig, log }) => {
          seen.push([nodeId, visit, agentConfig?.harness]);
          if (nodeId === "review" && agentConfig?.harness === "codex") {
            log.append({ type: "allowance", harness: "codex", state: "exhausted" });
            return { status: "failed", writes: {} };
          }
          return { status: "succeeded", writes: nodeId === "author" ? { work: "w" } : { review_verdict: "PASS" } };
        },
      },
    });
    expect(await engine.start({ goal: "g" })).toEqual({ state: "finished", outcome: "success" });
    expect(seen).toEqual([["author", 1, "claude"], ["review", 1, "codex"], ["review", 2, "claude"]]);
  });
});
