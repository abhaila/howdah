// HOW-94's escalation tests: the missed-acknowledgement re-ring (VIEWER_ACK_MS) and the Slack
// step (SLACK_ESCALATE_AFTER_MS, slackNotifier). They are kept apart from attention.test.ts on
// purpose. That file is HOW-94's reproduction file (HOW-85): verify:run puts HEAD's copy of it
// into the merge-base checkout. A test file that imports an export the base does not have fails
// to load there, before any assertion runs, and that proves nothing. So tests that need exports
// HOW-94 added live here. The helpers are copied rather than shared, because a shared helper module
// would also have to exist at base.
import { describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AttentionCenter, SLACK_ESCALATE_AFTER_MS, slackNotifier, VIEWER_ACK_MS, type Notification } from "./attention";
import { check } from "../watchdog/check";
import { EventLog } from "../log/write";

const dir = () => mkdtempSync(join(tmpdir(), "howdah-attn-"));

/** a run parked on an ask: the state a pending attention record is supposed to describe */
function seedParked(runsDir: string, id: string, node = "implement"): EventLog {
  const log = new EventLog(join(runsDir, id, "run.jsonl"));
  log.append({ type: "run-started", graph: "implement-ticket", inputs: { goal: "g" }, pinned_prompts: {} });
  log.append({ type: "node-started", node, visit: 1, attempt_id: `${node}#1` });
  log.append({ type: "attention-raised", node, visit: 1, reason: "needs your reply" });
  return log;
}

describe("a ring left to the viewer must be acknowledged (HOW-94)", () => {
  const t0 = new Date("2026-11-12T10:00:00Z");
  const at = (ms: number) => new Date(t0.getTime() + ms);

  test("HOW-94: a ring left to the viewer and never acknowledged is re-rung through the OS", async () => {
    const attn = join(dir(), "attention");
    let now = t0;
    let viewerOpen = true;
    const rung: Notification[] = [];
    // stands in for makeOsNotifier: defers a first ring while the viewer is open, never a reminder
    const notifier = async (x: Notification) => { if (viewerOpen && !x.reminder) return "viewer" as const; rung.push(x); };
    const center = new AttentionCenter(attn, [notifier], { clock: () => now });
    await center.raise({ run: "r", node: "n", visit: 1, reason: "needs your reply" });
    expect(rung).toEqual([]);

    // 20s later: inside the acknowledgement window — nothing is known yet, so nothing is due
    now = at(20_000);
    expect(await center.reRaise(30 * 60_000)).toEqual([]);

    // a minute later nobody acknowledged it: due NOW, not at the 30-minute mark — and the tab
    // is STILL open and beating, which HOW-68's rule took as proof of delivery
    now = at(VIEWER_ACK_MS);
    const due = await center.reRaise(30 * 60_000);
    expect(due.map((r) => r.id)).toEqual(["r:n:1"]);
    await center.notify(due);
    expect(rung.map((x) => x.title)).toEqual(["Howdah needs you — r · n"]);
    expect(rung[0]!.reminder).toBe(true);
    expect(center.pending()[0]!.notified_via).toBeUndefined(); // delivered by the OS now

    // whereas one the viewer ACKNOWLEDGED was shown: no early re-ring
    const center2 = new AttentionCenter(join(dir(), "attention"), [async () => "viewer" as const], { clock: () => now });
    now = t0;
    await center2.raise({ run: "r", node: "n", visit: 1, reason: "needs your reply" });
    now = at(5_000);
    expect(center2.acknowledge("r:n:1")).toBe(true);
    expect(center2.pending()[0]!.acknowledged_at).toBe(at(5_000).toISOString());
    now = at(5 * 60_000);
    expect(await center2.reRaise(30 * 60_000)).toEqual([]);
    now = at(31 * 60_000); // the ordinary reminder still comes round
    expect((await center2.reRaise(30 * 60_000)).map((r) => r.id)).toEqual(["r:n:1"]);
  });
});

describe("watchdog check()", () => {
  describe("Slack escalation (HOW-94)", () => {
    const t0 = new Date("2026-12-01T09:00:00Z");
    const at = (ms: number) => new Date(t0.getTime() + ms);
    const HOOK = "https://hooks.slack.test/services/T/B/x";

    /** a home with one run parked on an ask, its record raised (and rung) at t0 */
    async function seeded(ringer: Notification[] = []) {
      const base = dir();
      const attentionDir = join(base, "attention");
      seedParked(join(base, "runs"), "run-s", "implement");
      const center = new AttentionCenter(attentionDir, [async (x) => void ringer.push(x)], { clock: () => t0, viewerBase: "http://localhost:4711" });
      await center.raise({ run: "run-s", node: "implement", visit: 1, reason: "needs your reply" });
      const posts: { url: string; init: RequestInit }[] = [];
      let status = 200;
      const fetch = (async (url: string, init: RequestInit) => {
        posts.push({ url, init });
        return new Response("ok", { status });
      }) as unknown as typeof globalThis.fetch;
      const tick = (now: Date, extra: Partial<Parameters<typeof check>[0]> = {}) =>
        check({
          attentionDir,
          heartbeatPath: join(base, "heartbeat.json"),
          notifiers: [async () => {}],
          clock: () => now,
          viewerBase: "http://localhost:4711",
          slackWebhook: HOOK,
          fetch,
          env: {},
          ...extra,
        });
      return { base, attentionDir, center, posts, tick, setStatus: (s: number) => { status = s; } };
    }

    test("an unacknowledged record is posted to Slack once, after 15 minutes", async () => {
      const { attentionDir, posts, tick } = await seeded();
      expect((await tick(at(SLACK_ESCALATE_AFTER_MS - 60_000))).escalated).toEqual([]); // 14 min: not yet
      expect(posts).toHaveLength(0);

      const r = await tick(at(SLACK_ESCALATE_AFTER_MS));
      expect(r.escalated).toEqual(["run-s:implement:1"]);
      expect(posts).toHaveLength(1);
      expect(posts[0]!.url).toBe(HOOK);
      expect(posts[0]!.init.method).toBe("POST");
      const text = (JSON.parse(String(posts[0]!.init.body)) as { text: string }).text;
      expect(text).toContain("Howdah needs you — run-s · implement");
      expect(text).toContain("needs your reply");
      expect(text).toContain("waiting 15m");
      expect(text).toContain("http://localhost:4711/run/run-s#needs-input");
      const center = new AttentionCenter(attentionDir, []);
      expect(center.pending()[0]!.escalated_at).toBe(at(SLACK_ESCALATE_AFTER_MS).toISOString());

      expect((await tick(at(SLACK_ESCALATE_AFTER_MS + 60_000))).escalated).toEqual([]); // once
      expect(posts).toHaveLength(1);
    });

    test("no webhook set: nothing is posted", async () => {
      const { posts, tick } = await seeded();
      expect((await tick(at(SLACK_ESCALATE_AFTER_MS), { slackWebhook: undefined })).escalated).toEqual([]);
      expect((await tick(at(SLACK_ESCALATE_AFTER_MS), { slackWebhook: "   " })).escalated).toEqual([]);
      expect((await tick(at(SLACK_ESCALATE_AFTER_MS), { slackWebhook: null })).escalated).toEqual([]);
      expect(posts).toHaveLength(0);
    });

    test("an acknowledged record is not escalated", async () => {
      const { center, posts, tick } = await seeded();
      center.acknowledge("run-s:implement:1");
      expect((await tick(at(SLACK_ESCALATE_AFTER_MS * 2))).escalated).toEqual([]);
      expect(posts).toHaveLength(0);
    });

    test("a refused post leaves it unescalated, and the next tick retries", async () => {
      const { posts, tick, setStatus } = await seeded();
      setStatus(500);
      const failed = await tick(at(SLACK_ESCALATE_AFTER_MS));
      expect(failed.escalated).toEqual([]);
      expect(failed.escalateError).toContain("500");
      setStatus(200);
      expect((await tick(at(SLACK_ESCALATE_AFTER_MS + 60_000))).escalated).toEqual(["run-s:implement:1"]);
      expect(posts).toHaveLength(2);
    });

    test("a stub run or HOWDAH_NOTIFY=off posts nothing to Slack (HOW-106)", async () => {
      const { posts, tick } = await seeded();
      expect((await tick(at(SLACK_ESCALATE_AFTER_MS), { env: { HOWDAH_STUB: "1" } })).escalated).toEqual([]);
      expect((await tick(at(SLACK_ESCALATE_AFTER_MS), { env: { HOWDAH_NOTIFY: "off" } })).escalated).toEqual([]);
      expect(posts).toHaveLength(0);
    });

    test("a record whose run stopped waiting is resolved, never posted", async () => {
      const { base, posts, tick } = await seeded();
      new EventLog(join(base, "runs", "run-s", "run.jsonl")).append({ type: "run-finished", outcome: "success" });
      expect((await tick(at(SLACK_ESCALATE_AFTER_MS))).escalated).toEqual([]);
      expect(posts).toHaveLength(0);
    });

    test("slackNotifier throws on a non-2xx answer", async () => {
      const fetch = (async () => new Response("no", { status: 404 })) as unknown as typeof globalThis.fetch;
      await expect(slackNotifier(HOOK, { fetch, env: {} })({ title: "t", body: "b", link: "l" })).rejects.toThrow("404");
    });
  });
});
