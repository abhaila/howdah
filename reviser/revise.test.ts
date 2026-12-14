/**
 * The reviser with includes (system-map 1c review) — pure parts only, no model call:
 *   - a prompt that includes others is shown its own body (with the `{{> id }}` lines) plus each
 *     included prompt's text in a marked read-only block, and told to keep the include lines;
 *   - the proposal records base_includes;
 *   - a partial is refused unless revised from an includer's evidence (--evidence-from).
 */
import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildReflection, evidenceSource, includedPrompts, loadPrompt, loadRejections, MAX_REJECTIONS, proposalFile, proposalStem } from "./revise";
import { loadProposal } from "../prompts/proposals";

function root(): string {
  const r = mkdtempSync(join(tmpdir(), "howdah-revise-"));
  mkdirSync(join(r, "prompts"));
  const write = (id: string, version: number, body: string) => writeFileSync(join(r, "prompts", `${id}.md`), `---\nid: ${id}\nversion: ${version}\n---\n${body}`);
  write("repair", 3, "Repair the build.\n\n{{> shared._design }}\n");
  write("shared._design", 2, "## Design\n{{> shared._inner }}\n");
  write("shared._inner", 5, "Keep the ghosts.\n");
  write("other", 1, "Unrelated.\n");
  return r;
}

describe("revising a prompt that includes others", () => {
  test("the model sees its own body with the include line, and every included text in a marked read-only block", () => {
    const r = root();
    const { version, body } = loadPrompt("repair", r);
    const included = includedPrompts("repair", body, r);
    expect(included).toEqual([
      { id: "shared._design", version: 2, text: "## Design\nKeep the ghosts.\n" },
      { id: "shared._inner", version: 5, text: "Keep the ghosts.\n" },
    ]);
    const text = buildReflection("repair", version, body, [{ run: "r", node: "n", visit: 1, verdict: "reject", note: "too slow" }], { included });
    expect(text).toContain("<<<PROMPT\nRepair the build.\n\n{{> shared._design }}\n");
    expect(text).toContain("<<<INCLUDED shared._design v2\n## Design\nKeep the ghosts.\n\nINCLUDED shared._design>>>");
    expect(text).toContain("keep every `{{> id }}` line in your revision EXACTLY");
    expect(text).toContain("- Keep every `{{> id }}` include line exactly");
  });

  test("a prompt without includes gets the reflection it always got (no include section)", () => {
    const r = root();
    const { version, body } = loadPrompt("other", r);
    const text = buildReflection("other", version, body, [], { included: includedPrompts("other", body, r) });
    expect(text).not.toContain("INCLUDED");
  });

  test("the proposal records base_includes — and accept tooling reads it back", () => {
    const r = root();
    const { version, body } = loadPrompt("repair", r);
    const file = proposalFile("repair", version, includedPrompts("repair", body, r), "Repair it.\n\n{{> shared._design }}\n", "2026-09-19T00:00:00Z");
    const path = join(r, "repair.v4.proposal.md");
    writeFileSync(path, file);
    expect(loadProposal(path)).toMatchObject({ id: "repair", base_version: 3, proposed_version: 4, base_includes: { "shared._design": 2, "shared._inner": 5 }, fork: false });
    expect(proposalFile("other", 1, [], "x\n", "t")).not.toContain("base_includes");
  });
});

describe("partials: revised only from an includer's evidence", () => {
  test("refused without --evidence-from, with a message that says why and what to do", () => {
    expect(() => evidenceSource("shared._design", undefined, root())).toThrow(/is a partial: it is never rendered on its own.*--evidence-from <includer-id>/);
  });

  test("the includer's feedback is the evidence; a prompt that does not include it is refused", () => {
    const r = root();
    expect(evidenceSource("shared._design", "repair", r)).toBe("repair");
    expect(evidenceSource("shared._inner", "repair", r)).toBe("repair"); // transitively
    expect(() => evidenceSource("shared._design", "other", r)).toThrow(/does not include shared._design/);
    expect(() => evidenceSource("repair", "other", r)).toThrow(/only for partials/);
    expect(evidenceSource("repair", undefined, r)).toBe("repair");
    const text = buildReflection("shared._design", 2, "## Design\n", [], { evidenceFrom: "repair" });
    expect(text).toContain("The feedback below judged renders of repair, which includes it");
  });
});

/**
 * HOW-35: the reviser gets behavioural evidence — the trajectory profile of every past visit of
 * the prompt — and the block is absent when there is none.
 */
describe("behavioural evidence (HOW-35)", () => {
  const { loadProfiles, summariseProfiles } = require("./revise") as typeof import("./revise");
  type Ev = Record<string, unknown>;
  /** a run under <home>/runs/<id> whose `node` rendered `prompt` and then made the given calls */
  function writeRun(home: string, id: string, prompt: string, calls: Array<[string, unknown]>) {
    const events: Ev[] = [
      { type: "run-started", graph: "g", inputs: {}, pinned_prompts: {} },
      { type: "node-started", node: "impl", visit: 1, attempt_id: "impl#1" },
      { type: "prompt-rendered", node: "impl", visit: 1, prompt, prompt_version: 1, rendered_hash: "h", context_read: {}, harness: "claude" },
      ...calls.map(([name, input], i) => ({ type: "chunk", node: "impl", visit: 1, turn: 1, index: i, kind: "tool_call", content: JSON.stringify(input), tool_id: `t${i}`, tool_name: name })),
      { type: "node-finished", node: "impl", visit: 1, status: "succeeded", writes: {} },
    ];
    mkdirSync(join(home, "runs", id), { recursive: true });
    writeFileSync(join(home, "runs", id, "run.jsonl"), events.map((e, i) => JSON.stringify({ ...e, seq: i + 1, ts: "2026-10-12T00:00:00Z" })).join("\n") + "\n");
  }
  const edit = ["Edit", { file_path: "a.ts", old_string: "x", new_string: "y" }] as [string, unknown];
  const test_ = ["Bash", { command: "bun test" }] as [string, unknown];

  test("the summary counts visits that verified 3+ times after their last edit, as 'X of N'", () => {
    const home = mkdtempSync(join(tmpdir(), "howdah-rev-home-"));
    writeRun(home, "r1", "other", [edit, test_, test_, test_]);
    writeRun(home, "r2", "other", [edit, test_]);
    writeRun(home, "r3", "unrelated", [test_]);
    const profiles = loadProfiles("other", home);
    expect(profiles).toHaveLength(2);
    const summary = summariseProfiles(profiles)!;
    expect(summary).toContain("2 visits with tool data");
    expect(summary).toContain("In 1 of 2 visits this prompt's node ran verification 3+ times after its last edit.");
  });

  test("no tool data anywhere: no summary, and the reflection carries no evidence block", () => {
    const home = mkdtempSync(join(tmpdir(), "howdah-rev-home-"));
    writeRun(home, "r1", "other", []);
    expect(summariseProfiles(loadProfiles("other", home))).toBeUndefined();
    expect(buildReflection("other", 1, "x", [], {})).not.toContain("BEHAVIOURAL EVIDENCE");
  });

  test("HOWDAH_STUB=1: the CLI writes the reflection prompt, evidence included, and calls no model", () => {
    const r = root();
    mkdirSync(join(r, "feedback"));
    writeFileSync(join(r, "feedback", "other.jsonl"), JSON.stringify({ run: "r1", node: "impl", visit: 1, verdict: "reject", note: "too slow" }) + "\n");
    const home = mkdtempSync(join(tmpdir(), "howdah-rev-home-"));
    writeRun(home, "r1", "other", [edit, test_, test_, test_]);
    const out = join(r, "out");
    const res = Bun.spawnSync(["bun", join(import.meta.dir, "revise.ts"), "other", "--root", r, "--out", out], {
      env: { ...process.env, HOWDAH_STUB: "1", HOWDAH_HOME: home },
    });
    expect(res.exitCode).toBe(0);
    const prompt = require("node:fs").readFileSync(join(out, "other.v2.reflection-prompt.md"), "utf8") as string;
    expect(prompt).toContain("BEHAVIOURAL EVIDENCE");
    expect(prompt).toContain("In 1 of 1 visit this prompt's node ran verification 3+ times after its last edit.");
    expect(prompt).toContain("too slow");
  });
});

describe("HOW-99: rejected proposals are negative examples, and a decision is never overwritten", () => {
  const put = (dir: string, file: string, id: string, status: string, extra = "") =>
    writeFileSync(join(dir, file), `---\nid: ${id}\nbase_version: 1\nproposed_version: 2\nstatus: ${status}\n${extra}---\nbody\n`);

  test("only this prompt's REJECTED proposals are read, newest first, with diff and reason", () => {
    const dir = mkdtempSync(join(tmpdir(), "howdah-rej-"));
    put(dir, "work.v2.proposal.md", "work", "rejected", "rejected_at: 2026-12-01T00:00:00Z\nrejection_reason: drops the audience line\n");
    writeFileSync(join(dir, "work.v2.diff"), "-Write for the operator.\n+Write tersely.\n");
    put(dir, "work.v2.r2.proposal.md", "work", "rejected", "rejected_at: 2026-12-05T00:00:00Z\nrejection_reason: too long\n");
    put(dir, "work.v3.proposal.md", "work", "pending");
    put(dir, "work.v4.proposal.md", "work", "accepted");
    put(dir, "other.v2.proposal.md", "other", "rejected", "rejected_at: 2026-12-09T00:00:00Z\nrejection_reason: not about work\n");
    writeFileSync(join(dir, "junk.proposal.md"), "no front-matter at all");
    const rej = loadRejections("work", dir);
    expect(rej.map((r) => [r.file, r.reason])).toEqual([["work.v2.r2.proposal.md", "too long"], ["work.v2.proposal.md", "drops the audience line"]]);
    expect(rej[0]!.diff).toBe("(no diff recorded)");

    const prompt = buildReflection("work", 1, "Write for the operator.\n", [{ run: "r", node: "n", visit: 1, verdict: "reject", note: "n" }], { rejected: rej });
    expect(prompt).toContain("PREVIOUSLY REJECTED REVISIONS");
    expect(prompt).toContain("(reason: drops the audience line)");
    expect(prompt).toContain("+Write tersely.");
    expect(prompt).toContain("Do not repeat a change a human already rejected");
    expect(prompt).not.toContain("not about work");
  });

  test("with no rejections the reflection is byte-identical to before", () => {
    const fb = [{ run: "r", node: "n", visit: 1, verdict: "reject", note: "n" }];
    expect(buildReflection("work", 1, "b\n", fb, { rejected: [] })).toBe(buildReflection("work", 1, "b\n", fb));
    expect(buildReflection("work", 1, "b\n", fb)).not.toContain("REJECTED");
  });

  test("at most MAX_REJECTIONS, and a long diff is cut", () => {
    const dir = mkdtempSync(join(tmpdir(), "howdah-rej-cap-"));
    for (let i = 0; i < MAX_REJECTIONS + 2; i++) put(dir, `work.v2.r${i + 2}.proposal.md`, "work", "rejected", `rejected_at: 2026-12-0${i + 1}T00:00:00Z\nrejection_reason: r${i}\n`);
    writeFileSync(join(dir, "work.v2.r8.diff"), "x".repeat(10_000));
    const rej = loadRejections("work", dir);
    expect(rej).toHaveLength(MAX_REJECTIONS);
    expect(rej[0]!.reason).toBe(`r${MAX_REJECTIONS + 1}`);
    expect(rej[0]!.diff).toContain("diff cut at");
    expect(rej[0]!.diff.length).toBeLessThan(6100);
  });

  test("proposalStem keeps a decided proposal and replaces only a pending one", () => {
    const dir = mkdtempSync(join(tmpdir(), "howdah-stem-"));
    expect(proposalStem("work", 2, dir)).toBe("work.v2");
    put(dir, "work.v2.proposal.md", "work", "pending");
    expect(proposalStem("work", 2, dir)).toBe("work.v2");
    put(dir, "work.v2.proposal.md", "work", "rejected");
    expect(proposalStem("work", 2, dir)).toBe("work.v2.r2");
    put(dir, "work.v2.r2.proposal.md", "work", "accepted");
    expect(proposalStem("work", 2, dir)).toBe("work.v2.r3");
  });
});

/** HOW-100: feedback an accepted proposal was built from is retired; held-out runs are never read. */
describe("addressed and held-out feedback (HOW-100)", () => {
  const { usableFeedback, loadProfiles } = require("./revise") as typeof import("./revise");
  const { addressedFeedback, feedbackKey } = require("../prompts/feedback-addressed") as typeof import("../prompts/feedback-addressed");
  const fb = (run: string, hash: string) => ({ run, node: "impl", visit: 1, at: "t", note: `n ${run}`, verdict: "reject", rendered_hash: hash });
  const propose = (dir: string, name: string, status: string, keys: string[], acceptedAt = "2026-12-01T00:00:00Z") =>
    writeFileSync(
      join(dir, name),
      proposalFile("work", 1, [], "x\n", "t", keys).replace("status: pending", status === "accepted" ? `status: accepted\naccepted_at: ${acceptedAt}` : `status: ${status}`),
    );

  test("the proposal lists the feedback it reflected on, and loadProposal still reads it", () => {
    const dir = mkdtempSync(join(tmpdir(), "howdah-fb-"));
    propose(dir, "work.v2.proposal.md", "pending", [feedbackKey(fb("r1", "h1"))]);
    expect(loadProposal(join(dir, "work.v2.proposal.md")).status).toBe("pending");
    expect(proposalFile("work", 1, [], "x\n", "t")).not.toContain("feedback_from");
  });

  test("an entry listed by an ACCEPTED proposal is dropped; one listed by a rejected or pending proposal is kept", () => {
    const dir = mkdtempSync(join(tmpdir(), "howdah-fb-"));
    const [a, b, c, d] = [fb("r1", "h1"), fb("r2", "h2"), fb("r3", "h3"), fb("r4", "h4")];
    propose(dir, "work.v2.proposal.md", "accepted", [feedbackKey(a)]);
    propose(dir, "work.v2.r2.proposal.md", "rejected", [feedbackKey(b)]);
    propose(dir, "work.v3.proposal.md", "pending", [feedbackKey(c)]);
    const addressed = addressedFeedback(dir);
    expect([...addressed.keys()]).toEqual([feedbackKey(a)]);
    const u = usableFeedback([a, b, c, d], addressed, new Set());
    expect(u.kept.map((f) => f.run)).toEqual(["r2", "r3", "r4"]);
    expect(u.addressed.map((x) => [x.entry.run, x.by.proposed_version, x.by.file])).toEqual([["r1", 2, "work.v2.proposal.md"]]);
  });

  test("entries and trajectories from held-out runs are never read", () => {
    const u = usableFeedback([fb("held", "h1"), fb("train", "h2")], new Map(), new Set(["held"]));
    expect(u.kept.map((f) => f.run)).toEqual(["train"]);
    expect(u.heldout).toBe(1);
    const home = mkdtempSync(join(tmpdir(), "howdah-fb-home-"));
    for (const id of ["held", "train"]) {
      mkdirSync(join(home, "runs", id), { recursive: true });
      writeFileSync(
        join(home, "runs", id, "run.jsonl"),
        JSON.stringify({ seq: 1, ts: "t", type: "prompt-rendered", node: "impl", visit: 1, prompt: "work", prompt_version: 1, rendered_hash: "h", context_read: {} }) + "\n",
      );
    }
    expect(loadProfiles("work", home).length).toBe(2);
    expect(loadProfiles("work", home, new Set(["held"])).length).toBe(1);
  });
});
