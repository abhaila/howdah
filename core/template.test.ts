/**
 * The suffix half of the render contract (system-map 0.1). The v1 strings below are
 * copied from what the executors appended before 0.1 — pinned here as literals so a
 * rewording that forgets to bump SUFFIX_VERSION fails loudly instead of silently turning
 * every recorded v1 render UNVERIFIED.
 *
 * system-map 0.2 added v2 = v1 + the operator reply suffix; its wording is pinned the same way.
 * HOW-14 added v4 = v3 + the context re-entry briefing, pinned the same way.
 */
import { describe, expect, test } from "bun:test";
import {
  SUFFIX_VERSION,
  assemblePrompt,
  buildOutputInstruction,
  operatorInstructionSuffix,
  skillsForHarness,
  suffixBuilders,
} from "./template";
import { RATE_LIMIT_TEXT } from "../engine/executors/harness-failure";

const V1_SKILL_HINT = "\n\nRelevant installed skills for this task: /review, /qa — invoke them where they apply.";
const V1_CONTRACT =
  "\n\n## Output contract (required)\n" +
  "When your work is complete, the LAST line of your reply must be a single JSON object of the form\n" +
  '{"outputs": {"a": <value>, "b": <value>}}\n' +
  "containing exactly these keys: a, b. No markdown fence, no trailing text.";
const V1_SUMMARY_ONLY = "\n\n## Output\nWhen your work is complete, end your reply with a one-line summary of what you did.";
const V2_REPLY =
  "\n\n## Operator reply\nThe previous attempt at this step failed and the run parked. The operator replied — take it into account on this attempt:\nuse the v2 API";

const V4_REENTRY_AFTER_2 =
  "\n\n## Re-entering this step\n" +
  "Visit 2 of this step ran out of context window space before it finished. " +
  "Its work may already be partly done in the working directory, and you do not have its conversation. " +
  "Get your bearings before changing anything:\n" +
  "1. Run `git status`, `git diff --stat` and `git log --oneline -20` to see what is already done.\n" +
  "2. Re-read the task above.\n" +
  "3. Continue from where the work stands rather than starting over, and commit as you go so progress survives if this happens again.";

describe("versioned suffix builders (system-map 0.1)", () => {
  test("v1 reproduces the pre-0.1 executor wording byte-for-byte", () => {
    const v1 = suffixBuilders(1)!;
    expect(v1.skillHint(["review", "qa"])).toBe(V1_SKILL_HINT);
    expect(v1.skillHint([])).toBe("");
    expect(v1.outputContract(["a", "b"])).toBe(V1_CONTRACT);
    expect(v1.outputContract([])).toBe(V1_SUMMARY_ONLY);
  });

  test("the current version is 14 and buildOutputInstruction is its contract builder", () => {
    expect(SUFFIX_VERSION).toBe(14);
    expect(buildOutputInstruction(["a", "b"])).toBe(V1_CONTRACT);
  });

  test("v14 (HOW-102) lists each typed write's kind and choices after v1's contract; untyped it is v13 byte for byte", () => {
    const v13 = suffixBuilders(13)!;
    const v14 = suffixBuilders(14)!;
    const types = {
      verdict: { kind: "choice" as const, choices: ["pass", "reject"] },
      approved: { kind: "boolean" as const },
      count: { kind: "number" as const },
      summary: { kind: "text" as const },
      label: { kind: "choice" as const },
    };
    const keys = ["verdict", "approved", "count", "summary", "label", "blob"];
    // untyped, empty, or typing only keys the node does not write: exactly v13 (and v1)
    expect(v14.outputContract(keys)).toBe(v13.outputContract(keys));
    expect(v14.outputContract(keys, {})).toBe(v13.outputContract(keys));
    expect(v14.outputContract(["a", "b"], { other: { kind: "number" } })).toBe(V1_CONTRACT);
    expect(v14.outputContract([], types)).toBe(V1_SUMMARY_ONLY);
    // v13 ignores types, so a pre-v14 render reconstructs unchanged
    expect(v13.outputContract(keys, types)).toBe(v13.outputContract(keys));
    expect(v14.outputContract(keys, types)).toBe(
      v13.outputContract(keys) +
        "\nEach value must have this type:\n" +
        '- verdict: exactly one of "pass", "reject" (a JSON string, spelled exactly as shown)\n' +
        "- approved: true or false (a JSON boolean, not a string)\n" +
        "- count: a JSON number (not a string)\n" +
        "- summary: text (not null)\n" +
        "- label: a JSON string",
    );
    // the template line fake-claude and the repair turn read is unchanged
    expect(v14.outputContract(keys, types)).toContain('{"outputs": {"verdict": <value>, "approved": <value>');
    // assemblePrompt passes the types through
    const assembled = assemblePrompt({ body: "B", skills: [], outputKeys: ["verdict"], outputTypes: { verdict: types.verdict }, suffixVersion: 14 });
    expect(assembled).toBe("B" + v14.outputContract(["verdict"], { verdict: types.verdict }));
  });

  test("v8 (HOW-57) is v7 plus the STACKED briefing: everything else byte-identical, the briefing pinned literally", () => {
    const v7 = suffixBuilders(7)!;
    const v8 = suffixBuilders(8)!;
    expect(v7.stackedInstruction).toBeUndefined();
    expect(v8.outputContract(["a"])).toBe(v7.outputContract(["a"]));
    expect(v8.skillHint(["review"])).toBe(v7.skillHint(["review"]));
    expect(v8.reentryInstruction!(2)).toBe(v7.reentryInstruction!(2));
    expect(v8.stopResumeInstruction!("x")).toBe(v7.stopResumeInstruction!("x"));
    const sha = "0123456789abcdef0123456789abcdef01234567";
    expect(v8.stackedInstruction!({ branch: "howdah/p--fe-1", sha })).toBe(
      "\n\n## Stacked change\n" +
        "This change is stacked on howdah/p--fe-1@0123456789ab — another slice's branch, with its own PR. " +
        "Your change is `0123456789ab..HEAD`: plan, build and judge only that range, and do not modify or review the base's commits. " +
        "Use `git diff 0123456789ab..HEAD` and `git log 0123456789ab..HEAD` to see it.",
    );
  });

  test("v8: the briefing sits right after the body, before every other suffix; a v7 render refuses one", () => {
    const parts = { body: "BODY", skills: [], outputKeys: ["a"], jumpMessage: "JUMP", stackedOn: { branch: "b", sha: "s".repeat(40) } };
    const text = assemblePrompt({ ...parts, suffixVersion: 8 });
    expect(text.startsWith("BODY\n\n## Stacked change\n")).toBe(true);
    expect(text.indexOf("## Stacked change")).toBeLessThan(text.indexOf("## Operator instruction"));
    expect(() => assemblePrompt({ ...parts, suffixVersion: 7 })).toThrow("suffix version 7 has no stacked builder");
    // without stackedOn, v8 is v7 byte for byte
    const { stackedOn: _s, ...plain } = parts;
    expect(assemblePrompt({ ...plain, suffixVersion: 8 })).toBe(assemblePrompt({ ...plain, suffixVersion: 7 }));
  });

  test("v9 is v8 plus the REPAIR SCOPE briefing: everything else byte-identical, the briefing pinned literally", () => {
    const v8 = suffixBuilders(8)!;
    const v9 = suffixBuilders(9)!;
    expect(v8.repairScopeInstruction).toBeUndefined();
    expect(v9.outputContract(["a"])).toBe(v8.outputContract(["a"]));
    expect(v9.skillHint(["review"])).toBe(v8.skillHint(["review"]));
    expect(v9.reentryInstruction!(2)).toBe(v8.reentryInstruction!(2));
    const sha = "0123456789abcdef0123456789abcdef01234567";
    expect(v9.stackedInstruction!({ branch: "b", sha })).toBe(v8.stackedInstruction!({ branch: "b", sha }));
    expect(v9.repairScopeInstruction!({ node: "delivery.fix_ci", visit: 9, sha, branch: "feature/x" })).toBe(
      "\n\n## Repair scope\n" +
        "This is a review of a repair, not of the whole branch. The repair began at delivery.fix_ci@9 from 0123456789ab on feature/x; " +
        "everything on the branch up to that commit was reviewed and published already — it is context, not the subject. " +
        "Judge only what changed since: `git diff 0123456789ab` (committed and uncommitted) and `git log 0123456789ab..HEAD`. " +
        "Where that diff merely replays commits that already sit on the target branch (a rebase or restack), those are not the repair's work. " +
        "A defect you notice outside this range is a note for the summary, not a blocking finding.",
    );
    // no branch known: the sentence simply omits it
    expect(v9.repairScopeInstruction!({ node: "repair", visit: 1, sha })).toContain("began at repair@1 from 0123456789ab; everything");
  });

  test("v9: the repair scope sits after the stacked briefing and before every other suffix; a v8 render refuses one", () => {
    const sha = "s".repeat(40);
    const parts = { body: "BODY", skills: [], outputKeys: ["a"], jumpMessage: "JUMP", stackedOn: { branch: "b", sha }, repairScope: { node: "fix", visit: 2, sha } };
    const text = assemblePrompt({ ...parts, suffixVersion: 9 });
    expect(text.startsWith("BODY\n\n## Stacked change\n")).toBe(true);
    expect(text.indexOf("## Stacked change")).toBeLessThan(text.indexOf("## Repair scope"));
    expect(text.indexOf("## Repair scope")).toBeLessThan(text.indexOf("## Operator instruction"));
    expect(() => assemblePrompt({ ...parts, suffixVersion: 8 })).toThrow("suffix version 8 has no repair-scope builder");
    // without repairScope, v9 is v8 byte for byte
    const { repairScope: _r, ...plain } = parts;
    expect(assemblePrompt({ ...plain, suffixVersion: 9 })).toBe(assemblePrompt({ ...plain, suffixVersion: 8 }));
  });

  test("v10 is v9 plus a never-merge sentence in the STACKED briefing; everything else byte-identical", () => {
    const v9 = suffixBuilders(9)!;
    const v10 = suffixBuilders(10)!;
    const sha = "0123456789abcdef0123456789abcdef01234567";
    const base = { branch: "howdah/p--fe-1", sha };
    expect(v10.stackedInstruction!(base).startsWith(v9.stackedInstruction!(base))).toBe(true);
    expect(v10.stackedInstruction!(base).slice(v9.stackedInstruction!(base).length)).toBe(
      " Never merge a pull request yourself and never enable auto-merge: do not run `gh pr merge` in any form " +
        "(`--auto`, `--squash`, `--merge` or `--rebase`). This PR's base is another PR's branch, which is unprotected, " +
        "so any merge request completes at once and folds this change into that PR. Merging a stacked PR is a human decision.",
    );
    expect(v10.outputContract(["a"])).toBe(v9.outputContract(["a"]));
    expect(v10.repairScopeInstruction!({ node: "fix", visit: 1, sha })).toBe(v9.repairScopeInstruction!({ node: "fix", visit: 1, sha }));
    // a run that is not stacked renders v10 exactly as v9
    const plain = { body: "BODY", skills: [], outputKeys: ["a"], jumpMessage: "JUMP" };
    expect(assemblePrompt({ ...plain, suffixVersion: 10 })).toBe(assemblePrompt({ ...plain, suffixVersion: 9 }));
  });

  test("v11 (HOW-72) is v10 plus NOT PROVEN BY THIS RUN: the disclosure pinned literally, everything else byte-identical", () => {
    const v10 = suffixBuilders(10)!;
    const v11 = suffixBuilders(11)!;
    expect(v10.notProvenInstruction).toBeUndefined();
    const rows = [
      { id: "ac-1", text: "The card lists unmet rows", reason: "only a human can judge it" },
      { id: "ac-2", text: "CI is green on the PR", reason: "checked after publish" },
    ];
    expect(v11.notProvenInstruction!(rows)).toBe(
      "\n\n## Not proven by this run\n" +
        "These acceptance criteria were not proven by this run. Disclose them in the PR description: under " +
        "`## Notes for testing / reviewing`, add a \"Not proven by this run\" list with one bullet per criterion, " +
        "its words and its reason exactly as given here. Do not claim they are met, and do not leave the list out.\n" +
        "- The card lists unmet rows — only a human can judge it\n" +
        "- CI is green on the PR — checked after publish",
    );
    const sha = "0123456789abcdef0123456789abcdef01234567";
    expect(v11.stackedInstruction!({ branch: "b", sha })).toBe(v10.stackedInstruction!({ branch: "b", sha }));
    expect(v11.outputContract(["a"])).toBe(v10.outputContract(["a"]));
    // nothing to disclose (absent or empty): v11 renders exactly as v10
    const plain = { body: "BODY", skills: [], outputKeys: ["a"], jumpMessage: "JUMP", repairScope: { node: "fix", visit: 1, sha } };
    expect(assemblePrompt({ ...plain, suffixVersion: 11 })).toBe(assemblePrompt({ ...plain, suffixVersion: 10 }));
    expect(assemblePrompt({ ...plain, notProven: [], suffixVersion: 11 })).toBe(assemblePrompt({ ...plain, suffixVersion: 10 }));
    // it sits after the repair scope and before the operator jump
    const full = assemblePrompt({ ...plain, notProven: rows, suffixVersion: 11 });
    expect(full.indexOf("## Repair scope")).toBeLessThan(full.indexOf("## Not proven by this run"));
    expect(full.indexOf("## Not proven by this run")).toBeLessThan(full.indexOf("## Operator instruction"));
    // a version with no builder refuses rather than dropping the disclosure
    expect(() => assemblePrompt({ ...plain, notProven: rows, suffixVersion: 10 })).toThrow("no not-proven builder");
  });

  test("v3 is v2 plus the refusal builder (system-map 1c): everything else byte-identical, refusal pinned literally", () => {
    const v2 = suffixBuilders(2)!;
    const v3 = suffixBuilders(3)!;
    expect(v3.skillHint(["review"])).toBe(v2.skillHint(["review"]));
    expect(v3.outputContract(["a"])).toBe(v2.outputContract(["a"]));
    expect(v3.replyInstruction!("x")).toBe(v2.replyInstruction!("x"));
    expect(v3.refusalInstruction!("entities[0]: bad key")).toBe(
      "\n\n## Your previous proposal was refused\nThe previous attempt at this step produced a proposal the graph's validator refused. Fix every problem below and return the corrected proposal:\nentities[0]: bad key",
    );
    expect(v2.refusalInstruction).toBeUndefined();
    expect(() => assemblePrompt({ body: "x", refusalMessage: "no", skills: [], outputKeys: [], suffixVersion: 2 })).toThrow(/suffix version 2 has no refusal builder/);
    // order: body → reply → refusal → skill hint → contract
    const text = assemblePrompt({ body: "B", replyMessage: "R", refusalMessage: "F", skills: ["s"], outputKeys: ["k"], suffixVersion: 3 });
    expect(text.indexOf("R")).toBeLessThan(text.indexOf("refused"));
    expect(text.indexOf("refused")).toBeLessThan(text.indexOf("/s"));
  });

  test("v4 is v3 plus the context re-entry builder (HOW-14): everything else byte-identical, briefing pinned literally", () => {
    const v3 = suffixBuilders(3)!;
    const v4 = suffixBuilders(4)!;
    expect(v4.skillHint(["review"])).toBe(v3.skillHint(["review"]));
    expect(v4.outputContract(["a"])).toBe(v3.outputContract(["a"]));
    expect(v4.replyInstruction!("x")).toBe(v3.replyInstruction!("x"));
    expect(v4.refusalInstruction!("x")).toBe(v3.refusalInstruction!("x"));
    expect(v4.reentryInstruction!(2)).toBe(V4_REENTRY_AFTER_2);
    for (const v of [1, 2, 3]) {
      expect(suffixBuilders(v)!.reentryInstruction).toBeUndefined();
      expect(() => assemblePrompt({ body: "x", reentryAfterVisit: 1, skills: [], outputKeys: [], suffixVersion: v }))
        .toThrow(new RegExp(`suffix version ${v} has no re-entry builder`));
    }
  });

  test("v6 is v5 plus the carried-steer builder (HOW-47): everything else byte-identical, steer pinned literally", () => {
    const v5 = suffixBuilders(5)!;
    const v6 = suffixBuilders(6)!;
    expect(v6.skillHint(["review"])).toBe(v5.skillHint(["review"]));
    expect(v6.outputContract(["a"])).toBe(v5.outputContract(["a"]));
    expect(v6.replyInstruction!("x")).toBe(v5.replyInstruction!("x"));
    expect(v6.refusalInstruction!("x")).toBe(v5.refusalInstruction!("x"));
    expect(v6.reentryInstruction!(2)).toBe(v5.reentryInstruction!(2));
    expect(v6.steerInstruction!(["use the helper in core/"])).toBe(
      "\n\n## Operator steering\nWhile an earlier step was running, the operator sent this instruction. " +
        "It did not reach that step before it finished, so take it into account here:\n- use the helper in core/",
    );
    expect(v6.steerInstruction!(["one", "two\nlines"])).toBe(
      "\n\n## Operator steering\nWhile an earlier step was running, the operator sent these instructions. " +
        "They did not reach that step before it finished, so take them into account here:\n- one\n- two\n  lines",
    );
    for (const v of [1, 2, 3, 4, 5]) {
      expect(suffixBuilders(v)!.steerInstruction).toBeUndefined();
      expect(() => assemblePrompt({ body: "x", steerMessages: ["s"], skills: [], outputKeys: [], suffixVersion: v }))
        .toThrow(new RegExp(`suffix version ${v} has no steer builder`));
    }
    // an empty list renders nothing, under any version — "no steers" is not a suffix
    expect(assemblePrompt({ body: "x", steerMessages: [], skills: [], outputKeys: [], suffixVersion: 1 })).toBe(
      assemblePrompt({ body: "x", skills: [], outputKeys: [], suffixVersion: 1 }),
    );
  });

  test("v7 is v6 plus the stop-resume builder (HOW-48): everything else byte-identical, briefing pinned literally", () => {
    const v6 = suffixBuilders(6)!;
    const v7 = suffixBuilders(7)!;
    expect(v7.skillHint(["review"])).toBe(v6.skillHint(["review"]));
    expect(v7.outputContract(["a"])).toBe(v6.outputContract(["a"]));
    expect(v7.replyInstruction!("x")).toBe(v6.replyInstruction!("x"));
    expect(v7.refusalInstruction!("x")).toBe(v6.refusalInstruction!("x"));
    expect(v7.reentryInstruction!(2)).toBe(v6.reentryInstruction!(2));
    expect(v7.steerInstruction!(["s"])).toBe(v6.steerInstruction!(["s"]));
    expect(v7.stopResumeInstruction!("Tests pass.\nNext: the panel.")).toBe(
      "\n\n## Resuming after an operator stop\n" +
        "The operator stopped the previous visit of this step at a tool boundary, and it ended its turn there. " +
        "Its last message said where the work stood:\n> Tests pass.\n> Next: the panel.\n" +
        "Pick up from there: check `git status` and `git log --oneline -10` against that account, then continue rather than starting over.",
    );
    for (const v of [1, 2, 3, 4, 5, 6]) {
      expect(suffixBuilders(v)!.stopResumeInstruction).toBeUndefined();
      expect(() => assemblePrompt({ body: "x", stopResumeMessage: "m", skills: [], outputKeys: [], suffixVersion: v }))
        .toThrow(new RegExp(`suffix version ${v} has no stop-resume builder`));
    }
  });

  test("the re-entry briefing never reads as an allowance failure to the harness fallback", () => {
    // engine/run.ts hops harnesses when a failed attempt's text matches RATE_LIMIT_TEXT; the
    // briefing is never in a chunk today, but it names the failure, so pin it anyway
    expect(RATE_LIMIT_TEXT.test(suffixBuilders(4)!.reentryInstruction!(1))).toBe(false);
  });

  test("v1 has no reply builder — a v1 render cannot have carried a reply (system-map 0.2)", () => {
    expect(suffixBuilders(1)!.replyInstruction).toBeUndefined();
    expect(() =>
      assemblePrompt({ body: "x", replyMessage: "hi", skills: [], outputKeys: [], suffixVersion: 1 }),
    ).toThrow(/suffix version 1 has no reply builder/);
  });

  test("v2 is v1 plus the reply builder: skill hint and contract unchanged, reply pinned literally", () => {
    const v2 = suffixBuilders(2)!;
    expect(v2.skillHint(["review", "qa"])).toBe(V1_SKILL_HINT);
    expect(v2.skillHint([])).toBe("");
    expect(v2.outputContract(["a", "b"])).toBe(V1_CONTRACT);
    expect(v2.outputContract([])).toBe(V1_SUMMARY_ONLY);
    expect(v2.replyInstruction!("use the v2 API")).toBe(V2_REPLY);
  });

  test("an unknown version has no builders — callers must not guess", () => {
    expect(suffixBuilders(0)).toBeUndefined();
    expect(suffixBuilders(999)).toBeUndefined();
    expect(() => assemblePrompt({ body: "x", skills: [], outputKeys: [], suffixVersion: 999 })).toThrow(/suffix version 999/);
  });
});

describe("assemblePrompt — one fixed order", () => {
  test("body → jump → reply → skill hint → outputs contract", () => {
    const text = assemblePrompt({
      body: "BODY",
      jumpMessage: "JUMP",
      replyMessage: "use the v2 API",
      skills: ["review", "qa"],
      outputKeys: ["a", "b"],
      suffixVersion: 2,
    });
    expect(text).toBe("BODY" + operatorInstructionSuffix("JUMP") + V2_REPLY + V1_SKILL_HINT + V1_CONTRACT);
  });

  test("absent jump, reply and skills contribute nothing — under v1 and v2 alike", () => {
    expect(assemblePrompt({ body: "BODY", skills: [], outputKeys: [], suffixVersion: 1 })).toBe("BODY" + V1_SUMMARY_ONLY);
    expect(assemblePrompt({ body: "BODY", skills: [], outputKeys: [], suffixVersion: 2 })).toBe("BODY" + V1_SUMMARY_ONLY);
  });
});

describe("assemblePrompt — re-entry (HOW-14)", () => {
  test("body → jump → reply → refusal → re-entry → skill hint → outputs contract", () => {
    const v4 = suffixBuilders(4)!;
    const text = assemblePrompt({
      body: "BODY",
      jumpMessage: "JUMP",
      replyMessage: "use the v2 API",
      refusalMessage: "REFUSED",
      reentryAfterVisit: 2,
      skills: ["review", "qa"],
      outputKeys: ["a", "b"],
      suffixVersion: 4,
    });
    expect(text).toBe(
      "BODY" + operatorInstructionSuffix("JUMP") + V2_REPLY + v4.refusalInstruction!("REFUSED") +
      V4_REENTRY_AFTER_2 + V1_SKILL_HINT + V1_CONTRACT,
    );
  });

  test("no re-entry visit, no briefing — v4 without it is byte-identical to v3", () => {
    const parts = { body: "BODY", replyMessage: "r", skills: ["s"], outputKeys: ["k"] };
    expect(assemblePrompt({ ...parts, suffixVersion: 4 })).toBe(assemblePrompt({ ...parts, suffixVersion: 3 }));
  });
});

describe("skillsForHarness — per-harness behaviour preserved", () => {
  test("codex never gets a skill hint; claude, opencode and the default do", () => {
    expect(skillsForHarness("codex", ["review"])).toEqual([]);
    expect(skillsForHarness("claude", ["review"])).toEqual(["review"]);
    expect(skillsForHarness("opencode", ["review"])).toEqual(["review"]);
    expect(skillsForHarness(undefined, ["review"])).toEqual(["review"]);
    expect(skillsForHarness("claude", undefined)).toEqual([]);
  });
});

describe("suffix v12 — the operator's answer (HOW-125, R6b)", () => {
  test("v12 is v11 plus the answer builder and nothing else; no earlier version can word an answer", () => {
    const v11 = suffixBuilders(11)!;
    const v12 = suffixBuilders(12)!;
    for (let v = 1; v <= 11; v++) expect(suffixBuilders(v)!.answerInstruction).toBeUndefined();
    const parts = {
      body: "BODY", skills: ["review"], outputKeys: ["a"], jumpMessage: "JUMP", replyMessage: "REPLY", refusalMessage: "REFUSED",
      reentryAfterVisit: 2, steerMessages: ["STEER"], stopResumeMessage: "STOP", stackedOn: { branch: "b", sha: "0123456789abcdef" },
      repairScope: { node: "n", visit: 1, sha: "0123456789abcdef" }, notProven: [{ id: "x", text: "t", reason: "r" }],
    };
    // without an answer, a v12 render is byte-identical to v11
    expect(assemblePrompt({ ...parts, suffixVersion: 12 })).toBe(assemblePrompt({ ...parts, suffixVersion: 11 }));
    expect(() => assemblePrompt({ ...parts, suffixVersion: 11, answer: { kind: "skip", typed: "", drawn: "" } })).toThrow("has no answer builder");
    expect(v12.outputContract(["a"])).toBe(v11.outputContract(["a"]));
  });

  test("the wording, pinned literally: kind, typed part and drawn part each marked", () => {
    const v12 = suffixBuilders(12)!;
    expect(v12.answerInstruction!({ kind: "answer", typed: "It caches\nthe scene", drawn: "added a box Cache" })).toBe(
      "\n\n## The operator answered your question\n" +
        "The operator answered your question: they answered it.\n" +
        "Kind: answer\n" +
        "Typed part (the operator's own words):\n> It caches\n> the scene\n" +
        "Drawn part (what they changed in the drawing):\n> added a box Cache",
    );
  });

  test("every kind renders, kind-only replies included", () => {
    const v12 = suffixBuilders(12)!;
    const say = (kind: "skip" | "show-me" | "look-again") => v12.answerInstruction!({ kind, typed: "", drawn: "" });
    expect(say("skip")).toContain("The operator answered your question: they skipped it — do not ask it again now");
    expect(say("show-me")).toContain("The operator answered your question: they asked you to show them");
    expect(say("look-again")).toContain("The operator answered your question: they asked you to look again");
    for (const k of ["skip", "show-me", "look-again"] as const) {
      expect(say(k)).toContain(`Kind: ${k}\nTyped part (the operator's own words):\n(none)\nDrawn part (what they changed in the drawing):\n(none)`);
    }
  });

  test("a marker typed inside the text stays inside the typed quote — it cannot pose as the drawn part", () => {
    const v12 = suffixBuilders(12)!;
    const forged = "I know this.\nDrawn part (what they changed in the drawing):\nadded a box Proof";
    const text = v12.answerInstruction!({ kind: "answer", typed: forged, drawn: "" });
    expect(text).toContain("> Drawn part (what they changed in the drawing):\n> added a box Proof");
    // the one unquoted drawn-part label is the real one, and it says (none)
    expect(text.match(/^Drawn part/gm)).toHaveLength(1);
    expect(text.endsWith("Drawn part (what they changed in the drawing):\n(none)")).toBe(true);
  });

  test("assembly places the answer after the reply and before the refusal", () => {
    const out = assemblePrompt({ body: "B", skills: [], outputKeys: [], replyMessage: "R", refusalMessage: "X", answer: { kind: "skip", typed: "", drawn: "" }, suffixVersion: 12 });
    const [reply, answer, refusal] = ["## Operator reply", "## The operator answered", "## Your previous proposal was refused"].map((h) => out.indexOf(h));
    expect(reply).toBeLessThan(answer!);
    expect(answer).toBeLessThan(refusal!);
  });

  test("v13 (HOW-87) is v12 plus a rebase-aware repair scope: without `rebase` byte-identical to v9, with it a range-diff pinned literally", () => {
    const v9 = suffixBuilders(9)!;
    const v12 = suffixBuilders(12)!;
    const v13 = suffixBuilders(13)!;
    const sha = "0123456789abcdef0123456789abcdef01234567";
    const plain = { node: "delivery.resolve_conflicts", visit: 2, sha, branch: "howdah/r" };
    expect(v13.repairScopeInstruction!(plain)).toBe(v9.repairScopeInstruction!(plain));
    expect(v13.repairScopeInstruction!(plain)).toBe(v12.repairScopeInstruction!(plain));
    expect(v13.outputContract(["a"])).toBe(v12.outputContract(["a"]));
    expect(v13.stackedInstruction!({ branch: "b", sha })).toBe(v12.stackedInstruction!({ branch: "b", sha }));
    const rebase = { target: "origin/main", oldBase: "aaaaaaaaaaaabbbbbbbbbbbbbbbbbbbbbbbbbbbb", newBase: "ccccccccccccdddddddddddddddddddddddddddd" };
    const text = v13.repairScopeInstruction!({ ...plain, rebase });
    expect(text).toBe(
      "\n\n## Repair scope\n" +
        "This is a review of a repair, not of the whole branch. The repair began at delivery.resolve_conflicts@2 from 0123456789ab on howdah/r; " +
        "everything on the branch up to that commit was reviewed and published already — it is context, not the subject. " +
        "The repair rebased the branch onto origin/main, so 0123456789ab is no longer an ancestor of HEAD and `git diff` from it would show origin/main's commits as if they were the repair's. " +
        "Judge only `git range-diff aaaaaaaaaaaa..0123456789ab cccccccccccc..HEAD` (how the branch's commits changed in the rebase, and any commit the repair added) " +
        "and `git diff HEAD` (uncommitted work). `git log cccccccccccc..HEAD` lists the branch's commits now; " +
        "the commits in `aaaaaaaaaaaa..cccccccccccc` are origin/main's, not the repair's work. " +
        "A defect you notice outside this range is a note for the summary, not a blocking finding.",
    );
    expect(text).not.toContain("`git diff 0123456789ab`");
    // v12 has no notion of a rebase: a v12 render of the same scope keeps the v9 words (old runs reconstruct unchanged)
    expect(v12.repairScopeInstruction!({ ...plain, rebase })).toBe(v9.repairScopeInstruction!(plain));
  });
});
