/**
 * HOW-136 (HOW-132 item 3): a drafted graph as the drafter WRITES it — a graph directory given as
 * data — read into the `{ spec, prompts, based_on, notes }` that `graph.draft` has always carried.
 *
 * The drafter used to return a `GraphSpec` as JSON. It now returns what an operator would write
 * and what Save puts on disk (HOW-135): `graph.dot` plus one Markdown file per agent step.
 *
 *   { "files":    { "graph.dot": "…", "<step>.md": "…" },
 *     "copies":   { "<step>.md": "<a catalog prompt id>" },   optional
 *     "based_on": "<catalog graph>" | null,
 *     "notes":    "…" }
 *
 * ONLY HOW THE DRAFT IS WRITTEN CHANGES. The outputs check (engine/executors/outputs.ts
 * graphDraftProblem) calls `readDraftFiles` and PUBLISHES ITS RESULT in place of what the agent
 * wrote, so the log, the draft card, the review page, core/draft-diff.ts and Save read the same
 * value as before, and `checkGraphDraft` runs over the parsed spec unchanged.
 *
 * A COPY LIVES IN THE ENVELOPE, as `{ copyOf }` did: the DOT format has no way to say "this
 * step's instructions are that prompt's", and giving it one would change what every graph
 * directory may hold. A copied step's file is its front matter with no body; the copied text
 * (includes already expanded, as Save will write it) is placed under that front matter before
 * compiling, so the step's reads are derived from the text it will run — the rule for every DOT
 * graph, and what Save derives again (graphs/builder.ts saveVerdict). The stored body stays
 * `{ copyOf }`, so the read-only-copy rule and the diff still see a copy.
 *
 * PROVENANCE IS THE SERVER'S: a `drafted_run` typed into a draft's graph.dot is dropped here.
 *
 * A format error is the compiler's own `file:line: …` (core/graph-dot.ts reports the FIRST one);
 * envelope problems are all reported together. Never throws: the value is model output.
 *
 * Node-free, and NOT imported by graph-spec.ts (graph-dot.ts imports that; this sits above both).
 */
import { GRAPH_DRAFT_KEY } from "./catalog";
import { readPromptFile } from "./dot-frontmatter";
import { compileGraphDot, DOT_GRAPH_FILE, GraphDotError } from "./graph-dot";
import { draftMetaProblems, neutralSentence, unknownCopyProblem, type DraftBody, type GraphSpec, type MaterialiseBodies } from "./graph-spec";

/** what `graph.draft` carries once read — the shape checkGraphDraft judges and the log stores */
export interface ParsedDraft {
  spec: GraphSpec;
  prompts: Record<string, DraftBody>;
  based_on: string | null;
  notes: string;
}

export type DraftFilesResult = { ok: true; draft: ParsedDraft } | { ok: false; problems: string[] };

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
/** `graph.dot`, or a step file in the directory itself — never a path */
const isStepFile = (name: string) => name.endsWith(".md") && name.length > 3 && !name.includes("/") && !name.includes("\\") && !name.includes("..");

export function readDraftFiles(
  value: unknown,
  deps: { knownPrompts: readonly string[]; materialise: MaterialiseBodies },
): DraftFilesResult {
  const no = (...problems: string[]): DraftFilesResult => ({ ok: false, problems });
  let draft = value;
  if (typeof draft === "string") {
    try {
      draft = JSON.parse(draft);
    } catch (err) {
      return no(`${GRAPH_DRAFT_KEY} is not valid JSON: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  if (!isObj(draft))
    return no(`${GRAPH_DRAFT_KEY} must be an object { "files", "copies", "based_on", "notes" }, not ${Array.isArray(draft) ? "a list" : JSON.stringify(draft)}`);
  if (!("files" in draft) && "spec" in draft)
    return no(`${GRAPH_DRAFT_KEY} carries a "spec" — a draft is written as files now: "files" holding \`${DOT_GRAPH_FILE}\` and one .md file per agent step, not a GraphSpec.`);

  // ---- the envelope: every problem at once ------------------------------------------------
  const problems: string[] = [];
  const files: Record<string, string> = {};
  if (!isObj(draft.files)) problems.push(`${GRAPH_DRAFT_KEY}.files must be an object of file name → the file's text, holding \`${DOT_GRAPH_FILE}\` and one .md file per agent step.`);
  else {
    for (const [name, text] of Object.entries(draft.files)) {
      if (name !== DOT_GRAPH_FILE && !isStepFile(name))
        problems.push(`${GRAPH_DRAFT_KEY}.files names \`${name}\` — a draft holds \`${DOT_GRAPH_FILE}\` and step files called \`<step>.md\`, with no folders.`);
      else if (typeof text !== "string") problems.push(`${GRAPH_DRAFT_KEY}.files: \`${name}\` must be the file's text, as one string.`);
      else files[name] = text;
    }
    if (!(DOT_GRAPH_FILE in draft.files)) problems.push(`${GRAPH_DRAFT_KEY}.files has no \`${DOT_GRAPH_FILE}\` — the graph itself.`);
  }
  const copies: Record<string, string> = {};
  if (draft.copies !== undefined && draft.copies !== null) {
    if (!isObj(draft.copies)) problems.push(`${GRAPH_DRAFT_KEY}.copies must be an object of step file name → the catalog prompt id it copies.`);
    else
      for (const [name, target] of Object.entries(draft.copies)) {
        if (typeof target !== "string") {
          problems.push(`${GRAPH_DRAFT_KEY}.copies: \`${name}\` must name one prompt id from the catalog, as text.`);
          continue;
        }
        if (!isStepFile(name) || files[name] === undefined) {
          if (isObj(draft.files) && !(name in draft.files))
            problems.push(`${GRAPH_DRAFT_KEY}.copies names \`${name}\`, which is not one of the draft's step files. A copied step still has its file — its front matter, with no instructions under it.`);
          continue; // not a step file, or not text: said above
        }
        if (!deps.knownPrompts.includes(target)) {
          problems.push(neutralSentence(unknownCopyProblem(name, target)));
          continue;
        }
        let body: string | undefined;
        try {
          body = readPromptFile(files[name]!, name).body;
        } catch {
          body = undefined; // broken front matter: the compiler reports it, with its line
        }
        if (body !== undefined && body.trim() !== "")
          problems.push(`\`${name}\` has instructions and is also a copy of \`${target}\` — one or the other. Leave the file's body empty to copy, or drop it from "copies".`);
        else copies[name] = target;
      }
  }
  problems.push(...draftMetaProblems(draft));

  let texts: Record<string, string> = {};
  if (Object.keys(copies).length) {
    const read = deps.materialise(Object.fromEntries(Object.entries(copies).map(([name, target]) => [name, { copyOf: target }])));
    if (read.ok) texts = read.texts;
    else problems.push(read.error);
  }
  if (problems.length) return no(...problems);

  // ---- a copy's text goes under its file's front matter, whose lines keep their numbers -----
  const filled: Record<string, string> = { ...files };
  for (const name of Object.keys(copies)) {
    const raw = files[name]!;
    const head = raw.startsWith("---\n") ? `${raw.trimEnd()}\n` : "---\n---\n";
    filled[name] = head + (texts[name] ?? "");
  }

  let compiled;
  try {
    compiled = compileGraphDot(filled, { verdict: false });
  } catch (err) {
    if (err instanceof GraphDotError) return no(err.message);
    return no(`the draft's files could not be read: ${err instanceof Error ? err.message : String(err)}`);
  }

  const used = new Set(Object.values(compiled.promptFiles).map((p) => p.file));
  const unused = Object.keys(files).filter((name) => name !== DOT_GRAPH_FILE && !used.has(name));
  if (unused.length)
    return no(...unused.map((name) => `\`${name}\` is in the draft, but no step in \`${DOT_GRAPH_FILE}\` names it with prompt=. Remove the file, or give a step that prompt.`));

  const prompts: Record<string, DraftBody> = {};
  for (const [id, body] of Object.entries(compiled.bodies)) {
    const copied = copies[compiled.promptFiles[id]?.file ?? ""];
    prompts[id] = copied !== undefined ? { copyOf: copied } : body;
  }
  const { drafted: _serverOwned, ...spec } = compiled.spec;
  return { ok: true, draft: { spec, prompts, based_on: draft.based_on as string | null, notes: draft.notes as string } };
}
