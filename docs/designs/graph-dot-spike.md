# Spike: graphs as DOT plus Markdown prompt files (HOW-105)

**Question.** Can a graph be one DOT file plus one Markdown file per prompt, compiled to the
`GraphSpec` it already is? `GraphSpec` would stay the internal form. Only the way a graph is
written would change.

**Answer.** Yes. `quick-task` and `implement-ticket` both compile to exactly the `Graph` that
`graphs/spec-equivalence.test.ts` pins today. The parser is about 830 lines with no dependency,
and every error names a file and a line. Three facts about the built-ins do not fit cleanly, and
none of them is about DOT: read order is part of `graph_hash`, one declared read is not in the
prompt text (a second closed itself when HOW-15 landed), and includes hide reads. The
recommendation at the end is a **conditional go**.

Everything built here is in `tools/dot-spike/` (see its README). No production path imports it,
and no fixture was regenerated or edited.

## What was proved

| Graph | Compared against | Result |
|---|---|---|
| `quick-task` | `graphs/fixtures/pre-spec-shapes.json["quick-task"]` | `shapeOf` deep-equal; `validate()` passes; no blocking `specProblems`; the inline body is byte-identical to `prompts/quick-task.work.md` |
| `implement-ticket` | `graphs/fixtures/tracker-shapes.json["implement-ticket"]` | `shapeOf` deep-equal; `validate()` passes; the parsed spec deep-equals `graphs/implement-ticket.ts`'s `spec`, edge for edge in the same order (field descriptions and field order aside); probe_pr routes all five PR states where spec-equivalence says |

`implement-ticket` is compared against the **sibling** fixture on purpose. Its shape moved after
`pre-spec-shapes.json` was frozen (HOW-115 and HOW-117 feature additions, then HOW-15's
environment contract, then HOW-143's optional issue tracker). spec-equivalence holds it against
`tracker-shapes.json` today, and so does this spike. The test also re-checks the pre-spec
fixture's sha256 (`62659ca9…`), the same hash spec-equivalence pins.

## The format as built

`tools/dot-spike/graphs/quick-task/graph.dot`:

```dot
digraph "quick-task" {
  description = "TODO: one line on what this graph does"
  permission_mode = auto
  inputs = "goal"

  start        [shape=Mdiamond]
  "quick-task.work" [prompt="work.md"]
  done         [shape=Msquare, outcome=success]

  start -> "quick-task.work" -> done
}
```

`work.md`:

```markdown
---
id: quick-task.work
writes:
  summary: text sticky
---
Do the work. Goal: {{ context.goal }}

Return a summary of what you did.
```

### The DOT subset

- **One `digraph <id> { … }`.** Its id is the graph name, quoted because it is kebab-case.
- **Three kinds of statement:**
  - graph attributes (`key = value`, or `graph [ … ]`);
  - node statements (`id [k=v, …]`);
  - edge chains (`a -> b -> c [k=v]`).
- **IDs are bare or double-quoted.** A step id with a dot must be quoted, as DOT requires.
- **Comments** are `//`, `/* */`, or `#` at the start of a line.
- **Refused, each with file:line:**
  - `strict`;
  - undirected `graph` and `--`;
  - subgraphs and anonymous blocks;
  - ports;
  - HTML labels;
  - a second digraph;
  - `node [...]` and `edge [...]` defaults. A default makes one line's meaning depend on lines
    above it, and a reviewer reading a diff cannot see those lines.
- **A node is declared exactly once.** DOT would merge two statements; this format refuses the
  second. An edge never declares a node implicitly.

### What a statement means

| Written | Means |
|---|---|
| graph `description`, `inputs="a, b"`, `optional_inputs="feature=, qa_case="`, `permission_mode`, `cycle_start`, `entry` | the spec's own properties; inputs are text/sticky fields unless a writer says otherwise |
| `start [shape=Mdiamond]` + one edge out | the entry, Attractor-style; the marker is not a step (`entry=` is the alternative; giving both is refused) |
| `x [shape=Msquare, outcome=…, label=…]` | a Finish step |
| `prompt="x.md"` | an agent step; everything typed about it is in `x.md` |
| `run="probe:pr"` | a command step, with `reads="a, b"` and `writes="key:kind:scope[:a\|b], …"` |
| `worktree=create\|remove` | a worktree step, same `reads`/`writes` |
| `wait="5m"`, `backoff="…"` | a wait step |
| `max_visits`, `read_only`, `changes_files=false`, `browser`, `reviews_work_of`, `requires_acceptance`, `class`, `timeout_ms`, `label` (title), `pos="x,y"` | the step flags of the same names |

**Added by HOW-135**, so the format holds every spec the builder can produce:

| Written | Means |
|---|---|
| `"field:<key>" [shape=note, kind=…, scope=…, choices="a\|b", description="…"]` | one field of the registry, in order. With it, every other mention of a field may be a bare key, a field nothing writes can be declared, and an input keeps its own kind and scope |
| graph or agent step `harness`, `model`, `effort`, `permission_mode`, `max_turns`, `skills`, `turn_timeout_ms`, `stuck_detection`, `context_cap`, `tools_allow`, `tools_deny`, `diagnostics`, `context_retries` | the graph's agent defaults, or a step's own config. A value `parseAgentConfig` would drop is refused on its line |
| graph `drafted_run`, `drafted_hash`, `drafted_edited=true` | a drafted graph's provenance |
| `proposal="k"`, `base`, `decision`, `feedback`, `redesign_to` | an approval step |
| `parallel="a, b"`, `join`, `concurrency` | a parallel step |
| `requires="approve"` on an agent step | the approval it may not start before |
| `title=` on a Finish step | its title (`label=` stays its outcome label) |
| `writes="a, b"` on an agent step | its outputs, when two steps share one file and write differently (otherwise the file's `writes:`, which may now be a list of bare keys) |
| `\\` inside a quoted string | a backslash, so a value ending in one and a script with a backslash-newline can be written |
| a quoted operand in a condition: `k="yes, with changes"`, `k in ["a, b", c]` | a value with a comma, a space or a leading `=` |

**The step file.** Front matter gives:

- `id`: the prompt id the engine pins. It defaults to `<graph>.<step>`, the builder's own
  convention.
- `writes`: each output field's kind, scope and choices. A field is written `key: <kind> [<scope>]`,
  as an inline list (a choice), or as a block with `kind`, `scope`, `choices` and `description`.
- `reads`, optionally. See finding 1 below.

The body is the instructions. An **empty** body means the shared library prompt
`prompts/<id>.md`.

**Agent reads are derived, never declared from scratch.** The compiler runs `derivedReads` (that
is, `templateReads` plus `structuralReads`) over the body, with every `{{> include }}` expanded
exactly as pin time expands it. A front-matter `reads:` may reorder that list and add to it. It
may not drop a key: a missing key is an error that cites the body line using it, or names the
include it came through.

**One key has one kind and one scope.** If two steps write `review_verdict`, `acceptance` or
`verify.result`, they must agree. A disagreement is an error naming both files and lines. A
command can write a bare key (`writes="verify.result"`) when another step types it.

**After the spec is assembled**, the compiler runs the checks that already exist:
`parseGraphSpec`, the blocking half of `specProblems`, and `buildGraph(spec).validate()`. Each
problem is placed back on the line of the step it names. The messages are the builder's, so they
still say "Remove its outgoing rows in Branching". A production version would want
format-neutral wording.

## The condition grammar it needs

`condition="…"` on an edge. The attribute name is Attractor's. The grammar maps one to one onto
core's `Predicate`:

| Written | Predicate | Used by implement-ticket |
|---|---|---|
| `k=v` | `equals` | `review_verdict=pass`, `pr.state=MERGED` |
| `k!=v` | `not-equals` | — |
| `k in [a, b]` | `one-of` | — (improve-codebase's MERGED/CLOSED would use it) |
| `k is true` / `k is false` | `is-true` / `is-false` | `worktree.clean is true`, `repair.changed is false` |
| `k is empty` / `k is not empty` | `is-empty` / `is-not-empty` | — |
| `a.b.c=v` | the longest declared key that prefixes it (`a.b`), plus `path` (`c`) | `qa.result.status=pending` |
| no condition | the Otherwise | six edges |

- **Values may be quoted.** A value is typed by its field's kind (`coerceOperand`). A value the
  field can never hold is refused (`unmatchableOperand`), so `verdict=passed` fails at its line.
- **Order in the file is priority.** `compileEdges` turns order into weights, so no `weight=`
  attribute is accepted.
- **Refused on an edge:** `==` (with a hint to write `=`), a condition on a multi-edge chain, and
  `label=`. The label is derived from the condition, because the label is part of the shape.

## What does not fit

1. **Read order is part of `graph_hash`.** `shapeOf` keeps an agent step's `reads` in declared
   order, and `run-started.graph_hash` is a hash over the shape (HOW-90). `templateReads` sorts.
   For 14 of implement-ticket's 16 agent steps, the derived reads differ from the declared reads
   **only in order**. Derived reads alone would change the hash, and every live implement-ticket
   run would park `graph-changed` on its next resume. The spike keeps the order in front matter
   (`reads: [goal, work, …]`). That works, but 14 files then repeat what the body already says.
   Two options:
   - (a) keep ordered `reads:` for the built-ins only;
   - (b) make the shape order-insensitive for reads, which they are to the engine, and migrate
     the hash once. Pinned runs answer `--graph current` once, or `graph_hash` learns to sort
     before hashing, with a hash-version marker.

   (b) is the cleaner end state. Only quick-task matches exactly today.

   **Shipped as HOW-139 (option b, with the version marker).** Hash v2 sorts each step's reads;
   `run-started.graph_hash_version` records it, and a run is always compared at the version it
   started on, so no pinned run answers anything. The 14 ordered `reads:` lists are still in
   the spike's front matter; removing them waits on findings 2 and 4.

2. **Declared reads that are not in the prompt text.**
   - (c) `implementation.implement` declared `worktree.verify_command`, and its v2 body never
     named it (the HOW-44 comment called it headroom). HOW-15 (implementation.implement v3)
     names it, so this one closed while the spike was open: the compiler stopped reporting it
     with no change to the spike. That is the check working as intended.
   - (d) `delivery.publish` declares `acceptance` because of `disclosesAcceptance`: the engine
     hands that step the "Not proven by this run" list (suffix v11) because it reads `acceptance`
     and does not write it. `structuralReads()` covers only `requiresAcceptance`, not disclosure.

   The spike reports these as notes (`reads "…", which the instructions never name`), and the
   test pins exactly the one left, (d). Fix it with an explicit disclosure flag that
   `structuralReads` derives from, so the read stays derived. That is a deliberate shape change.

3. **Includes hide reads.** `implementation.local_review` and `delivery.review_repairs` get
   `verify.result` only through `{{> review._verify_result }}`. The compiler must expand includes
   to derive reads, so it needs the prompt library at compile time. The builder's HOW-60 rule
   refuses includes in local graphs for the same reason. A DOT graph that uses shared prompts
   either follows the built-ins' rule (includes allowed, expanded at compile and at pin) or the
   builder's rule (no includes). Both cannot be the default.

4. **Shared library prompts vs a prompt file per graph.** The ticket's model is one Markdown file
   per step, next to the DOT. But implement-ticket's prompts are shared: `delivery.*` with
   improve-codebase, implement-slice and implement-stacked, and `ticket.*` with improve-codebase.
   Copying 16 bodies into the graph directory would fork them, and the reviser and library
   (versions, outcomes, proposals) are keyed by prompt id. So the spike's step files are
   front matter only, and an empty body means `prompts/<id>.md`. That in turn trips the
   builder's ownership rule: a local graph may only file prompts under `<graph>.<step>`. All 16
   steps report it as a note. The rule is right for local graphs and wrong for built-ins.
   - Local and drafted graphs: inline bodies, ownership enforced.
   - Built-ins: library references.

5. **The closure conditions in `implement-slice` and `plan-feature`.** Their approval edges are
   hand-written `test` functions labelled `slice.approval == 'approved'` while testing
   `.outcome === "approved"`, and `plan-feature`'s `worktree.clean` edge is labelled just
   `worktree.clean`. A path predicate labels itself `slice.approval.outcome == 'approved'`, and
   the label is in the shape (and so in `graph_hash`). Neither graph can be expressed today
   without one of two changes:
   - a `label=` override on conditional edges, which re-admits a label that can lie about its
     test;
   - a deliberate re-label that moves both fixtures' entries and migrates pinned runs.

   They also contain `approval` steps, which this spike's format does not support yet. The
   attribute set would be `proposal=`, `base=`, `decision=`, `feedback=` and `redesign_to=`.

6. **Graphs that are code.** `implement-slice` builds its delivery half from `deliveryGraph()`,
   and `implement-stacked` is `stackedFrom(implement-ticket)`, a spec transform. DOT has no call.
   implement-ticket already inlines its delivery half (the 2026-10-11 decision), so DOT adds no
   duplication there. The two derived graphs would stay TypeScript, or the transform would be
   applied to a parsed spec at load time.

7. **Cost to the builder.** The builder writes a `.ts` module today (`graphs/builder.ts`). Writing
   DOT needs one canonical layout, so that save → reload → save is byte-stable and a diff in a PR
   shows only what changed:
   - graph attributes in a fixed order;
   - the start marker;
   - nodes in spec order, attributes in a fixed order, `pos="x,y"` last;
   - edges one per line in spec order, with chains never written;
   - `drafted` provenance as graph attributes.

   Each step file is front matter (`id` only when it is not `<graph>.<step>`, then `writes`) plus
   the body. Expect about 150 lines for the writer plus a parse → write → parse round-trip test
   over every spec the builder can produce. The hard part is not the writer but finding 1: the
   builder must not emit `reads:`, so it needs (b).

8. **Field metadata is split between two places.** An agent's fields are typed in its step file,
   and a command's fields in a `writes=` attribute. A field that only a command writes
   (`pr.state`, with six choices) is typed on one long DOT line. Inputs default to text/sticky. A
   reader looking for "what is `verify.result`" has to grep. A graph-level `fields.md` (or a
   `field` statement) would centralise it, at the cost of a third place to look.

9. **Size.** `dot.ts` 183 lines, `frontmatter.ts` 106, `compile.ts` 540: about 830 lines with no
   dependency. The DOT for implement-ticket is 87 lines against 329 for the `.ts`. The `.ts` is
   mostly a header comment, but its spec literal is about 140 lines.

## Benefits confirmed

- **Loading runs no code.** Today `graphs/local.ts` imports a local graph's `.ts` (code execution
  inside the viewer) through a copy in a fresh temp dir, to dodge Bun's module cache. Parsing a
  file needs neither, and the tsc gate (`graphs/typecheck.ts`) becomes unnecessary for DOT graphs.
- **Errors give the file and line**, for every failure the tests list: syntax, unknown attribute,
  undeclared condition key, unmatchable operand, missing prompt file, an unlisted read (citing
  the body line, or the include it came through), conflicting field kinds (both locations),
  duplicate step, unknown edge endpoint, front-matter mistakes, and validator problems located on
  the step's line.
- **Field types in front matter feed HOW-102** (the outputs check against field kinds and
  choices) with no extra declaration.
- **Pinning the graph directory at run start**, beside `graph.json`, would complete HOW-90's pin:
  a run could resume on the exact text it started from, not only a rebuilt spec.

## Attractor

The StrongDM Attractor spec (<https://github.com/strongdm/attractor>, `attractor-spec.md`) is
licensed Apache-2.0, checked on 2026-12-14. This spike borrows only names: the attribute name
`condition`, and Graphviz's own `Mdiamond`/`Msquare` shapes for start and finish. It copies none
of the spec's wording. Attractor's `goal_gate` and `model_stylesheet` were not needed by either
graph. Their Howdah counterparts would be `requiresAcceptance` and graph `defaults`/tuning, and
they are left to the follow-ups.

## Recommendation: conditional GO

**Go for local and drafted graphs.** There, the format removes code execution from loading,
reads better in a PR, and is easier for the draft-graph agent to emit than a `GraphSpec` inside
TypeScript. None of findings 1–5 applies to them: their reads are derived and sorted already,
they cannot include, and they own their prompts.

**Hold the built-ins on `GraphSpec` literals** until three decisions are made:

- finding 1, the read order and `graph_hash`;
- finding 2, the disclosure read and the unused read;
- finding 4, library references against inline bodies.

Converting them before then either pins 14 hand-ordered `reads:` lists in front matter or breaks
every live run's hash. Findings 5 and 6 mean `implement-slice`, `plan-feature` and
`implement-stacked` stay TypeScript in any case until a label policy exists.

## Follow-up tickets

Described here only. None has been created in Linear.

1. **Promote the parser to `core/` and load `.dot` graph directories in `graphs/local.ts`.**
   `$HOWDAH_HOME/graphs/<name>/graph.dot` sits beside `<name>.ts`. Inline bodies only, builder
   rules enforced, and no temp-dir import.
   **Landed as HOW-133:** the parser and compiler are `core/dot.ts`, `core/dot-frontmatter.ts`
   and `core/graph-dot.ts`; `tools/dot-spike/compile.ts` is now a wrapper that adds the prompt
   library for the two converted built-ins.
2. **A DOT writer for the builder, in one canonical layout.** Covers the layout in finding 7, plus
   a parse → write → parse round-trip test over every spec the builder can produce. The builder
   saves DOT for new graphs.
   **Landed as HOW-135:** the writer is `core/graph-dot-write.ts` (`graphDotFiles`, which
   compiles its own output and compares before anything is saved); `graphs/builder.ts` saves a
   new graph as a directory and keeps an existing `.ts` as `.ts`; the builder opens a DOT graph
   only when its files are byte for byte the standard layout. The format gained what the
   builder produces and the spike's two built-ins did not need — see "Added by HOW-135" under
   the statement table. Finding 8 is answered by the field lines.
3. **draft-graph emits DOT.** The draft agent writes a graph directory, not a `GraphSpec` JSON,
   and `checkGraphDraft` runs over the parsed spec.
   **Landed as HOW-136:** the drafter returns `{ files, copies, based_on, notes }`;
   `core/graph-draft-dot.ts` reads it in the outputs check and the step publishes the parsed
   `{ spec, prompts, based_on, notes }`, so the card, the review page and `core/draft-diff.ts`
   did not change. A copy stays in the envelope (`copies`), not in the format. A format error
   goes through the repair turn as `file:line`. Left: the catalog and a redraft's previous draft
   are still shown to the drafter as JSON, and the compiler reports one format error at a time.
4. **Decide the read-order and `graph_hash` policy.** Either an order-insensitive `reads` in
   `shapeOf`/`graph_hash` with a hash-version marker and a one-time migration, or keep ordered
   `reads:` for built-ins. This blocks converting any built-in.
5. **Make disclosure a structural read.** Add a flag that `structuralReads` derives `acceptance`
   from for `delivery.publish`. It is a deliberate sibling-fixture move. (The other undeclared
   read, `worktree.verify_command` on `implementation.implement`, was closed by HOW-15.)
6. **A label policy for closure conditions.** Either a `label=` override or a deliberate re-label
   (`slice.approval.outcome == 'approved'`) with fixture moves and pinned-run migration. Add
   `approval` step attributes to the format.
7. **Library references in the format, for built-ins.** An empty body means `prompts/<id>.md`, an
   explicit exemption from the ownership rule for built-ins, and a decision on includes.
8. **Migrate existing local graphs.** A one-shot `howdah graph export <name>` from `.ts` (spec
   graphs only) to a DOT directory, leaving the `.ts` until the operator removes it.
9. **Pin the graph directory at run start** (a HOW-90 follow-on). Copy `graph.dot` and its step
   files into the run dir next to `graph.json`, and rebuild from them for `--graph pinned`.
10. **Format-neutral problem wording.** `specProblems` messages name builder panes ("Branching").
    Give each problem a neutral sentence for file-based authoring.
