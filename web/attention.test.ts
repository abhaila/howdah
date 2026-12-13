/**
 * GET /api/attention (HOW-20) — the read model behind the "Needs you" screen: the answer to
 * "where are they so I can read what the actual issues are". It must agree with the ring
 * (same `stillNeedsHuman`) and must not resolve anything just because it was looked at.
 */
import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EventLog } from "../log/write";
import { AttentionCenter } from "../engine/attention";
import { createHowdahServer } from "./server";
import { API_TOKEN_HEADER } from "./api-token";
import { shellToken, withApiToken } from "./test-token";

const base = mkdtempSync(join(tmpdir(), "howdah-attn-api-"));
const runsDir = join(base, "runs");
const attentionDir = join(base, "attention");

function parked(id: string, node: string, reason: string): EventLog {
  const log = new EventLog(join(runsDir, id, "run.jsonl"));
  log.append({ type: "run-started", graph: "implement-ticket", inputs: { goal: "g" }, pinned_prompts: {} });
  log.append({ type: "node-started", node, visit: 1, attempt_id: `${node}#1` });
  log.append({ type: "attention-raised", node, visit: 1, reason });
  return log;
}

describe("GET /api/attention", () => {
  const server = createHowdahServer({ runsDir, attentionDir, port: 0, pollMs: 20 });
  const url = (p: string) => `http://localhost:${server.port}${p}`;
  afterAll(() => server.stop(true));

  test("lists what is waiting, drops what is not, and never resolves a record", async () => {
    expect(await (await fetch(url("/api/attention"))).json()).toEqual([]); // empty state is empty

    parked("run-waiting", "implementation.plan", "attempt failed");
    const finished = parked("run-finished", "implement", "attempt failed");
    finished.append({ type: "run-finished", outcome: "success" });
    const center = new AttentionCenter(attentionDir, []);
    await center.raise({ run: "run-waiting", node: "implementation.plan", visit: 1, reason: "attempt failed" });
    await center.raise({ run: "run-finished", node: "implement", visit: 1, reason: "attempt failed" });

    const items = (await (await fetch(url("/api/attention"))).json()) as any[];
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({
      id: "run-waiting:implementation.plan:1",
      run: "run-waiting",
      graph: "implement-ticket",
      node: "implementation.plan",
      reason: "attempt failed",
      deep_link: "http://localhost:4711/run/run-waiting#needs-input",
      href: "/run/run-waiting#needs-input",
    });
    expect(items[0].waited).toMatch(/just now|waiting/);
    expect(center.pending()).toHaveLength(2); // a GET is a read: both records are still there
  });

  test("the guard runs first, like every other route", async () => {
    const res = await fetch(url("/api/attention"), { headers: { host: "evil.test" } });
    expect(res.status).toBe(403);
  });
});

/**
 * HOW-94: the viewer acknowledges each ask it showed, so a first ring left to it can be
 * proven delivered (or re-rung through the OS when it is not). An acknowledgement silences a
 * ring, so it is a WRITE behind the normal guard: the token, a same-origin Origin, JSON.
 */
describe("POST /api/attention/ack (HOW-94)", () => {
  const home = mkdtempSync(join(tmpdir(), "howdah-attn-ack-"));
  const attn = join(home, "attention");
  const server = createHowdahServer({ runsDir: join(home, "runs"), attentionDir: attn, port: 0, pollMs: 20 });
  const url = `http://localhost:${server.port}/api/attention/ack`;
  const tokenFetch = withApiToken(globalThis.fetch);
  const ID = "run-a:implement:1";
  const acked = () => new AttentionCenter(attn, []).pending().find((r) => r.id === ID)?.acknowledged_at;
  afterAll(() => server.stop(true));

  test("refused without the token, from a foreign origin, or as a form — the record stays unacknowledged", async () => {
    await new AttentionCenter(attn, []).raise({ run: "run-a", node: "implement", visit: 1, reason: "needs your reply" });
    const body = JSON.stringify({ ids: [ID] });

    const noToken = await globalThis.fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body });
    expect(noToken.status).toBe(401);

    const token = await shellToken(`http://localhost:${server.port}`);
    expect(token).not.toBeNull();
    const foreign = await globalThis.fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json", origin: "https://evil.test", [API_TOKEN_HEADER]: token! },
      body,
    });
    expect(foreign.status).toBe(403);

    const form = await tokenFetch(url, { method: "POST", headers: { "content-type": "text/plain" }, body });
    expect(form.status).toBe(415);

    expect(acked()).toBeUndefined();
  });

  test("a malformed body is a 400", async () => {
    for (const bad of [{}, { ids: "x" }, { ids: [1] }, { ids: [""] }, { ids: Array.from({ length: 101 }, (_, i) => `r:n:${i}`) }]) {
      const res = await tokenFetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(bad) });
      expect(res.status).toBe(400);
    }
    expect(acked()).toBeUndefined();
  });

  test("with the token it stamps acknowledged_at, and an unknown id is skipped", async () => {
    const res = await tokenFetch(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ ids: [ID, "gone:node:1"] }),
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, acknowledged: [ID] });
    expect(acked()).toBeDefined();
  });
});
