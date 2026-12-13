/**
 * HOW-125 (D4): a page-scoped park is durable but quiet. The record is still written FIRST
 * (attention is durable before it is delivered), and every reader of records asks the one
 * predicate, core/page-scope.ts isPageScoped: the OS notifier (raise / notify), the watchdog
 * re-ring (reRaise), the Slack escalation (escalate), and the inbox — which is also the nav
 * count, the browser Notification and the chime, all fed by GET /api/attention. A record that
 * is not page-scoped still rings on every one of them.
 */
import { describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AttentionCenter, type Notification } from "./attention";
import { inboxItems } from "./attention-inbox";
import { check } from "../watchdog/check";
import { EventLog } from "../log/write";

const home = () => mkdtempSync(join(tmpdir(), "howdah-quiet-"));

function capture() {
  const fired: Notification[] = [];
  return { fired, notifier: async (n: Notification) => void fired.push(n) };
}

/** a run parked on `node`, page-scoped or not, the way the engine logs it */
function parked(runsDir: string, id: string, node: string, quiet: boolean): void {
  const log = new EventLog(join(runsDir, id, "run.jsonl"));
  log.append({ type: "run-started", graph: "asker", inputs: { goal: "g" }, pinned_prompts: {} });
  log.append({ type: "node-started", node, visit: 1, attempt_id: `${node}#1` });
  log.append({ type: "node-finished", node, visit: 1, status: quiet ? "succeeded" : "failed", writes: {} });
  log.append({
    type: "attention-raised", node, visit: 1, reason: quiet ? "What is it for?" : "attempt failed",
    code: quiet ? "awaiting-answer" : "attempt-failed", ...(quiet ? { page_scoped: true as const } : {}),
  });
}

describe("AttentionCenter and a page-scoped record", () => {
  test("raise writes the record (durable, stamped) and rings nothing; an undeclared one rings", async () => {
    const h = home();
    const { fired, notifier } = capture();
    const center = new AttentionCenter(join(h, "attention"), [notifier], { viewerBase: "http://x" });
    const quiet = await center.raise({ run: "r1", node: "turn", visit: 1, reason: "What is it for?", page_scoped: true });
    expect(quiet.page_scoped).toBe(true);
    const onDisk = JSON.parse(readFileSync(join(h, "attention", "r1_turn_1.json"), "utf8"));
    expect(onDisk).toMatchObject({ id: "r1:turn:1", page_scoped: true });
    expect(onDisk.notified_at).toBeUndefined();
    expect(fired).toEqual([]);

    await center.raise({ run: "r2", node: "turn", visit: 1, reason: "What is it for?" });
    expect(fired).toHaveLength(1);
    expect(fired[0]!.title).toContain("r2");
  });

  test("notify, handed a page-scoped record, still rings nothing", async () => {
    const h = home();
    const { fired, notifier } = capture();
    const center = new AttentionCenter(join(h, "attention"), [notifier], { viewerBase: "http://x" });
    const r = await center.raise({ run: "r1", node: "turn", visit: 1, reason: "q", page_scoped: true });
    await center.notify(r);
    expect(fired).toEqual([]);
  });

  test("a later RINGING park on the same step@visit is not kept quiet by the record before it", async () => {
    const h = home();
    const { fired, notifier } = capture();
    const center = new AttentionCenter(join(h, "attention"), [notifier], { viewerBase: "http://x" });
    await center.raise({ run: "r1", node: "turn", visit: 1, reason: "q", page_scoped: true });
    const after = await center.raise({ run: "r1", node: "turn", visit: 1, reason: "graph changed" });
    expect(after.page_scoped).toBeUndefined();
    expect(fired).toHaveLength(1);
  });

  test("reRaise never makes it due (never delivered or not), but still resolves it when its run stopped waiting", async () => {
    const h = home();
    const center = new AttentionCenter(join(h, "attention"), [], { viewerBase: "http://x" });
    await center.raise({ run: "r1", node: "turn", visit: 1, reason: "q", page_scoped: true });
    await center.raise({ run: "r2", node: "turn", visit: 1, reason: "q" }); // no notifier: undelivered
    expect((await center.reRaise(0, () => true)).map((r) => r.id)).toEqual(["r2:turn:1"]);
    await center.reRaise(0, (r) => r.run !== "r1");
    expect(center.pending().map((r) => r.id)).toEqual(["r2:turn:1"]);
  });

  test("escalate never posts it to Slack", async () => {
    const h = home();
    const center = new AttentionCenter(join(h, "attention"), [], { viewerBase: "http://x" });
    await center.raise({ run: "r1", node: "turn", visit: 1, reason: "q", page_scoped: true });
    const { fired, notifier } = capture();
    expect(await center.escalate(0, notifier)).toEqual([]);
    expect(fired).toEqual([]);
    await center.raise({ run: "r2", node: "turn", visit: 1, reason: "q" });
    expect(await center.escalate(0, notifier)).toEqual(["r2:turn:1"]);
  });
});

describe("the inbox and the watchdog", () => {
  test("inboxItems leaves a page-scoped ask out, and keeps a ringing one", async () => {
    const h = home();
    const runsDir = join(h, "runs");
    const attentionDir = join(h, "attention");
    parked(runsDir, "quiet", "turn", true);
    parked(runsDir, "loud", "turn", false);
    const center = new AttentionCenter(attentionDir, [], { viewerBase: "http://x" });
    await center.raise({ run: "quiet", node: "turn", visit: 1, reason: "What is it for?", page_scoped: true });
    await center.raise({ run: "loud", node: "turn", visit: 1, reason: "attempt failed" });
    expect(inboxItems({ runsDir, attentionDir }).map((i) => i.run)).toEqual(["loud"]);
  });

  test("a watchdog tick neither re-rings nor escalates it, and keeps the record while the question stands", async () => {
    const h = home();
    const runsDir = join(h, "runs");
    const attentionDir = join(h, "attention");
    parked(runsDir, "quiet", "turn", true);
    parked(runsDir, "loud", "turn", false);
    const center = new AttentionCenter(attentionDir, [], { viewerBase: "http://x" });
    await center.raise({ run: "quiet", node: "turn", visit: 1, reason: "What is it for?", page_scoped: true });
    await center.raise({ run: "loud", node: "turn", visit: 1, reason: "attempt failed" });
    const { fired, notifier } = capture();
    const posts: string[] = [];
    const result = await check({
      attentionDir, runsDir, heartbeatPath: join(h, "heartbeat.json"), notifiers: [notifier],
      viewerBase: "http://x", reNotifyAfterMs: 0, escalateAfterMs: 0, slackWebhook: "https://hooks.slack.test/x",
      fetch: (async (_u: unknown, init?: RequestInit) => { posts.push(String(init?.body)); return new Response("ok"); }) as unknown as typeof fetch,
      env: {},
    });
    expect(result.notified).toEqual(["loud:turn:1"]);
    expect(result.escalated).toEqual(["loud:turn:1"]);
    expect(fired.map((n) => n.title).join(" ")).not.toContain("quiet");
    expect(posts.join(" ")).not.toContain("quiet");
    expect(existsSync(join(attentionDir, "quiet_turn_1.json"))).toBe(true); // durable: nothing dropped it
  });
});
