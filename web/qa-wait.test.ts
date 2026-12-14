/** HOW-117: a QA visit waiting for its workspace's lock says who holds it, until its own next event */
import { describe, expect, test } from "bun:test";
import type { LoggedEvent } from "../log/events";
import { latestQaWait, qaWaitWords } from "./derive";

const at = (i: number, e: object) => ({ seq: i, ts: `2026-12-13T00:00:0${i}Z`, ...e }) as unknown as LoggedEvent;
const wait = at(1, { type: "qa-lock-waiting", node: "qa.run", visit: 1, workspace: "howdah", holder_run: "run-a", holder_pid: 42 });

describe("latestQaWait", () => {
  test("names the workspace and the holding run while the wait is the visit's latest event", () => {
    expect(latestQaWait([wait])).toBe("waiting for QA on workspace howdah (held by run run-a)");
    // another step's event does not end it
    expect(latestQaWait([wait, at(2, { type: "chunk", node: "other", visit: 1, turn: 1, index: 0, kind: "text", content: "x" })])).not.toBeNull();
  });
  test("ends at the next event of the same node@visit (the executor logs the acquisition)", () => {
    expect(latestQaWait([wait, at(2, { type: "chunk", node: "qa.run", visit: 1, turn: 1, index: -1000, kind: "text", content: "acquired" })])).toBeNull();
    expect(latestQaWait([])).toBeNull();
  });
  test("falls back to the pid, then to 'another run'", () => {
    expect(qaWaitWords({ workspace: "w", holder_pid: 7 })).toBe("waiting for QA on workspace w (held by pid 7)");
    expect(qaWaitWords({ workspace: "w" })).toBe("waiting for QA on workspace w (held by another run)");
  });
});
