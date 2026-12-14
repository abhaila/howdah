/**
 * HOW-77: the one harness verdict, against fake CLIs in a temp dir — never this machine's own.
 */
import { describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { harnessStatuses, latestAllowance } from "./harness-status";
import { readAuthAnswer, probeAuth } from "./executors/harness-failure";
import { EventLog } from "../log/write";
import { fakeHarnessDir } from "./harness-status.fixtures";

describe("harnessStatuses (HOW-77)", () => {
  test("installed + logged in, logged out, not on PATH, internal", async () => {
    const dir = fakeHarnessDir();
    const rows = await harnessStatuses({ env: { PATH: dir } });
    const by = Object.fromEntries(rows.map((r) => [r.name, r]));
    expect(by.claude).toMatchObject({ tier: "core", installed: true, version: "2.1.300 (Claude Code)", auth: "in", usable: true, login: "claude auth login" });
    expect(by.claude!.reason).toBeUndefined();
    expect(by.codex).toMatchObject({ installed: true, version: "codex-cli 0.162.1", auth: "out", usable: false, login: "codex login" });
    expect(by.codex!.reason).toContain("`codex login`");
    expect(by.cursor).toMatchObject({ tier: "optional", installed: false, usable: false, reason: "not on PATH — install cursor-agent" });
    expect(by.opencode).toMatchObject({ tier: "internal", installed: null, auth: "not-probed", usable: false });
  });

  test("a hung probe reads as unknown, never logged in", async () => {
    const dir = fakeHarnessDir({ codexHangs: true });
    const t0 = Date.now();
    const rows = await harnessStatuses({ env: { PATH: dir }, timeoutMs: 500 });
    expect(Date.now() - t0).toBeLessThan(5000);
    const codex = rows.find((r) => r.name === "codex")!;
    expect(codex).toMatchObject({ installed: true, auth: "unknown", usable: false });
    expect(codex.reason).toContain("could not tell");
  });

  test("readAuthAnswer is probeAuth's reading: the two cannot disagree", () => {
    const answers = [
      { code: 0, stdout: '{"loggedIn": true}', stderr: "" },
      { code: 0, stdout: '{"loggedIn": false}', stderr: "" },
      { code: 1, stdout: "Not logged in", stderr: "" },
      { code: 0, stdout: "Logged in using ChatGPT", stderr: "" },
      { code: 0, stdout: "something new", stderr: "" },
      { code: 2, stdout: "", stderr: "boom" },
    ];
    for (const a of answers) expect(probeAuth("codex", () => a)).toBe(readAuthAnswer(a));
    expect(readAuthAnswer(null)).toBe("unknown");
    expect(probeAuth("codex", () => null)).toBe("unknown");
  });
});

describe("latestAllowance (HOW-77)", () => {
  test("the newest allowance event per harness across run logs wins", () => {
    const runs = mkdtempSync(join(tmpdir(), "howdah-allow-"));
    const a = new EventLog(join(runs, "run-a", "run.jsonl"));
    a.append({ type: "run-started", graph: "g", inputs: {}, pinned_prompts: {} });
    a.append({ type: "allowance", harness: "claude", state: "ok", remaining: 0.9, limit_type: "five_hour" } as any);
    const b = new EventLog(join(runs, "run-b", "run.jsonl"));
    b.append({ type: "run-started", graph: "g", inputs: {}, pinned_prompts: {} });
    Bun.sleepSync(5);
    b.append({ type: "allowance", harness: "claude", state: "ok", remaining: 0.4, resets_at: "2026-12-14T18:00:00Z", limit_type: "five_hour" } as any);
    b.append({ type: "allowance", harness: "codex", state: "exhausted" } as any);
    const seen = latestAllowance(runs);
    expect(seen.claude).toMatchObject({ state: "ok", remaining: 0.4, run: "run-b", resets_at: "2026-12-14T18:00:00Z" });
    expect(seen.codex).toMatchObject({ state: "exhausted", run: "run-b" });
    expect(latestAllowance(join(runs, "nope"))).toEqual({});
  });
});
