/**
 * HOW-28: the interactive `howdah reply` — driven by scripted keystrokes, never a real
 * terminal. The pure core (`decodeKeys`, `step`) is exercised directly; the driver is run over
 * a fake raw-mode input to prove the terminal is always handed back; and `interactiveReply`
 * is run end to end over a real run log, so the answer goes through the same `resolveReply`
 * the route and the text path use.
 */
import { describe, expect, test } from "bun:test";
import { EventEmitter } from "node:events";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { answersToReplyText, validateAnswers, type UserQuestion } from "../core/ask";
import { EventLog, readLog } from "../log/write";
import { decodeKeys, initialState, interactiveReply, renderLines, runAskTui, step, SOMETHING_ELSE, type TuiState } from "./ask-tui";

const single: UserQuestion = {
  id: "q0", header: "Approach", question: "Which approach?", multiSelect: false,
  options: [{ label: "Alpha", description: "the first" }, { label: "Beta" }, { label: "Gamma" }],
};
const multi: UserQuestion = {
  id: "q1", header: "Targets", question: "Which targets?", multiSelect: true,
  options: [{ label: "web" }, { label: "cli" }, { label: "engine" }],
};

/** feed raw keystroke bytes through decode + step, as the driver does */
function press(questions: UserQuestion[], ...chunks: string[]): TuiState {
  let s = initialState(questions);
  for (const c of chunks) for (const k of decodeKeys(c)) s = step(s, k);
  return s;
}
const answersOf = (s: TuiState) => (s.result && "answers" in s.result ? s.result.answers : undefined);
const UP = "\x1b[A", DOWN = "\x1b[B", ENTER = "\r", ESC = "\x1b", CTRL_C = "\x03", BS = "\x7f";
const strip = (s: string) => s.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, "");

describe("decodeKeys", () => {
  test("arrows in CSI and SS3 form, enter, digits, space, backspace, ctrl-c, esc", () => {
    expect(decodeKeys("\x1b[A\x1b[B\x1bOA\x1bOB")).toEqual([{ t: "up" }, { t: "down" }, { t: "up" }, { t: "down" }]);
    expect(decodeKeys("\r")).toEqual([{ t: "enter" }]);
    expect(decodeKeys("\r\n")).toEqual([{ t: "enter" }]);
    expect(decodeKeys("\n")).toEqual([{ t: "enter" }]);
    expect(decodeKeys("19")).toEqual([{ t: "digit", n: 1 }, { t: "digit", n: 9 }]);
    expect(decodeKeys(" \x7f\b\x03")).toEqual([{ t: "space" }, { t: "backspace" }, { t: "backspace" }, { t: "ctrl-c" }]);
    expect(decodeKeys("\x1b")).toEqual([{ t: "esc" }]);
  });

  test("several keys in one chunk, other escape sequences swallowed, printable text kept", () => {
    expect(decodeKeys("\x1b[C\x1b[1;5Da0é😀\x1b[B")).toEqual([
      { t: "char", c: "a" }, { t: "char", c: "0" }, { t: "char", c: "é" }, { t: "char", c: "😀" }, { t: "down" },
    ]);
  });
});

describe("single-select", () => {
  test("down down enter picks the third option", () => {
    expect(answersOf(press([single], DOWN, DOWN, ENTER))).toEqual([{ id: "q0", selected: ["Gamma"] }]);
  });
  test("a digit alone picks and confirms", () => {
    expect(answersOf(press([single], "2"))).toEqual([{ id: "q0", selected: ["Beta"] }]);
  });
  test("arrows wrap both ways, across the 'something else' row", () => {
    expect(press([single], UP).cursor).toBe(3); // the free-text row
    expect(answersOf(press([single], UP, UP, ENTER))).toEqual([{ id: "q0", selected: ["Gamma"] }]);
    expect(answersOf(press([single], DOWN, DOWN, DOWN, DOWN, ENTER))).toEqual([{ id: "q0", selected: ["Alpha"] }]);
  });
  test("a digit past the last row does nothing", () => {
    const s = press([single], "9");
    expect(s.result).toBeUndefined();
    expect(s.cursor).toBe(0);
  });
});

describe("multi-select", () => {
  test("1, 3, enter selects both, in option order", () => {
    expect(answersOf(press([multi], "3", "1", ENTER))).toEqual([{ id: "q1", selected: ["web", "engine"] }]);
  });
  test("space toggles the cursor's option; a second press clears it", () => {
    expect(press([multi], DOWN, " ").toggled).toEqual(["cli"]);
    expect(press([multi], DOWN, " ", " ").toggled).toEqual([]);
  });
  test("enter with nothing toggled takes the cursor's option", () => {
    expect(answersOf(press([multi], DOWN, ENTER))).toEqual([{ id: "q1", selected: ["cli"] }]);
  });
  test("a single-select never yields more than one label", () => {
    const s = press([single], " ", ENTER);
    expect(answersOf(s)).toEqual([{ id: "q0", selected: ["Alpha"] }]);
  });
});

describe("free text", () => {
  test("the last row by digit, typed text with a backspace, enter", () => {
    const s = press([single], "4", "neither, do X", BS, BS, ENTER);
    expect(answersOf(s)).toEqual([{ id: "q0", selected: [], other: "neither, do" }]);
  });
  test("the last row by arrows; digits and spaces are text there", () => {
    expect(answersOf(press([single], UP, ENTER, "use 2 of them", ENTER))).toEqual([{ id: "q0", selected: [], other: "use 2 of them" }]);
  });
  test("a blank enter is ignored", () => {
    const s = press([single], "4", "   ", ENTER);
    expect(s.result).toBeUndefined();
    expect(s.mode).toBe("text");
  });
  test("esc in text mode goes back to the list, not out", () => {
    const s = press([single], "4", "abc", ESC);
    expect(s.result).toBeUndefined();
    expect(s.mode).toBe("list");
    expect(s.text).toBe("");
  });
  test("multi-select keeps the toggled options beside the text", () => {
    expect(answersOf(press([multi], "2", "4", "and docs", ENTER))).toEqual([{ id: "q1", selected: ["cli"], other: "and docs" }]);
  });
  test("a question with no options is answered as text alone", () => {
    const open: UserQuestion = { id: "q2", header: "Name", question: "What name?", multiSelect: false, options: [] };
    expect(press([open], "1").mode).toBe("text");
    expect(answersOf(press([open], ENTER, "howdah", ENTER))).toEqual([{ id: "q2", selected: [], other: "howdah" }]);
  });
});

describe("several questions, one at a time", () => {
  test("only the first is drawn first; the second follows a confirm; both are answered", () => {
    let s = initialState([single, multi]);
    const first = strip(renderLines(s).join("\n"));
    expect(first).toContain("Question 1 of 2");
    expect(first).toContain("Which approach?");
    expect(first).not.toContain("Which targets?");
    for (const k of decodeKeys("2")) s = step(s, k);
    expect(s.result).toBeUndefined();
    const second = strip(renderLines(s).join("\n"));
    expect(second).toContain("Question 2 of 2");
    expect(second).toContain("Which targets?");
    for (const k of decodeKeys("13\r")) s = step(s, k);
    expect(answersOf(s)).toEqual([{ id: "q0", selected: ["Beta"] }, { id: "q1", selected: ["web", "engine"] }]);
  });
});

describe("cancel", () => {
  test("ctrl-c anywhere, or esc in the list, cancels", () => {
    expect(press([single], CTRL_C).result).toEqual({ cancelled: true });
    expect(press([single], "4", "abc", CTRL_C).result).toEqual({ cancelled: true });
    expect(press([single], ESC).result).toEqual({ cancelled: true });
  });
});

test("every answer the TUI can produce passes validateAnswers against the same questions", () => {
  // each script answers both questions: the single-select first, then the multi-select
  const scripts = [["2", ENTER], [DOWN, ENTER, "13\r"], ["4", "x", ENTER, "4", "y", ENTER], ["1", DOWN, " ", " ", "4", "y", ENTER], ["3", UP, UP, " ", ENTER]];
  for (const script of scripts) {
    const qs = [single, multi];
    const got = answersOf(press(qs, ...script));
    expect(got).toBeDefined();
    expect(validateAnswers(qs, got)).toEqual(got!);
  }
});

describe("render", () => {
  test("header, question, numbered labels with descriptions, the free-text row and the hint", () => {
    const text = strip(renderLines(initialState([single])).join("\n"));
    expect(text).toContain("Approach");
    expect(text).toContain("Which approach?");
    expect(text).toContain("› 1. Alpha");
    expect(text).toContain("the first");
    expect(text).toContain("2. Beta");
    expect(text).toContain("3. Gamma");
    expect(text).toContain(`4. ${SOMETHING_ELSE}`);
    expect(text).toContain("enter confirm");
    expect(text).not.toContain("Question 1 of");
  });
  test("multi-select marks, and the typing line in text mode", () => {
    expect(strip(renderLines(press([multi], "2")).join("\n"))).toContain("2. [x] cli");
    expect(strip(renderLines(press([multi], "2")).join("\n"))).toContain("1. [ ] web");
    expect(strip(renderLines(press([single], "4", "hi")).join("\n"))).toContain("› hi");
  });
  test("long text wraps to the width, so the redraw can count its rows", () => {
    const long: UserQuestion = { ...single, question: "word ".repeat(40).trim() };
    for (const line of renderLines(initialState([long]), 30)) expect([...strip(line)].length).toBeLessThanOrEqual(29);
  });
});

/** a fake raw-mode stdin that records what was done to it */
function fakeTerminal() {
  const input = Object.assign(new EventEmitter(), {
    raw: [] as boolean[],
    setRawMode(b: boolean) { this.raw.push(b); },
    resume() {},
    pause() {},
  });
  let out = "";
  return { io: { input, write: (s: string) => { out += s; }, columns: 80 }, input, out: () => out };
}

describe("runAskTui (the driver)", () => {
  test("confirm: raw mode on then off, cursor shown again, listener removed", async () => {
    const t = fakeTerminal();
    const p = runAskTui([single], t.io);
    expect(t.input.listenerCount("data")).toBe(1);
    t.input.emit("data", Buffer.from(DOWN));
    t.input.emit("data", Buffer.from(ENTER));
    expect(await p).toEqual([{ id: "q0", selected: ["Beta"] }]);
    expect(t.input.raw).toEqual([true, false]);
    expect(t.input.listenerCount("data")).toBe(0);
    expect(t.out().endsWith("\x1b[?25h")).toBe(true);
    expect(t.out()).toContain("\x1b[?25l");
  });
  test("ctrl-c resolves null and still restores the terminal", async () => {
    const t = fakeTerminal();
    const p = runAskTui([single, multi], t.io);
    t.input.emit("data", CTRL_C);
    expect(await p).toBeNull();
    expect(t.input.raw).toEqual([true, false]);
    expect(t.input.listenerCount("data")).toBe(0);
    expect(t.out().endsWith("\x1b[?25h")).toBe(true);
  });
});

/** a run parked mid-turn on an AskUserQuestion, as claude.ts awaitOperator writes it */
function questionRun(ask: unknown = { kind: "user-question", request_id: "r", tool_name: "AskUserQuestion", questions: [single, multi] }) {
  const home = mkdtempSync(join(tmpdir(), "howdah-ask-tui-"));
  const runDir = join(home, "runs", "r1");
  const path = join(runDir, "run.jsonl");
  const log = new EventLog(path);
  log.append({ type: "run-started", graph: "write-doc", inputs: { goal: "g", work: "w" }, pinned_prompts: {} } as never);
  log.append({ type: "node-started", node: "doc.draft", visit: 1, attempt_id: "doc.draft#1" } as never);
  log.append({ type: "attention-raised", node: "doc.draft", visit: 1, reason: "Which approach?", ask } as never);
  return { runDir, path };
}

describe("interactiveReply (end to end over a run log)", () => {
  test("scripted keys append exactly one resolution carrying the answers and their prose", async () => {
    const run = questionRun();
    const t = fakeTerminal();
    const p = interactiveReply(run.runDir, {}, t.io);
    await Bun.sleep(0);
    t.input.emit("data", "2");
    t.input.emit("data", "1");
    t.input.emit("data", "4");
    t.input.emit("data", "plus docs\r");
    const r = await p;
    expect(r.kind).toBe("replied");
    const answers = [{ id: "q0", selected: ["Beta"] }, { id: "q1", selected: ["web"], other: "plus docs" }];
    const reply = answersToReplyText([single, multi], answers);
    if (r.kind === "replied") {
      expect(r.result.ok).toBe(true);
      expect(r.summary).toBe(reply);
    }
    const resolved = readLog(run.path).filter((e) => e.type === "attention-resolved");
    expect(resolved).toEqual([expect.objectContaining({ node: "doc.draft", visit: 1, source: "operator", reply, answers })]);
  });

  test("a cancel appends nothing", async () => {
    const run = questionRun();
    const before = readFileSync(run.path, "utf8");
    const t = fakeTerminal();
    const p = interactiveReply(run.runDir, {}, t.io);
    await Bun.sleep(0);
    t.input.emit("data", "1\x1b");
    t.input.emit("data", ESC);
    expect((await p).kind).toBe("cancelled");
    expect(readFileSync(run.path, "utf8")).toBe(before);
  });

  test("a park that is not a question is left to the text path, and the terminal is untouched", async () => {
    const run = questionRun({ kind: "permission", tool_name: "Bash", input: { command: "ls" } });
    const t = fakeTerminal();
    expect((await interactiveReply(run.runDir, {}, t.io)).kind).toBe("not-a-question");
    expect(t.input.raw).toEqual([]);
    expect(t.out()).toBe("");
  });

  test("a park answered elsewhere while choosing is refused by the engine's own rule", async () => {
    const run = questionRun();
    const t = fakeTerminal();
    const p = interactiveReply(run.runDir, {}, t.io);
    await Bun.sleep(0);
    new EventLog(run.path).append({ type: "attention-resolved", node: "doc.draft", visit: 1, reply: "from the viewer", source: "operator" } as never);
    t.input.emit("data", "2");
    t.input.emit("data", "1\r");
    const r = await p;
    expect(r.kind).toBe("replied");
    if (r.kind === "replied") expect(r.result.ok).toBe(false);
    expect(readLog(run.path).filter((e) => e.type === "attention-resolved")).toHaveLength(1);
  });
});
