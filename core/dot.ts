/**
 * HOW-105 spike, promoted to core/ by HOW-133: a hand-written tokenizer and parser for the STRICT DOT subset a Howdah graph
 * is written in. No dependency (CLAUDE.md: a library is admitted only when it is expensive to
 * own and cheap to borrow, and ~200 lines of DOT is neither).
 *
 * The subset, and why each refusal exists:
 *   - exactly one `digraph <id> { … }` — a file is one graph, and only directed edges mean
 *     anything to the engine;
 *   - statements: graph attributes (`key=value` or `graph [k=v, …]`), node statements
 *     `id [k=v, …]`, and edge chains `a -> b -> c [k=v, …]`;
 *   - IDs are bare (`[A-Za-z_][A-Za-z0-9_]*`, or a number) or double-quoted with `\"` and `\\`
 *     escapes (HOW-135: `\\` is a backslash, so a value ending in one, or a script with a
 *     backslash-newline in it, can be written — core/graph-dot-write.ts writes every backslash
 *     doubled); a node id with a dot (`implementation.plan`) must be quoted, as DOT requires;
 *   - `//`, `/* … *\/` and line-start `#` comments.
 * Refused, each with file:line: `strict`, undirected `graph` / `--`, `subgraph` / `{` blocks,
 * ports (`a:n`), `node [...]` / `edge [...]` defaults (a default makes one line's meaning depend
 * on lines above it, which a reviewer of a diff cannot see), and HTML labels (`<…>`).
 *
 * This file knows nothing about Howdah: it produces an AST with a line on every item, and
 * graph-dot.ts gives the attributes their meaning. Node-free and import-free, so the browser
 * can parse a graph too.
 */

export class DotSyntaxError extends Error {
  constructor(readonly file: string, readonly line: number, readonly detail: string) {
    super(`${file}:${line}: ${detail}`);
  }
}

export interface DotAttr { key: string; value: string; line: number }
export interface DotNode { id: string; line: number; attrs: DotAttr[] }
export interface DotEdge { from: string; to: string; line: number; attrs: DotAttr[]; chainLength: number }
export interface DotGraph {
  id: string;
  line: number;
  attrs: DotAttr[];
  nodes: DotNode[];
  /** in file order; a chain `a -> b -> c` expands left to right */
  edges: DotEdge[];
}

type Tok =
  | { t: "id"; v: string; quoted: boolean; line: number }
  | { t: "punct"; v: "{" | "}" | "[" | "]" | "=" | ";" | "," | "->"; line: number }
  | { t: "eof"; line: number };

const BARE = /[A-Za-z_][A-Za-z0-9_]*/y;
const NUMERAL = /-?(?:\.[0-9]+|[0-9]+(?:\.[0-9]*)?)/y;

export function tokenize(src: string, file: string): Tok[] {
  const out: Tok[] = [];
  let i = 0;
  let line = 1;
  let lineStart = true;
  const fail = (msg: string): never => { throw new DotSyntaxError(file, line, msg); };
  while (i < src.length) {
    const c = src[i]!;
    if (c === "\n") { line++; i++; lineStart = true; continue; }
    if (c === " " || c === "\t" || c === "\r") { i++; continue; }
    if (c === "#" && lineStart) { while (i < src.length && src[i] !== "\n") i++; continue; }
    lineStart = false;
    if (c === "/" && src[i + 1] === "/") { while (i < src.length && src[i] !== "\n") i++; continue; }
    if (c === "/" && src[i + 1] === "*") {
      const startLine = line;
      i += 2;
      while (i < src.length && !(src[i] === "*" && src[i + 1] === "/")) { if (src[i] === "\n") line++; i++; }
      if (i >= src.length) throw new DotSyntaxError(file, startLine, "a /* comment is never closed");
      i += 2;
      continue;
    }
    if (c === '"') {
      const startLine = line;
      let v = "";
      i++;
      while (i < src.length && src[i] !== '"') {
        if (src[i] === "\\" && src[i + 1] === "\\") { v += "\\"; i += 2; continue; }
        if (src[i] === "\\" && src[i + 1] === '"') { v += '"'; i += 2; continue; }
        if (src[i] === "\\" && src[i + 1] === "\n") { line++; i += 2; continue; } // DOT line continuation
        if (src[i] === "\n") line++;
        v += src[i];
        i++;
      }
      if (i >= src.length) throw new DotSyntaxError(file, startLine, "a quoted string is never closed");
      i++;
      out.push({ t: "id", v, quoted: true, line: startLine });
      continue;
    }
    if (c === "<") fail("HTML labels (<…>) are not part of the strict subset — use a quoted string");
    if (c === "-" && src[i + 1] === ">") { out.push({ t: "punct", v: "->", line }); i += 2; continue; }
    if (c === "-" && src[i + 1] === "-") fail("`--` is an undirected edge — a Howdah graph is a digraph, use `->`");
    if (c === ":") fail("ports (`node:port`) are not part of the strict subset");
    if ("{}[]=;,".includes(c)) { out.push({ t: "punct", v: c as "{", line }); i++; continue; }
    BARE.lastIndex = i;
    const bare = BARE.exec(src);
    if (bare) { out.push({ t: "id", v: bare[0], quoted: false, line }); i += bare[0].length; continue; }
    NUMERAL.lastIndex = i;
    const num = NUMERAL.exec(src);
    if (num) { out.push({ t: "id", v: num[0], quoted: false, line }); i += num[0].length; continue; }
    fail(`unexpected character ${JSON.stringify(c)}${c === "." ? " — an id with a dot must be quoted" : ""}`);
  }
  out.push({ t: "eof", line });
  return out;
}

const keyword = (tok: Tok, word: string) => tok.t === "id" && !tok.quoted && tok.v.toLowerCase() === word;

export function parseDot(src: string, file: string): DotGraph {
  const toks = tokenize(src, file);
  let p = 0;
  const peek = (k = 0): Tok => toks[Math.min(p + k, toks.length - 1)]!;
  const next = (): Tok => toks[Math.min(p++, toks.length - 1)]!;
  const fail = (tok: Tok, msg: string): never => { throw new DotSyntaxError(file, tok.line, msg); };
  const describe = (tok: Tok) => tok.t === "eof" ? "the end of the file" : tok.t === "id" ? `"${tok.v}"` : `\`${tok.v}\``;
  const expect = (v: string): Tok => {
    const tok = next();
    if (tok.t !== "punct" || tok.v !== v) fail(tok, `expected \`${v}\`, found ${describe(tok)}`);
    return tok;
  };
  const id = (what: string): Extract<Tok, { t: "id" }> => {
    const tok = next();
    if (tok.t !== "id") return fail(tok, `expected ${what}, found ${describe(tok)}`);
    return tok;
  };

  const first = peek();
  if (keyword(first, "strict")) fail(first, "`strict` is not part of the subset — duplicate nodes and edges are refused anyway");
  if (keyword(first, "graph")) fail(first, "an undirected `graph` — a Howdah graph is a `digraph`");
  if (!keyword(first, "digraph")) fail(first, `a graph file starts with \`digraph <name> {\`, found ${describe(first)}`);
  next();
  const name = id("the graph's name");
  expect("{");

  const graph: DotGraph = { id: name.v, line: name.line, attrs: [], nodes: [], edges: [] };

  const attrList = (): DotAttr[] => {
    const attrs: DotAttr[] = [];
    expect("[");
    while (!(peek().t === "punct" && (peek() as { v: string }).v === "]")) {
      const k = id("an attribute name");
      expect("=");
      const v = id(`a value for ${k.v}`);
      attrs.push({ key: k.v, value: v.v, line: k.line });
      const sep = peek();
      if (sep.t === "punct" && (sep.v === "," || sep.v === ";")) next();
    }
    expect("]");
    return attrs;
  };

  for (;;) {
    const tok = peek();
    if (tok.t === "eof") fail(tok, "the digraph's `{` is never closed with `}`");
    if (tok.t === "punct" && tok.v === "}") { next(); break; }
    if (tok.t === "punct" && tok.v === ";") { next(); continue; }
    if (tok.t === "punct" && tok.v === "{") fail(tok, "anonymous `{ … }` blocks (subgraphs) are not part of the subset");
    if (tok.t !== "id") fail(tok, `expected a statement, found ${describe(tok)}`);
    const t = tok as Extract<Tok, { t: "id" }>;
    if (keyword(t, "subgraph")) fail(t, "subgraphs are not part of the subset — group steps with `class=` instead");
    if (keyword(t, "node") || keyword(t, "edge"))
      fail(t, `\`${t.v} [...]\` defaults are not part of the subset — write each attribute on the statement it belongs to`);
    if (keyword(t, "digraph") || keyword(t, "graph") && !(peek(1).t === "punct" && (peek(1) as { v: string }).v === "["))
      fail(t, "a file holds exactly one digraph");
    if (keyword(t, "graph")) { next(); graph.attrs.push(...attrList()); continue; }
    next();
    const after = peek();
    if (after.t === "punct" && after.v === "=") {
      next();
      const v = id(`a value for ${t.v}`);
      graph.attrs.push({ key: t.v, value: v.v, line: t.line });
      continue;
    }
    if (after.t === "punct" && after.v === "->") {
      const chain: Array<Extract<Tok, { t: "id" }>> = [t];
      while (peek().t === "punct" && (peek() as { v: string }).v === "->") { next(); chain.push(id("a node id after `->`")); }
      const attrs = peek().t === "punct" && (peek() as { v: string }).v === "[" ? attrList() : [];
      for (let k = 0; k + 1 < chain.length; k++)
        graph.edges.push({ from: chain[k]!.v, to: chain[k + 1]!.v, line: chain[k + 1]!.line, attrs, chainLength: chain.length - 1 });
      continue;
    }
    const attrs = after.t === "punct" && after.v === "[" ? attrList() : [];
    graph.nodes.push({ id: t.v, line: t.line, attrs });
  }
  const trailing = peek();
  if (trailing.t !== "eof") fail(trailing, "a file holds exactly one digraph; found more after its closing `}`");
  return graph;
}
