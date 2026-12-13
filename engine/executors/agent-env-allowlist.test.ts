/**
 * HOW-80 — an agent gets an environment ALLOWLIST, never the runner's whole `process.env`, and
 * codex runs in `workspace-write` unless a workspace or node opts in to full access. Proven over
 * the real executors and the fake harness binaries: each fake writes the names it was given
 * (FAKE_ENV_CAPTURE), so "did not reach the agent" is observed in the spawned process itself.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Engine, type Executor } from "../run";
import { claudeExecutor } from "./claude";
import { codexExecutor, codexSandbox } from "./codex";
import { cursorExecutor } from "./cursor";
import { defineGraph } from "../../core/graph";
import { readLog } from "../../log/write";
import { AGENT_ENV_EXTRA_VAR, agentEnvironment, matchesEnvName } from "./agent-env";

const FAKE_CLAUDE = join(import.meta.dir, "fake-claude.ts");
const FAKE_CODEX = join(import.meta.dir, "fake-codex.ts");
const FAKE_CURSOR = join(import.meta.dir, "fake-cursor.ts");
const SECRET = "s3cret-how80-value";
const TOUCHED = ["HOW80_SECRET_TOKEN", "GH_TOKEN", "FAKE_ENV_CAPTURE", "FAKE_CODEX_CAPTURE"];

afterEach(() => {
  for (const k of TOUCHED) delete process.env[k];
});

interface Ctx {
  goal: string;
  doc_summary: string;
}

function promptDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "howdah-envp-"));
  writeFileSync(join(dir, "doc.draft.md"), `---\nid: doc.draft\nversion: 1\n---\nDraft toward {{ context.goal }}.\n`);
  return dir;
}

const oneNode = (opts: { harness?: "claude" | "codex" | "cursor"; permissionMode?: "bypassPermissions" } = {}) =>
  defineGraph<Ctx>({
    name: "env-one",
    entry: "draft",
    inputs: ["goal"],
    ...(opts.harness ? { defaults: { harness: opts.harness } } : {}),
    nodes: {
      draft: {
        kind: "agent", prompt: "doc.draft", reads: ["goal"], writes: { doc_summary: { scope: "sticky" } },
        ...(opts.permissionMode ? { permissionMode: opts.permissionMode } : {}),
      },
      done: { kind: "terminal", outcome: "success" },
    },
    edges: [{ from: "draft", to: "done" }],
  });

async function runOne(agent: Executor, graph = oneNode()) {
  const dir = mkdtempSync(join(tmpdir(), "howdah-env-"));
  const capture = join(dir, "env.json");
  process.env.FAKE_ENV_CAPTURE = capture;
  process.env.HOW80_SECRET_TOKEN = SECRET;
  process.env.GH_TOKEN = SECRET;
  // a workspace path, so a workspace lookup (agentEnvFor) has something to match
  const engine = new Engine(graph, { dir, cwd: dir, promptsDir: promptDir(), executors: { agent } });
  const result = await engine.start({ goal: "env" });
  const names = JSON.parse(readFileSync(capture, "utf8")) as string[];
  const log = readLog(join(dir, "run.jsonl"));
  const envEvent = log.find((e) => e.type === "agent-environment") as { env_names?: string[]; permission_mode?: string } | undefined;
  const raw = readFileSync(join(dir, "run.jsonl"), "utf8");
  return { result, names, envEvent, raw, dir };
}

function expectSealed(r: Awaited<ReturnType<typeof runOne>>) {
  expect(r.result).toEqual({ state: "finished", outcome: "success" });
  // the spawned process itself never saw them
  expect(r.names).not.toContain("HOW80_SECRET_TOKEN");
  expect(r.names).not.toContain("GH_TOKEN");
  expect(r.names).not.toContain("HOWDAH_HOME");
  expect(r.names).not.toContain(AGENT_ENV_EXTRA_VAR);
  expect(r.names).toContain("PATH");
  expect(r.names).toContain("HOME");
  expect(r.names).toContain("FAKE_ENV_CAPTURE"); // allowed for the suite by HOWDAH_AGENT_ENV_EXTRA
  // names recorded, values never
  expect(r.envEvent?.env_names).toContain("PATH");
  expect(r.envEvent?.env_names).not.toContain("HOW80_SECRET_TOKEN");
  expect(r.envEvent?.env_names).toEqual([...(r.envEvent?.env_names ?? [])].sort());
  expect(r.raw).not.toContain(SECRET);
}

describe("agentEnvironment", () => {
  const source = {
    PATH: "/bin", HOME: "/h", USER: "u", LOGNAME: "u", SHELL: "/bin/zsh", TMPDIR: "/t", TERM: "xterm", LANG: "en", LC_ALL: "C",
    GH_TOKEN: "x", GITHUB_TOKEN: "x", AWS_SECRET_ACCESS_KEY: "x", HOWDAH_HOME: "/hh", HOWDAH_STUB: "1",
    ANTHROPIC_API_KEY: "a", CLAUDE_CONFIG_DIR: "/c", CODEX_HOME: "/x", OPENAI_API_KEY: "o", CURSOR_API_KEY: "k",
    FOO: "f", FOOBAR: "fb", BAZ_ONE: "b",
  };

  test("passes the base names and drops tokens and inherited HOWDAH_*", () => {
    const { env, names } = agentEnvironment("claude", [], source);
    for (const k of ["PATH", "HOME", "USER", "LOGNAME", "SHELL", "TMPDIR", "TERM", "LANG", "LC_ALL"]) expect(env[k]).toBe(source[k as keyof typeof source]);
    for (const k of ["GH_TOKEN", "GITHUB_TOKEN", "AWS_SECRET_ACCESS_KEY", "HOWDAH_HOME", "HOWDAH_STUB", "FOO"]) expect(names).not.toContain(k);
    expect(names).toEqual([...names].sort());
    expect(names.every((n) => !Object.values(source).includes(n) || n in source)).toBe(true);
  });

  test("each harness gets its own auth/config names and no other harness's", () => {
    const claude = agentEnvironment("claude", [], source).names;
    expect(claude).toContain("ANTHROPIC_API_KEY");
    expect(claude).toContain("CLAUDE_CONFIG_DIR");
    expect(claude).not.toContain("OPENAI_API_KEY");
    const codex = agentEnvironment("codex", [], source).names;
    expect(codex).toContain("OPENAI_API_KEY");
    expect(codex).toContain("CODEX_HOME");
    expect(codex).not.toContain("ANTHROPIC_API_KEY");
    expect(agentEnvironment("cursor", [], source).names).toContain("CURSOR_API_KEY");
    expect(agentEnvironment("opencode", [], source).names).toContain("ANTHROPIC_API_KEY");
  });

  test("workspace extras are exact names or trailing-* prefixes", () => {
    const exact = agentEnvironment("claude", ["FOO"], source).names;
    expect(exact).toContain("FOO");
    expect(exact).not.toContain("FOOBAR");
    expect(agentEnvironment("claude", ["FOO*"], source).names).toEqual(expect.arrayContaining(["FOO", "FOOBAR"]));
    expect(agentEnvironment("claude", ["BAZ_*"], source).names).toContain("BAZ_ONE");
  });

  test("HOWDAH_AGENT_ENV_EXTRA adds names for a run and is not itself passed", () => {
    const { names } = agentEnvironment("claude", [], { ...source, [AGENT_ENV_EXTRA_VAR]: " FOO , BAZ_* " });
    expect(names).toEqual(expect.arrayContaining(["FOO", "BAZ_ONE"]));
    expect(names).not.toContain(AGENT_ENV_EXTRA_VAR);
  });

  test("HOW-81: no HOWDAH_* name can carry the viewer's write token or its path to an agent", () => {
    const token = "d".repeat(64);
    const leaky = { ...source, HOWDAH_API_TOKEN: token, HOWDAH_API_TOKEN_FILE: "/hh/api-token", HOWDAH_PORT: "4711" };
    for (const harness of ["claude", "codex", "cursor", "opencode"]) {
      const { env, names } = agentEnvironment(harness, [], leaky);
      expect(names.filter((n) => n.startsWith("HOWDAH_"))).toEqual([]);
      expect(Object.values(env)).not.toContain(token);
      expect(Object.values(env).some((v) => v.includes("api-token"))).toBe(false);
    }
  });

  test("matchesEnvName: a lone * matches nothing", () => {
    expect(matchesEnvName("ANY", "*")).toBe(false);
    expect(matchesEnvName("LC_ALL", "LC_*")).toBe(true);
    expect(matchesEnvName("LC", "LC_*")).toBe(false);
  });
});

describe("a variable outside the allowlist does not reach the spawned agent", () => {
  test("claude", async () => {
    const r = await runOne(claudeExecutor({ attentionDir: mkdtempSync(join(tmpdir(), "howdah-attn-")), binary: FAKE_CLAUDE, notifiers: [] }));
    expectSealed(r);
  }, 20000);

  test("claude: a workspace's agentEnv lets a named variable through", async () => {
    const r = await runOne(claudeExecutor({ attentionDir: mkdtempSync(join(tmpdir(), "howdah-attn-")), binary: FAKE_CLAUDE, notifiers: [], agentEnvFor: () => ["HOW80_SECRET_TOKEN"] }));
    expect(r.names).toContain("HOW80_SECRET_TOKEN");
    expect(r.names).not.toContain("GH_TOKEN");
    expect(r.envEvent?.env_names).toContain("HOW80_SECRET_TOKEN");
    expect(r.raw).not.toContain(SECRET); // still the name only
  }, 20000);

  test("codex", async () => {
    chmodSync(FAKE_CODEX, 0o755);
    const r = await runOne(codexExecutor({ attentionDir: mkdtempSync(join(tmpdir(), "howdah-attn-")), binary: FAKE_CODEX, notifiers: [] }), oneNode({ harness: "codex" }));
    expectSealed(r);
  }, 20000);

  test("codex: a workspace's agentEnv lets a named variable through", async () => {
    chmodSync(FAKE_CODEX, 0o755);
    const r = await runOne(codexExecutor({ attentionDir: mkdtempSync(join(tmpdir(), "howdah-attn-")), binary: FAKE_CODEX, notifiers: [], agentEnvFor: () => ["HOW80_*"] }), oneNode({ harness: "codex" }));
    expect(r.names).toContain("HOW80_SECRET_TOKEN");
    expect(r.names).not.toContain("GH_TOKEN");
  }, 20000);

  test("cursor", async () => {
    chmodSync(FAKE_CURSOR, 0o755);
    const r = await runOne(cursorExecutor({ binary: FAKE_CURSOR }), oneNode({ harness: "cursor" }));
    expectSealed(r);
  }, 20000);
});

describe("codex runs in workspace-write unless full access is opted into", () => {
  test("codexSandbox: plan beats everything, bypassPermissions opts in, default workspace-write", () => {
    expect(codexSandbox(undefined)).toBe("workspace-write");
    expect(codexSandbox("auto")).toBe("workspace-write");
    expect(codexSandbox(undefined, "danger-full-access")).toBe("danger-full-access");
    expect(codexSandbox("bypassPermissions")).toBe("danger-full-access");
    expect(codexSandbox("plan", "danger-full-access")).toBe("read-only");
  });

  async function threadStart(opts: { sandboxFor?: () => string | undefined; permissionMode?: "bypassPermissions" }) {
    chmodSync(FAKE_CODEX, 0o755);
    const dir = mkdtempSync(join(tmpdir(), "howdah-codex-sb-"));
    const capture = join(dir, "thread-start.json");
    process.env.FAKE_CODEX_CAPTURE = capture;
    process.env.FAKE_ENV_CAPTURE = join(dir, "env.json");
    const engine = new Engine(oneNode({ harness: "codex", permissionMode: opts.permissionMode }), {
      dir,
      cwd: dir,
      promptsDir: promptDir(),
      executors: { agent: codexExecutor({ attentionDir: join(dir, "attn"), binary: FAKE_CODEX, notifiers: [], sandboxFor: opts.sandboxFor }) },
    });
    expect(await engine.start({ goal: "sandbox" })).toEqual({ state: "finished", outcome: "success" });
    const env = readLog(join(dir, "run.jsonl")).find((e) => e.type === "agent-environment") as { permission_mode?: string };
    return { sandbox: JSON.parse(readFileSync(capture, "utf8")).sandbox as string, recorded: env.permission_mode };
  }

  test("default thread opens workspace-write, and the log says so", async () => {
    expect(await threadStart({})).toEqual({ sandbox: "workspace-write", recorded: "workspace-write" });
  }, 20000);

  test("a workspace opted in to danger-full-access gets it", async () => {
    expect((await threadStart({ sandboxFor: () => "danger-full-access" })).sandbox).toBe("danger-full-access");
  }, 20000);

  test("a node with permissionMode bypassPermissions gets it", async () => {
    expect((await threadStart({ permissionMode: "bypassPermissions" })).sandbox).toBe("danger-full-access");
  }, 20000);
});
