#!/usr/bin/env bun
/**
 * A genuinely LIVE run for the baseline: a real Engine holding the real runner lock
 * (runner.pid), parked inside `implementation.implement` and streaming a chunk every few
 * seconds. Start it after seed.ts and leave it running while shoot.mjs runs:
 *
 *   bun <scratch>/live.ts &
 *
 * HOW-68 adds two things only a LIVE runner can show. The streaming turn is STEERED: one steer
 * is delivered (appended with the `steer-delivered` the executor writes when the harness echoes
 * it) and a later one is left pending, so the transcript draws both states. And a second
 * engine holds a stacked run inside its `deps.wait` — waiting on a dependency, with a real
 * runner behind it, which is the difference between "waiting" and "harness dead".
 *
 * HOW-118 adds a third: a qa-flow run of the seeded "Track an order as a guest" flow, held inside
 * its `qa.run` with a live frame at `qa-live/frame.jpg` (from qa-live-fixture.jpg, rewritten every
 * few seconds as the real browser server would), so the Proof lens draws its live view.
 * SEAM: the agent writes the frame itself; the real one comes from qa-browser-mcp.ts.
 */
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { HOME, RUNS, WORK, ROOT, ok, scriptedAgent, streamTurn, text, tool } from "./lib";
import { ticketScripts } from "./content";
process.env.HOWDAH_HOME = HOME;
const { Engine } = await import("../../engine/run");
const { implementTicket } = await import("../../graphs/implement-ticket");
const { implementStacked } = await import("../../graphs/implement-stacked");
const { git } = await import("../../graphs/slice-fixture");

const ID = "implement-ticket-mhv6live";
const dir = join(RUNS, ID);
const API = join(WORK, "acme-api");
const wt = join(HOME, "repos", "acme-api", "worktrees", ID);
if (existsSync(wt)) { try { git(API, "worktree", "remove", "--force", wt); } catch {} }
try { git(API, "branch", "-D", `howdah/${ID}`); } catch {}
rmSync(dir, { recursive: true, force: true });

const scripted = scriptedAgent((node, visit) => ticketScripts[node]?.(visit));
const FILES = ["gateway/src/main/kotlin/com/example/gateway/Retry.kt", "gateway/src/main/kotlin/com/example/gateway/Backoff.kt", "gateway/src/test/kotlin/com/example/gateway/RetryTest.kt", "docs/webhooks.md"];
const engine = new Engine(implementTicket, {
  dir, promptsDir: join(ROOT, "prompts"), cwd: API, folderKind: "repo", name: "HOW-436 Idempotency keys for webhooks (live)",
  executors: {
    worktree: async (a) => {
      mkdirSync(join(wt, ".."), { recursive: true });
      git(API, "worktree", "add", "-q", "-b", `howdah/${ID}`, wt);
      writeFileSync(join(dir, "worktree.json"), JSON.stringify({ path: wt, branch: `howdah/${ID}`, repo: API, base: "HEAD", base_sha: git(API, "rev-parse", "HEAD") }) + "\n");
      a.log.append({ type: "reconciled", node: a.nodeId, git: { repo: true, branch: `howdah/${ID}`, head: git(API, "rev-parse", "HEAD").slice(0, 12), uncommitted: 0, unpushed: 0 }, disagreements: [] });
      return ok({ "worktree.verify_command": "./gradlew test && bun test", "worktree.preview_paths": "/", "worktree.setup_command": "", "worktree.preview_command": "", "tracker.linear": "linear", "tracker.github": "", "tracker.none": "" });
    },
    command: async () => ok({}),
    wait: async () => ok(),
    agent: async (a) => {
      if (a.nodeId !== "implementation.implement") return scripted(a);
      const { log, nodeId: node, visit } = a;
      let index = 0;
      const chunk = (kind: "text" | "thinking" | "tool_call" | "tool_result", content: string, extra: Record<string, unknown> = {}) =>
        log.append({ type: "chunk", node, visit, turn: 1, index: index++, kind, content, ...extra } as any);
      const todos = (done: number) => JSON.stringify({ todos: ["Add an Idempotency-Key column to webhook_deliveries", "Reject a replayed key with 409 and the original response", "Backoff: 1s, 5s, 30s, 5m, then park the delivery", "Tests for replay, backoff and the 24h key expiry", "Document the header in docs/webhooks.md"].map((c, i) => ({ content: c, activeForm: c, status: i < done ? "completed" : i === done ? "in_progress" : "pending" })) });
      chunk("thinking", "The delivery table has no uniqueness on (endpoint_id, idempotency_key). Add it first, then the handler can rely on the constraint rather than a read-then-write.");
      chunk("tool_call", todos(0), { tool_id: "live_0", tool_name: "TodoWrite" });
      chunk("tool_result", "Todos have been modified successfully.", { tool_id: "live_0", tool_name: "TodoWrite" });
      for (let i = 1; i <= 2000; i++) {
        await Bun.sleep(i < 4 ? 400 : 4000);
        const f = FILES[i % FILES.length]!;
        if (i % 3 === 1) chunk("text", `Working through ${f.split("/").at(-1)} — step ${i}. `);
        else if (i % 3 === 2) { chunk("tool_call", JSON.stringify({ file_path: f }), { tool_id: `live_${i}`, tool_name: "Read" }); chunk("tool_result", `     1\t// ${f}\n     2\t…`, { tool_id: `live_${i}`, tool_name: "Read" }); }
        else { chunk("tool_call", JSON.stringify({ command: `./gradlew :gateway:test --tests '*Retry*' 2>&1 | tail -5` }), { tool_id: `live_${i}`, tool_name: "Bash" }); writeFileSync(join(wt, "LIVE.md"), `edit ${i}\n`); if (i % 12 === 0) chunk("tool_call", todos(Math.min(4, i / 12)), { tool_id: `live_t${i}`, tool_name: "TodoWrite" }); }
        // the operator's own words to the running agent (engine/steer.ts appends the first event;
        // claude.ts the second, once the harness has echoed the message at a tool boundary)
        if (i === 2) {
          const sent = log.append({ type: "operator-steered", node, visit, text: "Keep the key expiry at 24h — the receivers cache responses for a day, and a shorter key lets a late retry through.", by: "operator" });
          log.append({ type: "steer-delivered", node, visit, steer_seq: sent.seq, after_tool_id: `live_${i}` });
        }
        if (i === 6) log.append({ type: "operator-steered", node, visit, text: "Also count the replays you refuse — a `webhook.replay_refused` metric, tagged by endpoint.", by: "operator" });
        if (i > 150) await Bun.sleep(60_000); // stop growing the log; stay alive
      }
      return new Promise(() => {});
    },
  },
});
// ---- a stacked run WAITING on its dependency (HOW-57), with this process as its runner -----------------
const PARENT = "plan-feature-mhu7d3k2";
const WAITING = `${PARENT}--audit-export`;
rmSync(join(RUNS, WAITING), { recursive: true, force: true });
const deps = [{ slice: "api-handler", until: "merged", run_id: `${PARENT}--api-handler`, workspace: "acme-api" }];
const stacked = new Engine(implementStacked, {
  dir: join(RUNS, WAITING), promptsDir: join(ROOT, "prompts"), cwd: API, folderKind: "repo", parent: PARENT, name: "HOW-444 Export deleted accounts in the audit log",
  executors: {
    // SEAM: `runs:await` is a stub publishing what the real one reads off its dependency's log
    command: async (a) => {
      a.log.append({ type: "chunk", node: a.nodeId, visit: a.visit, turn: 1, index: 0, kind: "text", content: "api-handler · merged: not yet — its run is still at implementation.implement\n" });
      return ok({ "deps.ready": false, "deps.waiting": "waiting on api-handler · merged (running: implementation.implement)", "deps.base": "", "deps.base_tip": "", "deps.prs": [] });
    },
    wait: async () => new Promise(() => {}),
    agent: scripted, worktree: async () => ok({}),
  },
});
void stacked.start({ goal: "Deleted accounts appear in the audit-log export", work: "HOW-444: the CSV export should carry soft-deleted accounts with their deletion date.", deps: JSON.stringify(deps) }).catch((e: unknown) => console.error(WAITING, e));

// ---- a qa-flow run WATCHED live (HOW-118), with this process as its runner ---------------------------
{
  const { qaFlow } = await import("../../graphs/qa-flow");
  const { featureInput } = await import("../../core/feature");
  const { QA_LIVE_DIR, QA_LIVE_FRAME, flowCase } = await import("../../core/qa");
  const { flowRunId } = await import("../../web/feature-flows");
  const { featureView } = await import("../../web/feature");
  const { writeFileAtomic } = await import("../../engine/atomic-write");
  const FEATURE = "order-tracking-fc0013";
  const fctx = { featuresDir: join(HOME, "features"), runsDir: RUNS, workspaceNames: () => ["acme-api", "acme-web"], runInfo: () => null };
  const guest = (() => { try { return featureView(fctx as any, FEATURE).state.flows.find((f) => f.name === "Track an order as a guest"); } catch { return undefined; } })();
  if (guest) {
    for (const d of readdirSync(RUNS)) if (d.startsWith(`qaflow--${FEATURE}--${guest.id}--`)) rmSync(join(RUNS, d), { recursive: true, force: true });
    const QID = flowRunId(FEATURE, guest.id, Date.now());
    const qdir = join(RUNS, QID);
    const frame = join(qdir, QA_LIVE_FRAME);
    const fixture = readFileSync(join(import.meta.dir, "qa-live-fixture.jpg"));
    const qa = new Engine(qaFlow, {
      dir: qdir, promptsDir: join(ROOT, "prompts"), cwd: join(WORK, "acme-web"), folderKind: "repo", name: `QA: ${guest.name}`,
      executors: {
        worktree: async () => ok({}),
        command: async () => ok({ "qa.result": { status: "pending", steps: [] } }),
        wait: async () => ok(),
        agent: async (a) => {
          a.log.append({ type: "chunk", node: a.nodeId, visit: a.visit, turn: 1, index: 0, kind: "text", content: "Opening the tracking link from the receipt, signed out.\n" } as any);
          mkdirSync(join(qdir, QA_LIVE_DIR), { recursive: true });
          for (;;) { writeFileAtomic(frame, fixture); await Bun.sleep(3000); }
        },
      },
    });
    const cleanup = () => { rmSync(join(qdir, QA_LIVE_DIR), { recursive: true, force: true }); };
    process.on("exit", cleanup);
    for (const sig of ["SIGTERM", "SIGINT"] as const) process.on(sig, () => { cleanup(); process.exit(0); });
    void qa.start({
      goal: guest.name, work: `Check the flow "${guest.name}" of the feature "Order tracking" in the running app, step by step.`,
      qa_case: JSON.stringify(flowCase(guest)), flow: guest.id, feature: featureInput(FEATURE, []),
    }).catch((e: unknown) => console.error(QID, e));
  } else console.error("live.ts: no seeded 'Track an order as a guest' flow — the QA live view is not shown");
}

console.log("live run:", ID, "pid", process.pid);
await engine.start({ goal: "Add idempotency keys to outgoing webhooks so a retried delivery is never processed twice", work: "HOW-436: receivers report duplicate events after our retries. Send an Idempotency-Key header, persist it, and refuse a replay.",
  // HOW-114: this live run also sits on a box of the seed's "Checkout redesign" feature, so its Build
  // tab has a genuinely running run beside a finished one on the same box (FCD-10's ×N)
  feature: { id: "checkout-redesign-fc0006", boxes: ["api"] } });
