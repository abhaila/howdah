/**
 * HOW-99 reproduction: accepting a prompt proposal ignores its eval, and the reviser never
 * reads rejections.
 *   - a proposal whose only stamped eval is a DRY RUN (HOWDAH_STUB, no agent ran) must NOT be
 *     acceptable without an explicit override — today acceptProposal checks status only;
 *   - the reviser's reflection prompt must carry a past REJECTED proposal for the same prompt
 *     (its reason and diff) as a negative example — today it reads only feedback/<id>.jsonl.
 * Everything here lives in mkdtemp dirs: no real prompts/ or reviser/proposals/ is touched, and
 * the reviser runs under HOWDAH_STUB=1, so no tokens are spent.
 */
import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PromptStore } from "./store";
import { acceptProposal, loadProposal, stampEval } from "./proposals";
import { defineGraph } from "../core/graph";

interface Ctx {
  goal: string;
  discovery: string;
}

const consumer = defineGraph<Ctx>({
  name: "consumer",
  entry: "discover",
  inputs: ["goal"],
  nodes: {
    discover: { kind: "agent", prompt: "discover", reads: ["goal"], writes: { discovery: { scope: "per-visit" } } },
    done: { kind: "terminal", outcome: "success" },
  },
  edges: [{ from: "discover", to: "done" }],
});

describe("HOW-99", () => {
  test("accepting a DRY RUN-stamped proposal is refused without an override", () => {
    const dir = mkdtempSync(join(tmpdir(), "howdah-how99-"));
    writeFileSync(join(dir, "discover.md"), `---\nid: discover\nversion: 3\n---\nOld {{ context.goal }}\n`);
    const path = join(dir, "discover.v4.proposal.md");
    writeFileSync(path, `---\nid: discover\nbase_version: 3\nproposed_version: 4\nstatus: pending\n---\nNew {{ context.goal }}\n`);
    // exactly what `ab.ts --stamp` writes under HOWDAH_STUB (stampLine with dryRun)
    stampEval(
      path,
      "DRY RUN (HOWDAH_STUB, no agent ran) — A 0/0 vs B 0/0 passed · cost A unknown vs B unknown",
      "dry run only; run the real A/B before deciding — no difference",
    );
    const store = new PromptStore(dir);

    expect(() => acceptProposal(path, [consumer], store)).toThrow(/eval|DRY RUN/i);
    expect(store.load("discover").version).toBe(3);
    expect(store.load("discover").body).toContain("Old");
    expect(loadProposal(path).status).toBe("pending");
  });

  test("the reviser's reflection prompt carries a rejected proposal's reason and diff", () => {
    const r = mkdtempSync(join(tmpdir(), "howdah-how99-rev-"));
    mkdirSync(join(r, "prompts"));
    mkdirSync(join(r, "feedback"));
    writeFileSync(join(r, "prompts", "other.md"), `---\nid: other\nversion: 1\n---\nWrite for the operator.\n`);
    writeFileSync(join(r, "feedback", "other.jsonl"), JSON.stringify({ run: "r1", node: "impl", visit: 1, verdict: "reject", note: "too slow" }) + "\n");
    const out = join(r, "reviser", "proposals");
    mkdirSync(out, { recursive: true });
    writeFileSync(
      join(out, "other.v2.proposal.md"),
      `---\nid: other\nbase_version: 1\nproposed_version: 2\ncreated: 2026-12-01T00:00:00.000Z\nstatus: rejected\nrejected_at: 2026-12-02T00:00:00.000Z\nrejection_reason: drops the audience line\n---\nWrite tersely.\n`,
    );
    writeFileSync(join(out, "other.v2.diff"), `-Write for the operator.\n+Write tersely.\n`);
    const home = mkdtempSync(join(tmpdir(), "howdah-how99-home-"));

    const res = Bun.spawnSync(["bun", join(import.meta.dir, "..", "reviser", "revise.ts"), "other", "--root", r, "--out", out], {
      env: { ...process.env, HOWDAH_STUB: "1", HOWDAH_HOME: home },
    });
    expect(res.exitCode).toBe(0);
    const prompt = readFileSync(join(out, "other.v2.reflection-prompt.md"), "utf8");
    expect(prompt).toContain("too slow");
    expect(prompt).toContain("drops the audience line");
    expect(prompt).toContain("+Write tersely.");
  });
});
