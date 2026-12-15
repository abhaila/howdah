/**
 * HOW-51 — the default-FAIL acceptance contract: who may write it (the graph), what a write may
 * say (the outputs check), and what holds delivery (the gate's verdict).
 */
import { describe, expect, test } from "bun:test";
import { acceptanceProblem, asAcceptance, evidenceSources, latestAcceptance, notProven, unmetCriteria, unprovable, waivedCriteria, type AcceptanceRow } from "./acceptance";
import { defineGraph } from "./graph";
import { FakeLog } from "../web/slice.fixtures";

const row = (id: string, over: Partial<AcceptanceRow> = {}): AcceptanceRow => ({ id, text: `criterion ${id}`, source: "ticket", passes: false, evidence: null, ...over });
const SHOT = "evidence/implementation.evidence@1/01-index.png";
const RAN = [{ command: "bun test x", output: "bun test v1\n3 pass\n0 fail" }, { command: "curl x", output: "HTTP 200" }];
const ctx = { verify: { outcome: "pass" }, evidenceFiles: [SHOT], commands: RAN };

describe("the first list (the criteria step)", () => {
  test("all failing with no evidence is accepted", () => {
    expect(acceptanceProblem([row("ac-1"), row("ac-2", { source: "plan" })])).toBeNull();
  });
  test("a criterion that starts passing is refused — default-FAIL", () => {
    expect(acceptanceProblem([row("ac-1", { passes: true, evidence: { kind: "verify.result" } })])).toMatch(/starts as passing/);
    expect(acceptanceProblem([row("ac-1", { evidence: { kind: "verify.result" } })])).toMatch(/starts as passing/);
  });
  test("an empty list, a duplicate id, a blank text or a non-list is refused", () => {
    expect(acceptanceProblem([])).toMatch(/at least one/);
    expect(acceptanceProblem([row("a"), row("a")])).toMatch(/appears twice/);
    expect(acceptanceProblem([row("a", { text: " " })])).toMatch(/has no text/);
    expect(acceptanceProblem("done")).toMatch(/must be an array/);
  });
});

describe("a flip (the evaluator)", () => {
  const previous = [row("ac-1"), row("ac-2")];
  const flip = (evidence: AcceptanceRow["evidence"], c: object = ctx) =>
    acceptanceProblem([row("ac-1", { passes: true, evidence }), row("ac-2")], { previous, ...c });

  test("with no evidence is refused", () => {
    expect(flip(null)).toMatch(/names no evidence/);
  });
  test("on verify.result only when the tests passed in this run", () => {
    expect(flip({ kind: "verify.result" })).toBeNull();
    expect(flip({ kind: "verify.result" }, { ...ctx, verify: { outcome: "fail" } })).toMatch(/did not pass in this run \(outcome: fail\)/);
    expect(flip({ kind: "verify.result" }, { ...ctx, verify: { outcome: "not-checked" } })).toMatch(/did not pass/);
  });
  test("on a screenshot only when the evidence step captured that file", () => {
    expect(flip({ kind: "screenshot", file: SHOT })).toBeNull();
    expect(flip({ kind: "screenshot", file: "evidence/x@1/made-up.png" })).toMatch(/not one the evidence step captured/);
  });
  test("on a command only with the command AND the output it gave", () => {
    expect(flip({ kind: "command", command: "bun test x", output: "3 pass" })).toBeNull();
    expect(flip({ kind: "command", command: "bun test x", output: " " })).toMatch(/both the command and the output/);
  });
  describe("HOW-86: a command row must match a tool call this attempt made", () => {
    test("an output that is not in what the command printed is refused", () => {
      expect(flip({ kind: "command", command: "bun test x", output: "7 pass" })).toMatch(/cites output that is not in what "bun test x" printed — quote it verbatim/);
    });
    test("a command that was never run is refused", () => {
      expect(flip({ kind: "command", command: "bun test y", output: "3 pass" })).toMatch(/cites command "bun test y", which you did not run in this step/);
    });
    test("with no record of the step's tool calls it fails closed", () => {
      expect(flip({ kind: "command", command: "bun test x", output: "3 pass" }, { verify: ctx.verify })).toMatch(/cannot be checked: this step's tool calls were not available/);
    });
    test("an exact excerpt passes; whitespace may re-flow but no word may change", () => {
      expect(flip({ kind: "command", command: "bun test x", output: "3 pass 0 fail" })).toBeNull();
      expect(flip({ kind: "command", command: "  bun   test x ", output: "3 pass\n  0 fail" })).toBeNull();
      expect(flip({ kind: "command", command: "bun test x", output: "3 pass 1 fail" })).toMatch(/not in what/);
    });
    test("the output must come from THAT command, not another one", () => {
      expect(flip({ kind: "command", command: "bun test x", output: "HTTP 200" })).toMatch(/not in what/);
    });
    test("codex's `/bin/zsh -lc '…'` wrapper matches the command it ran, both ways", () => {
      const codex = { ...ctx, commands: [{ command: "/bin/zsh -lc 'grep -n foo x.ts'", output: "3: foo" }] };
      expect(flip({ kind: "command", command: "grep -n foo x.ts", output: "3: foo" }, codex)).toBeNull();
      expect(flip({ kind: "command", command: "bash -lc \"grep -n foo x.ts\"", output: "3: foo" }, codex)).toBeNull();
      expect(flip({ kind: "command", command: "grep -n foo x.ts", output: "7: bar" }, codex)).toMatch(/not in what/);
    });
    test("a wrapper whose argument switches quotes reads as the command the shell ran", () => {
      // The real case: run ie-4334-a-shared, implementation.local_review visits 1 and 2.
      const ran = `/bin/zsh -lc "git diff -M --shortstat origin/main\ngit diff -U0 origin/main | rg '"'^[+-]package'"'\nif git grep -n -F 'stytch.model.Pkce'; then exit 1; fi"`;
      const codex = { ...ctx, commands: [{ command: ran, output: "3 files changed" }] };
      const cited = `git diff -M --shortstat origin/main\ngit diff -U0 origin/main | rg '^[+-]package'\nif git grep -n -F 'stytch.model.Pkce'; then exit 1; fi`;
      expect(flip({ kind: "command", command: cited, output: "3 files changed" }, codex)).toBeNull();
      expect(flip({ kind: "command", command: cited.replace("Pkce", "Pkcx"), output: "3 files changed" }, codex)).toMatch(/did not run/);
    });
    test("backslash escapes inside a double-quoted wrapper are removed", () => {
      const codex = { ...ctx, commands: [{ command: String.raw`bash -lc "echo \"a b\" \$HOME"`, output: "a b" }] };
      expect(flip({ kind: "command", command: `echo "a b" $HOME`, output: "a b" }, codex)).toBeNull();
    });
  });
  describe("HOW-128: a leading `cd <this attempt's own cwd> &&` is not a different command", () => {
    // The real case: run implement-ticket-mxmghp9v, implementation.local_review visits 2 and 3.
    const CWD = "/Users/x/.howdah/repos/howdah/worktrees/implement-ticket-mxmghp9v";
    const GREP = `grep -n "QA run by this PR" prompts/delivery.publish_qa.md prompts/stacked.publish_qa.md`;
    const OUT = "prompts/delivery.publish_qa.md:12: QA run by this PR\nprompts/stacked.publish_qa.md:14: QA run by this PR";
    const reviewer = { ...ctx, cwd: CWD, commands: [{ command: GREP, output: OUT }] };
    const cite = (command: string, c: object = reviewer) => flip({ kind: "command", command, output: "prompts/delivery.publish_qa.md:12: QA run by this PR" }, c);

    test("the reviewer ran `grep -n …` and cited `cd <its cwd> && grep -n …`: accepted", () => {
      expect(cite(`cd ${CWD} && ${GREP}`)).toBeNull();
    });
    test("still fail-closed: no cwd, another dir, another separator, or a never-run command is refused", () => {
      expect(cite(`cd ${CWD} && ${GREP}`, { ...reviewer, cwd: undefined })).toMatch(/which you did not run/);
      expect(cite(`cd /some/other/dir && ${GREP}`)).toMatch(/which you did not run/);
      expect(cite(`cd ${CWD}/prompts && ${GREP}`)).toMatch(/which you did not run/);
      expect(cite(`cd ${CWD}; ${GREP}`)).toMatch(/which you did not run/);
      expect(cite(`cd ${CWD} || ${GREP}`)).toMatch(/which you did not run/);
      expect(cite(`cd ${CWD} && grep -n other prompts/x.md`)).toMatch(/which you did not run/);
      expect(cite(`cd ${CWD} && ${GREP}`, { ...reviewer, commands: undefined })).toMatch(/cannot be checked/);
    });
    test("the same path quoted, with a trailing slash, or the prefix on the RAN side is accepted", () => {
      expect(cite(`cd '${CWD}' && ${GREP}`)).toBeNull();
      expect(cite(`cd "${CWD}" && ${GREP}`)).toBeNull();
      expect(cite(`cd ${CWD}/ && ${GREP}`)).toBeNull();
      expect(cite(GREP, { ...reviewer, commands: [{ command: `cd ${CWD} && ${GREP}`, output: OUT }] })).toBeNull();
    });
    test("combined with codex's `zsh -lc` wrapper", () => {
      expect(cite(`cd ${CWD} && ${GREP}`, { ...reviewer, commands: [{ command: `/bin/zsh -lc '${GREP}'`, output: OUT }] })).toBeNull();
    });
    test("only ONE leading prefix is stripped, and the output must still come from the matched command", () => {
      expect(cite(`cd ${CWD} && cd ${CWD} && ${GREP}`)).toMatch(/which you did not run/);
      expect(cite(`cd '${CWD}" && ${GREP}`)).toMatch(/which you did not run/);
      expect(flip({ kind: "command", command: `cd ${CWD} && ${GREP}`, output: "prompts/x.md:1: invented" }, reviewer)).toMatch(/not in what/);
    });
    test("a refusal quotes the closest command this step ran, so the repair turn can cite it exactly", () => {
      const ctx2 = { ...reviewer, commands: [{ command: "ls prompts", output: "a.md" }, { command: GREP, output: OUT }] };
      expect(cite(`cd /other && ${GREP}`, ctx2)).toContain(`the closest command you ran in this step is "${GREP}"`);
      expect(cite(`cd /other && ${GREP}`, { ...reviewer, commands: [] })).toMatch(/you ran no shell commands in this step/);
    });
  });
  test("on an unknown kind of evidence is refused", () => {
    expect(flip({ kind: "vibes" } as never)).toMatch(/unknown kind "vibes"/);
  });
  test("rows are never deleted or reworded, and a superseded one stays superseded", () => {
    expect(acceptanceProblem([row("ac-1")], { previous })).toMatch(/"ac-2" was removed/);
    expect(acceptanceProblem([row("ac-1", { text: "something easier" }), row("ac-2")], { previous })).toMatch(/was reworded/);
    const superseded = [row("ac-1", { superseded: true }), row("ac-2"), row("ac-3", { source: "plan" })];
    expect(acceptanceProblem(superseded, { previous })).toBeNull();
    expect(acceptanceProblem([row("ac-1"), row("ac-2"), row("ac-3")], { previous: superseded })).toMatch(/cannot be revived/);
  });
  test("a superseded row's stale pass is not judged — it no longer counts", () => {
    expect(acceptanceProblem([row("ac-1", { superseded: true, passes: true }), row("ac-2")], { previous })).toBeNull();
  });
});

describe("what holds delivery", () => {
  test("live criteria that neither pass nor were waived", () => {
    const rows = [row("a", { passes: true, evidence: { kind: "verify.result" } }), row("b"), row("c"), row("d", { superseded: true })];
    expect(unmetCriteria(rows, new Set(["c"])).map((r) => r.id)).toEqual(["b"]);
  });
  test("waivers and the latest list are folded from the log", () => {
    const log = new FakeLog();
    log.add({ type: "node-finished", node: "criteria", visit: 1, status: "succeeded", writes: { acceptance: [row("a")] } });
    log.add({ type: "node-finished", node: "review", visit: 1, status: "succeeded", writes: { acceptance: [row("a"), row("b")] } });
    log.add({ type: "node-finished", node: "review", visit: 2, status: "failed", writes: {} });
    log.add({ type: "acceptance-waived", criterion_id: "b", reason: "subjective", by: "operator" });
    expect(latestAcceptance(log.events)).toMatchObject({ node: "review", visit: 1 });
    expect(latestAcceptance(log.events)!.rows.map((r) => r.id)).toEqual(["a", "b"]);
    expect([...waivedCriteria(log.events).keys()]).toEqual(["b"]);
    expect(asAcceptance([{ id: 1 }])).toBeNull();
  });
});

describe("the graph's rules (core/graph.ts validate)", () => {
  type C = { goal: string; acceptance: unknown; out: string };
  const graph = (buildWrites: boolean, opts: { reviewReadOnly?: boolean; publishReads?: boolean } = {}) =>
    defineGraph<C>({
      name: "g", entry: "criteria", inputs: ["goal"],
      nodes: {
        criteria: { kind: "agent", prompt: "doc.draft", reads: ["goal"], writes: { acceptance: { scope: "sticky" } }, readOnly: true },
        build: { kind: "agent", prompt: "doc.draft", reads: ["goal"], writes: { out: { scope: "sticky" }, ...(buildWrites ? { acceptance: { scope: "sticky" } } : {}) } },
        review: { kind: "agent", prompt: "doc.review", reads: ["acceptance"], writes: { acceptance: { scope: "sticky" } }, ...(opts.reviewReadOnly === false ? {} : { readOnly: true as const }) },
        publish: { kind: "agent", prompt: "doc.draft", reads: opts.publishReads === false ? ["goal"] : ["goal", "acceptance"], writes: {}, requiresAcceptance: true },
        done: { kind: "terminal", outcome: "success" },
      },
      edges: [{ from: "criteria", to: "build" }, { from: "build", to: "review" }, { from: "review", to: "publish" }, { from: "publish", to: "done" }],
    });

  test("a legal contract validates", () => {
    expect(graph(false).validate().structural).toEqual([]);
  });
  test("a BUILD node that declares a write to acceptance fails Graph.validate()", () => {
    expect(graph(true).validate().structural).toContain(
      `node "build" writes "acceptance" but is not a read-only agent — only a read-only evaluator may set or flip acceptance criteria`,
    );
  });
  test("so does an evaluator that is not read-only", () => {
    expect(graph(false, { reviewReadOnly: false }).validate().structural.join("\n")).toMatch(/node "review" writes "acceptance" but is not a read-only agent/);
  });
  test("a node gated on the contract must read it", () => {
    expect(graph(false, { publishReads: false }).validate().structural).toContain(`node "publish" requires acceptance but does not read "acceptance"`);
  });
});

describe("HOW-59: how each criterion is checked", () => {
  const r = (id: string, check?: string, extra: Record<string, unknown> = {}) => ({ id, text: `t ${id}`, source: "plan", passes: false, evidence: null, ...(check ? { check } : {}), ...extra });

  test("check survives the read model, and an unknown one is refused", () => {
    expect(asAcceptance([r("ac-1", "tests")])![0]!.check).toBe("tests");
    expect(acceptanceProblem([r("ac-1", "tests"), r("ac-2", "after-publish")])).toBeNull();
    expect(acceptanceProblem([r("ac-1", "vibes")])).toContain('check "vibes"');
  });

  test("an absent check is legal — a run pinned on the v1 criteria prompt must not be refused", () => {
    expect(acceptanceProblem([r("ac-1")])).toBeNull();
  });

  test("a later write keeps each row's check, like its text", () => {
    expect(acceptanceProblem([r("ac-1", "command")], { previous: [r("ac-1", "tests")] })).toContain('changed its check from "tests" to "command"');
    expect(acceptanceProblem([r("ac-1")], { previous: [r("ac-1", "tests")] })).toContain('to "none"');
    expect(acceptanceProblem([r("ac-1", "tests")], { previous: [r("ac-1", "tests")] })).toBeNull();
  });

  test("an after-publish row never holds delivery; every other kind still does", () => {
    const rows = asAcceptance([r("a", "after-publish"), r("b", "tests"), r("c", "human"), r("d")])!;
    expect(unmetCriteria(rows, new Set()).map((x) => x.id)).toEqual(["b", "c", "d"]);
  });

  test("unprovable: only what THIS run could never produce evidence for", () => {
    const row = (check: string) => asAcceptance([r("x", check)])![0]!;
    const none = { verify: { outcome: "not-checked", reason: "no verify command" }, screenshots: { outcome: "not-checked", reason: "no preview" } };
    expect(unprovable(row("tests"), none)).toContain("no verify command");
    expect(unprovable(row("screenshot"), none)).toContain("no preview");
    expect(unprovable(row("screenshot"), { screenshots: { outcome: "failed" } })).toContain("evidence: failed");
    expect(unprovable(row("human"), {})).toBe("only a human can judge it");
    expect(unprovable(row("command"), none)).toBeNull();
    expect(unprovable(row("tests"), { verify: { outcome: "fail" } })).toBeNull(); // red is real, not unprovable
    expect(unprovable(row("tests"), {})).toBeNull(); // verify has not run yet: not decided
  });

  test("evidenceSources reads the latest verify and screenshot outcomes from the log", () => {
    const log = new FakeLog();
    log.add({ type: "node-finished", node: "verify.run", visit: 1, status: "succeeded", writes: { "verify.result": { outcome: "fail" } } } as never);
    log.add({ type: "node-finished", node: "verify.run", visit: 2, status: "succeeded", writes: { "verify.result": { outcome: "not-checked", reason: "why" } } } as never);
    log.add({ type: "node-finished", node: "implementation.evidence", visit: 1, status: "succeeded", writes: { "evidence.items": { outcome: "captured", items: [] } } } as never);
    expect(evidenceSources(log.events)).toEqual({ verify: { outcome: "not-checked", reason: "why" }, screenshots: { outcome: "captured" } });
  });
  describe("notProven (HOW-72): what the PR and the card disclose", () => {
    const row = (id: string, check?: string, extra: Record<string, unknown> = {}) =>
      ({ id, text: `text of ${id}`, source: "plan", passes: false, evidence: null, ...(check ? { check } : {}), ...extra });
    const none = { verify: { outcome: "not-checked", reason: "no verify command" }, screenshots: { outcome: "not-checked", reason: "no preview" } };

    test("excludes superseded, passing and waived rows; keeps after-publish rows", () => {
      const rows = asAcceptance([
        row("gone", "tests", { superseded: true }),
        row("ok", "command", { passes: true, evidence: { kind: "command", command: "x", output: "y" } }),
        row("waived", "human"),
        row("later", "after-publish"),
        row("open", "command"),
      ])!;
      expect(notProven(rows, new Set(["waived"]), {}).map((r) => r.id)).toEqual(["later", "open"]);
    });

    test("each row carries a plain-words reason", () => {
      const rows = asAcceptance([row("h", "human"), row("t", "tests"), row("s", "screenshot"), row("p", "after-publish"), row("c", "command"), row("old")])!;
      expect(notProven(rows, new Set(), none)).toEqual([
        { id: "h", text: "text of h", reason: "only a human can judge it" },
        { id: "t", text: "text of t", reason: "no tests ran in this run" },
        { id: "s", text: "text of s", reason: "no screenshot was captured" },
        { id: "p", text: "text of p", reason: "checked after publish" },
        { id: "c", text: "text of c", reason: "the reviewer found no evidence for it" },
        { id: "old", text: "text of old", reason: "the reviewer found no evidence for it" },
      ]);
    });

    test("a tests row whose suite ran red is not 'no tests ran' — unprovable() decides", () => {
      const rows = asAcceptance([row("t", "tests")])!;
      expect(notProven(rows, new Set(), { verify: { outcome: "fail" } })[0]?.reason).toBe("the reviewer found no evidence for it");
    });

    test("nothing to disclose when every live row passes or was waived", () => {
      const rows = asAcceptance([row("w", "human"), row("gone", "tests", { superseded: true })])!;
      expect(notProven(rows, new Set(["w"]), none)).toEqual([]);
    });
  });
});

describe("HOW-83: a weakened suite flips no tests row", () => {
  const row = (id: string, check: string | undefined, extra: Record<string, unknown> = {}) =>
    ({ id, text: `text of ${id}`, source: "plan", passes: false, evidence: null, ...(check ? { check } : {}), ...extra });
  const skipped = { kind: "skipped-test", file: "a.test.ts", detail: "1 test newly skipped" };
  // what verify:run publishes when the author skipped the failing test: green at HEAD, red at base
  const weakened = { outcome: "pass", output_tail: "", base: { outcome: "fail", commit: "b" }, integrity: { checked: true, base_commit: "b", findings: [skipped] } };
  const clean = { ...weakened, integrity: { checked: true, base_commit: "b", findings: [] } };
  const previous = [row("t", "tests"), row("c", "command")];
  const flip = (id: string, check: string, evidence: unknown) => [...previous.filter((r) => r.id !== id), row(id, check, { passes: true, evidence })];

  test("a tests row citing verify.result is refused, naming the finding", () => {
    const p = acceptanceProblem(flip("t", "tests", { kind: "verify.result" }), { previous, verify: weakened });
    expect(p).toContain('criterion "t" cites verify.result, but the test-integrity check found the suite weakened (1 test newly skipped in a.test.ts)');
    expect(p).toContain("the operator can waive it");
  });

  test("so is a tests row citing a command the evaluator ran itself", () => {
    const p = acceptanceProblem(flip("t", "tests", { kind: "command", command: "bun test", output: "12 pass" }), { previous, verify: weakened, commands: [{ command: "bun test", output: "12 pass" }] });
    expect(p).toContain('criterion "t" is a tests criterion, but the test-integrity check found the suite weakened');
  });

  test("a non-tests row may still flip on a command; a clean integrity check flips a tests row", () => {
    expect(acceptanceProblem(flip("c", "command", { kind: "command", command: "curl x", output: "200" }), { previous, verify: weakened, commands: [{ command: "curl x", output: "HTTP 200" }] })).toBeNull();
    expect(acceptanceProblem(flip("t", "tests", { kind: "verify.result" }), { previous, verify: clean })).toBeNull();
    // a verify result from before HOW-83 has no integrity at all: unchanged behaviour
    expect(acceptanceProblem(flip("t", "tests", { kind: "verify.result" }), { previous, verify: { outcome: "pass" } })).toBeNull();
  });

  test("the outputs check refuses the planted write, so the repair turn says the finding back", async () => {
    const { checkWrites } = await import("../engine/executors/outputs");
    const p = checkWrites({ acceptance: flip("t", "tests", { kind: "verify.result" }) }, { acceptance: previous, "verify.result": weakened });
    expect(p).toContain("1 test newly skipped in a.test.ts");
  });

  test("the row is disclosed with the findings as its reason", () => {
    const log = new FakeLog();
    log.add({ type: "node-finished", node: "verify.run", visit: 1, status: "succeeded", writes: { "verify.result": weakened } } as never);
    const sources = evidenceSources(log.events);
    expect(sources.verify).toEqual({ outcome: "pass", integrity: "1 test newly skipped in a.test.ts" });
    const rows = asAcceptance([row("t", "tests"), row("old", undefined), row("c", "command")])!;
    expect(notProven(rows, new Set(), sources).map((r) => r.reason)).toEqual([
      "the tests were weakened: 1 test newly skipped in a.test.ts",
      "the tests were weakened: 1 test newly skipped in a.test.ts",
      "the reviewer found no evidence for it",
    ]);
    // the waive flow is unchanged: a waived row is no longer disclosed, and --unprovable does not sweep it
    expect(notProven(rows, new Set(["t", "old"]), sources).map((r) => r.id)).toEqual(["c"]);
    expect(unprovable(rows[0]!, sources)).toBeNull();
  });
});

describe("HOW-85: on a bug ticket a tests row cites only the reproduction pair", () => {
  const row = (id: string, check: string | undefined, extra: Record<string, unknown> = {}) =>
    ({ id, text: `text of ${id}`, source: "plan", passes: false, evidence: null, ...(check ? { check } : {}), ...extra });
  const repro = (fail_to_pass: boolean) => ({
    required: true, files: ["t/repro.test.ts"], command: "bun test t/repro.test.ts",
    head: { outcome: "pass", exit_code: 0 }, base: fail_to_pass ? { outcome: "fail", exit_code: 1 } : { outcome: "pass", exit_code: 0 }, fail_to_pass,
  });
  const held = { outcome: "pass", output_tail: "", repro: repro(true) };
  const notHeld = { outcome: "pass", output_tail: "", repro: repro(false) };
  const previous = [row("t", "tests"), row("c", "command"), row("s", "screenshot")];
  const flip = (id: string, check: string, evidence: unknown) => [...previous.filter((r) => r.id !== id), row(id, check, { passes: true, evidence })];

  test("verify.result with a passing suite but no fail-to-pass is refused, quoting the pair", () => {
    const p = acceptanceProblem(flip("t", "tests", { kind: "verify.result" }), { previous, verify: notHeld });
    expect(p).toContain('criterion "t" is a tests criterion on a bug ticket, but the reproduction test did not fail at base and pass at HEAD');
    expect(p).toContain("`bun test t/repro.test.ts` at base: pass, at HEAD: pass");
  });

  test("a command citation on a tests row is refused even when the pair held", () => {
    const p = acceptanceProblem(flip("t", "tests", { kind: "command", command: "bun test", output: "ok" }), { previous, verify: held, commands: [{ command: "bun test", output: "ok" }] });
    expect(p).toContain("may cite only verify.result");
  });

  test("verify.result with fail-to-pass is accepted", () => {
    expect(acceptanceProblem(flip("t", "tests", { kind: "verify.result" }), { previous, verify: held })).toBeNull();
  });

  test("command and screenshot rows are unaffected", () => {
    expect(acceptanceProblem(flip("c", "command", { kind: "command", command: "curl x", output: "200" }), { previous, verify: notHeld, commands: [{ command: "curl x", output: "HTTP 200" }] })).toBeNull();
    expect(acceptanceProblem(flip("s", "screenshot", { kind: "screenshot", file: "e/1.png" }), { previous, verify: notHeld, evidenceFiles: ["e/1.png"] })).toBeNull();
  });

  test("no reproduction required (absent, or required:false never published): behaviour unchanged", () => {
    expect(acceptanceProblem(flip("t", "tests", { kind: "verify.result" }), { previous, verify: { outcome: "pass" } })).toBeNull();
    expect(acceptanceProblem(flip("t", "tests", { kind: "command", command: "bun test", output: "ok" }), { previous, verify: { outcome: "pass" }, commands: [{ command: "bun test", output: "ok" }] })).toBeNull();
    expect(acceptanceProblem(flip("t", "tests", { kind: "verify.result" }), { previous, verify: { outcome: "pass", repro: { required: false } } })).toBeNull();
  });

  test("the outputs check refuses the flip, so the row stays false and gets the repair turn", async () => {
    const { checkWrites } = await import("../engine/executors/outputs");
    const p = checkWrites({ acceptance: flip("t", "tests", { kind: "verify.result" }) }, { acceptance: previous, "verify.result": notHeld });
    expect(p).toContain("did not fail at base and pass at HEAD");
  });

  test("the unproven row reaches publish with the reproduction as its reason", () => {
    const log = new FakeLog();
    log.add({ type: "node-finished", node: "verify.run", visit: 1, status: "succeeded", writes: { "verify.result": notHeld } } as never);
    const sources = evidenceSources(log.events);
    expect(sources.verify?.repro).toBe("`bun test t/repro.test.ts` at base: pass, at HEAD: pass");
    const rows = asAcceptance([row("t", "tests"), row("old", undefined), row("c", "command")])!;
    expect(notProven(rows, new Set(), sources).map((r) => r.reason)).toEqual([
      "no reproduction test failed at base and passed at HEAD: `bun test t/repro.test.ts` at base: pass, at HEAD: pass",
      "no reproduction test failed at base and passed at HEAD: `bun test t/repro.test.ts` at base: pass, at HEAD: pass",
      "the reviewer found no evidence for it",
    ]);
    // a held pair is not a reason
    const ok = new FakeLog();
    ok.add({ type: "node-finished", node: "verify.run", visit: 1, status: "succeeded", writes: { "verify.result": held } } as never);
    expect(evidenceSources(ok.events).verify).toEqual({ outcome: "pass" });
  });
});
