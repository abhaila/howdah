/**
 * HOW-94: which asks the viewer acknowledges as shown. Too few and the operator gets one extra
 * OS ring (the safe failure); too many and an ask nobody saw is never re-rung or escalated.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { ackAttention, decideAck } from "@/lib/attention-ack";

const items = [
  { id: "a:plan:1", run: "a" },
  { id: "b:build:2", run: "b" },
];

describe("decideAck", () => {
  test("a visible, focused page acknowledges everything it lists — the operator is looking at it", () => {
    expect(decideAck(items, [], { visible: true, focused: true }, new Set())).toEqual(["a:plan:1", "b:build:2"]);
  });

  test("otherwise only the asks a notification was posted for", () => {
    expect(decideAck(items, ["b"], { visible: true, focused: false }, new Set())).toEqual(["b:build:2"]);
    expect(decideAck(items, ["b"], { visible: false, focused: false }, new Set())).toEqual(["b:build:2"]);
    expect(decideAck(items, [], { visible: false, focused: false }, new Set())).toEqual([]);
  });

  test("an id already sent this session is not sent again", () => {
    expect(decideAck(items, ["a", "b"], { visible: false, focused: false }, new Set(["a:plan:1"]))).toEqual(["b:build:2"]);
  });
});

describe("ackAttention", () => {
  const real = globalThis.fetch;
  afterEach(() => { globalThis.fetch = real; });

  test("POSTs the ids as JSON to the guarded route, and a failure is swallowed", async () => {
    const calls: { url: string; init: RequestInit }[] = [];
    globalThis.fetch = (async (url: string, init: RequestInit) => {
      calls.push({ url, init });
      return new Response("{}", { status: 200 });
    }) as unknown as typeof fetch;
    expect(await ackAttention(["a:plan:1"])).toBe(true);
    expect(calls[0]!.url).toBe("/api/attention/ack");
    expect(calls[0]!.init.method).toBe("POST");
    expect(new Headers(calls[0]!.init.headers).get("content-type")).toBe("application/json");
    expect(JSON.parse(String(calls[0]!.init.body))).toEqual({ ids: ["a:plan:1"] });

    expect(await ackAttention([])).toBe(true);
    expect(calls).toHaveLength(1); // nothing to say, nothing sent

    globalThis.fetch = (async () => { throw new Error("offline"); }) as unknown as typeof fetch;
    expect(await ackAttention(["a:plan:1"])).toBe(false);
  });
});
