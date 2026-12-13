#!/usr/bin/env bun
/**
 * HOW-111 spike S2, R1: run ONE plain-English QA case (case.md) end to end through each browser
 * tool, N times, and record reliability and cost.
 *
 *   bun tools/qa-spike/run.ts --tool cdp|devtools-mcp|both [--runs 5] [--harness claude|codex] [--model sonnet]
 *
 * Each run is one QA visit (visit.ts): the workspace QA lock, ONE preview of Howdah's own viewer
 * (`bun run web`, temp HOWDAH_HOME seeded with one finished run), a `claude -p` QA agent whose ONLY
 * tools are the one MCP server under test (`--tools ""` removes every built-in, `--strict-mcp-config`
 * every other server), screenshots into `<run dir>/qa/qa.run@1/`, and the preview killed in the
 * visit's `finally` with the port checked afterwards. Both tools get the same headless shell
 * (findHeadlessBrowser), model, prompt and case — only the tool differs.
 *
 * A run PASSES when the agent's per-step verdicts match the truth — [pass, pass, fail]: step 3
 * asserts a status the run does not have, so a QA agent that passes everything is caught — and at
 * least three screenshots landed in the run dir. Results go to tools/qa-spike/results/<tool>.json.
 *
 * Chrome DevTools MCP is NOT a dependency of this repo: it is installed at an exact pin into a
 * temp dir ($QA_SPIKE_CDMCP, default /tmp/qa-spike-cdmcp) with `bun add chrome-devtools-mcp@1.16.0
 * --exact`, and launched with its telemetry, update check, CrUX lookups and config discovery OFF.
 */
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { findHeadlessBrowser } from "../../engine/executors/cdp";
import { REPO, openRunLog, qaVisit, type VisitRecord } from "./visit";

type Tool = "cdp" | "devtools-mcp";
const CDMCP_VERSION = "1.16.0";
const CDMCP_DIR = process.env.QA_SPIKE_CDMCP ?? "/tmp/qa-spike-cdmcp";
const EXPECTED = ["pass", "pass", "fail"] as const;
const AGENT_TIMEOUT_MS = 8 * 60_000;

const argv = process.argv.slice(2);
const arg = (f: string, d?: string) => { const i = argv.indexOf(f); return i >= 0 ? argv[i + 1] : d; };
const toolArg = arg("--tool", "both")!;
const runs = Number(arg("--runs", "5"));
const harness = arg("--harness", "claude") as "claude" | "codex";
const model = arg("--model", "sonnet")!;
const tools: Tool[] = toolArg === "both" ? ["cdp", "devtools-mcp"] : [toolArg as Tool];

const browser = findHeadlessBrowser();
if (!browser) { console.error("not-checked: no headless browser (set $HOWDAH_BROWSER)"); process.exit(1); }
const caseText = readFileSync(join(import.meta.dir, "case.md"), "utf8");
const caseHash = createHash("sha256").update(caseText).digest("hex");

function mcpServer(tool: Tool, shotsDir: string, runDir: string): { command: string; args: string[]; env?: Record<string, string> } {
  if (tool === "cdp")
    return { command: process.execPath, args: [join(REPO, "engine/executors/qa-browser-mcp.ts"), "--out", shotsDir, "--browser", browser!] };
  const bin = join(CDMCP_DIR, "node_modules/chrome-devtools-mcp/out/Default/gen/src/bin/chrome-devtools-mcp.js");
  if (!existsSync(bin)) throw new Error(`chrome-devtools-mcp@${CDMCP_VERSION} is not installed at ${CDMCP_DIR} — run: mkdir -p ${CDMCP_DIR} && cd ${CDMCP_DIR} && echo '{"private":true}' > package.json && bun add chrome-devtools-mcp@${CDMCP_VERSION} --exact`);
  const node = Bun.which("node");
  if (!node) throw new Error("chrome-devtools-mcp needs node ^20.19 || ^22.12 || >=23 on PATH");
  return {
    command: node,
    args: [bin, "--executablePath", browser!, "--headless", "--isolated", "--viewport", "1600x1000",
      "--no-usage-statistics", "--no-performance-crux", "--workspace", runDir, "--logFile", join(shotsDir, "cdmcp.log")],
    env: { CHROME_DEVTOOLS_MCP_NO_USAGE_STATISTICS: "1", CHROME_DEVTOOLS_MCP_NO_UPDATE_CHECKS: "1", CHROME_DEVTOOLS_MCP_NO_CONFIG_DISCOVERY: "1" },
  };
}

function prompt(baseUrl: string, shotsDir: string): string {
  return `You are a QA tester. Run the QA case below in a web browser, using ONLY the browser tools you have. Do not guess: judge each expectation from what the page actually shows.

For EACH numbered step: do what it says, check its expectation, and take a screenshot. If the screenshot tool takes a file path, save it as ${shotsDir}/step-<n>.png; otherwise name it step-<n>.

A step whose expectation is not met is "fail". A step you could not carry out is "not-checked" with the reason. Never mark a step "pass" without having seen it.

${caseText.replaceAll("{{base_url}}", baseUrl)}

When you are done, the LAST line of your reply must be a single JSON object, with no code fence:
{"steps":[{"step":1,"verdict":"pass|fail|not-checked","evidence":"what you saw"}, ...]}`;
}

interface RunResult extends VisitRecord {
  tool: Tool; run: number; harness: string; model: string; runDir: string;
  ok: boolean; verdicts: string[]; screenshots: number; durationMs: number; agentMs: number | null;
  toolCalls: number; toolErrors: number; costUsd: number | null; numTurns: number | null; error?: string;
}

async function runAgent(tool: Tool, preview: { url: string }, shotsDir: string, runDir: string, say: (s: string) => void) {
  const cfgPath = join(runDir, "mcp.json");
  writeFileSync(cfgPath, JSON.stringify({ mcpServers: { qa: mcpServer(tool, shotsDir, runDir) } }, null, 2));
  const agentDir = mkdtempSync(join(tmpdir(), "qa-spike-agent-cwd-")); // nothing to read, no project settings
  const argv = harness === "codex"
    ? codexArgv(tool, shotsDir, runDir, prompt(preview.url, shotsDir))
    : ["claude", "-p", prompt(preview.url, shotsDir), "--output-format", "stream-json", "--verbose", "--model", model,
       "--mcp-config", cfgPath, "--strict-mcp-config", "--tools", "", "--allowedTools", "mcp__qa",
       "--setting-sources", "project,local", "--no-session-persistence"];
  say(`agent: ${harness} (${model}) with ONE MCP server "qa" = ${tool}`);
  const t0 = Date.now();
  const proc = Bun.spawn(argv, { cwd: agentDir, stdout: "pipe", stderr: "pipe", env: { ...process.env, HOWDAH_STUB: undefined } });
  const timer = setTimeout(() => proc.kill("SIGKILL"), AGENT_TIMEOUT_MS);
  const [out, err] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
  await proc.exited;
  clearTimeout(timer);
  writeFileSync(join(runDir, "agent.jsonl"), out);
  if (err.trim()) writeFileSync(join(runDir, "agent.stderr"), err);
  return { out, err, exit: proc.exitCode, agentMs: Date.now() - t0 };
}

/** codex: the same server through codex's per-run config, under workspace-write (R2) */
function codexArgv(tool: Tool, shotsDir: string, runDir: string, text: string): string[] {
  const s = mcpServer(tool, shotsDir, runDir);
  const toml = (v: unknown) => JSON.stringify(v);
  return ["codex", "exec", "--json", "--sandbox", "workspace-write", "--skip-git-repo-check",
    "-c", `mcp_servers.qa.command=${toml(s.command)}`, "-c", `mcp_servers.qa.args=${toml(s.args)}`,
    ...(s.env ? ["-c", `mcp_servers.qa.env=${"{" + Object.entries(s.env).map(([k, v]) => `${k}=${toml(v)}`).join(",") + "}"}`] : []),
    text];
}

function parseClaude(out: string) {
  let toolCalls = 0, toolErrors = 0, costUsd: number | null = null, numTurns: number | null = null, final = "";
  for (const line of out.split("\n")) {
    if (!line.trim()) continue;
    let m: any;
    try { m = JSON.parse(line); } catch { continue; }
    if (m.type === "assistant") for (const c of m.message?.content ?? []) if (c.type === "tool_use") toolCalls++;
    if (m.type === "user") for (const c of m.message?.content ?? []) if (c.type === "tool_result" && c.is_error) toolErrors++;
    if (m.type === "result") { costUsd = m.total_cost_usd ?? null; numTurns = m.num_turns ?? null; final = String(m.result ?? ""); }
  }
  return { toolCalls, toolErrors, costUsd, numTurns, final };
}

function verdictsOf(final: string): string[] {
  const lines = final.trim().split("\n").reverse();
  for (const l of lines) {
    const t = l.trim();
    if (!t.startsWith("{")) continue;
    try { return (JSON.parse(t).steps as Array<{ verdict: string }>).map((s) => s.verdict); } catch {}
  }
  return [];
}

async function oneRun(tool: Tool, n: number, root: string): Promise<RunResult> {
  const runDir = join(root, "runs", `qa-spike-${tool}-${n}`);
  const { say } = openRunLog(runDir);
  say(`QA case ${caseHash.slice(0, 12)} — ${tool}, run ${n}; browser ${browser}`);
  const t0 = Date.now();
  let agent: Awaited<ReturnType<typeof runAgent>> | null = null;
  let error: string | undefined;
  const { record } = await qaVisit({
    home: root, workspace: "howdah", runDir, say,
    body: async (preview, shotsDir) => {
      try { agent = await runAgent(tool, preview, shotsDir, runDir, say); }
      catch (e) { error = e instanceof Error ? e.message : String(e); }
    },
  });
  const shotsDir = join(runDir, "qa", "qa.run@1");
  const screenshots = existsSync(shotsDir) ? readdirSync(shotsDir).filter((f) => /\.(png|jpe?g|webp)$/.test(f)).length : 0;
  const a = agent as Awaited<ReturnType<typeof runAgent>> | null;
  const parsed = a && harness === "claude" ? parseClaude(a.out) : { toolCalls: 0, toolErrors: 0, costUsd: null, numTurns: null, final: a?.out ?? "" };
  const verdicts = verdictsOf(parsed.final);
  if (!error && a && a.exit !== 0) error = `agent exited ${a.exit}: ${a.err.trim().split("\n").slice(-3).join(" | ").slice(0, 400)}`;
  if (!error && record.previewError) error = record.previewError;
  const ok = !error && verdicts.length === EXPECTED.length && verdicts.every((v, i) => v === EXPECTED[i]) && screenshots >= 3 && record.portRefusedAfterStop === true;
  if (!ok && !error) error = `verdicts ${JSON.stringify(verdicts)} (expected ${JSON.stringify(EXPECTED)}), ${screenshots} screenshots`;
  return { tool, run: n, harness, model, runDir, ...record, ok, verdicts, screenshots, durationMs: Date.now() - t0, agentMs: a?.agentMs ?? null,
    toolCalls: parsed.toolCalls, toolErrors: parsed.toolErrors, costUsd: parsed.costUsd, numTurns: parsed.numTurns, ...(error ? { error } : {}) };
}

if (harness === "codex" && !Bun.which("codex")) {
  const out = { harness: "codex", outcome: "not-checked", reason: "codex is not installed on this machine (not on PATH), so a codex QA node could not be run" };
  mkdirSync(join(import.meta.dir, "results"), { recursive: true });
  writeFileSync(join(import.meta.dir, "results", "codex.json"), JSON.stringify(out, null, 2) + "\n");
  console.log(`not-checked: ${out.reason}`);
  process.exit(0);
}

const root = mkdtempSync(join(tmpdir(), "qa-spike-"));
console.log(`root ${root}\ncase ${caseHash}\nbrowser ${browser}`);
mkdirSync(join(import.meta.dir, "results"), { recursive: true });
for (const tool of tools) {
  const results: RunResult[] = [];
  for (let n = 1; n <= runs; n++) {
    const r = await oneRun(tool, n, root);
    results.push(r);
    console.log(`${tool} #${n}: ${r.ok ? "PASS" : "FAIL"} ${(r.durationMs / 1000).toFixed(1)}s boot ${r.bootMs}ms verdicts ${r.verdicts.join(",")} shots ${r.screenshots} tools ${r.toolCalls}/${r.toolErrors}err $${r.costUsd ?? "?"}${r.error ? ` — ${r.error}` : ""}`);
  }
  const file = join(import.meta.dir, "results", `${tool}${harness === "codex" ? "-codex" : ""}.json`);
  writeFileSync(file, JSON.stringify({ tool, harness, model, caseHash, browser, cdmcpVersion: tool === "devtools-mcp" ? CDMCP_VERSION : undefined, at: new Date().toISOString(), passed: results.filter((r) => r.ok).length, runs: results }, null, 2) + "\n");
  console.log(`wrote ${file}`);
}
