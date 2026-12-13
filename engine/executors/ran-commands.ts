/**
 * HOW-86: the shell commands an agent ran in ONE attempt, with everything each one printed.
 *
 * A "command" acceptance row used to pass on any two non-empty strings — a command and an
 * output — so an evaluator could cite a command it never ran and an output it made up. The
 * outputs check (core/acceptance.ts) now accepts the row only when it matches a call recorded
 * here, so this has to hold what the harness ACTUALLY reported, and all of it:
 *
 *   - it is fed from the AgentEvent stream, not the log — the log clips a call's input and its
 *     result to 400 characters (claude.ts / codex.ts / cursor.ts `chunk`), and a cited line from
 *     the middle of a long test run would read as invented;
 *   - it lives for the whole executor call, so the outputs-repair turn (a refused row gets one
 *     more turn on the same session) is judged against the commands of the whole attempt;
 *   - it identifies a shell call through `shellCommandOf` (adapter/tools.ts), the same per-harness
 *     table the HOW-35 classifier uses, so no harness's shape is known here.
 *
 * A claude tool_result whose content was an array of text blocks reaches the adapter as JSON;
 * the blocks' text is what the tool printed, so that is what is kept.
 */

import { shellCommandOf } from "../../adapter/tools";
import type { RanCommand } from "../../core/acceptance";

export class RanCommands {
  private readonly calls = new Map<string, { command: string; output: string }>();
  constructor(private readonly harness: string) {}

  /** a tool call started — remembered only when it is a shell command */
  call(id: string, name: string, input: unknown): void {
    const command = shellCommandOf(this.harness, name, input);
    if (command !== undefined) this.calls.set(id, { command, output: "" });
  }

  /** a tool call's result — the FULL content the adapter mapped */
  result(id: string, content: string): void {
    const c = this.calls.get(id);
    if (c) c.output += (c.output ? "\n" : "") + plainText(content);
  }

  list(): RanCommand[] {
    return [...this.calls.values()].map((c) => ({ ...c }));
  }
}

/** `[{type:"text",text:"…"}, …]` as JSON → the joined text; anything else unchanged */
function plainText(content: string): string {
  if (!content.startsWith("[")) return content;
  try {
    const blocks = JSON.parse(content) as unknown;
    if (!Array.isArray(blocks)) return content;
    const texts = blocks.flatMap((b) => (b && typeof b === "object" && typeof (b as { text?: unknown }).text === "string" ? [(b as { text: string }).text] : []));
    return texts.length ? texts.join("\n") : content;
  } catch {
    return content;
  }
}
