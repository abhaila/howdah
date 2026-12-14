/**
 * Interactive `howdah reply <run>` (HOW-28 item 1) — the terminal half of HOW-27's agentic ask.
 *
 * A run parked on an AskUserQuestion (HOW-25) shows its options in the viewer; the terminal
 * used to take free text only, so answering from the CLI meant already knowing the options.
 * This draws the same shape the viewer's questionnaire and Claude Code's own terminal ask
 * have: each question's header, its text and numbered options; arrows move, 1–9 pick, Enter
 * confirms, Space toggles a multi-select, the last row is "Type something else" (because
 * "neither, do this instead" is a real answer), and several questions are asked one at a time.
 *
 * Why it is built the way it is:
 *   - NO DEPENDENCY. The repo's dependency rule (CLAUDE.md) admits five libraries, each for a
 *     part expensive to own; a numbered list in raw mode + ANSI is cheap to own.
 *   - THE MODEL IS core/ask.ts, END TO END. The questions come from `askQuestions(parked)` —
 *     the one reader of a question park — and the answer goes through `resolveReply` with
 *     `answers`, which `decideReply` validates with `validateAnswers` under the log lock and
 *     records as `answersToReplyText` prose. This file renders; it decides nothing, so a park
 *     that changed while the operator was choosing is refused by the engine's own words.
 *   - PURE CORE, THIN DRIVER. `decodeKeys` and `step` are pure functions, so the tests drive
 *     the whole thing with scripted keystrokes rather than a real terminal; `runAskTui` only
 *     wires them to a raw-mode input, and always restores the terminal (raw mode off, cursor
 *     shown, listener removed) on confirm, cancel or throw.
 *   - ONLY ON A TTY. cli/main.ts enters this only when stdin AND stdout are terminals, no text
 *     and no `--kind` were given, and the standing park is a question; every other call —
 *     piped, scripted, `reply <run> "Option B"` — is the unchanged text path.
 */
import { existsSync } from "node:fs";
import { join } from "node:path";
import { answersToReplyText, askQuestions, type AskAnswer, type UserQuestion } from "../core/ask";
import type { Graph } from "../core/graph";
import { resolveReply, type ReplyResult } from "../engine/control";
import { replayState } from "../engine/replay";
import { readLog } from "../log/write";

// ---- keys -------------------------------------------------------------------------------

export type Key =
  | { t: "up" }
  | { t: "down" }
  | { t: "enter" }
  | { t: "space" }
  | { t: "backspace" }
  | { t: "digit"; n: number }
  | { t: "ctrl-c" }
  | { t: "esc" }
  | { t: "char"; c: string };

/**
 * Raw-mode bytes → keys. Arrows come as CSI (`ESC [ A`) or, in application cursor mode, SS3
 * (`ESC O A`); any other escape sequence (left/right, function keys) is consumed and ignored
 * so its bytes never arrive as typed text. A lone ESC is the Esc key. `\r\n` is one Enter.
 */
export function decodeKeys(chunk: string): Key[] {
  const keys: Key[] = [];
  const s = chunk;
  let i = 0;
  while (i < s.length) {
    const ch = s[i]!;
    if (ch === "\x1b") {
      const next = s[i + 1];
      if (next === "[") {
        // CSI: parameter/intermediate bytes, then one final byte in @–~
        let j = i + 2;
        while (j < s.length && !/[@-~]/.test(s[j]!)) j++;
        const final = s[j];
        if (final === "A") keys.push({ t: "up" });
        else if (final === "B") keys.push({ t: "down" });
        i = j + 1;
        continue;
      }
      if (next === "O" && i + 2 < s.length) {
        const final = s[i + 2];
        if (final === "A") keys.push({ t: "up" });
        else if (final === "B") keys.push({ t: "down" });
        i += 3;
        continue;
      }
      keys.push({ t: "esc" });
      i += 1;
      continue;
    }
    if (ch === "\r") {
      keys.push({ t: "enter" });
      i += s[i + 1] === "\n" ? 2 : 1;
      continue;
    }
    if (ch === "\n") keys.push({ t: "enter" });
    else if (ch === "\x03") keys.push({ t: "ctrl-c" });
    else if (ch === "\x7f" || ch === "\b") keys.push({ t: "backspace" });
    else if (ch === " ") keys.push({ t: "space" });
    else if (ch >= "1" && ch <= "9") keys.push({ t: "digit", n: Number(ch) });
    else if (ch >= " ") {
      // printable — take a whole code point, so an emoji is one character, not two halves
      const cp = s.codePointAt(i)!;
      const c = String.fromCodePoint(cp);
      keys.push({ t: "char", c });
      i += c.length;
      continue;
    }
    // any other control byte is ignored
    i += 1;
  }
  return keys;
}

// ---- state ------------------------------------------------------------------------------

export interface TuiState {
  questions: readonly UserQuestion[];
  /** which question is being asked */
  index: number;
  /** row under the cursor: 0..options.length-1 are options, options.length is "something else" */
  cursor: number;
  /** multi-select: the labels toggled on, kept in option order */
  toggled: string[];
  mode: "list" | "text";
  text: string;
  answers: AskAnswer[];
  result?: { answers: AskAnswer[] } | { cancelled: true };
}

export const SOMETHING_ELSE = "Type something else";

export function initialState(questions: readonly UserQuestion[]): TuiState {
  return { questions, index: 0, cursor: 0, toggled: [], mode: "list", text: "", answers: [] };
}

const current = (s: TuiState): UserQuestion => s.questions[s.index]!;
const rowCount = (q: UserQuestion): number => q.options.length + 1;

/** record this question's answer and move to the next one, or finish */
function answer(s: TuiState, a: AskAnswer): TuiState {
  const answers = [...s.answers, a];
  if (s.index + 1 >= s.questions.length) return { ...s, answers, result: { answers } };
  return { ...s, answers, index: s.index + 1, cursor: 0, toggled: [], mode: "list", text: "" };
}

function toggle(s: TuiState, label: string): TuiState {
  const q = current(s);
  const on = s.toggled.includes(label) ? s.toggled.filter((l) => l !== label) : [...s.toggled, label];
  // option order, so the recorded answer reads the way the question listed it
  return { ...s, toggled: q.options.map((o) => o.label).filter((l) => on.includes(l)) };
}

/** one key → the next state. Pure: the tests drive it directly. */
export function step(s: TuiState, key: Key): TuiState {
  if (s.result) return s;
  if (key.t === "ctrl-c") return { ...s, result: { cancelled: true } };
  const q = current(s);
  const rows = rowCount(q);
  const other = q.options.length; // the "something else" row

  if (s.mode === "text") {
    switch (key.t) {
      case "esc": return { ...s, mode: "list", text: "" };
      case "backspace": return { ...s, text: [...s.text].slice(0, -1).join("") };
      case "char": return { ...s, text: s.text + key.c };
      case "digit": return { ...s, text: s.text + String(key.n) };
      case "space": return { ...s, text: s.text + " " };
      case "enter": {
        const typed = s.text.trim();
        if (typed === "") return s; // "I answered nothing" is a mis-press, not an answer
        return answer(s, { id: q.id, selected: q.multiSelect ? s.toggled : [], other: typed });
      }
      default: return s;
    }
  }

  switch (key.t) {
    case "esc": return { ...s, result: { cancelled: true } };
    case "up": return { ...s, cursor: (s.cursor - 1 + rows) % rows };
    case "down": return { ...s, cursor: (s.cursor + 1) % rows };
    case "digit": {
      const row = key.n - 1;
      if (row >= rows) return s;
      if (row === other) return { ...s, cursor: row, mode: "text" };
      const label = q.options[row]!.label;
      if (q.multiSelect) return toggle({ ...s, cursor: row }, label);
      return answer({ ...s, cursor: row }, { id: q.id, selected: [label] });
    }
    case "space": {
      if (!q.multiSelect || s.cursor === other) return s;
      return toggle(s, q.options[s.cursor]!.label);
    }
    case "enter": {
      if (s.cursor === other) return { ...s, mode: "text" };
      const label = q.options[s.cursor]!.label;
      if (q.multiSelect) return answer(s, { id: q.id, selected: s.toggled.length ? s.toggled : [label] });
      return answer(s, { id: q.id, selected: [label] });
    }
    default: return s;
  }
}

// ---- render -----------------------------------------------------------------------------

const BOLD = "\x1b[1m";
const DIM = "\x1b[2m";
const INVERSE = "\x1b[7m";
const RESET = "\x1b[0m";

/** wrap plain text to `width` columns (one column per code point — good enough for a list) */
function wrap(text: string, width: number, indent = ""): string[] {
  const w = Math.max(10, width);
  const out: string[] = [];
  for (const para of text.split("\n")) {
    let line = "";
    for (const word of para.split(/(\s+)/)) {
      if ([...line].length + [...word].length > w && line.trim() !== "") {
        out.push(line.trimEnd());
        line = indent + word.trimStart();
      } else line += word;
      while ([...line].length > w) {
        const cps = [...line];
        out.push(cps.slice(0, w).join(""));
        line = indent + cps.slice(w).join("");
      }
    }
    out.push(line.trimEnd());
  }
  return out;
}

/**
 * The current question as terminal lines (ANSI styled). Lines are wrapped to `cols` BEFORE
 * styling, so the driver knows exactly how many rows to move up to redraw.
 */
export function renderLines(s: TuiState, cols = 80): string[] {
  const q = current(s);
  const width = Math.max(20, cols - 1);
  const lines: string[] = [];
  const styled = (style: string, text: string, indent = "") => {
    for (const l of wrap(text, width, indent)) lines.push(style ? `${style}${l}${RESET}` : l);
  };
  if (s.questions.length > 1) styled(DIM, `Question ${s.index + 1} of ${s.questions.length}`);
  styled(BOLD, q.header);
  styled("", q.question);
  lines.push("");
  const other = q.options.length;
  for (let row = 0; row < rowCount(q); row++) {
    const here = row === s.cursor;
    const pointer = here ? "›" : " ";
    const label = row === other ? SOMETHING_ELSE : q.options[row]!.label;
    const mark = q.multiSelect && row !== other ? (s.toggled.includes(label) ? "[x] " : "[ ] ") : "";
    styled(here ? INVERSE : "", `${pointer} ${row + 1}. ${mark}${label}`, "     ");
    const description = row === other ? undefined : q.options[row]!.description;
    if (description) styled(DIM, `     ${description}`, "     ");
  }
  lines.push("");
  if (s.mode === "text") {
    styled("", `› ${s.text}`, "  ");
    styled(DIM, "enter send · esc back to the list");
  } else {
    styled(DIM, q.multiSelect
      ? "↑↓ move · 1-9 toggle · space toggle · enter confirm · esc cancel"
      : "↑↓ move · 1-9 pick · enter confirm · esc cancel");
  }
  return lines;
}

// ---- driver -----------------------------------------------------------------------------

export interface TuiInput {
  on(event: "data", listener: (chunk: Buffer | string) => void): unknown;
  off(event: "data", listener: (chunk: Buffer | string) => void): unknown;
  setRawMode?(mode: boolean): unknown;
  resume?(): unknown;
  pause?(): unknown;
}

export interface TuiIO {
  input: TuiInput;
  write(s: string): void;
  columns?: number;
}

const HIDE_CURSOR = "\x1b[?25l";
const SHOW_CURSOR = "\x1b[?25h";

/**
 * Ask the questions on `io`; the answers, or null when the operator cancelled. The terminal is
 * always handed back as it was found — raw mode off, cursor shown, listener removed.
 */
export function runAskTui(questions: readonly UserQuestion[], io: TuiIO): Promise<AskAnswer[] | null> {
  return new Promise<AskAnswer[] | null>((resolvePromise, reject) => {
    let state = initialState(questions);
    let drawn = 0;
    const draw = () => {
      const lines = renderLines(state, io.columns || 80);
      io.write(`${drawn > 0 ? `\x1b[${drawn}F` : ""}\x1b[J${lines.join("\n")}\n`);
      drawn = lines.length;
    };
    const finish = (value: AskAnswer[] | null, error?: unknown) => {
      io.input.off("data", onData);
      try { io.input.setRawMode?.(false); } catch { /* not a tty any more */ }
      io.input.pause?.();
      // leave the frame cleared: the caller prints the outcome in one line
      io.write(`${drawn > 0 ? `\x1b[${drawn}F` : ""}\x1b[J${SHOW_CURSOR}`);
      if (error !== undefined) reject(error);
      else resolvePromise(value);
    };
    const onData = (chunk: Buffer | string) => {
      try {
        for (const key of decodeKeys(typeof chunk === "string" ? chunk : chunk.toString("utf8"))) {
          state = step(state, key);
          if (state.result) break;
        }
        const r = state.result;
        if (r) finish("cancelled" in r ? null : r.answers);
        else draw();
      } catch (e) {
        finish(null, e);
      }
    };
    try {
      io.input.setRawMode?.(true);
      io.write(HIDE_CURSOR);
      draw();
      io.input.on("data", onData);
      io.input.resume?.();
    } catch (e) {
      finish(null, e);
    }
  });
}

// ---- the reply ----------------------------------------------------------------------------

/** the questions this run's standing park is asking, or null for any other park (or none) */
export function standingQuestions(runDir: string): UserQuestion[] | null {
  const path = join(runDir, "run.jsonl");
  if (!existsSync(path)) return null;
  const replayed = replayState(readLog(path));
  // replay's `parked` already drops asks a jump superseded; a finished run awaits nothing
  const ask = replayed.finished ? null : replayed.parked;
  const questions = askQuestions(ask);
  return questions && questions.length > 0 ? questions : null;
}

export type InteractiveReply =
  | { kind: "not-a-question" }
  | { kind: "cancelled" }
  | { kind: "replied"; result: ReplyResult; summary: string };

/**
 * Ask the standing question in the terminal and send the answer through the shared reply
 * rules. A cancel appends nothing. The answer is re-validated by `decideReply` under the log
 * lock against the park as it is THEN, so a park answered elsewhere meanwhile is refused.
 */
export async function interactiveReply(
  runDir: string,
  graphs: Record<string, Graph<any>>,
  io: TuiIO,
): Promise<InteractiveReply> {
  const questions = standingQuestions(runDir);
  if (!questions) return { kind: "not-a-question" };
  const answers = await runAskTui(questions, io);
  if (!answers) return { kind: "cancelled" };
  const summary = answersToReplyText(questions, answers);
  const result = resolveReply(runDir, { text: summary, answers }, { graphs });
  return { kind: "replied", result, summary };
}
