import { describe, expect, test } from "bun:test";
import { findPersonal, localNames, scrub } from "./scrub";

const ctx = { names: ["jdoe", "Jane Doe", "Jane", "jane.doe"] };

describe("HOW-100 scrub", () => {
  test("home paths, emails, tokens, the Linear workspace and names are replaced", () => {
    const text = [
      "see /Users/jdoe/code/howdah/core/x.ts and /home/jdoe/.howdah/runs",
      "mail jane.doe@example.com",
      "token ghp_" + "a".repeat(36) + " and github_pat_" + "b".repeat(30) + " and sk-ant-" + "c".repeat(30),
      "Authorization: Bearer " + "d".repeat(24) + " api_key=" + "e".repeat(20),
      "https://linear.app/janes-place/issue/HOW-1",
      "Jane Doe wrote this; JDOE approved it",
    ].join("\n");
    const out = scrub(text, ctx);
    expect(out).toContain("~/code/howdah/core/x.ts");
    expect(out).toContain("~/.howdah/runs");
    expect(out).toContain("<email>");
    expect(out).toContain("linear.app/<workspace>/issue/HOW-1");
    expect(out).toContain("<user> wrote this; <user> approved it");
    expect(out.match(/<token>/g)?.length).toBe(5);
    expect(findPersonal(out, ctx)).toEqual([]);
    expect(findPersonal(text, ctx).length).toBeGreaterThan(5);
  });

  test("a name inside another word is left alone; scrubbing is idempotent", () => {
    expect(scrub("Janet and janelle", ctx)).toBe("Janet and janelle");
    const once = scrub("/Users/jdoe/x jane.doe@x.io", ctx);
    expect(scrub(once, ctx)).toBe(once);
  });

  test("localNames reads the machine and returns no empty or tiny names", () => {
    for (const n of localNames()) expect(n.length).toBeGreaterThanOrEqual(3);
  });
});
