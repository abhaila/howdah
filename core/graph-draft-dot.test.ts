/**
 * HOW-136: a draft as the drafter writes it (graph.dot plus step files) reads into the
 * `{ spec, prompts, based_on, notes }` that graph.draft has always carried — and every way it can
 * be wrong is one sentence, a format error with its file and line. The fixtures are shared with
 * the fake-claude run (engine/executors/draft-graph.test.ts), which proves the same sentences
 * reach the repair turn and the park.
 */
import { describe, expect, test } from "bun:test";
import { readDraftFiles } from "./graph-draft-dot";
import { checkGraphDraft } from "./graph-spec";
import { CATALOG, FILES_EDGE_CASES, cleanDraft, cleanDraftFiles, materialiseFake, renamed, renamedFiles, withDotLine } from "./fixtures/graph-draft";

const deps = { knownPrompts: CATALOG.graphs.flatMap((g) => g.promptIds), materialise: materialiseFake };
const read = (v: unknown) => readDraftFiles(v, deps);
const problems = (v: unknown) => {
  const r = read(v);
  return r.ok ? [] : r.problems;
};

describe("readDraftFiles: the files the drafter wrote → the draft that is published", () => {
  test("the clean files draft reads as cleanDraft(), exactly", () => {
    expect(read(cleanDraftFiles())).toEqual({ ok: true, draft: cleanDraft() });
    expect(read(renamedFiles("quick-task"))).toEqual({ ok: true, draft: renamed("quick-task") });
  });

  test("what it reads passes checkGraphDraft — the parsed spec is what is judged", () => {
    const r = read(cleanDraftFiles());
    if (!r.ok) throw new Error(r.problems.join("\n"));
    expect(checkGraphDraft(r.draft, CATALOG, materialiseFake)).toEqual([]);
  });

  test("a copy is stored as { copyOf }, and the step's reads come from the copied text", () => {
    const r = read(cleanDraftFiles());
    if (!r.ok) throw new Error(r.problems.join("\n"));
    expect(r.draft.prompts["quick-review.work"]).toEqual({ copyOf: "quick-task.work" });
    const work = r.draft.spec.nodes.find((n) => n.id === "quick-review.work");
    expect(work).toMatchObject({ kind: "agent", reads: ["goal"], writes: ["summary"] }); // the text names context.goal
  });

  test("the draft as a JSON string is read the same", () => {
    expect(read(JSON.stringify(cleanDraftFiles()))).toEqual({ ok: true, draft: cleanDraft() });
  });

  test("copies may be left out or null when nothing is copied", () => {
    const d = cleanDraftFiles();
    d.files["work.md"] += "Do the work: {{ context.goal }}\n";
    for (const copies of [undefined, null]) {
      const r = read({ ...d, copies });
      if (!r.ok) throw new Error(r.problems.join("\n"));
      expect(r.draft.prompts["quick-review.work"]).toBe("Do the work: {{ context.goal }}\n");
    }
  });

  test("provenance typed into the draft's own graph.dot is dropped — it is the server's", () => {
    const d = withDotLine("permission_mode", '  permission_mode = auto\n  drafted_run = "someone-elses-run"\n  drafted_hash = "c53:00000000000000"');
    const r = read(d);
    if (!r.ok) throw new Error(r.problems.join("\n"));
    expect("drafted" in r.draft.spec).toBe(false);
    expect(r.draft).toEqual(cleanDraft());
  });

  for (const [name, c] of Object.entries(FILES_EDGE_CASES))
    test(`${name}: refused, saying so`, () => {
      const said = problems(c.draft());
      const whole = [...said, ...(said.length ? [] : checkAfter(c.draft()))];
      expect(whole.some((p) => p.includes(c.says))).toBe(true);
    });

  /** a draft that READS and is then refused by checkGraphDraft (the name is taken) */
  function checkAfter(v: unknown): string[] {
    const r = read(v);
    return r.ok ? checkGraphDraft(r.draft, CATALOG, materialiseFake) : [];
  }

  test("a format error is the compiler's own file:line sentence, and only that", () => {
    expect(problems(withDotLine("read_only=true", '  "quick-review.review" [prompt="review.md", readonly=true]'))).toEqual([
      expect.stringMatching(/^graph\.dot:13: unknown attribute "readonly"/),
    ]);
  });

  test("a copied file keeps its front matter's line numbers", () => {
    const d = cleanDraftFiles();
    d.files["work.md"] = "---\nid: quick-review.work\nwrites: [summary]\nwrote: nothing\n---\n";
    expect(problems(d)).toEqual([expect.stringMatching(/^work\.md:4: unknown front-matter key "wrote"/)]);
  });

  test("envelope problems are reported together", () => {
    const said = problems({ files: { "graph.dot": 3, "../x.md": "a", "sub/y.md": "b" }, copies: { "z.md": "quick-task.work" }, based_on: 7 });
    expect(said).toEqual([
      "graph.draft.files: `graph.dot` must be the file's text, as one string.",
      "graph.draft.files names `../x.md` — a draft holds `graph.dot` and step files called `<step>.md`, with no folders.",
      "graph.draft.files names `sub/y.md` — a draft holds `graph.dot` and step files called `<step>.md`, with no folders.",
      "graph.draft.copies names `z.md`, which is not one of the draft's step files. A copied step still has its file — its front matter, with no instructions under it.",
      "graph.draft.based_on must be the name of the catalog graph this draft starts from, or null.",
      "graph.draft.notes must be a short text saying what the draft changes and why.",
    ]);
  });

  test("a copy that cannot be read in full is refused with the reader's own sentence", () => {
    expect(readDraftFiles(cleanDraftFiles(), { ...deps, materialise: () => ({ ok: false, error: "cannot read it" }) })).toEqual({ ok: false, problems: ["cannot read it"] });
  });

  test("junk never throws", () => {
    for (const junk of [null, undefined, 3, [], "text", {}, { files: null }, { files: [] }, { files: {}, copies: [] }, { files: { "graph.dot": "" }, copies: { "a.md": 3 }, based_on: null, notes: "" }, { files: { "graph.dot": "digraph {" }, based_on: null, notes: "" }]) {
      const r = read(junk);
      expect(r.ok).toBe(false);
      if (!r.ok) expect(r.problems.length).toBeGreaterThan(0);
    }
  });
});
