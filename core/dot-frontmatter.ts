/**
 * HOW-105 spike, promoted to core/ by HOW-133: the front matter of a DOT graph's step file, read
 * with a line on every value. Node-free and import-free, like dot.ts.
 *
 * Not YAML — the small subset a step's front matter needs, so no dependency and no YAML
 * surprises (`no` meaning false, `1.10` meaning 1.1):
 *   key: scalar                 every scalar is a string; quotes ('…' or "…") are stripped
 *   key: [a, b, c]              an inline list of scalars
 *   key:                        a block: either `- item` lines or `key: …` lines, indented
 *     child: …                  deeper than the parent (any amount, consistently)
 * Tabs are refused, as YAML refuses them. Everything else is a FrontMatterError with the line.
 */

export class FrontMatterError extends Error {
  constructor(readonly file: string, readonly line: number, readonly detail: string) {
    super(`${file}:${line}: ${detail}`);
  }
}

export type FmValue =
  | { kind: "scalar"; value: string; line: number }
  | { kind: "list"; items: Array<{ value: string; line: number }>; line: number }
  | { kind: "map"; entries: FmEntry[]; line: number };
export interface FmEntry { key: string; line: number; value: FmValue }

export interface PromptFile {
  /** the front matter as a map (empty when the file has none) */
  front: Extract<FmValue, { kind: "map" }>;
  /** everything after the closing `---`, byte for byte */
  body: string;
  /** the 1-based line the body starts on, so a reference in it can be cited */
  bodyLine: number;
}

/** Split `---\n…\n---\n` off the top and parse it. A file with no front matter is all body. */
export function readPromptFile(raw: string, file: string): PromptFile {
  if (!raw.startsWith("---\n")) return { front: { kind: "map", entries: [], line: 1 }, body: raw, bodyLine: 1 };
  const lines = raw.split("\n");
  const close = lines.indexOf("---", 1);
  if (close < 0) throw new FrontMatterError(file, 1, "the front matter's opening `---` has no closing `---`");
  const front = parseFrontMatter(lines.slice(1, close), file, 2);
  return { front, body: lines.slice(close + 1).join("\n"), bodyLine: close + 2 };
}

const unquote = (s: string) =>
  (s.startsWith('"') && s.endsWith('"') && s.length >= 2) || (s.startsWith("'") && s.endsWith("'") && s.length >= 2) ? s.slice(1, -1) : s;

function inline(raw: string, line: number, file: string): FmValue {
  const v = raw.trim();
  if (v.startsWith("{")) throw new FrontMatterError(file, line, "inline maps (`{ … }`) are not supported — write the keys on their own indented lines");
  if (v.startsWith("[")) {
    if (!v.endsWith("]")) throw new FrontMatterError(file, line, "an inline list opened with `[` is not closed with `]` on the same line");
    const inner = v.slice(1, -1).trim();
    return { kind: "list", line, items: inner === "" ? [] : inner.split(",").map((s) => ({ value: unquote(s.trim()), line })) };
  }
  return { kind: "scalar", value: unquote(v), line };
}

export function parseFrontMatter(lines: string[], file: string, firstLine: number): Extract<FmValue, { kind: "map" }> {
  type L = { indent: number; text: string; line: number };
  const items: L[] = [];
  lines.forEach((raw, i) => {
    const line = firstLine + i;
    if (raw.includes("\t")) throw new FrontMatterError(file, line, "a tab in the front matter — indent with spaces");
    const text = raw.replace(/\s+#.*$/, "").trimEnd();
    if (text.trim() === "" || text.trim().startsWith("#")) return;
    items.push({ indent: text.length - text.trimStart().length, text: text.trim(), line });
  });
  let p = 0;

  const block = (indent: number, parentLine: number): FmValue => {
    const head = items[p];
    if (!head || head.indent < indent) return { kind: "map", entries: [], line: parentLine };
    const level = head.indent;
    if (head.text.startsWith("- ") || head.text === "-") {
      const list: Extract<FmValue, { kind: "list" }> = { kind: "list", items: [], line: head.line };
      while (p < items.length && items[p]!.indent === level && items[p]!.text.startsWith("-")) {
        const it = items[p++]!;
        list.items.push({ value: unquote(it.text.slice(1).trim()), line: it.line });
      }
      if (p < items.length && items[p]!.indent > level)
        throw new FrontMatterError(file, items[p]!.line, "a list item cannot hold nested values in this subset");
      return list;
    }
    const map: Extract<FmValue, { kind: "map" }> = { kind: "map", entries: [], line: head.line };
    while (p < items.length && items[p]!.indent >= level) {
      const it = items[p]!;
      if (it.indent > level) throw new FrontMatterError(file, it.line, "this line is indented more than the keys beside it");
      const m = it.text.match(/^("[^"]*"|'[^']*'|[^:\s][^:]*?):(?:\s+(.*))?$/);
      if (!m || m[1] === undefined) throw new FrontMatterError(file, it.line, `expected \`key: value\`, found "${it.text}"`);
      const key = unquote(m[1]);
      if (map.entries.some((e) => e.key === key)) throw new FrontMatterError(file, it.line, `"${key}" is given twice`);
      p++;
      const rest = m[2]?.trim();
      const value = rest ? inline(rest, it.line, file) : block(level + 1, it.line);
      map.entries.push({ key, line: it.line, value });
    }
    return map;
  };

  const root = block(0, firstLine);
  if (p < items.length) throw new FrontMatterError(file, items[p]!.line, "this line is indented less than the front matter's first key");
  if (root.kind !== "map") throw new FrontMatterError(file, firstLine, "front matter must be `key: value` lines, not a list");
  return root;
}

export const entry = (m: Extract<FmValue, { kind: "map" }>, key: string) => m.entries.find((e) => e.key === key);
