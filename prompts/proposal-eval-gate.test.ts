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

// ---- the gate, the override and the stamp, in detail -------------------------------------------

import { EvalGateError, evalGateProblem, latestPendingProposal, viewProposal, type EvalGate } from "./proposals";

function fixture(extra = "", status = "pending", base = 3) {
  const dir = mkdtempSync(join(tmpdir(), "howdah-how99-gate-"));
  writeFileSync(join(dir, "discover.md"), `---\nid: discover\nversion: 3\n---\nOld {{ context.goal }}\n`);
  const path = join(dir, "discover.v4.proposal.md");
  writeFileSync(path, `---\nid: discover\nbase_version: ${base}\nproposed_version: 4\nstatus: ${status}\n${extra}---\nNew {{ context.goal }}\n`);
  return { dir, path, store: new PromptStore(dir) };
}
const gate = (g: EvalGate) => `eval_gate: ${JSON.stringify(g)}\n`;
const real = (a: [number, number], b: [number, number]): EvalGate => ({ dry_run: false, a: { pass: a[0], judged: a[1] }, b: { pass: b[0], judged: b[1] } });

describe("HOW-99 eval gate", () => {
  test("a dry-run gate, a legacy DRY RUN score, no stamp, zero judged and B worse are all refused, leaving everything as it was", () => {
    for (const [extra, why] of [
      [gate({ ...real([1, 2], [2, 2]), dry_run: true }), /DRY RUN/],
      ["eval_score: DRY RUN (HOWDAH_STUB, no agent ran) — A 0/0 vs B 0/0 passed\n", /DRY RUN/],
      ["", /no A\/B result is stamped/],
      ["eval_score: 9/15\neval_verdict: close\n", /no A\/B result is stamped/],
      [gate(real([0, 0], [0, 0])), /judged no cases/],
      [gate(real([3, 4], [2, 4])), /B passed 2\/4 against A's 3\/4/],
      ["eval_gate: {not json\n", /cannot be read/],
    ] as const) {
      const { path, store } = fixture(extra);
      const before = readFileSync(path, "utf8");
      let err: unknown;
      try {
        acceptProposal(path, [consumer], store);
      } catch (e) {
        err = e;
      }
      expect(err).toBeInstanceOf(EvalGateError);
      expect((err as Error).message).toMatch(why);
      expect(readFileSync(path, "utf8")).toBe(before);
      expect(store.load("discover").version).toBe(3);
    }
  });

  test("a real A/B with B no worse than A accepts — equal rates included", () => {
    for (const g of [real([1, 2], [2, 2]), real([2, 4], [1, 2])]) {
      const { path, store } = fixture(gate(g));
      expect(evalGateProblem(loadProposal(path).frontmatter)).toBeNull();
      expect(acceptProposal(path, [consumer], store)).toBe(4);
      expect(loadProposal(path).frontmatter).not.toContain("eval_override");
    }
  });

  test("the override needs a reason, is recorded on the proposal and in the provenance, and waives only the eval", () => {
    const blank = fixture();
    expect(() => acceptProposal(blank.path, [consumer], blank.store, { overrideEval: "  \n " })).toThrow(/needs a reason/);
    expect(loadProposal(blank.path).status).toBe("pending");

    const { path, store, dir } = fixture();
    expect(acceptProposal(path, [consumer], store, { overrideEval: "smoke-tested by hand\non three tickets" })).toBe(4);
    const p = loadProposal(path);
    expect(p.status).toBe("accepted");
    expect(p.frontmatter).toContain("eval_override: smoke-tested by hand on three tickets");
    expect(p.frontmatter).toMatch(/^eval_override_at: \S+$/m);
    expect(readFileSync(join(dir, "discover.md"), "utf8") + JSON.stringify(store.load("discover"))).toContain("eval overridden: smoke-tested by hand on three tickets");
    const view = viewProposal(dir, "discover.v4.proposal.md", store, dir, [consumer]);
    expect(view.eval).toMatchObject({ gate_problem: null, override_reason: "smoke-tested by hand on three tickets" });

    const stale = fixture("", "pending", 2);
    expect(() => acceptProposal(stale.path, [consumer], stale.store, { overrideEval: "trust me" })).toThrow(/stale base/);
    expect(loadProposal(stale.path).status).toBe("pending");
  });

  test("the review view carries the gate problem for a pending proposal only", () => {
    const { dir, store } = fixture();
    expect(viewProposal(dir, "discover.v4.proposal.md", store, dir, [consumer]).eval.gate_problem).toMatch(/no A\/B result/);
    const done = fixture("", "rejected");
    expect(viewProposal(done.dir, "discover.v4.proposal.md", done.store, done.dir, [consumer]).eval.gate_problem).toBeNull();
  });

  test("stampEval refuses a decided proposal and leaves its bytes alone; a restamp replaces the old gate", () => {
    const { path } = fixture(gate(real([1, 2], [2, 2])), "accepted");
    const before = readFileSync(path, "utf8");
    expect(() => stampEval(path, "A 0/0 vs B 0/0", "x")).toThrow(/already accepted; only a pending proposal can be stamped/);
    expect(readFileSync(path, "utf8")).toBe(before);

    const pending = fixture(gate(real([1, 2], [2, 2])));
    stampEval(pending.path, "9/15", "close");
    const fm = loadProposal(pending.path).frontmatter;
    expect(fm).not.toContain("eval_gate");
    expect(evalGateProblem(fm)).toMatch(/no A\/B result/);
    stampEval(pending.path, "A 1/2 vs B 2/2 passed", "B better", "r.json", real([1, 2], [2, 2]));
    expect(evalGateProblem(loadProposal(pending.path).frontmatter)).toBeNull();
  });

  test("latestPendingProposal picks the newest pending proposal of the id, skipping decided, other ids and malformed files", () => {
    const dir = mkdtempSync(join(tmpdir(), "howdah-how99-latest-"));
    expect(latestPendingProposal("delivery.publish", join(dir, "nope"))).toBeNull();
    const put = (file: string, id: string, status: string, created: string) =>
      writeFileSync(join(dir, file), `---\nid: ${id}\nbase_version: 1\nproposed_version: 2\nstatus: ${status}\ncreated: ${created}\n---\nx\n`);
    put("delivery.publish.v2.proposal.md", "delivery.publish", "pending", "2026-01-01T00:00:00Z");
    put("delivery.publish.v4.proposal.md", "delivery.publish", "pending", "2026-06-01T00:00:00Z");
    put("delivery.publish.v5.proposal.md", "delivery.publish", "rejected", "2026-12-01T00:00:00Z");
    put("other.v9.proposal.md", "other", "pending", "2026-12-12T00:00:00Z");
    writeFileSync(join(dir, "broken.proposal.md"), "no front-matter");
    expect(latestPendingProposal("delivery.publish", dir)).toBe(join(dir, "delivery.publish.v4.proposal.md"));
    expect(latestPendingProposal("missing", dir)).toBeNull();
  });
});
