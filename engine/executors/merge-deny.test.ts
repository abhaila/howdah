/**
 * HOW-82 — no agent of any built-in graph can merge a pull request, and the harness enforces it.
 *
 * Every agent node of every built-in graph is resolved the way the engine resolves it
 * (resolveAgentConfig) and handed to `claudeToolFlags`, the exact function the claude executor
 * spawns with; the argv `claudeArgs` builds from it must deny every MERGE_DENY rule. Then the
 * spawn itself is checked through the fake claude binary, and a codex node is checked NOT to park
 * `tools-unsupported` — the default deny lives in the claude argv, never in the resolved config.
 */
import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { GRAPHS } from "../../graphs/index";
import { Engine, resolveAgentConfig, type AttemptResult } from "../run";
import { claudeArgs } from "../../adapter/claude";
import { claudeExecutor, claudeToolFlags } from "./claude";
import { MERGE_DENY, effectiveDeny, harnessSpec } from "../../core/harnesses";
import { defineGraph, type AgentConfig, type NodeDef } from "../../core/graph";

const FAKE = join(import.meta.dir, "fake-claude.ts");

/** the values after `flag`, up to the next flag */
const denied = (argv: string[]) => {
  const at = argv.indexOf("--disallowedTools");
  if (at < 0) return [];
  const end = argv.findIndex((a, i) => i > at && a.startsWith("--"));
  return argv.slice(at + 1, end < 0 ? undefined : end);
};

describe("every built-in agent node is denied `gh pr merge`", () => {
  const agentNodes = Object.entries(GRAPHS).flatMap(([graph, g]) =>
    Object.entries(g.def.nodes as Record<string, NodeDef<any>>)
      .filter((entry): entry is [string, Extract<NodeDef<any>, { kind: "agent" }>] => entry[1].kind === "agent")
      .map(([id, def]) => ({ graph, g, id, def })),
  );

  test("the walk is not vacuous", () => {
    expect(Object.keys(GRAPHS).length).toBeGreaterThanOrEqual(8);
    expect(agentNodes.length).toBeGreaterThan(30);
    // the nodes that publish and repair — the ones that ever had a reason to touch a merge
    for (const id of ["delivery.publish", "delivery.fix_ci", "delivery.address_reviews", "delivery.resolve_conflicts"])
      expect(agentNodes.some((n) => n.id === id)).toBe(true);
  });

  for (const harness of ["claude", "opencode"] as const) {
    test(`on ${harness}: --disallowedTools carries every merge rule, for every node, read-only included`, () => {
      const missing: string[] = [];
      for (const { graph, g, id, def } of agentNodes) {
        const config = resolveAgentConfig(g, def, id, { overrides: { harness } });
        const argv = claudeArgs({ sessionId: "s", permissionMode: config.permissionMode, ...claudeToolFlags(config) });
        const deny = denied(argv);
        for (const rule of MERGE_DENY) if (!deny.includes(rule)) missing.push(`${graph}:${id} lacks ${rule}`);
      }
      expect(missing).toEqual([]);
    });
  }

  test("a node's own deny list is kept beside the merge rules", () => {
    const flags = claudeToolFlags({ harness: "claude", tools: { deny: ["WebFetch", MERGE_DENY[0]!] } });
    expect(flags.disallowedTools).toEqual([...MERGE_DENY, "WebFetch"]); // de-duplicated
    expect(claudeToolFlags({ harness: "claude", tools: { allow: ["Read"] } })).toEqual({ allowedTools: ["Read"], disallowedTools: [...MERGE_DENY] });
  });

  test("the rules cover the forms the incidents and the ticket name", () => {
    expect(MERGE_DENY).toEqual([
      "Bash(gh pr merge:*)",
      "Bash(gh api *pulls/*/merge*)",
      "Bash(gh api graphql*mergePullRequest*)",
      "Bash(gh api graphql*enablePullRequestAutoMerge*)",
    ]);
    // only where a flag exists to carry them
    expect(effectiveDeny("codex")).toEqual([]);
    expect(effectiveDeny("cursor")).toEqual([]);
    expect(harnessSpec("codex").alwaysDeny).toBeUndefined();
  });
});

describe("the deny reaches the spawn, and never trips the tools gate", () => {
  interface Ctx { goal: string; summary: string }
  const graph = (node: AgentConfig & { readOnly?: true } = {}) => defineGraph<Ctx>({
    name: "merge-deny", entry: "work", inputs: ["goal"],
    nodes: {
      work: { kind: "agent", prompt: "t.work" as never, reads: ["goal"], writes: { summary: { scope: "sticky" } }, ...node },
      done: { kind: "terminal", outcome: "success" },
    },
    edges: [{ from: "work", to: "done" }],
  });
  const promptsDir = () => {
    const dir = mkdtempSync(join(tmpdir(), "howdah-md-p-"));
    writeFileSync(join(dir, "t.work.md"), "---\nid: t.work\nversion: 1\n---\nDo {{ context.goal }}.\n");
    return dir;
  };

  test("the fake claude binary is spawned with every merge rule, on a node with no tools setting", async () => {
    const dir = mkdtempSync(join(tmpdir(), "howdah-md-"));
    const argvFile = join(dir, "argv.jsonl");
    process.env.FAKE_CLAUDE_ARGV = argvFile;
    process.env.FAKE_CLAUDE_VERDICT = "pass";
    try {
      const engine = new Engine(graph({ readOnly: true }), {
        dir, promptsDir: promptsDir(),
        executors: { agent: claudeExecutor({ attentionDir: join(dir, "attn"), binary: FAKE, askPollMs: 30, notifiers: [] }) },
      });
      await engine.start({ goal: "g" });
      const spawns = readFileSync(argvFile, "utf8").trim().split("\n").map((l) => JSON.parse(l) as string[]);
      expect(spawns.length).toBeGreaterThan(0);
      for (const argv of spawns) for (const rule of MERGE_DENY) expect(denied(argv)).toContain(rule);
    } finally {
      delete process.env.FAKE_CLAUDE_ARGV;
      delete process.env.FAKE_CLAUDE_VERDICT;
    }
  });

  test("a codex node with no tools setting starts — the default deny is not a restriction it must honour", async () => {
    const dir = mkdtempSync(join(tmpdir(), "howdah-md-codex-"));
    let ran = false;
    const ok = async (): Promise<AttemptResult> => { ran = true; return { status: "succeeded", writes: { summary: "s" } }; };
    const engine = new Engine(graph({ harness: "codex" }), { dir, promptsDir: promptsDir(), executors: { agent: ok } });
    expect(await engine.start({ goal: "g" })).toEqual({ state: "finished", outcome: "success" });
    expect(ran).toBe(true);
  });
});
