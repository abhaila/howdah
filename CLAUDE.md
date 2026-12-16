# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## What this is

Howdah is a single-user harness that runs *graphs* of agent work (write documents, do
research, write code, review code) against locally-installed `claude` / `codex` CLIs on
subscription auth — plus a feedback-driven loop that proposes prompt revisions a human
accepts or rejects. `shaping.md` is the authoritative design document: requirements (R*),
shape parts (A*), decisions (D*/OV-*), and the task list (T1–T22). Source comments
reference those IDs — when a comment says "OV-1" or "T18", `shaping.md` explains why.

Runtime: **Bun** (TypeScript, ESM, no build step for server/CLI code). No framework beyond
React + Tailwind for the viewer, with FIVE deliberate exceptions. Three are admitted on the
same test — each buys a part that is expensive to own and cheap to borrow, its whole
dependency tree is small enough to name in a sentence, and it is confined to the files that
need it. The fourth, `@base-ui/react`, is the primitive layer's foundation and is a larger
commitment made on purpose; see the components section below for what moved onto it, what
deliberately did not, and why. The fifth, `@excalidraw/excalidraw`, is admitted the same way
as the fourth; its paragraph is below.

`@xyflow/react` (HOW-24) draws the graph builder's canvas. It is the library the ticket named
by reference, and it buys drag-to-connect with a live preview wire, edge hit-testing, pan/zoom
and marquee select. Its whole dependency tree is zustand, classcat and four d3 modules. It is
used under `web/app/builder/` and, read-only, in `web/app/graph-dag.tsx` (the run's Graph tab,
the Graphs screen, the draft review: the viewport — pan, zoom, minimap — and nothing that
edits). Its stylesheet is imported from `main.tsx` and never pasted into the three hand-written
sheets (see the CSS contract below).

`@dagrejs/dagre` (HOW-68) lays out that read-only picture: layers, crossing minimisation and
wires routed through the gaps, three algorithms each a paper long. Its whole dependency tree is
`@dagrejs/graphlib`, and it is imported ONLY by `web/app/lib/dag-layout.ts`, which hands the
picture plain boxes and points. `elkjs` was measured and refused: 1.5 MB minified against
49 KB, and asynchronous, so the picture would paint empty and then jump.

`@shadcn/react` (HOW-27) is the headless half of `components/ui/message-scroller.tsx` and
`components/ui/questionnaire.tsx`, which make the run's Chat pane read like an agentic chat —
a transcript that holds the reader's position through streaming output, and a harness question
asked one at a time with the options numbered. It is 20KB across three files with **zero
runtime dependencies** and `react` as its only peer: the `base`, `radix` and `aria` flavours of
`questionnaire.tsx` are byte-identical apart from the button import, which is the proof that
the primitive under them is not a primitives library. Neither of the two imports
`@base-ui/react` even now that it is installed — they need nothing from it. Both were pulled with `shadcn add` and are kept verbatim but for a documented
deviation each (message-scroller substitutes four `scrollbar-*` utilities and `inset-s-*` that
the vendored shadcn layer does not carry, and retargets two `Button` defaults onto howdah's own
variant vocabulary). `components.json` therefore names a `base-*` style, and `cn` comes with
them: `web/app/lib/utils.ts` keeps clsx+tailwind-merge for the twenty older primitives, and
consolidating onto `cn` belongs with the rest of that migration.

`@excalidraw/excalidraw` (HOW-110, HOW-114, the Feature Canvas) draws the feature picture. It
is admitted the way `@base-ui/react` was: as a larger commitment made on purpose. Its tree is
264 packages and 231 MB, most of it Mermaid, reachable only through the "More tools" menu
Howdah hides. It buys what React Flow cannot: freeform sketching, hand-drawn rendering, and
arrows that bind to shapes. Its limits are held by tests. It is imported ONLY by
`web/app/feature/excalidraw-host.tsx` (`css-contract.test.ts`), which is not part of the app
bundle: `buildApp` builds it as a separate bundle under `web/public/canvas/`, loaded by URL
from the Feature page (`web/app/feature/canvas-loader.tsx`), and shares the app's React
through a build-time shim (the loader publishes React on `globalThis.__howdahHost`; the app's
primitives arrive as a prop). So Excalidraw and the Radix it carries are confined to that
bundle, and app.js gains only the loader (`web/bundle-split.test.ts` compares it with a build
where the loader is a stub). Code splitting is deliberately not used: it hoisted shared modules
into the entry. Its stylesheet is never imported from JavaScript, because Bun would merge it
into app.css. `buildApp` copies it to `web/public/excalidraw/` with every font directory, and
the loader links it on mount, followed by Howdah's restyle `web/public/feature-canvas.css`.
Like React Flow's sheet, both stay outside the three scanned sheets, and the restyle paints
only with tokens. Its asset path (`window.EXCALIDRAW_ASSET_PATH`) points at that copy, so its
CDN font fallback never fires, and `tools/visual` fails any request that leaves 127.0.0.1.
Single keys belong to the canvas while it has focus (`data-keys="canvas"`,
`SUSPENDS_SINGLE_KEYS`). Howdah's chords still win (`isBoundChord`), and so does `b` (Bind as
box), which 0.18.1 binds to nothing. Esc unwinds one step per press before Howdah's layers
(FCD-12). Version 0.18.1 is pinned exactly, because the trim and the no-amber rules match its
markup. The status glyphs on Build are an HTML overlay positioned over the canvas, never scene
elements (`web/app/feature/overlay.test.tsx` proves the scene hash does not move), and the
props handed to `<Excalidraw>` must keep their identity across renders: it re-renders on a new
`UIOptions` object and raises `onChange` from every re-render, which looped through autosave.

`web/app/vendor/shadcn-tailwind.css` is shadcn's own Tailwind layer (`@utility`,
`@custom-variant`) that those two are written against — vendored rather than depended on,
because the package carrying it is the shadcn CLI: 310 packages for 16KB of CSS. It is
`@import`ed from `globals.css` because Tailwind has to process it, and it is deliberately NOT
in `css-contract.test.ts`'s scan list, for the same reason React Flow's sheet is not.

## Commands

```bash
bun install                      # required on a fresh clone (node_modules/ is gitignored)
bun test                         # whole suite (~3200 tests, 2–10 min by load) — bun:test, happy-dom preloaded via bunfig.toml
bun test engine/engine.test.ts   # one file — except web/app/css-contract.test.ts: verify the CSS
                                 # contract with a full `bun test`, never that file alone (a Bun.build
                                 # resolver bug can fail it in isolation; see its header)
bun test -t "resume"             # one test by name
bun run check                    # tsc --noEmit + prompt-id codegen staleness gate
bun prompts/codegen.ts           # regenerate core/prompt-ids.ts after adding/removing a prompt
bun run web                      # bundle the React app and serve the viewer on :4711
bun run watchdog                 # one watchdog tick (normally driven by launchd)
bun install/build.ts --target host   # HOW-141: build the installable binary into dist/ (host | all | <os>-<arch>)
HOWDAH_BINARY=dist/howdah-darwin-arm64 bun test install/binary.test.ts   # prove a built binary from an empty directory
```

`bun run check` shells out to `bunx tsc`, which runs under **node**, and TypeScript 7 needs
node ≥ 20. This machine has node 16 first on PATH, so the script fails with
`ERR_UNKNOWN_FILE_EXTENSION` until you do one of:

```bash
PATH="$HOME/.nvm/versions/node/v25.8.2/bin:$PATH" bun run check   # what shaping.md assumes
bun node_modules/typescript/lib/tsc.js --noEmit                   # typecheck only, via bun
```

CLI (from a checkout, invoke the entrypoint; the installed binary takes the same verbs as `howdah …`):

```bash
bun cli/main.ts --version                    # HOW-141: version and commit (baked into the binary; package.json + git here)
bun cli/main.ts web                          # HOW-141: serve the viewer (bundles the app first from a checkout; the binary serves its packed one)
bun cli/main.ts watchdog                     # HOW-141: one watchdog tick, so launchd needs no checkout
bun cli/main.ts run <graph> -i goal=... -i work=... --workspace <name> [--name <text>] [--parent <run-id>] [--model/--harness/--effort/...]
                                             # --name: display label only (HOW-18); the run id stays identity
                                             # --parent: which run launched this one (HOW-23); lineage only
bun cli/main.ts run plan-feature -i goal=... -i work=... -i child_graph=<local graph> --workspace <name>
                                             # child_graph: runs:launch starts that graph per slice, and its
                                             # derived <name>-stacked form for a slice with dependencies
bun cli/main.ts feature new <name> --workspace <w> [--workspace <w2>] --goal <text>
                                             # HOW-114: a Feature (a drawing that plans work across
                                             # one or more workspaces); prints its id and viewer URL
bun cli/main.ts feature launch <id> [--retry] # HOW-115: claim and start the approved revision's plan — the
                                             # same claimAndLaunchPlan Approve runs; --retry restarts a claim
                                             # whose run never started ("Launch did not start")
bun cli/main.ts setup                        # create $HOWDAH_HOME's layout (config.json, runs/, repos/, attention/)
                                             # HOW-142: on Linux it also installs the watchdog's systemd user timer
                                             # (watchdog/systemd.ts); skipped with a reason under HOWDAH_STUB or with no
                                             # usable `systemctl --user`
bun cli/main.ts runs | graphs | doctor       # HOW-142: on Linux doctor has a `notifications` row (notify-send) and a
                                             # `watchdog` row (the timer); macOS keeps `clickable notifications`
bun cli/main.ts reply <run-id> <text>        # answers the current ask, resumes if the runner died
bun cli/main.ts reply <run-id> [text] --kind skip|show-me|look-again   # HOW-125: answer an asking step's question without words
bun cli/main.ts reply <run-id>               # HOW-28: no text, on a terminal, while the run asks an AskUserQuestion:
                                             # pick the answer interactively (arrows, 1-9, Enter; cli/ask-tui.ts) —
                                             # piped/non-TTY and `reply <run> <text>` stay the text path
bun cli/main.ts resolve-effect <run-id> <effect> happened|not-happened [--node <n>]
                                             # HOW-3: attest to an ambiguous side effect, then resume
bun cli/main.ts resume|pause|abort <run-id>  # pause/abort also interrupt a PROVEN live runner mid-turn
                                             # HOW-121: abort ENDS the run, parked or live (run-finished aborted,
                                             # engine/control.ts abortRun — the route's own), and resume honours
                                             # a pending abort instead of clearing it
bun cli/main.ts resume <run-id> --graph pinned|current   # HOW-90: answer a graph-changed park — continue on the
                                             # graph the run started on, or migrate to the current one
bun cli/main.ts steer <run-id> <text> [--node <step>]   # HOW-47: say something to a live agent; lands at its next tool call
                                             # --node: which branch, when parallel steps are live (HOW-73)
bun cli/main.ts stop <run-id> [--node <step>]           # HOW-48: soft pause — the agent stops at its next tool call
bun cli/main.ts waive <run-id> <criterion> <reason>   # HOW-51: accept an unmet acceptance criterion, on the record (only needed on a gated graph or a pre-HOW-72 park)
bun cli/main.ts waive <run-id> --unprovable <reason> # HOW-59: waive every criterion this run cannot prove, at once
bun cli/main.ts jump <run-id> <node> [msg]   # move a dead run to a node, injecting an instruction
bun cli/main.ts up                           # supervisor: heartbeat + resume dead runs
bun cli/main.ts workspace add|add-github|remove|list|verify|setup|preview|user-settings|package-check|tracker
                                             # add <name> <path> [--verify "<cmd>"] [--tracker linear|github|none]: HOW-143,
                                             # a NEW workspace has no issue tracker unless told
                                             # tracker <name> [linear|github|none]: show or change it (doctor checks it)
                                             # setup <name> [<cmd>]: what installs deps in a fresh worktree;
                                             # build steps are TOLD it, Howdah does not run it (HOW-15)
                                             # preview <name> "<cmd>" --paths /,/x [--ready-when "<js>"] (HOW-52)
                                             # package-check <name> "<cmd>": exits 0 once this repo's package is out (HOW-57)
                                             # user-settings <name> on|off: agents load YOUR hooks/plugins/CLAUDE.md (HOW-55)
bun cli/main.ts new-graph <name> --kind doc|research|code|custom   # writes to $HOWDAH_HOME/graphs
bun cli/main.ts graph export <name>          # HOW-137: write a local .ts spec graph again as graphs/<name>/ (graph.dot + step
                                             # files, the builder's layout); the .ts and its prompts stay, so remove one of the two
bun cli/main.ts resume <run-id> --force      # break a runner lock whose holder is NOT this run's runner
bun cli/main.ts approve|send-feedback <run-id> [--proposal <id>]      # decide the current slice round
bun cli/main.ts comment <run-id> [--proposal <id>] <entity-id> <text> # pin a comment on a ghost
bun cli/main.ts redesign <run-id> <msg>      # re-extract and re-propose; msg also seeds the map
bun cli/main.ts map <dir> [--json]           # extract a system map standalone (map/cli.ts)
bun cli/main.ts metrics [--json]             # implement-slice vs implement-ticket value metrics
bun cli/main.ts report <run-id> [--out f.html]   # HOW-78: the run report, one self-contained HTML page
bun reviser/revise.ts <prompt-id>            # GEPA-style revision proposal → reviser/proposals/
bun reviser/revise.ts <_partial> --evidence-from <includer>      # partials need an includer's evidence
bun prompts/proposals.ts accept <path> [--override-eval "<reason>"] | reject <path> <reason>
                                             # same guards the UI uses; HOW-99: accept is held until a REAL A/B
                                             # (ab.ts --stamp, not HOWDAH_STUB) shows B no worse than A — the
                                             # override is recorded on the proposal and in the prompt's provenance
bun reviser/eval/delivery-publish.eval.ts --score-only --stamp   # stamp an eval score onto the proposal
bun reviser/eval/slice-propose.eval.ts --score-only              # proposer eval (spends tokens; no baseline yet)
bun reviser/eval/copilot.eval.ts --score-only   # HOW-126: a first co-pilot session over the S3 drawings (spends tokens)
bun reviser/eval/ab.ts --cases reviser/eval/cases/implement-ticket --a <variant> --b <variant> [--stamp <proposal>]
                                             # HOW-42 paired A/B: a variant is a prompt/proposal file or a JSON
                                             # agent-config overlay; HOWDAH_STUB=1 is a token-free dry run
                                             # HOW-100: --split heldout|train|all (a --stamp over golden cases
                                             # defaults to heldout); --repeat k pairs per-case pass rates
                                             # (permutation p + bootstrap CI); --rubric-labels <f> lets a
                                             # rubric gate only once kappa.ts says the judge is trusted
bun reviser/eval/mine.ts --workspace howdah    # HOW-100: re-mine reviser/eval/cases/golden from this repo's runs
bun reviser/eval/kappa.ts --labels <f.jsonl>   # HOW-100/HOW-129: judge–human Cohen's kappa (--template to start a file)
```

Env: `HOWDAH_HOME` (state root, default `~/.howdah`), `HOWDAH_STUB=1` (executors park
instead of spawning real agents — how tests and dry runs avoid spending tokens; it also implies
`HOWDAH_NOTIFY=off`), `HOWDAH_NOTIFY=off` (HOW-106: the OS notifier posts no banner; the ring is
still recorded, as `notified_via: "suppressed"`),
`HOWDAH_MODEL` (run-level model default), `HOWDAH_HARNESS` (run-level harness default, beats
config.json `defaultHarness`), `HOWDAH_PORT` (viewer port, default 4711),
`HOWDAH_LOG_FULLSYNC=off` (HOW-92: the log's control events take fsync instead of macOS's
F_FULLFSYNC; the test preload sets it, because the engine tests drive hundreds of steps),
`HOWDAH_AGENT_ENV_EXTRA` (HOW-80: comma-separated extra env names/`PREFIX_*` patterns passed to
every agent of a run; the test preload sets it to `FAKE_*` so the fakes still get their switches).

## Architecture

Data flow for one run:

```
graphs/<name>.ts  ──▶ Engine (engine/run.ts) ──▶ executor per node kind ──▶ claude/codex CLI
       │                    │                         │
   core/graph.ts       ContextStore              adapter/ (JSONL → AgentEvent)
   core/validate.ts    (core/context.ts)              │
                            └──────────▶ EventLog (log/) ── run.jsonl ──▶ web/derive.ts ──▶ React viewer
```

State lives on disk only — no database. `$HOWDAH_HOME/{config.json, tuning.json,
heartbeat.json, attention/, repos/<repo>/worktrees/<run-id>/, runs/<run-id>/}`; a run dir holds `run.jsonl`
(append-only event log), `prompts/` (prompts pinned at start), `graph.json` / `graph-shape.json` /
`graph/` (the graph pinned at start), `worktree.json`,
`control.json`, `runner.pid`, `resume.stderr.log` (HOW-91: the stderr of every detached
resume — `up`, a decision route, the viewer — appended).

### The load-bearing invariants

Break one of these and the design stops working, so check them before changing these files:

- **The log is the only storage.** `log/write.ts` syncs every append by what it is (HOW-92:
  F_FULLFSYNC for control events, fsync for the rest, nothing for a chunk — the page cache
  survives a crash, and the next sync takes it to disk); a harness's chunks are `stream`ed, a
  per-path pre-write queue written in batches and ahead of any other append, never a store.
  Readers tolerate one torn final line. Everything else — run status, thread, timeline, usage, context — is
  *derived* (`engine/replay.ts` for the engine, `web/derive.ts` + `log/coalesce.ts` for the
  UI). Never add a mutable sidecar record of something the log already implies; add an event
  type to `log/events.ts` instead. Events are never edited or deleted — late facts (a PR
  merged days later) arrive as follow-up events joined on `rendered_hash`.
- **Every repo-relative path goes through `install/assets.ts` (HOW-141).** Howdah also runs as
  one compiled binary (`install/build.ts`, entry `install/entry.ts`), which has no checkout. What
  it reads at run time — `prompts/`, `web/public` with the built app, `map/queries`, the map's
  versioned sources, the grammar `.wasm` files — travels inside it as one pack
  (`install/pack.ts`) and is unpacked once per build, atomically, into a cache directory that
  mirrors the repo layout (`HOWDAH_ASSETS_DIR`, else the platform cache). So no run-time module
  may ask where it is: `assetRoot()` is the root of what is read, `selfCommand()` /
  `internalCommand()` are the argv that start Howdah again (a detached resume, a child run, the
  map CLI, claude's diagnostics hook, the QA browser's MCP server — the binary starts itself as
  `howdah __internal <entry>`), `mapWorkerEntry()` is the parse worker, and `sourceRoot()` is the
  checkout itself, which THROWS in the binary — that throw is the dev-only flag.
  `install/repo-reads.test.ts` fails any `import.meta.dir`/`url`/`path`, `__dirname` or
  `require.resolve` outside that module unless the file is in its `DEV_ONLY` list with a reason
  (or the line is `buildApp`'s, which only a checkout runs). A new run-time asset is added to
  `packedPaths()` in `install/build.ts`, and `install/binary.test.ts` (run in CI against the
  built binary, from an empty directory) is what proves it arrived. The installed binary refuses,
  each in one sentence: a local `.ts` graph (its import would load a second `Graph` class, so it
  is reported like any broken local graph; a graph directory imports nothing and runs),
  `new-graph`, the typecheck route, and the prompt revision routes. Feedback goes to
  `$HOWDAH_HOME/feedback` there, because the asset cache is replaced on upgrade. The Homebrew
  formula is rendered by the release workflow (`install/formula.ts`), as is the Mac app's cask
  `howdah-app` over its unsigned DMG (`install/cask.ts`, HOW-162) and `bunx howdah` is a
  launcher (`install/npm/`) that downloads the release binary and checks its sha256 before it
  runs anything.
- **An operator's own graphs live in `$HOWDAH_HOME`, not in this repo.** `graphs/local.ts`
  scans `$HOWDAH_HOME/graphs/*.ts`, imports each and validates it; `graphs/registry.ts` merges
  them after the built-ins, which win a name collision. Two deliberate differences from the
  built-in registry. A broken local graph stops ITSELF — excluded from the catalog and
  reported with a reason — because one half-edited file must not brick the launcher for every
  other graph. And the compiler half of the validator does not reach it (it is outside the
  tsconfig `include`), so the loader checks the property `PromptId` was protecting — that
  every agent node names a prompt file that exists — and `graphs/typecheck.ts` runs the real
  tsc pass on demand. Local prompt ids are cast through one documented helper in the scaffold,
  since the generated union is built from this repo's `prompts/`. Loading imports a COPY in a
  FRESH temp dir: Bun's module cache ignores a `?v=` query and also caches a directory's
  listing, so neither re-importing the path nor a new sibling file picks up an edit. That is
  why a local graph cannot use a relative import.
  HOW-133: a local graph may also be a DIRECTORY, `$HOWDAH_HOME/graphs/<name>/graph.dot` plus
  one Markdown file per agent step, compiled by node-free `core/graph-dot.ts` (over `core/dot.ts`
  and `core/dot-frontmatter.ts`) into a `GraphSpec`. Loading one imports nothing and runs no
  code. It is gated like a spec `.ts` graph — `specProblems`' blocking half over spec AND bodies
  (inline bodies only, no include, a graph's own prompt ids), then `validate()` — and a refusal
  reads `graphs/<name>/<file>:<line>: …`. Its step files are not in a prompts directory: the
  registry carries them (`Registry.prompts`) and the engine pins from them
  (`EngineOpts.inlinePrompts`, consulted before `promptsDir`). A name that is both `<name>.ts`
  and a DOT directory keeps the `.ts` and reports the directory.
  HOW-135: THE BUILDER SAVES A NEW GRAPH AS THAT DIRECTORY, IN ONE STANDARD LAYOUT, and a graph
  that already exists as `<name>.ts` keeps saving as `.ts`. HOW-137: `graph export <name>`
  (`graphs/export.ts`) writes such a `.ts` again as the directory, through the same writer, only
  when the result compiles to the same `shapeOf()`; a hand-written `defineGraph` graph is refused
  (no spec is guessed), and the `.ts` is left in place for the operator to remove. `core/graph-dot-write.ts` is the
  writer (node-free, beside the parser, sharing its attribute tables): graph attributes in a
  fixed order, the fields as `"field:<key>" [shape=note, …]` lines in spec order, the start
  marker, the steps in spec order with `pos` last, one edge per line; a step file holds `id:`
  only when it is not `<graph>.<step>`, `version:` only when not 1, `writes: [a, b]`, and never
  `reads:`. `graphDotFiles` is the only entry a save calls, and THE WRITER CHECKS ITS OWN
  OUTPUT: it compiles what it rendered (`compileGraphDot(…, { verdict: false })`, the format
  question without the gate), compares spec and bodies, and renders again to compare bytes — so
  a value the format cannot hold (a choice containing `|`, an optional input's default
  containing `,`) refuses the save in one sentence and writes nothing. Each NodeSpec kind is
  destructured to an empty rest and `CONFIG_ATTRS` is checked against `AGENT_CONFIG_KEYS`, so a
  new step property or agent setting fails tsc until the format can say it.
  `core/graph-dot-write.test.ts` runs parse → write → parse over every preset, every palette
  kind and one spec using every property, op and setting. THE BUILDER OPENS A DOT GRAPH ONLY
  WHEN ITS FILES ARE BYTE FOR BYTE THAT LAYOUT (`loadDotGraph().standard`,
  `registry.builderCanOpen`): a save rewrites whole files, so a hand-written directory — its
  comments, its spacing — stays `builder: false` and an update of one is refused before any
  write. The source editor still does not write the format.
- **Graphs are TypeScript, and the compiler is half the validator.** `defineGraph<Ctx>()`
  makes context keys, edge-condition reads, and prompt ids compile-checked. The other half is
  `Graph.validate()` + `core/validate.ts`: a forward MUST-analysis proving every read has a
  writer on *every* path from entry, minus the reader's own `cleared`/`per-visit` writes, which
  its attempt hides before it reads (HOW-101). `graphs/index.ts` validates every registered graph at
  import time, so a broken graph fails the registry rather than a run.
- **The built-ins are migrating from `defineGraph` to a `GraphSpec` (HOW-31 B1,
  `docs/designs/graph-drafting.md`).** `implement-ticket`, `improve-codebase`,
  `review-teammate-pr`, `quick-task`, `write-doc` and `research` are now a `GraphSpec` literal
  compiled by `buildGraph`, so each carries its own spec and the builder can open it;
  `implement-slice` and `plan-feature` are still hand-written `defineGraph<Ctx>()`. A
  conversion is safe only if the compiled `Graph` is indistinguishable from the hand-written
  one: `graphs/spec-shape.ts` `shapeOf()` reduces a graph to everything the engine can
  observe, and `graphs/spec-equivalence.test.ts` pins it against
  `graphs/fixtures/pre-spec-shapes.json`, a snapshot taken BEFORE conversion. Do not
  regenerate that fixture to make a conversion pass — a diff there is the conversion changing
  behaviour.
- **A built graph is still a file; the spec is what is inside it (HOW-22, HOW-24).** The graph
  builder (`/graphs/new`, `/graphs/:name/build`) is now the primary authoring path, and it
  changes nothing downstream: it writes an ordinary local graph — HOW-135: a NEW one as a graph
  directory (`graphs/<name>/graph.dot` plus its step files, see the DOT paragraph above), one
  that is already a `.ts` as before, a `GraphSpec` literal plus one `buildGraph()` call
  (`core/graph-spec.ts`) with its prompts in `$HOWDAH_HOME/prompts` — which `graphs/local.ts`
  loads, validates and gates exactly as before. `graphs/builder.ts` picks the format in ONE
  place (a create is a directory; an update keeps what is there) and everything else is shared:
  the checks, their order, the one verdict, and a transactional write — for a directory,
  `graph.dot` and every step file snapshotted before it moves, a dropped step's file removed, a
  directory the save made removed again on failure, files that are not the graph's never
  touched, and `$HOWDAH_HOME/prompts` neither created nor written. A `{ copyOf }` of a step of
  such a graph is read from its directory (`dotPromptRaw`), as a run of it pins it. `buildGraph` hangs the spec back on
  `GraphDef.spec` for an EXACT round trip — the builder never guesses a spec out of
  TypeScript, so a file it cannot re-parse reads as `builder: false` and is offered the
  source editor instead. There is ONE verdict, not two: `graphs/builder.ts` runs the same
  `specProblems()` the browser runs, over the spec it is about to write and BEFORE it writes
  anything, so "Ready to save" and a 422 cannot disagree and a refusal is phrased in the
  operator's words rather than `validate()`'s. The server stays stronger only where it must
  (a prompt id shadowing one of the repo's own; the real `loadLocalGraph` import). ONE verdict
  at TWO severities (HOW-26): `specProblems()` also returns `advice` — a graph that will load
  and run but is probably not what was meant (an unbounded loop, a field nothing reads, a
  Finish step nothing reaches) — and only the `blocking` half can refuse a save, so
  `graphs/builder.ts` filters through `isBlocking` and the canvas keeps advice off the picture.
  ONE verdict in TWO wordings (HOW-134): `message` is the builder's sentence and may name a pane or
  a control; a problem whose message does also carries `neutral`, which names only the step, the
  field or the route (absent = the message already reads that way). Every reader outside the
  builder goes through `neutralSentence(p)` — `checkGraphDraft` and the DOT compiler do — and
  `core/spec-problem-wording.test.ts` fails a new report site with no case in its corpus.
  Two properties make the compiler unnecessary rather than bypassed:
  nothing is typed free-hand (keys come from the field registry, predicates are data, prompt
  ids are generated from step ids), and `core/graph-spec.ts` is NODE-FREE, so
  `buildGraph(draft).validate()` runs in the browser on every keystroke and `specProblems()`
  rewrites each `Violation` into the operator's words, attributed to the step AND the
  `ProblemPane` that fixes it. HOW-24 replaced the five-pane wizard with a CANVAS and kept that
  vocabulary untouched — `where` is named in ~40 messages in core/ and read by
  `graphs/builder.ts`, so re-spelling it for new UI regions would be editing core for a
  presentation reason. `web/app/builder/properties.tsx` maps instead, in one line: a problem
  that NAMES a step is drawn on that step's card and listed against it; one that names none
  belongs to the graph. An agent step's `reads` is never declared: it is derived from the prompt
  body with `templateReads()` — in the browser (`web/app/lib/spec-draft.ts`) and again on the
  server (`graphs/builder.ts`), which is the authority. So renaming a field rewrites the
  reference in the body (`renameTemplateRef`, still the one regex in `core/template-refs.ts`,
  so prose and a longer key that merely starts the same are untouched), and REMOVING a field
  a body still names is reported rather than papered over by editing the step's reads behind
  the text. What a step may declare it PRODUCES is data too (`emittableWrites`): the worktree
  and command executors publish a fixed set, the draft reducer normalises to it on every step
  edit, and `specProblems` refuses a declaration that could never be published — a
  `worktree.clean` on a "make" step is a `ContextError` at run time, not a style question.
  The verdict also covers whether the graph can DO anything, which is what "Ready to save"
  means: the starting step may not be a Finish step (refused in `core/graph.ts` `validate()`
  too, so a hand-edited module cannot load as a no-op graph, and the reducer's `pickEntry`
  never produces one), no step may be unreachable (builder-only, reported LAST so it never
  buries the dead end that caused it), and an operand must be able to MATCH its field —
  `unmatchableOperand` is `coerceOperand` read backwards, so `flag == ''` on a yes/no field is
  refused wherever it arrives from and the form seeds through the same rule. One fact a spec
  cannot carry is whether its NAME is free, so a save DECLARES `intent: "create" | "update"`:
  a create landing on an existing graph is a 409 before any write, and `nameTakenProblem` is
  the single place that sentence is written, fed the catalog in the browser and this one
  file's existence on the server. A GRAPH WRITES ONLY ITS OWN PROMPTS: every local prompt
  lives in one directory, so the `<graph>.<step>` prefix is the only thing keeping two graphs'
  instructions apart — `specProblems` refuses a step filed under another graph's id and
  `graphs/builder.ts` refuses the same id again at the write, since a create naming one
  rewrote that graph's prompt and returned ok. Two steps of ONE graph may still share a body,
  which is what a prefix rule permits and exact equality would not.
  Two consequences of the builder drawing and editing a draft rather than a finished graph.
  THE PICTURE NEVER ASSERTS: it draws a half-built shape, so an edge whose endpoint does not
  exist is SKIPPED rather than dereferenced — a run's shape is server-derived and consistent, a
  draft's is being typed ("go to [pick a step]"), and `web/app` has no error boundary, so one
  `!` took the wizard and the unsaved draft down with it. (The read-only picture keeps the same
  rule: `dagLayout` answers `null` for an edge whose endpoint does not exist and `GraphDag`'s
  wire loop skips it; in the builder React Flow simply does not draw an edge whose endpoint it
  cannot find.) What is missing is reported in words by the verdict, on the step that owns it. AND A BOX IS CONTROLLED BY
  MEANING, NOT BY SPELLING: the spec stores typed data on purpose (`3`, not `"3"`;
  `["pass","warn"]`, not `"pass, warn"`), so a control fed straight back from it destroys every
  intermediate keystroke the coercion trims. `useTypedText` (`web/app/lib/hooks.ts`) keeps what
  was typed while it still MEANS what the draft holds and follows the draft the moment it does
  not — which is why `3.5`, `-1` and a second comma-separated value are typeable at all.
- **The canvas is a view of the draft; the draft is the only truth (HOW-24).** The builder is a
  React Flow canvas (`web/app/builder/canvas.tsx`) with a palette on the left and a panel on the
  right that shows whatever is selected — a step, a route, or the graph. `specToFlow()` is a
  PURE function from the draft, and React Flow's own store is never asked what the graph is.
  Every gesture dispatches an EXISTING `spec-draft.ts` action, because each one carries a
  coupled rule a new creation path would otherwise have to remember — and it was a creation path
  forgetting one that produced HOW-22's finding 3. So a WIRE IS BORN ABLE TO FIRE: `add-edge`
  makes the first route out of a step its unconditional "Otherwise" and every later one a
  condition seeded through `seedPredicate()`, the same function "Add a condition" calls, and it
  APPENDS — which is what keeps row order, and therefore weight, meaning what the operator saw.
  A drag commits `move-node` on drag END, never per frame, so one drag is one draft change
  rather than sixty `draftProblems()` runs a second — but that only works because
  `onNodesChange` IS supplied: React Flow's `triggerNodeChanges` applies a change only when it
  owns the nodes, so a controlled `nodes` with no handler discards every one of them and the
  card never follows the pointer at all. `canvas.tsx` keeps the frames of a drag in a local
  overlay and lets only the settled change reach the draft. It also hands each card's MEASURED
  size back on its node (`measuredAfter`, HOW-159): React Flow hides a card until it holds a
  size and drops the size whenever it is handed a new node object, so a re-render landing in the
  same batch as the first measurement left the cards hidden for good, about one load in eight.
  AND THERE IS NO DELETE KEY:
  `deleteKeyCode` defaults to Backspace bound on `document`, and its input exemption covers
  form controls but not the `Button` that is the way into a step, so destroying a step — which
  takes its prompt body with it, with no undo — is a named control in the panel that says what
  goes, and asks first when the text cannot be got back. An edge has no identity of its own, so the
  canvas addresses one by its INDEX in `spec.edges`, and that needs TWO things, not one. The two
  edit paths are never on screen together (a step's whole routes list is `set-branching`, which
  may renumber; a single selected edge is `update-edge`, which cannot). AND WHATEVER RENUMBERS
  THE LIST DROPS THE SELECTION ITSELF: `remove-edge` slides every later edge down one — an index
  list has no other way to shrink — so the edge panel calls `onRemoved`, the same callback the
  step form already had, and the shell closes it. Without that the panel stayed open, silently
  retargeted to the route that slid into that index, and a second press destroyed a route nobody
  selected. The shell's own "a selection that no longer exists is a panel to close" still runs,
  but it only ever catches the LAST edge. A PANEL THAT REBUILDS A COLLECTION MUST DRAW ALL OF IT:
  `set-branching` substitutes a step's whole outgoing list, so `StepRoutes` renders one
  "Otherwise" row per unconditional route rather than one row full stop. A second "Otherwise" is
  legal to MAKE (two wires from one step on a fields-less draft, or "Make this the 'Otherwise'"
  twice) and `specProblems` refuses it in the operator's words on that step — and the panel that
  printed the refusal was deleting the row it was about on the next edit.
  A step's PLACE is part of the artifact (`NodeSpec.position`): a canvas whose boxes spring back
  on reload is not a canvas, and a sidecar keyed by graph name would split the artifact in two
  and break the round trip. `parseNode` accepts only two finite numbers (NaN serialises to
  `null`, and a spec that cannot round-trip through JSON is not a spec) and `compileNode` drops
  it, so the engine sees the identical `Graph` — pinned in `core/graph-spec.test.ts`.
  `web/app/lib/layout.ts` is the BUILDER's placement: a layered BFS that only fills the gaps,
  because a step's place there is the operator's. The read-only picture is laid out by
  `web/app/lib/dag-layout.ts` (dagre), which also gives every sideways run in a gap a lane of
  its own and opens a gap that has more lanes than room. The two share the card (`.gb-node`)
  and the canvas theme (`.gb-canvas`), not the placement. A WIRE GOES ROUND A CARD in both: in
  the builder `builder/routing.ts` picks each route's sides with every other card in view and
  falls back to a lane beside whatever stands between, captions are placed for the whole canvas
  at once so none sits on a card or on another, and a palette-added step never lands under a
  Finish step.
  NOTHING BECAME MOUSE-ONLY (HOW-16 P2 is not given back): every palette item is a `Button` that
  is also `draggable`, every step's routes can be set from its panel without drawing a wire, the
  way into a step is a real control on its card rather than the card itself, a wire's
  caption is a `Button` — a hairline is not a click target — and a step is MOVED without a
  mouse: Tab to its control, Enter to select it, then the arrow keys (Shift for 4x). React Flow's stylesheet is imported
  from `main.tsx` and NEVER pasted into `tokens.css`/`howdah.css`/`globals.css`: those three are
  scanned in both directions by `app/css-contract.test.ts`, and a few hundred unconsumed vendor
  rules would fail "every rule has a consumer" instantly. The canvas is themed by setting React
  Flow's own custom properties from tokens, under `.gb-canvas`.
- **Prompt ids are generated, not typed by hand.** `prompts/<id>.md` (front-matter `id` must
  equal the filename) → `bun prompts/codegen.ts` → the `PromptId` union in
  `core/prompt-ids.ts`. Inline prompt text in a graph is a compile error by design.
- **Render rules are versioned like suffixes (HOW-37).** `prompt-rendered.render_version`
  (absent = v1) picks the substitution rules; v2 elides a value over `contextCap` (default
  64000, from real logs) around a stub naming its producer, gives `| dump` one meaning, refuses
  unknown filters, and adds the one `{{#if context.key}}` block (HOW-44). The cap applies to
  rendered text only — stored values and edge conditions see the whole value. Never change v1.
- **The rendered prompt text is never stored — it is reconstructed and proven.**
  `prompt-rendered` carries `rendered_hash` + `context_read`, not the text.
  `reconstructRender()` (`prompts/library.ts`) rebuilds it from the run's pinned template
  and re-hashes to confirm; a mismatch is surfaced as UNVERIFIED, never shown as fact. This
  only holds because `core/template.ts` is the single render implementation — engine, prompt
  store and library all go through it. Change the substitution rules there, not in a copy.
- **Runs pin their prompts at start.** `Engine.pinPrompts()` copies each consumed prompt into
  the run dir and renders only from there; accepted revisions affect new runs only.
  `{{> id }}` includes are expanded at pin time, so the pinned file is the text that is hashed
  and reconstructed; `run-started.pinned_includes` records every included prompt's version,
  and the library, proposals (stale-base) and reviser are include-aware.
- **Runs pin their graph at start, too (HOW-90).** `run-started.graph_hash` is `proposalHash`
  over `shapeOf()` minus the description (`engine/graph-pin.ts`); the shape goes to
  `graph-shape.json` and, for a spec graph, the spec to `graph.json` in the run dir. HOW-138: a
  graph written as DOT is also pinned AS WRITTEN — `graph.dot` and its step files, the bytes the
  loader compiled (`Registry.dotFiles` → `EngineOpts.graphFiles`), under `graph/` — and
  `pinnedGraph` rebuilds from that copy first, then from `graph.json`; either is believed only
  if it hashes to the start's hash. The copy is a pin, not an event, and never an input to the
  hash, so the same spec hashes the same in either format. A derived `-stacked` run pins
  `graph.json` only. Resume
  compares the expected hash (the latest `graph-chosen`, else the start's) with the graph it is
  about to run and, on a mismatch, parks `graph-changed` with a step-by-step diff BEFORE any
  logged write is replayed — a renamed step or key used to throw. The operator answers with
  `resume <run> --graph pinned` (rebuild the start's spec; spec graphs only) or `--graph current`
  (migrate; refused while a dry run of the replay says the log does not fit), appended as
  `graph-chosen`, and every later resume runs on that choice. HOW-139: THE HASH HAS A VERSION, AND
  A RUN KEEPS ITS OWN. `run-started.graph_hash_version` (absent = v1) says which algorithm the
  hash is: v1 hashed each step's `reads` in declared order, v2 (`GRAPH_HASH_VERSION`, what a
  new run starts on) sorts them first and changes nothing else, so a graph whose reads are
  derived from its prompt bodies hashes equal to the same graph declared by hand. Every
  comparison — resume, `jumpRefusal`, `pinnedGraph`, `chooseGraph`, the co-pilot's stale check —
  hashes the current graph at `graphHashVersion(events)`, never at the newest version, and a
  `graph-chosen` hash is at the run's version too; so a change to the algorithm cannot park a
  run that started before it. Never change what v1 computes
  (`engine/fixtures/graph-pin-v1/` is a log recorded on it); a new rule is a new version. A jump is NOT an answer — it
  resumes, and would park the same question again — so `jumpRefusal` refuses one (nothing
  appended, CLI and viewer alike) while the run's graph differs from its pin and no choice is on
  record, and checks a jump's target against the graph the resume will run. A log with no
  `graph_hash` is never checked.
- **Context writes publish on success.** `ContextStore` buffers writes during an attempt and
  publishes on `endAttempt("succeeded")`. Scope is declared per output and decides what a
  re-visit does: `sticky` (old value stays visible), `cleared` (veiled during the attempt,
  restored if it fails), `per-visit` (permanently invalidated when the writer re-enters).
  Undeclared writes and reads of unreadable keys throw — a throw here means an engine bug,
  because the validator proved the graph cannot cause it.
- **Side effects are exactly-once.** Executors wrap effects in `effects.claim()/done()`,
  which writes intent before and proof after. Intent without proof is *ambiguous*; `resume()`
  probes it and **parks rather than guesses** when the probe says `unknown`. The human is the
  probe of last resort: `resolve-effect <run> <effect> happened|not-happened` (CLI, and
  `POST /api/runs/:id/effects`) appends an additive `side-effect-resolved`, which replay
  honours both ways — `happened` counts exactly as a `side-effect-done`, `not-happened` clears
  the intent so the retry claims and runs it again. The attestation alone answers the park
  (`ReplayedState.answeredPark`), so `howdah up` resumes even if the spawned resume died. One
  resolution per ambiguous intent: it is decided and appended under the log lock, a repeat of
  the same verdict is idempotent, and the opposite verdict is refused naming the first.
- **Observed reality beats recorded state.** `engine/reconcile.ts` probes git before every
  node and the forge only before nodes that declare forge reads. No cached branch name is
  ever read. Intended-vs-observed disagreement is logged as a fact and surfaced, never
  auto-resolved; "no PR" and "forge unreachable" are distinct outcomes. A CHECK HAS FAILED ONLY
  WHEN ITS LATEST RUN SAYS SO (`checksFailed`, engine/executors/worktree.ts): a force-push
  leaves each check's superseded run CANCELLED beside the new run still in progress, and read
  flat that was `CI_FAILED` ninety seconds after a publish — fix_ci on a verdict CI had not
  given, seven times on one run. Rows group by name, a pending run means no verdict, the newest
  run decides, and a cancelled run is waited on like a reviewer, never repaired. AN UNREACHABLE
  FORGE ON A READ IS RETRIED, NOT ASKED (HOW-69): `probe:pr` throws a typed
  `ForgeUnreachableError` (engine/executors/git.ts; "no PR" stays a null answer), and the engine
  re-runs that node after 30s, 2m and 5m (`FORGE_RETRY_BACKOFF_MS`), logging `forge-retried`
  each time and counting the budget from the log, before it parks `executor-threw` as before.
  The operator's pause or abort wins at once. `runs:await` needs none of this — it already waits.
  A REVIEW COMMENT IS A REVIEW (HOW-70): the operator opens every Howdah PR and so can never
  request changes on it, so `probe:pr` also reads reviews, PR comments and unresolved threads
  (one `gh api graphql`) and routes CHANGES_REQUIRED on any newer than the last address_reviews
  start — a cutoff read from the log, never stored (`core/review-activity.ts`). Howdah's own
  replies end with `REVIEW_REPLY_MARKER` (the address_reviews prompt says so) and bots never
  count; a failed read is `ForgeUnreachableError`, never "no new activity". HOW-79: ONLY AN
  ACCOUNT WITH WRITE ACCESS IS A REVIEWER — an item counts only when its `authorAssociation` is
  OWNER, MEMBER or COLLABORATOR (or it is ours, or a listed review bot's thread); anything else,
  a missing association included, is skipped as `untrusted`, and every body reaches the agent
  wrapped by `quoteUntrusted` as delimited quoted data, never as instructions.
- **A rescued run is never scored for the prompt (HOW-100, shaping.md:124).** A terminal
  `prompt-outcome` carries `interventions` (log/intervention.ts `runInterventions`: steered,
  jumped, replied, waived, infrastructure), computed from the log when the run ends. `[]` is
  clean; ABSENT (every older log) is unknown and is never read as clean (`interventionClean`).
  `PARK_CLASS` is an exhaustive Record over ParkCode, so a new park code does not compile until
  it is classed infrastructure, prompt or gate. The library's clean tallies and the proposal
  screen's "since accept" panel (`versionOutcomes`) count clean runs only, with n and intervals.
  Feedback carries the `version_key` it judged and is ADDRESSED once an accepted proposal lists
  it in `feedback_from` (prompts/feedback-addressed.ts) — derived, no feedback file is rewritten.
  The golden set's held-out runs (reviser/eval/cases/golden/split.json) are never read by the
  reviser.
- **Nothing dead-ends silently.** A failed attempt, an exhausted condition set, `maxVisits`,
  or an ambiguous effect all *park* the run with a reason (`attention-raised`) and wait for a
  human. Parking is normal control flow, not an error path.
- **A runner that crashes is on the record, and one that keeps crashing parks (HOW-91).** A
  resume that throws outside the engine's own handling (a graph that no longer loads, a log-lock
  timeout, a reconcile hook before `node-started`) is wrapped by `guardRunner`
  (engine/runner-crash.ts): it appends `runner-crashed` with the error and rethrows, so exit 1
  and the stderr message are unchanged. Consecutive crashes are counted FROM THE LOG (back to the
  last `node-finished`, operator jump or `engine-error` park), `up` waits 30s then 2m between
  them (`crashBackoffUntil`), and the third parks `engine-error` in the same locked write as its
  crash — Temporal's workflow-task-failure rule. An operator's resume after that park starts a
  fresh budget. `up` no longer swallows a read error: a log corrupt in its MIDDLE
  (`CorruptLogError`; a torn tail is still legal) rings once as `<run>:log-corrupt:0`, and
  anything else is printed.
- **A harness that never started is not the agent's fault.** Agent executors read the CLI's
  own exit code: a process that died without speaking the protocol is classified by
  `engine/executors/harness-failure.ts`, not passed to the outputs check, or a logged-out CLI
  would be reported as the model violating its contract. Auth failures park as
  `harness-unauthenticated` and carry the CLI's stderr tail into the log, because the fix is a
  human logging in (`claude -p` has no TTY to do it through) and the run has to say so.
  `doctor` asks each harness `auth status` / `login status` — being on PATH is not being
  logged in.
- **Context exhaustion is a park, not a hop (HOW-14).** A turn whose context window filled
  fails `context-exhausted`, decided by the ADAPTER from the harness's own signal (claude's
  `Prompt is too long` result, codex's `contextWindowExceeded`) and flagged on `turn_end`, so
  no executor re-reads error text. It never takes the allowance fallback — another harness
  does not make the window bigger — and that is guarded twice: explicitly in the failure
  branch, and in `priorLimitFailureHarnesses`, because the hop's evidence is a regex
  (`RATE_LIMIT_TEXT`, `engine/executors/harness-failure.ts`), and an agent writing
  rate-limiting code says "rate limit". The wording written for this case is pinned against
  that same regex. HOW-76: the regex now reads only the attempt's failure REASON when the CLI
  itself wrote it (`rateLimitEvidence`: a `turn error:` or a startup exit quoting stderr),
  never the transcript, and a hop skips every chain member not set up here (`readyHarnesses`,
  logged `fallback-skipped`) — with none left it parks `harness-unauthenticated` naming both. The node's next attempt is rendered with a re-entry
  briefing (suffix v4: orient with git, continue rather than restart, commit as you go; v5 adds
  the HOW-36 handoff — files, commands, last intent — derived by `engine/handoff.ts`),
  derived from the log and logged as `reentry_after_visit`, so a resume in a fresh process
  briefs it identically and reconstruction stays VERIFIED. HOW-43: the engine itself continues
  once (`contextRetries`, default 1, logged as `context-continued`) before it parks, unless the
  operator paused, an effect is ambiguous, or the retry made no progress. A mid-turn compaction is only a
  transcript line. A FAILED codex `turn/completed` is a turn error now — it used to read as
  success and blame the model with "output contract violation". Cursor and opencode have no
  verified signal and keep degrading to `attempt-failed` with the CLI's own words.
- **A harness question reaches a human, or the run says why it did not (HOW-25).** An
  `AskUserQuestion` is NOT a permission: it arrives as a `can_use_tool` carrying
  `requires_user_interaction`, and the CLI's response schema (`allow` + `updatedInput`, or
  `deny` + `message`) has no result field, so the operator's choice travels in the deny
  `message` — answering `allow` runs the tool with nobody to ask and silently returns "The
  user did not answer the questions." `core/ask.ts` is the ONE place that payload is read and
  an answer is written back; it is node-free because the browser draws the card from it, and
  every parser returns `null` instead of throwing, so a harness that changes shape degrades to
  the free-text reply rather than crashing a run or a render. The question goes INTO the park,
  so the banner, the notification and the attention inbox quote what is being asked instead of
  "AskUserQuestion needs permission". Answering is mid-turn on the same session: the agent
  carries on rather than restarting the node. And nothing waits in silence — `awaitOperator`
  (engine/executors/claude.ts) is the single wait behind both kinds of mid-turn ask and ends
  in exactly one of an answer, a harness that exited underneath it, or a configured ceiling.
  The wire shapes are pinned in `adapter/fixtures/claude-ask-user-question.jsonl` and probed
  against claude 2.1.278; the CLI's own `request_user_dialog` channel is NOT used, because
  under `-p` it belongs to its cloud host and declaring a kind we cannot draw is worse than
  declaring none. CODEX: every server→client request is answered or the turn hangs. The
  app-server has ten request kinds (0.162.1 schema) and the executor answered two; a run sat
  ten hours inside `mcpServer/elicitation/request` (the ChatGPT Linear connector asking to be
  reconnected — `adapter/fixtures/codex-elicitation.jsonl` is the capture) with a transcript
  that showed nothing, because only commandExecution/fileChange items were drawn. Now
  `adapter/codex.ts` maps EVERY item with an id to a tool call (mcpToolCall, the code-mode
  `exec`, webSearch…), so the transcript and the HOW-38 stuck detector see them; a
  `request_user_input` question is the same `user-question` park and card, answered in codex's
  own shape (schema-derived, pinned by `fake-codex.ts`); a `url` elicitation parks
  `mcp-elicitation` quoting the message and the link (any non-refusal = accept, a refusal =
  decline, a `form` mode is declined at once with a note); `item/permissions/requestApproval`
  answers with the profile GRANTED, not a `{decision}`; and any kind the adapter does not model
  is refused on the wire with a JSON-RPC error naming it. Replies go back under the id's wire
  TYPE (a numeric string becomes the number again). A park the harness dies under, or that
  outlives `askTimeoutMs`, fails the attempt with that reason. AND ONE CONNECTION CARRIES MANY
  THREADS: codex's `multi_agent` feature (stable, on in 0.162.1) lets the model `spawn_agent`
  sub-threads whose notifications arrive on the same stdio connection under their own
  `threadId`, so the executor keys everything on the thread it opened — a sub-agent's
  `turn/completed` never ends the attempt's turn, its deltas are never the attempt's text, and
  its finished report is a tagged note in the transcript, never the final message the outputs
  contract is read from (`FAKE_CODEX_SUBAGENT` pins it). A three-reviewer turn used to end on
  the first reviewer's report and fail the contract with three reports interleaved word by word.
- **Attention is durable before it is delivered.** `engine/attention.ts` writes the record,
  then notifies; `watchdog/check.ts` runs outside the process (launchd, 60s) so `kill -9`
  with an ask pending still rings, and a stale heartbeat is itself an attention event.
  HOW-68: an open viewer whose notifications the operator has CONFIRMED beats `viewer.json`
  with `notify: true` (`engine/viewer-presence.ts`; liveness, like `heartbeat.json`, not run
  state), and the OS banner is skipped while that beat is fresh — the browser's notification is
  the native one. A browser can report `granted` while the OS shows nothing, so permission alone
  is not the claim: until the operator answers yes to a test in Settings (`lib/notify.ts`
  `notifyDelivers`) the beat says `notify: false` and BOTH paths ring, which is the safe failure.
  A skipped banner records `notified_via: "viewer"`. HOW-94: ONLY THE FIRST RING may be left to
  the viewer — a reminder (`Notification.reminder`, any ring of a record that rang before)
  always goes through the OS, because an open tab is no proof anyone is in front of it. The
  viewer acknowledges each ask it showed (`POST /api/attention/ack`, a guarded write;
  `web/app/lib/attention-ack.ts`), and a viewer-left ring not acknowledged within
  `VIEWER_ACK_MS` (60s) is due at once, so the watchdog rings it through the OS and `kill -9` on
  the browser cannot swallow an ask. A record nobody acknowledged after
  `SLACK_ESCALATE_AFTER_MS` (15 min) is posted ONCE to config.json `slackWebhook` by the
  watchdog (`escalated_at`; a failed post retries next tick; no webhook, nothing posted) —
  Slack is in no first-ring notifier list. Records, the heartbeat and viewer.json are written
  temp-then-rename (`engine/atomic-write.ts`) and `pending()` skips a torn record.
  HOW-142: THE OS RING IS ONE INTERFACE WITH A BACKEND PER PLATFORM (`notifierBackend`,
  engine/attention.ts): macOS keeps terminal-notifier / osascript, Linux rings through
  `notify-send` (an argv; the link spelled out in the body) when it is on PATH. With no backend
  the notifier answers `"unavailable"`: it spawns nothing — never a macOS binary on Linux — and
  does not throw, and a ring EVERY notifier could not make is NOT stamped `notified_at`, so the
  record stays due for the viewer's browser notification, the Slack escalation and the first
  tick after a notifier is installed; the watchdog's `notified` lists only what was stamped.
  `notifierStatus(which, platform)` is the one sentence doctor and Settings both print, so a
  missing notifier is reported, never silent. The watchdog's schedule is launchd's plist on
  macOS and a systemd user timer on Linux, written by `howdah setup` (`watchdog/systemd.ts`),
  whose ExecStart is `selfCommand(["watchdog"])`. A test that injects `spawn` or `which` into
  `makeOsNotifier` / `notifierStatus` pins `platform` too, or it reads differently in CI.
- **A page-scoped park is durable but quiet, and ONE predicate says so (HOW-125, D4).** A graph
  declares which park codes are page-scoped (`GraphDef.pageScopedParks`), and its type admits
  ONLY `awaiting-answer`, so every other park of that graph — a failed turn, a logged-out CLI,
  an engine error — still rings. The engine stamps `page_scoped: true` on the `attention-raised`
  event (`Engine.park`, the one place an engine park is written), `raiseParkAttention` copies it
  onto the `AttentionRecord` — which is still written FIRST — and nothing re-derives it: every
  reader asks `core/page-scope.ts` `isPageScoped`. `raise`/`notify` never ring it, `reRaise`
  never makes it due (it may still resolve it), `escalate` never posts it, `inboxItems` skips it
  (so GET /api/attention — the inbox, the nav count, the browser Notification and the chime —
  never sees it), and `web/derive.ts` `deriveStatus` reads it as `waiting`, not `needs-input`,
  with the ask kept so the run page can still answer it (the Runs list, the run page and a
  feature's run rollup all read their status there). The stamp comes from THIS raise, never
  the previous record, so a ringing park landing on the same step@visit rings.
- **Human gates read decision events, never `attention-resolved`.** `resume()` auto-resolves
  every standing park, so an approval that trusted `attention-resolved` would let any resume
  through. `engine/slice-decision.ts` is the only place that answers "what is the current
  proposal round, and what was decided" — the approval executor, the `requires` gate, replay
  and the routes all call it. Decisions are round-keyed (`proposal_id`), idempotent and
  appended with `EventLog.appendIf` under the log lock.
- **An asking step parks AFTER its finish and BEFORE routing; only an operator's answer moves
  it on (HOW-125, CP-5, D1/D2/R6a/R6b).** An agent node with `awaitsAnswer: true` declares
  exactly one write named `question` or ending in `.question` (validate(); never a parallel
  branch; never progress-checked). A successful visit with a non-blank question returns a park
  `awaiting-answer` (reason = the question, `ask: {kind: "answer", question}`) that is written
  in the SAME append as its `node-finished` (HOW-89); a blank one fails as an ordinary ringing
  attempt. Replay KEEPS `position.finishedVisit` across that park — the one park after a finish
  that does — so: a resume with no answer (CLI, the viewer's Retry, crash recovery, `up`, which
  never resumes it anyway) appends NOTHING inside its `appendIf` and returns the same park on
  the same visit (D2 — and no `source: "resume"` resolution, so no gate is touched); an
  operator's answer leaves `parked` null and resume routes on through `continueAfterFinish`
  (R6a), which itself re-asks rather than routing when no answer is pending (a log torn between
  the finish and its park). The answer is structured and additive on `attention-resolved`
  (`answer: {kind: answer|skip|show-me|look-again, typed, drawn}`, `core/answer.ts`; `reply`
  carries the same as prose, `reply --kind` and the route's `answer` send it); `rendersReply`
  returns `{answer}` for any operator reply to that park — Skip with blank text included — and
  replay holds it as `answerNote` (the replyNote lifecycle) until the asking step's NEXT visit,
  which renders it through suffix v12's answer builder (typed and drawn parts each quoted line
  by line, so a marker typed in the text cannot pose as the drawing) and logs `answered: <seq>`
  so reconstruction feeds the same answer. D8: a graph with `midTurnAsks: "refuse"` has its
  agents' mid-turn questions (claude's AskUserQuestion, codex's request_user_input) answered by
  the executor with `ASK_IN_OUTPUT_REFUSAL` — never parked, never rung, no `tools` restriction.
  Known edge, left to HOW-126's generations: a `graph-changed` park raised on top of a standing
  question clears `finishedVisit`, so after the `--graph` choice the turn re-runs.
- **Visit numbers are identity; budgets are floors.** `${node}#${visit}` attempt ids,
  side-effect attempt ids and the viewer's `node@visit` rows rely on visits only climbing.
  A `reset_budgets` operator-jump sets per-node floors; `maxVisits` counts above the floor.
  HOW-108: entering a graph's `cycleStart` step moves every OTHER step's floor the same way,
  recorded as `node-started.cycle_start` and replayed from there, so a looping graph's caps
  count per cycle.
- **One writer at a time, one runner per run.** Log appends take an O_EXCL lockfile and read
  the tail seq from the file (`log/write.ts`, `log/lockfile.ts`); `runner.pid` is an
  identity lock (`<pid> <start>`), broken only when the holder is provably dead or reused,
  and pause/abort signal only a proven runner (`engine/control.ts` interruptRunner). Nothing
  reads `runner.pid` as a bare PID.
- **The map never presents a guess as fact.** `map/` is the syntactic tier: every entity and
  edge carries its tier and file:line evidence; duplicate identity keys are ambiguous and
  never verify; route mounts resolve only through a unique, same-project Kotlin reference
  (MountResolver rules U1–U16); anything unproven is `unresolved` / `not-checked` with a
  reason. Drift (`map/drift.ts`) says `verified` only with proof and `missing` only after a
  fully covered search with no near match; snapshots from different extractor versions or
  uncommitted changes are never judged. Cross-project resolution is left to SCIP (slice 2).
  HOW-103: a TS import resolves beyond relative paths — through tsconfig `paths` and workspace
  packages (`map/ts-resolve.ts`) — only when the captured tsconfig*.json / package.json prove the
  target, and a non-relative import it cannot prove is an `unresolvedImports` row naming why
  (`TsUnresolvedReason`), never an edge and never dropped; and the TypeScript compiler (`map/compiler.ts`, tsgo's `typescript/unstable/async`,
  hence typescript's exact pin) is the oracle `map/score.ts` scores the syntactic tier against, per
  edge kind, in CI. It scores the map; it writes nothing into one.
- **Every per-harness fact lives in `core/harnesses.ts`.** Binary, login verb, auth probe,
  model family, skill hint, forced permission mode, effort levels (HOW-33: an effort a harness
  cannot take is reported inert, never dropped), tool flags (HOW-41: a restriction the harness
  cannot honour parks `tools-unsupported`), edit hooks (HOW-39), and whether doctor treats it as `core` /
  `optional` / `internal` — one record per harness (claude, codex, cursor, opencode). It used
  to be a `harness === "codex" ? … : …` ternary repeated in six files, and the one a new
  harness slipped past was silent: it would have inherited claude's skill hint, so the logged
  `skills` would describe a prompt that was never sent. The module is node-free and
  dependency-free because the browser bundle imports it (the viewer's harness picker).
- **Agent config resolves in one place.** `resolveAgentConfig` (`engine/run.ts`, also what
  the viewer's graph API shows) over `core/graph.ts` resolveAgentConfigLayers: chain
  fallback → run override → UI node tuning (`tuning.json`) → TS node setting → UI graph
  tuning → TS graph default → config.json `defaultHarness` (`HOWDAH_HARNESS` beats it for one
  run). The model is the first one that fits the resolved harness (model names are
  harness-specific and a leaked one is an API 400, and cursor is the one harness that
  genuinely serves other providers' models); a harness's own permission mode wins where it
  declares one — Claude always runs in `auto`, Codex in a `workspace-write` sandbox (HOW-80), cursor with
  `--force`. `readOnly: true` is applied last and beats everything, the fallback included:
  `plan` for Claude, a read-only sandbox for Codex, no auto-approve flag for cursor.
  HOW-86: a REVIEWER step (`isReviewerNode`: read-only, writes `review_verdict` — local_review
  and delivery.review_repairs) is moved off the author's harness onto the first OTHER harness in
  fallback-chain order that is logged in (`readyHarnesses`, the harnesses' own auth probes;
  `HOWDAH_READY_HARNESSES` declares it instead, which the test preload sets to none), not spent
  in this run, and not internal (`independentHarness`). The run override and the allowance
  fallback count as the author's; a harness the step itself declares (graph or node tuning)
  wins. config.json `independentReviewers: false` turns it off; with one harness set up it
  changes nothing. The layers are re-resolved for the new harness, before the readOnly clamp.
- **No agent merges a pull request; the harness enables auto-merge (HOW-82).** Every claude-binary
  agent (claude, opencode) is spawned with `core/harnesses.ts` `MERGE_DENY` in
  `--disallowedTools` — `gh pr merge` in any form, `gh api` on the REST merge endpoint, and the
  `mergePullRequest` / `enablePullRequestAutoMerge` GraphQL mutations — whatever the node's own
  `tools` say, read-only nodes included. It is applied where the argv is built
  (`claudeToolFlags`, engine/executors/claude.ts), never folded into the resolved config, or
  `toolsGate` would read every node as restricted and park every codex step `tools-unsupported`.
  Codex and cursor have no tool flag, so they keep only the prompt and suffix v10. Auto-merge
  itself is the `pr:auto-merge` step after every publish (`delivery.auto_merge`): the forge's own
  auto-merge, only on an open PR whose base is the default branch, never a direct merge, and a
  refusal leaves the PR for a human. It is enabled through the `enablePullRequestAutoMerge`
  mutation, never `gh pr merge --auto`, which merges a PR that is mergeable now; a PR whose merge
  state says it would merge at once is skipped and left for a human. It is a step after publish,
  not part of `probe:pr`, because the five-minute poll would re-enable an auto-merge a human
  switched off, and turn it on for a stacked PR the moment `git:restack` retargets it; for the
  same reason a later visit leaves alone a PR this run already turned it on for (read from the
  log's `side-effect-done` proofs — a refusal or a skip is not final).
- **A parent launches children exactly-once; it never supervises them (HOW-23).** The
  `runs:launch` built-in fans a `plan-feature` decomposition out into one run per approved
  slice — ALL at once — and then the parent FINISHES. A child is an ordinary independent run
  — own worktree, own branch, own PR, own park — and `run-spawned` + `run-started.parent` are
  lineage, not control: nothing routes on them and no cached status of a child is ever stored,
  because the child's own log is the authority on what it did. Launching is the most expensive
  side effect in the system, so it is guarded three deep: NOTHING is spawned until the plan
  re-validates, every slice, ticket and workspace lines up, AND THE NODE'S OWN DECLARATION
  CHECKS OUT — the step reads `plan.slices` + `tickets` (the built-in names them; extra reads
  are legal) and publishes `launched` and nothing else, both refused in `precheck()` before the
  first spawn, because `declaredWrites` throws after the loop and a half-launched fan-out is
  duplicate PRs and a second allowance. Both halves are in `core/graph-spec.ts`'s
  `COMMAND_BUILTINS` too, so the HOW-22 builder gates a step on them while it is being typed;
  `core/` cannot import an executor, so `graphs/builder.test.ts` pins the repetition and fails
  if any built-in the command executor dispatches is missing from the table. Child ids are
  deterministic (`<parent>--<slice id>`,
  which is why `graphs/slice-plan.ts` makes the slice id a path-safe slug) so a re-attempt sees
  the run dir and skips; and `effects.claim`/`done` wraps each spawn, so a death between them
  parks for `resolve-effect` rather than guessing. One argv builder (`core/launch-args.ts`)
  serves both this and the viewer's launch route — they are the only two things that start
  runs, and a flag added to one must not be missing from the other.
- **Nothing watches a turn burn silently (HOW-38).** `engine/executors/stuck.ts` hashes every
  tool call's FULL arguments before the 400-char clip; 5 identical calls warn
  (`stuck-warning`), 8 identical FAILING calls park `stuck`; `turnTimeoutMs` parks
  `turn-timeout`. Both kill the harness's process group and never hop harnesses.
- **Usage never turns unknown into zero (HOW-34).** `log/usage.ts` is the one rollup (per
  node@visit and run): absent figures are unknown, an unpriced harness makes cost `partial`,
  claude's cumulative `total_cost_usd` is recorded per turn, and the outputs repair is turn 2.
  `log/trajectory.ts` derives each visit's behavioural profile by rule (HOW-35).
- **A harness fallback is a new visit, rendered for the harness that runs it.** When a
  harness's allowance is exhausted (or the attempt reads as rate-limited) the engine retries
  the node on the next harness in the fallback chain (claude → codex → cursor by default,
  reorderable in config.json) as a fresh visit — not charged to `maxVisits` — so its
  `prompt-rendered` carries the harness that ran and that harness's skill hint, and
  reconstructs VERIFIED. The chain is an ORDER, not a successor map: it skips a harness this
  run has already spent, so "claude is out and so is codex" lands on cursor instead of
  parking.

- **An agent's environment is chosen and recorded (HOW-55).** `rendered_hash` proves the
  prompt; the rest of an agent's input is its settings. Claude agents run with
  `--setting-sources project,local` unless their workspace opts in (`workspace user-settings`),
  so the operator's user-level hooks, plugins and CLAUDE.md stay out by default. Every agent
  attempt appends `agent-environment`: the sources, the hooks that ran before `init` and the
  context they injected (hashed), skills, plugins, MCP servers, and hashes of the settings and
  CLAUDE.md files it could read (engine/executors/agent-env.ts). codex and cursor have no switch,
  so their `userConfig` is hashed instead. A node naming a skill the session did not load is
  refused with a reason.
- **An agent's process environment is an allowlist (HOW-80).** No agent gets the runner's
  `process.env`: `agentEnvironment()` (engine/executors/agent-env.ts) passes PATH, HOME, USER,
  LOGNAME, SHELL, TMPDIR, TERM, LANG, LC_*, the harness's own auth/config names
  (`agentEnv` in core/harnesses.ts), a workspace's config.json `agentEnv` and
  `HOWDAH_AGENT_ENV_EXTRA`; executor-set HOWDAH_DIAG_* are added after the filter. GH_TOKEN /
  GITHUB_TOKEN are not passed — `gh` uses its keyring under HOME. `agent-environment.env_names`
  records the NAMES, never values. Codex opens `workspace-write` by default; `danger-full-access`
  is an opt-in (workspace `codexSandbox`, or a node's `permissionMode: "bypassPermissions"`),
  and `plan` still beats both. The command/verify shell spawn is not an agent and is untouched.
  The viewer's write token (HOW-81) is in NO environment variable — no `HOWDAH_*` carries it
  or its path — so the allowlist has nothing to pass.
- **A running turn is reachable without killing it (HOW-47, HOW-48).** A steer or a soft stop is
  a log event (engine/steer.ts, one precheck for route and CLI). The claude executor writes it
  to stdin only while a tool call is in flight, proves delivery by the CLI's
  `--replay-user-messages` echo, and carries an undelivered steer into the next render (suffix
  v6). A turn that ends after a delivered stop is `paused-by-operator`, never a contract
  violation; its last words brief the next visit (suffix v7). docs/designs/steer.md has the spike.
- **"Done" is a contract for the agents, disclosed to the operator — not a gate on them (HOW-51,
  HOW-72).** `acceptance` rows start failing; only a READ-ONLY node may write them (validate), and
  a flip must cite evidence real in this run (outputs check, core/acceptance.ts). HOW-86: a
  `command` row must match a shell call the evaluator made IN THIS ATTEMPT — its command, and an
  excerpt of what that call printed — recorded in full from the harness's events
  (engine/executors/ran-commands.ts, never the log's 400-char clip); with no record it fails
  closed. And implement-ticket opens the criteria from the TICKET, before the plan exists
  (`ticket.criteria`), so the author's plan never writes its own contract. The pressure to
  meet a row is the review → repair loop's: an unmet, provable row is a legitimate reason for the
  reviewer to reject. HOW-59: every row also says how it is checked (`check`: tests | screenshot |
  command | human | after-publish), chosen from what the run CAN produce (`worktree.verify_command`,
  `worktree.preview_paths`), and a row this run cannot prove (`unprovable()`) is never a reason for
  the evaluator to reject. HOW-72: publication is NOT held on the rows — 11 of 40 runs parked there
  and were waived unread, a false record. Instead `notProven()` hands every live row still failing
  and unwaived (after-publish included) to the step that reads `acceptance` without writing it
  (`disclosesAcceptance`: the publish steps), as suffix v11's "Not proven by this run" list with a
  plain-words reason each, logged as `prompt-rendered.not_proven`; the PR description carries it,
  and the Acceptance card shows the same list — informational, never attention. A suffix, not a
  publish-prompt edit, so a run parked at the old gate resumes on the current graph and publishes
  with the disclosure (its reply verdict says "Retry this step", not "waive"). `requiresAcceptance`
  remains an engine OPT-IN that no built-in uses: a gated node still parks `acceptance-unmet` until
  every row passes or an operator waives it with a decision event (`acceptance-waived`, `waive
  --unprovable` for the unprovable ones), and the card offers Waive only while such a gate holds the
  run (`acceptance.waivable`).
- **Reviewers are read-only, and the harness enforces it (HOW-53).** Plan mode does NOT refuse an
  Edit — it asks the permission-prompt tool. On a plan-mode node the claude executor refuses every
  permission request itself and never asks the operator (adapter/fixtures/claude-plan-mode-*.jsonl).
- **The harness gathers its own evidence (HOW-40, HOW-52).** `verify:run` runs the tests and
  `evidence:screenshot` captures the workspace preview into the run dir (never the worktree) over
  CDP; neither passes silently — no contract or no browser is `not-checked` with a reason. HOW-83:
  `verify:run` also runs the command at the merge-base in a throwaway detached worktree (`base`)
  and runs a mechanical test-integrity check over base..working tree (`core/test-integrity.ts`: tests deleted,
  newly skipped, assertions removed, test config narrowed). While that check has findings, no
  `tests` acceptance row may flip, whatever evidence it cites. The row is disclosed with the findings
  and the operator can waive it. HOW-85: on a bug or behaviour ticket implement-ticket's
  `implementation.reproduce` (after the criteria, before the build) commits one reproduction test
  and publishes `repro` (core/repro.ts); `verify:run` runs it at HEAD and at the merge-base with
  HEAD's copy of the test placed in, and while one is required a `tests` row may flip only on
  `verify.result` with `repro.fail_to_pass` — anything else is refused and the row is disclosed
  with the pair's outcome.
- **A review of repairs judges the repairs, not the branch again.** `reviewsWorkOf` on an agent
  node (core/graph.ts) names the steps whose work it reviews; the engine derives from the log the
  commit the EARLIEST of those steps started from since the review last judged
  (engine/repair-scope.ts, the `reconciled` probe before that step's `node-started`) and briefs
  the reviewer with suffix v9 to judge `<that commit>..HEAD`, logged as `repair_scope` so
  reconstruction words it the same. delivery.review_repairs declares the four code-changing
  repairs. Before this it re-judged the whole stack against main and found a new repository
  rule to reject on every visit, each about code an earlier repair had written, and the CI fix
  sat unpushed behind the loop for a day. HOW-87: when that commit is no longer an ancestor of HEAD (a repair
  that rebased), suffix v13 briefs `git range-diff <old base>..<start> <new base>..HEAD` against
  the run's target instead of `git diff <start>`, which would replay every upstream commit. The
  ancestry and both merge-bases are observed in git at render and logged as
  `repair_scope.rebase`, so reconstruction re-words them from the log; when git cannot say, the
  briefing is v9's.
- **A loop that changes nothing parks (HOW-54).** Progress-checked steps (on a cycle, not
  readOnly, not `changesFiles: false`) record `node-finished.tree`, the worktree's content tree
  id; a visit whose tree equals its previous visit's parks `no-progress`. HOW-75: the three
  probe-driven delivery repairs (resolve_conflicts, fix_ci, address_reviews) may RIGHTLY change
  nothing, so they declare `changesFiles: false` and `delivery.repair_check` (`repair:changed`)
  routes an unchanged one to the wait instead of review + publish; a probe that then demands the
  same repair with nothing new on the PR parks `repair-stalled` (core/repair-stall.ts) naming
  what is outstanding. And a review thread we answered last waits on the reviewer — it is not
  CHANGES_REQUIRED (core/review-activity.ts).
- **The child waits; the parent still never supervises (HOW-57).** A slice's `depends_on` is
  `[{ slice, until: published | merged | package }]` (a bare id means `merged`; at most one
  `published`, same workspace — it is the stack base). A slice with dependencies is launched as
  `implement-stacked` (`stackedFrom(implement-ticket)`, a pure spec transform pinned by a drift
  test) with a `deps` input, and its own first step, `runs:await`, reads each dependency's LOG
  (`<parent>--<slice>`): a missing dir is "not yet" only while the parent logged `run-spawned`
  for it, a parked dependency is still waited on, and only a non-success END (failed, aborted,
  PR closed) parks the dependent. Waits are not steps (`maxSteps` counts every other node) and a
  wait may `backoff` while its predecessor reports nothing new — derived from the log.
- **Every worktree branches from what origin has (HOW-57).** `create` fetches and starts from
  `deps.base` (at `deps.base_tip`) or `origin/<default>`, records the base, its sha and local
  HEAD, says "your local main is N commits ahead; not used", and with no remote or a failed
  fetch uses HEAD AS BEFORE and says why (regression-tested). It used to branch from whatever
  the operator's clone had checked out.
- **A restack is an exactly-once effect, and an approved PR is not re-pushed because its base
  moved (HOW-57).** `git:restack` replays `<recorded tip>..HEAD` with `rebase --onto` (the
  recorded tip is the latest `base-restacked`, else the worktree's base — an event, because an
  agent cannot write one), pushes this run's branch only, `--force-with-lease`, and retargets
  the PR. A base that MERGED always restacks onto the default branch; one that MOVED restacks
  only while this PR is unapproved (`deps.restack`, the one routing fact, outranks CONFLICTS).
  A conflict aborts and hands the exact `--onto` command to `stacked.resolve_restack`; a
  teammate's commit on the branch parks rather than being overwritten. Every agent step of a
  stacked run carries the STACKED briefing (suffix v8, `stacked_on` logged): judge only
  `<tip>..HEAD`. A stacked publish must name its own PRs as an object, and probe:pr ignores
  `deps.prs`, or the run would finish when its BASE merged.

- **Parallel steps run inside ONE visit, and the log says which (HOW-73).** A `parallel` node
  (core/graph.ts `ParallelNodeDef`) names 2–8 `branches` and a `join`; the ONE runner runs the
  branches in-process, up to `concurrency` at once (default all), each through the same
  `Engine.runStep` a sequential step uses — so visits, maxVisits, gates, effects, the allowance
  hop, context continuation, stuck detection and turn timeouts are all per branch, and every
  branch's prompt reconstructs VERIFIED unchanged. `maxSteps` counts each branch attempt. v1
  branches SHARE the worktree, so `validate()` refuses a branch that may write files (an agent
  must be `readOnly`, a command must declare `changesFiles: false`), overlapping writes, a
  branch reading a sibling's key, nested parallels, edges on a branch or on the parallel step,
  and start gates on a branch; `core/validate.ts` makes the join's in-set out(P) ∪ every branch's
  writes, so a step after the join may read any branch's output. A branch's `node-started`
  carries `parallel: {node, visit}` and does NOT move replay's position: the run stays mid-flight
  on the parallel step until its own `node-finished`, logged only once EVERY branch succeeded
  (then `edge-taken` to the join). `parallelProgress()` (engine/replay.ts) derives succeeded /
  failed / in-flight branches from the log alone, so a resume re-enters the SAME parallel visit,
  never re-runs a finished branch, and re-attempts an in-flight one on its own visit (kill -9
  mid-parallel). A branch park stops queued branches from starting, lets running siblings
  finish their attempt and keep what they published, then parks the run ONCE on the first
  parked branch (`runStep` returns parks, the caller appends them). The ContextStore holds one
  attempt PER STEP (`setFor`/`endAttemptOf`); `set`/`endAttempt` still refuse anything but
  exactly one open attempt. Asks are kept per step: an engine park (with a code) replaces
  everything, a mid-turn ask stands beside a sibling's, and an executor's `awaitOperator` waits
  for the resolution of ITS node@visit. Steer and soft stop take a node (`--node`, the routes'
  `node`) and refuse, naming the live branches, when several turns are live and none is named;
  a steer to a live sibling is never carried into another branch's prompt. Jumping to a branch
  is refused (jump to its parallel step), and so is a jump instruction to a parallel step,
  which has no prompt to carry it. A drafted graph may not contain one (`draftRuleProblems`),
  the builder opens and draws one (`specFlowEdges`) but does not edit it yet, and the run view's
  DAG draws the fork/join edges the server's graph API adds (`Graph.flowEdges`, dashed).

- **A draft is a proposal; Save is the approval (HOW-56, HOW-65).** A `draft-graph` run
  (`graphs/draft-graph.ts`) publishes `graph.draft = { spec, prompts, based_on, notes }` and
  writes nothing else. What a draft may contain is narrower than what the builder allows: only
  EXACT command built-ins and never `runs:launch`, no approval step, its base's `defaults`, no
  per-step `config`, and a copy of a read-only step stays read-only (`draftRuleProblems`). It is
  checked in the outputs check by `checkGraphDraft` — `specProblems`' blocking half plus those
  rules plus `nameTakenProblem`, the SAME verdict Save runs — so a published draft is one that
  would save, and a draft refused twice parks quoting every problem. HOW-136: THE DRAFTER WRITES
  FILES, AND THE STEP PUBLISHES THE SPEC READ FROM THEM. The agent returns `{ files, copies,
  based_on, notes }` — `graph.dot` plus a Markdown file per agent step, a copied step as a file
  with front matter and no body, named in `copies`. The outputs check reads it with node-free
  `core/graph-draft-dot.ts` `readDraftFiles` (the copied text placed under the file's front matter,
  then `compileGraphDot(…, { verdict: false })`), runs `checkGraphDraft` over the parsed draft,
  and returns `{ publish }` (`CheckResult`, engine/executors/outputs.ts), so `parseOutputs`
  publishes the parsed `{ spec, prompts, based_on, notes }` in place of what the agent wrote and
  nothing downstream of the log changed. A format error is the compiler's own `file:line: …`,
  sent through the same-session repair turn; it reports one at a time, where spec problems are
  all reported at once. A `spec` in place of `files` is refused, a `drafted_*` attribute typed
  into the draft is dropped, and reads are derived from the instructions (a copy's from the
  copied text), as Save derives them. The catalog and a redraft's previous draft still reach the
  drafter as JSON. A body may be
  `{ copyOf: <prompt id> }`; it is materialised AT SAVE by `materialiseBodies`, includes
  expanded exactly as at pin time, so what was reviewed is what a run pins. HOW-135: the original is
  found in the graph directory that owns its id first, then on the prompt search path — the
  engine's own pin order (`graphs/local.ts` `dotPromptRaw`), since a graph saved as a directory
  has no file in a prompts directory. PROVENANCE IS THE
  SERVER'S: `spec.drafted = { run, draftHash[, edited] }` is written only by `web/draft.ts` —
  the card's Save builds it from the run log, and the builder PUT ignores any `drafted` a client
  sends (it derives one from `fromRun`, keeps the file's own on an update, else strips it);
  `edited: true` marks any save that went through the canvas, because `draftHashOf` ignores
  positions on purpose. Whether a run's draft is SAVED is derived — the local graph whose
  `drafted.run` is that run — and never stored on the run, so a reload or a second tab cannot
  offer Save twice. The card, the review page and the builder's `?fromRun=` all read ONE diff,
  `core/draft-diff.ts`, computed on the server; it matches steps to the base by exact id, the
  rule `draftRuleProblems` uses, so `grantsNewWrite` (which turns the card's Save into "Review
  and save") covers every `permission` advice by construction.

- **The run report is derived, and the agent contributes data, not HTML (HOW-78).** A run's
  central home is its tab strip — Plan (the plan + its acceptance contract; a comment is a steer
  to a live steerable turn, else a jump back to `implementation.plan` carrying it), Chat (the
  transcript; it was labelled Build until HOW-159) and Report, with Build (the step list). The report is ONE self-contained HTML page, laid out as a system map
  OF THE CHANGE — request path on the left, lanes of new/changed/reused/external components in
  the centre with a token that plays the flow, "What it does" / "How it's built" per component on
  the right, then a worked example and the folded run history; evidence and plan collapse below
  (the first version led with run bookkeeping and was rejected for it). It is rendered by
  `core/run-report.ts` from the log (`web/report.ts` gathers the model; `GET
  /api/runs/:id/report` and `howdah report` serve the same page). The only thing an agent adds
  is `change_map` — what the change is, as JSON — from implement-ticket's read-only
  `implementation.report` step between a passing local review and publish; a run without one is
  offered "Map this change" (a jump to that step). So it works on every
  harness, needs no hosted artifact, and nothing is stored: screenshots are embedded as data:
  URIs, the page loads nothing, and `asChangeMap` drops malformed rows rather than throwing.

- **A Feature is a second log, and a binding lives ONLY there (HOW-114, `docs/designs/feature-canvas.md`).**
  `$HOWDAH_HOME/features/<id>/feature.jsonl` is an `EventLog<FeatureEvent>` — the same writer as a
  run's, over a disjoint union (`log/feature-events.ts`), so a feature event cannot be appended to
  a run log (a compile error, pinned in `log/log.test.ts`). The drawing is Excalidraw's, saved as
  `scenes/<sha256>.json.gz` (canonical JSON, deleted elements and `customData.howdah` dropped) with
  images stored once under `files/<sha>.bin`, blob first, then `scene-saved` inside `appendIf`,
  which refuses a stale `base_hash` (409, "This drawing changed in another tab"). Which shape is
  which box is `box-bound` / `link-bound` in the log, NEVER data in the scene — `link-bound`
  carries only the arrow's element id, and its ends are read from the scene each time
  (`core/feature.ts` `resolvePicture`), so Approve can refuse a broken picture by naming each
  problem. A feature's runs are found from `run-started.feature` (else `inputs.feature`) on each
  run's first line — lineage, never control, like `run-spawned`.
  HOW-115: APPROVE LAUNCHES THE PLAN EXACTLY ONCE. After `feature-approved` the route calls
  `claimAndLaunchPlan` (web/feature.ts), which `feature launch` also calls. It appends
  `plan-launch-claimed` under the feature log's lock, one claim per revision and the first one
  stands. Only then does it spawn plan-feature on the deterministic id `feature--<id>--r<rev>`,
  and it records `plan-launched`. The plan's own `run.jsonl` existing is the proof of launch.
  With no run log, a claim younger than a minute is "starting" and an older one is "unknown":
  nothing respawns by itself, and Retry (`--retry`) starts it once. plan-feature's first step
  is `feature:check-claim`. A run given a feature whose log did not claim THIS run id parks
  `feature-unclaimed`, naming `feature launch`. With no feature the step does nothing.
  `feature`, `qa_case` and `feature_box` are OPTIONAL INPUTS (`GraphDef.optionalInputs`, a
  default each, ""). So a graph without a feature renders every prompt byte-identically.
  `graphs/feature-additive.test.ts` holds that against `fixtures/pre-feature-renders.json`, and
  holds the shape change to exactly `graphs/feature-additions.ts`. `pre-spec-shapes.json` is
  untouched; the three graphs are pinned in the sibling `feature-shapes.json`. A slice names
  its workspace (required with a feature) and the boxes it changes (`[]` allowed, never
  forced) and its neighbours. runs:launch tags each child through `featureInput`, the one way
  a run is tagged.
  HOW-116: REVIEW IS READ FROM THE TAGS AS GIVEN. The Review tab folds the finished children's
  `change_map` through `whereFold`. That is the same `featureRuns` lineage, never a second way
  to find runs. The lane of a part with no box is the report's `none_kind`, never a guess from
  a file name. An untagged part is a gap, kept apart from the lanes. A neighbour named with no
  bound link between is "link unproven", never "built, not drawn". Map proof
  (`GET /api/features/:id/proof`, `web/feature-proof.ts`) maps each workspace at its run's own
  commit and shows the map's tier unchanged. Present (`P`) and Export ADR (`core/feature-adr.ts`)
  live under More on Review.

- **The co-pilot is an ordinary run that asks quietly, one generation at a time (HOW-126,
  `docs/designs/feature-copilot.md` CP-1, CP-2, D5, D7).** Question my drawing starts
  `question-feature` (`graphs/question-feature.ts`): `feature:scene` → `copilot.turn` → back, no
  workspace (the agent's working directory is its run dir), no `maxVisits`, `awaiting-answer`
  page-scoped and mid-turn asks refused, so a question never rings and never reaches the inbox.
  `feature:scene` (engine/executors/feature-scene.ts) publishes `feature.scene` — `sceneText`,
  `pictureGaps` (the SAME function as the Picture panel, pinned in `graphs/builder.test.ts`), the
  unapproved changes and the scene's PNG (`features/<id>/previews/<hash>.png`, uploaded by the
  viewer after each save, copied into the run dir only for THIS hash) — and `copilot.history`,
  folded from every generation's log by `core/copilot.ts` `foldCopilotHistory`, the one fold the
  panel's Earlier questions also reads. The turn writes `copilot.turn` AND `copilot.question`
  (HOW-125's ask needs exactly one `*.question` write), held equal by `copilotTurnProblem` in the
  outputs check, which also refuses an `about` id not in the scene and any `levels` (B1c's).
  `web/copilot.ts` `pressCopilot` is the one press: ids are `copilot--<feature>--g<n>`, claimed
  by an atomic mkdir so a double press or a second tab joins; a NEW generation starts when the
  current one ended, parked `graph-changed`/`engine-error`, or runs a graph whose hash is not the
  current `question-feature`'s, and an answer sent to such a stale generation becomes the next
  one's `opening_answer` instead of a reply. `featureRuns` never lists a co-pilot run.
  HOW-130 (B1c): a turn's `levels` (`{slug, level 1-5, quote}`) are checked by node-free
  `core/copilot-levels.ts` `levelsProblem`, reached from `copilotTurnProblem` and so through the
  same-session repair turn: the quote must be in the TYPED part of `copilot.answer` (feature:scene's
  `answerForTurn`, never the drawn part), the slug bound in the feature log (`feature.scene.slugs`),
  and a level moves one step from `copilot.history.levels`. The history keeps the latest accepted
  level per slug across generations; the diagnostic still reads `answered`, never levels (R2-5).
  That new read is ALSO what changed the graph hash, so pre-HOW-130 generations are stale (D7).
  HOW-131 (B2): THE DRAWN PART OF AN ANSWER IS THE SERVER'S. I drew it posts `{answer, drew: true}`;
  `pressCopilot` writes `answer.drawn` itself, as `core/copilot-drawn.ts` `describeSceneChange` over
  the scene the standing question was asked about and the latest saved scene, and drops any `drawn`
  a client sent on every answer. Nothing meaningful changed (a move alone is nothing) is a 400 the
  card shows verbatim. A drawing never earns a level: quotes still come from the typed part only.
  A turn rendered with a Show me answer MAY carry `ghost` (`core/copilot-ghost.ts` `ghostProblem`,
  reached through `copilotTurnProblem`): a few boxes and arrows, no coordinates. The page lays it
  out (`web/app/feature/ghost.ts`) and draws it as overlay marks (`sketch-box`, `sketch-line`),
  NEVER scene elements, so the scene hash cannot move (`overlay.test.tsx`). Accept inserts ordinary
  elements through `CanvasApi.insert` — arrow bindings written both ways, because a skeleton arrow
  binds only to elements made in the same call — and the ordinary autosave stores them; nothing is
  bound for the operator. Accept and Dismiss are `ghost-decided {generation, visit, decision}` in
  the FEATURE log (`decideGhost`, POST `/copilot/ghost`; the first decision stands), never run
  state. A turn's `decision` is folded onto the exchange BEFORE it (the answer it settled); Pin as
  decision there is pre-filled with the operator's own words and posts the existing `/decisions`
  route with `copilot: {generation, visit}` — lineage only, which is how the panel reads "Pinned".
  AND A NEW PROMPT IS A NEW GENERATION: the graph hash covers declarations, not prompt text, so a
  generation whose pinned `copilot.turn` version is not the store's current one
  (`FeatureCtx.promptVersion`) is stale too. An accepted revision of that prompt therefore opens
  g<n+1> on the next press, quietly; a log that names no pinned version is never judged.

- **The QA pair runs before every local review, and the harness owns the browser (HOW-117).**
  implement-ticket (and so implement-stacked) runs `qa.replay` → `qa.run` between evidence and
  local_review. `qa.replay` (the `qa:replay` built-in, `engine/executors/qa.ts`) reads `qa_case`
  and publishes `qa.result`: an empty case is `not-checked` ("no QA case for this slice") and
  routes STRAIGHT to local_review (FC-9); a case it can read is `pending` with its hash, which is
  the one route to `qa.run`. `qa.run` is an agent step marked `browser: true` (validate: it must
  be `changesFiles: false`, not read-only, declare no `tools`, and not be a parallel branch). For
  such a step `qaRunExecutor` owns everything around the turn: the QA lock for the WHOLE visit
  (`qa-lock.ts`; a wait logs ONE `qa-lock-waiting` naming the holding run, shown as the Chat's
  waiting line), ONE preview start (`preview.ts`, `qaReadyTimeoutMs` per workspace, default 60s,
  `workspace preview … --qa-ready-timeout`) stopped in `finally`, and the hand-written browser
  MCP server (`qa-browser-mcp.ts` over `cdp.ts`, which opens only the app under test's origin and
  picks every screenshot path itself under `<run>/evidence/qa/<node>@<visit>/`) attached through
  `--mcp-config` + `--strict-mcp-config` with `--tools ""`. It runs on claude only: any other
  harness publishes `not-checked` with the reason and spawns nothing. `normaliseQaResult` makes
  the verdict the harness's: one row per case step, a missing row is `not-checked`, a pass with
  no screenshot is `not-checked`, and the status is re-derived from the rows. local_review and
  publish read `qa_case` + `qa.result` through `_qa` COPIES of their prompts (`ticket.local_review_qa`,
  `delivery.publish_qa`, `stacked.publish_qa`): the copy is the original body plus one trailing
  `{{#if context.qa_case}}` block, so an empty case renders byte-identically (held by
  `graphs/feature-additive.test.ts` and the copy-drift test in `graphs/qa-prompts.test.ts`), and
  improve-codebase / implement-slice keep the originals. The splice and the prompt swaps are
  declared in `graphs/feature-additions.ts`. A FLOW (a feature's, saved as `flow-saved`) is
  checked by the `qa-flow` graph (`graphs/qa-flow.ts`, pinned in `feature-shapes.json` as
  `FEATURE_BORN`), launched from the Review tab's Proof lens (`web/app/feature/proof-lens.tsx`,
  `web/feature-flows.ts`) through `launchArgs`, only in one of the feature's own registered repo
  workspaces (R15). qa-flow runs are proof, not builds: phase, Build and Where skip them, and a
  run handed an older case than the flow now holds is shown as such, its verdicts not borrowed.
  HOW-118 (FC-10): WATCHING IS LIVENESS, NOT RUN STATE. While a browser step runs, qa-browser-mcp
  (`--live`) writes the screencast's latest frame to `runs/<id>/qa-live/frame.jpg` (core/qa.ts
  `QA_LIVE_FRAME`), throttled and temp-then-rename (`writeFileAtomic` takes bytes), never a log
  event. qa.ts clears `qa-live/` when it takes the lock and again in the visit's `finally`.
  `GET /api/runs/:id/qa-live` (web/qa-live.ts, outside the evidence route) streams it as MJPEG, or
  one JPEG with `?once=1`. `FlowRunView.live` needs a RUNNING run as well as the file, so a frame a
  dead runner left is never shown as live. The Proof lens plays the stream beside the steps, and
  afterwards Replay screenshots walks `qa.result`'s per-step screenshots (←/→ inside the region,
  no autoplay).

### Module map

| Path | Role |
|---|---|
| `core/` | graph schema (`graph.ts`), path validator (`validate.ts`), context store, template/render contract (`template.ts`) + its node-free reference grammar (`template-refs.ts`), the graph-as-data model the builder writes (`graph-spec.ts`), a graph written as DOT plus Markdown (`graph-dot.ts` over the parsers `dot.ts` and `dot-frontmatter.ts`, HOW-133: node-free, the directory as data) and its writer in one standard layout (`graph-dot-write.ts`, HOW-135: what the builder saves a new graph as, proven by compiling its own output), the harness table (`harnesses.ts`), the ask-the-human model (`ask.ts`, HOW-25), an asking step's structured answer (`answer.ts`) and the one quiet-park predicate (`page-scope.ts`, HOW-125), the stacked-slice contract (`stack.ts`, HOW-57: the `deps` input and the two built-ins' keys), the drafter's catalog (`catalog.ts`), a draft as the drafter writes it — DOT plus Markdown — read into the published spec (`graph-draft-dot.ts`, HOW-136) and a draft's diff against its base (`draft-diff.ts`, HOW-65), the node-free Feature fold (`feature.ts`, HOW-114: bindings, approval problems, scene hashing, phase, the run rollup and the Where-lens fold; HOW-124: `pictureGaps`, the co-pilot's Picture checks — structural gaps in a drawing found by code, drawn by `web/app/feature/copilot-panel.tsx`), the co-pilot's contract and history fold (`copilot.ts`, HOW-126), its ghost sketch (`copilot-ghost.ts`) and the drawn part of an answer (`copilot-drawn.ts`, both HOW-131), the QA case and verdict model (`qa.ts`, HOW-117: node-free, `asQaResult` never throws), generated `prompt-ids.ts` |
| `graphs/` | the runnable graphs + `index.ts` registry, `local.ts` (the operator's own, from `$HOWDAH_HOME`), `registry.ts` (merged catalog), `typecheck.ts` (tsc gate), `builder.ts` (HOW-22: renders a GraphSpec into a module and saves it transactionally over the graph AND its prompts); `implement-ticket`, `implement-slice` (design on the map → approve → build → drift), `plan-feature` (HOW-23: decompose → approve → ticket each → launch a run each) with its pure `slice-plan.ts` contract, `implement-stacked` (HOW-57: `stackedFrom(implement-ticket)` for a slice with dependencies), `question-feature` (HOW-126: the Feature co-pilot's question loop), `improve-codebase`, `review-teammate-pr`, `write-doc`, `research`, `quick-task`, `qa-flow` (HOW-117: check one feature flow in the running app); `delivery.ts` shared publish/repair half |
| `map/` | the code-derived system map (syntactic tier): tree-sitter extraction (`extract.ts`, `facts.ts`, `adapters.ts` + `queries/`), content-addressed store, `assemble.ts` (identity keys, MountResolver), `ts-resolve.ts` (HOW-103: TS specifiers through tsconfig `paths` and workspace packages, proven or an `unresolvedImports` row with the reason), `ghosts.ts` (GhostSet validator), `drift.ts`, `neighbourhood.ts`, `compiler.ts` (the TS compiler tier — the scoring oracle only) and `score.ts` (precision/recall per edge kind, printed in CI) |
| `prompts/` | one `.md` per prompt (front-matter `id`/`version`), codegen, `store.ts` (load/list/accept with stale-base + undeclared-read guards), `proposals.ts` (lifecycle + review view), `library.ts` (read model: consumers, feedback, outcome join, render reconstruction) |
| `log/` | event union (`events.ts`), the Feature log's own disjoint union (`feature-events.ts`, HOW-114), durable JSONL writer (`EventLog<E>`, default `RunEvent`), view-time `coalesce.ts` |
| `adapter/` | pure harness → `AgentEvent` mappers (`claude.ts`, `codex.ts`, `cursor.ts`, `opencode.ts`), chunk-safe `parse.ts`, `capabilities.ts` matrix |
| `engine/` | `run.ts` (loop, routing, pinning, effects, attribution), `replay.ts`, `reconcile.ts` (git probes + worktree fingerprint), `attention.ts`, `control.ts` (replies, decisions, runner lock), `slice-decision.ts`, `slice-map.ts`, `executors/` (HOW-57 adds `await.ts` `runs:await`, `restack.ts` `git:restack` and the leaf `git.ts`; HOW-117 adds `qa.ts` — `qa:replay` and the browser step's wrapper — over `qa-lock.ts`, `preview.ts` and `qa-browser-mcp.ts`) |
| `cli/` | `main.ts` verbs, `new-graph.ts` scaffolder (writes into `$HOWDAH_HOME`) |
| `config/` | `config.json` workspaces + settings, `tuning.json` overlay, GitHub repo registration |
| `web/` | Bun server (read model + reply/launch/control writes, SSE), `derive.ts` read model, `draft.ts` (HOW-65: a draft-graph run's draft, its Save, and the builder's provenance rule), `stages.ts` (HOW-159: the step-to-stage table, node-free so the browser reads it too), `swarm.ts` (HOW-146: re-exports that table, the rule for how a run ended, and the replay fold behind `GET /api/swarm/replay` — `deriveSummary` puts `stage` and `ending` on every run summary through it), `copilot.ts` (HOW-126: the co-pilot's read model and `pressCopilot`), `feature.ts` (HOW-114: `$HOWDAH_HOME/features/<id>/` — the feature log, gzipped scenes and images stored once by hash, every decided write under the log lock, and `/api/features`), `/panel` in `app/panel/` (HOW-148: `main.tsx` the page, `bridge.ts` the three messages to the Mac app, `shown.ts` the shown/acknowledge rule; HOW-155: `recap-plan.ts` and `recap.tsx`, the morning recap) over the swarm in `app/swarm/` (`engine.ts` pure, `replay.ts` the replay as its input, `field.tsx` the canvas), Features screens in `app/screens/features.tsx` + `feature.tsx` with their parts in `app/feature/` (the canvas host and its loader, autosave, the glyph overlay, the Plan and Build panels), React app in `app/`: `main.tsx` is the shell/nav/router only, screens in `app/screens/` (HOW-65 adds `draft-review.tsx`, `/runs/:id/draft`), run-detail panes in `app/run/` (`draft.tsx` is the draft card and the list the review page shares; Chat is the default: `run/chat.tsx` folds the run into one conversation and carries the standing ask inline, HOW-25; HOW-27 made it ONE scrolling transcript with the composer permanently at its foot — the Transcript/Ask tab split is gone, not moved, and the composer asks the read-only route and never replies to the agent, because one box that silently changes target on whether the run is parked is a box that sends the wrong one), builder in `app/builder/` (HOW-24: `canvas.tsx` + `node-card.tsx` + `edge.tsx` + `palette.tsx` + `properties.tsx`, with `step-form.tsx`/`branching.tsx`/`fields.tsx` as the panel bodies and `routing.ts` choosing each wire's sides, lanes and caption), the read-only graph in `app/graph-dag.tsx` (HOW-68: a React Flow viewport over cards and wires it draws itself — the run's Graph tab, the Graphs screen, the draft review) laid out by `app/lib/dag-layout.ts` (dagre, the only file that imports it), primitives in `app/components/ui/`, helpers in `app/lib/` (`layout.ts` is the builder's placement, `timeline.ts` the poll fold) |
| `reviser/` | GEPA-method revision script, eval cases, generated proposals; `eval/ab.ts` the paired A/B, `eval/mine.ts` + `eval/scrub.ts` the golden set's miner and its privacy rules, `eval/split.ts` the held-out split, `eval/kappa.ts` judge–human agreement (HOW-100) |
| `watchdog/` | out-of-process heartbeat/attention checker + launchd plist; `systemd.ts` (HOW-142: the Linux schedule — the two user units as a pure function, the install `howdah setup` runs, and doctor's `watchdog` row) |
| `install/` | HOW-141, the installable binary: `assets.ts` (the one owner of repo-relative paths: `assetRoot`, `sourceRoot`, `selfCommand`, `internalCommand`, `buildInfo`), `pack.ts` (the embedded asset pack and its atomic unpack), `entry.ts` (the compile entry: unpack, then `__internal` helpers or the CLI), `build.ts` (bundle the viewer, write the pack, `bun build --compile` per target, tarballs + `checksums.txt`), `formula.ts` (the Homebrew formula, rendered per release), `npm/` (the `bunx howdah` launcher and its staging script) |
| `mac/` | HOW-150, HowdahBar.app: a Swift PACKAGE (no Xcode project; `swift build`, `./test.sh`, `./build-app.sh`), outside the bun suite and `tsconfig.json`. `HowdahBarCore` is Foundation-only and holds everything tested: `ServerLocator.swift` (server.json with a live pid, then config.json `viewerBase`, then :4711; loopback addresses only), `Decoders.swift` (one pure decoder per response), `BoardEvents.swift` (the stream parser), `Presence.swift` ("Howdah isn't running" after 10 s with no answer; the retry backoff) and `ServerClient.swift` (the read-only loop: only GETs, no token, and "live" is the server's `ending == null`, never worked out). HOW-151, the menu-bar swarm: `SwarmPlan.swift` is the PURE choice of what is drawn — a dot per live run of the four live statuses, amber when the status is needs-input OR `GET /api/attention` lists the run (so within one 5 s poll), every asking run its own dot, calm runs merged into one cluster above `maxDots` (the menu bar keeps `maxDots` dots; the web panel merges every calm run), a slot kept while a run stays in its stage, and no drift or breath under Reduce Motion, no animation at all in Low Power Mode, display sleep or screen lock; `SwarmDials.swift` reads the viewer's `/motion/swarm.json` (defaults held equal to the repo's file by a test) and `SwarmTokens.swift` reads `GET /api/tokens`, so Swift holds no hex literal; `ServerClient` reports them as a `SwarmFeed`, and a server without either still connects and keeps the count. `HowdahBar` is the AppKit accessory app (status item and menu; `SwarmView.swift` draws a plan with Core Animation layers and has NO timer or display link, `SwarmConditionsMonitor.swift` watches the four conditions). HOW-152, the panel: a left click on the item or a user-set hotkey (sindresorhus/KeyboardShortcuts pinned EXACTLY to 1.15.0, the last tag that builds without Xcode's `#Preview` plugin; no default shortcut) toggles a non-activating `NSPanel` (`Panel.swift`) over vibrancy, hosting a `WKWebView` that loads `<base>/panel` as soon as the client connects and is kept alive (`PanelBridge.swift`; its main frame loads nothing else, and it injects the one rule that makes the page's `body` transparent, since `web/app/panel` is not changed for the app); the menu moved to right/control click. Every decision is pure in `HowdahBarCore/PanelBridge.swift` and tested: `decodePanelMessage` (bridge.ts's three messages, anything else nil), `viewerURL` (an `openViewer` path may not leave the server), `PanelPresence` (`shown` = open, drawing the page, and not locked / display asleep / screensaver — design R12) and `shownScript`, which a test holds to `SHOWN_EVENT` in `web/app/panel/shown.ts`. `PanelController.swift` re-sends the current `shown` after EVERY page load, because a reloaded page has heard no event and would fall back to tab visibility behind a locked screen. The native code still sends no write and holds no token; the hosted page carries the write token as it does in a tab. By hotkey the panel is instant, by click 150ms on `--ease-out-strong`. HOW-154, the window, the Dock tile and notifications: the app is `.regular` (no `LSUIElement`; the Dock icon is always there and closing the window does not quit). `Window*.swift` host the WHOLE viewer (`<base>/`) in a `WKWebView` with native chrome (full-size content, no title, traffic lights placed by hand over the sidebar, never an `NSToolbar`, whose view would take the page's clicks); its main frame loads only this server, other links go to the browser, and `openViewer` from the panel and Open Howdah now open this window. web/ is NOT changed for the app: `HowdahBarCore/WindowBridge.swift` builds three scripts injected at document start and tested in JavaScriptCore — chrome (`data-host="mac"`, the sidebar's top padding by the shell's class names, which a test reads `web/app/main.tsx` to hold, and drag/zoom messages), focus, and notifications. THE APP IS NOT A SECOND NOTIFIER: a web view has no `Notification`, so `notificationShim` gives the page one backed by `UNUserNotificationCenter` (`WindowNotifications.swift`) and the viewer's own contract runs unchanged (permission from Settings on a click, a confirmed test before `notify: true`, an ack per record, reminders through the OS); nothing native decides a ring or sends a write. `document.hasFocus()` is the app's answer (`WindowPresence`: open, key, app active, not locked / asleep / screensaver), false until the app has spoken and re-sent after EVERY load, because the viewer acknowledges every listed ask while focused. THE PAGE LIVES ONLY WHILE THE WINDOW IS OPEN: closing unloads it, so the beat stops and the OS path rings; a kept-alive hidden page would claim delivery with nobody there. `DockTile.swift` is the PURE tile plan — the badge is `Counts.needsYou` (the nav's count; the system's red, nil at zero, switched off or not connected) and the dots are `SwarmPlan` with motion paused, at most `laneRoom` a lane — drawn by `DockTileView.swift` and redrawn only on change; the tile's night, ink, eye and mark path are constants a test holds equal to `tokens.css` and `logo.svg`. The two Dock settings are UserDefaults, launch at login is `SMAppService` read from the system each time (`AppSettings.swift`, `LoginItem.swift`), and `MainMenu.swift` exists because a web view gets ⌘C/⌘V from an Edit menu. HOW-156, the screensaver: `HowdahSaver` is its own target and dynamic-library product, wrapped into `build/Howdah.saver` by `./build-saver.sh` (`--install` copies it to `~/Library/Screen Savers/`). A `ScreenSaverView` (`HowdahSaverView.swift`) hosts `/panel` in a web view (`SaverWeb.swift`): one engine, no native port. `HowdahBarCore/Saver.swift` holds every decision, pure and tested: `saverContent` (connected with live runs = `/panel`; connected with none = `/panel?replay=…&until=…`, the last 12 hours, reloaded after `saverReplayLoop`; no server = the native quiet field), `isSaverURL` (the only main-frame load), and what is injected. THE SCREENSAVER ACKNOWLEDGES NOTHING, and it does not get there through `howdah:shown` (false would stop the field drawing): it sends no event, registers no `howdah` handler, takes no clicks, and stops the write itself — `saverAckRuleList` blocks `/api/attention/ack` (the live page is not loaded until the rule compiles; if it cannot, the replay stands in, `saverSurface`), and `saverReadOnlyScript` makes `fetch`, `XMLHttpRequest` and `sendBeacon` refuse everything but GET and HEAD, held by a test that runs the script. Tests read `web/app` to hold the ack path, the page hooks the saver's style hides and the `replaySpeed` dial. `HowdahSaverPreview` shows the view in a window (`-home <path>`). HOW-162, the server and the release: a release app carries the howdah binary in `Contents/Resources/howdah` and starts it as the per-user LaunchAgent `dev.howdah.server` (`HowdahBarCore/LaunchAgent.swift`, pure: the plist, a PATH built from the CLIs' install directories, and `decideServerStart` — a live `server.json` is used, no binary does nothing, an identical plist is kickstarted, anything else is rewritten and bootstrapped; `HowdahBar/ServerAgent.swift` spawns `/bin/launchctl`, a local spawn, never a server write). It reads `GET /api/harnesses` once per connection and names a missing core CLI in one menu line (`Harnesses.swift`). Sparkle (pinned exactly) is embedded but OFF unless `Info.plist` carries `SUFeedURL` and `SUPublicEDKey` (`Updates.swift`). `build-app.sh --binary --version` and `build-dmg.sh` make the unsigned DMG, and `install/cask.ts` the cask `howdah-app`, in release.yml's `mac-app` job HOW-157, the notch: with the setting on (`AppSettings.notchAsks`, OFF by default) and a notched screen, the ONE panel is presented from the notch — the same `/panel` page, `PanelBridge` and `PanelPresence`, so `shown` and the acknowledgement rule do not know where the panel sits. `HowdahBarCore/Notch.swift` holds every decision, pure and tested: `notchRect` (from `safeAreaInsets.top` and the auxiliary areas), `panelStyle` (asked at every show), `notchPanelFrame`, `NotchAsks` (the first attention list is the baseline; a new id opens the notch once; it is held while locked, asleep or in the screensaver and consumed while the viewer window is focused, the panel is open or the notch is off) and `notchKeyAction`. `Notch*.swift` in the app read the screens (`-fakeNotch YES` for a Mac without one), dress and undress the panel (`NotchPresentation`), and feed `NotchAsks` the list `ServerClient` already polls. A notch opened by an ask is ordered front WITHOUT the keys (the page answers on `1`, `2`, Enter), so a click elsewhere closes it through a mouse monitor; it is not a notifier and sends nothing. `PanelController` carries only the hooks (`Trigger.ask`, `notch`). Tests are swift-testing over JSON recorded from the real endpoints |
| `tools/` | `tools/visual/` — the viewer's capture harness (HOW-68): `seed.ts`/`lib.ts`/`content.ts` build a demo home by driving the real engine with scripted executors, `live.ts` holds genuinely live runs, `serve.sh` serves it (and an empty home on the next port), `shoot.mjs` captures and measures every screen, `analyze.py` is the standards gate. Outside `tsconfig.json`'s `include` on purpose |
| `research/` | Orbital spec, feedback doc, DOT exports, UI captures — the inputs this design was built from |

### Node kinds and executors

`parallel` (HOW-73: runs its read-only branches at once in the one runner, then its join —
see the invariant above), `agent` (prompt through a harness), `command` (`bash -c`, facts from the final JSON line of
stdout, or the built-in `probe:pr`), `worktree` (`create`/`remove` under
`$HOWDAH_HOME/repos/<repo>/worktrees/` on a `howdah/<run-id>` branch, grouped by the
registered workspace name; a dirty worktree refuses to die),
`wait`, `terminal`. `engine/executors/index.ts` maps kind → implementation;
`liveExecutors()` dispatches `agent` on the resolved harness, `stubExecutors()` throws with
the gap named. Every executor resolves its cwd through `effectiveCwd()` so a run "moves
into" its worktree without the engine mutating state.

Agent nodes get an **outputs contract** on the rendered prompt: the final line must be
`{"outputs": {...}}` with exactly the node's declared writes. It is generated from the graph
declaration and assembled with every other suffix (jump, reply, refusal, skill hint) in
`core/template.ts` *before* hashing, by versioned builders (`SUFFIX_VERSION`) — executors
send the prompt unchanged. Don't hand-write it in a prompt. If the final message still lacks
the contract, the claude and codex executors ask ONCE more on the same session/thread
(`executors/outputs.ts` buildRepairInstruction, same keys); that follow-up turn is outside
`rendered_hash` by design — the hash covers the first turn.

`approval` nodes (slice 1a) park `awaiting-approval` without consuming a visit and resolve
from decision events; agent nodes may declare `requires: { approvalOf }` (a pre-start gate
that also re-checks the live worktree fingerprint) and `readOnly: true` (plan mode that no
override can raise). Command built-ins beside `probe:pr`: `map:extract`, `map:reextract`,
`map:drift` (`engine/executors/map.ts`), `runs:launch` (`engine/executors/launch.ts`),
`runs:await` and `git:restack` (HOW-57, `engine/executors/await.ts` / `restack.ts`),
`feature:scene` (HOW-126, `engine/executors/feature-scene.ts`: a feature's drawing and the co-pilot's history), `pr:auto-merge` (HOW-82, `engine/executors/auto-merge.ts`: the forge's auto-merge on a
default-branch PR, retried like `probe:pr` when the forge is unreachable) and
`verify:run` (HOW-12, `engine/executors/verify.ts`), which runs the repo workspace's
`verifyCommand` (config.json; `workspace add … --verify "<cmd>"` / `workspace verify <name>
<cmd>`) in the worktree and publishes `verify.result` — `pass`, `fail` (the attempt still
SUCCEEDS: a red suite is evidence for the reviewer, not a park) or `not-checked` with a reason,
never a silent pass. implement-slice runs it between `map.drift` and the local review. General
commands and verify share one spawn (`engine/executors/shell.ts`), which kills the script's
whole process group on timeout.

The ENVIRONMENT CONTRACT (HOW-15, the ticket's Option A — human-set, never agent-authored):
a repo workspace's `setupCommand` (`workspace setup <name> <cmd>`), `verifyCommand` and
`preview.command` are published by `create_worktree` as `worktree.setup_command`,
`worktree.verify_command` and `worktree.preview_command` ("" when unset; a preview counts only
with paths, as for `worktree.preview_paths`), and each graph's `implementation.implement` reads
them. Its prompt includes `implementation._verify_aware` and `implementation._environment`
inline, every block an `{{#if}}`, so a workspace with no contract renders byte-identically to
before. It is context, not a suffix: `context_read` carries it and reconstruction stays VERIFIED.
Howdah does not RUN the setup command. The shape change is declared in
`graphs/environment-additions.ts` and pinned in `fixtures/environment-shapes.json`.

THE ISSUE TRACKER IS OPTIONAL, AND IT IS CONTEXT TOO (HOW-143). A repo workspace's `tracker` is
`linear`, `github` (GitHub Issues, through `gh`) or `none`. Every path that registers a workspace
writes it, `none` unless told (`workspace add --tracker`, `add-github`, POST `/api/workspaces`);
a workspace with NO setting reads as `linear` (`config/config.ts` `trackerFor`), so nothing an
operator already had changes. `create_worktree` publishes it as three sticky keys of which exactly
one is non-empty — `tracker.linear`, `tracker.github`, `tracker.none` (`core/tracker.ts`; three
because `{{#if}}` has no else) — `linear` when no lookup is wired. The prompts that speak about a
tracker (`delivery.publish` and its QA copy, `implementation.plan`, `complete_ticket`,
`plan.tickets`) do so inside `{{#if context.tracker.<name>}}` blocks, and a step declares only the
keys its prompt names. A LINEAR WORKSPACE RENDERS BYTE-IDENTICALLY to before the setting:
`graphs/tracker-additive.test.ts` holds every render of the five graphs to
`fixtures/pre-tracker-renders.json`, captured before the change — never recapture it. The shape
change is declared in `graphs/tracker-additions.ts` and pinned in `fixtures/tracker-shapes.json`.
With `none`, `tickets.create` files nothing and returns each slice under its own id with `url: ""`;
`runs:launch` accepts a ticket with no url ONLY when its step reads a non-empty `tracker.none`.
`doctor` can check only `github` (`gh` installed and logged in). Plain folders have no tracker.

Routing: highest-weight passing condition wins; an unconditional edge is the weight-0
fallback; no matching edge parks the run (Orbital semantics), so exhaustive conditional sets
with no fallback are legal.

### Web app

`web/server.ts` is a read model over the same run logs plus a few writes (reply, launch,
pause/abort/resume/jump, open-in-IDE, open-run-folder, settings, tuning, feedback, proposal
accept/reject, slice comments/approval/redesign). HOW-142: what the two open actions ARE per
platform is `web/open.ts`, pure over `platform`/`env`/`which` (`ServerOpts` carries all three):
the login terminal is Terminal.app on macOS and `$TERMINAL`, else `x-terminal-emulator`, on
Linux, with the directory a positional argument of `sh -c`, never shell text; the run folder is
`open` / `xdg-open`. With none found the route answers 501 naming the command or the path, and
both spawn through seams (`openTerminal`, `openPath`) a test replaces. Jump is spawned detached (it resumes the
run), so the route refuses in-process first with the CLI's own precheck (`jumpRefusal`). It binds 127.0.0.1 and `guardRequest()` runs before every
route: a foreign Host is refused (DNS rebinding), a foreign Origin on a write is refused
(CSRF), a write must carry the `$HOWDAH_HOME/api-token` capability as `x-howdah-token` (401
otherwise — HOW-81: a write with no Origin is what the CLI and curl send, so without it a
supervised agent could approve its own ask), and a write body must be JSON. The token
(`web/api-token.ts`, 0600, reused across restarts) reaches the viewer in a `<meta>` in the
shell it serves, and `lib/net.ts` `installApiToken` attaches it to every same-origin fetch;
server tests shadow `fetch` with `web/test-token.ts` `withApiToken`, which reads it the same way.
`ServerOpts.repoRoot` overrides where `prompts/`, `feedback/` and `reviser/proposals/` are
read and written — tests must pass a temp root, or accepting a proposal mutates the repo. It never owns an engine loop —
launching spawns `cli/main.ts` detached. Live updates are SSE polling the log file. The
React app is bundled by `buildApp()` at server start into `web/public/app.{js,css}`
(gitignored); static responses are deliberately `no-cache`, since a stale cached bundle once
served an entire old UI.

**`/panel` is a second page, outside the shell, and its own bundle (HOW-148).** It is what the
Mac app's menu-bar panel hosts, and an ordinary page in a browser tab: the swarm field, the
viewer's own `StandingAsk` (reused unchanged), at most four run rows, then "All runs".
`buildApp`'s third build writes `web/public/panel/panel.{js,css}` from `app/panel/main.tsx`
with the same Tailwind plugin, and `/panel` serves `web/public/panel.html` through
`shellWithToken(token, file)`, so the write token is injected the one way. THE PANEL MUST NOT
CARRY THE SHELL'S NOTIFIER — `lib/presence`, `lib/attention-sound`, `lib/notify`,
`lib/attention-surfaces` (where `useAttentionSurfaces` moved, out of `lib/hooks.ts`, because
`run/ask.tsx` imports hooks) or `app/main.tsx` — and `web/bundle-split.test.ts` reads the built
bundle's module list to hold that, since it is a property of everything the entry reaches.
`app/swarm/engine.ts` is PURE (no DOM, no `Date.now`, no `Math.random`): `advance` folds run
summaries (HOW-146's `stage` and `ending`) into timestamped facts when the data changes, and
`frame(state, now)` evaluates every transition analytically, drift included, so equal inputs
give equal frames; colours are token NAMES. `swarm/field.tsx` only paints: on a canvas, only
while visible and only while the engine says something moves, resolving each token through a
probe element (every token is a `light-dark()` pair, so the custom property is not a colour);
what is READ — the stage names, the cluster's count, "N landed today" — is DOM text. HOW-161:
a run that MERGED in the last `landedHours` stays in done as a small still dot whose strength is
a pure function of its age (`landedStrength`), dated by the server's `landed_at` (web/swarm.ts
`landedAt`, the probe that first saw MERGED) against the wall clock the CALLER hands `advance`
as `wallNow` (a replay's moment while one plays); landed dots never count toward `maxDots`, and
only the newest `landedDots` are drawn. The dials are
`web/public/motion/swarm.json`, numbers only, imported as the engine's defaults. THE PANEL
ACKNOWLEDGES ONE THING: the ask whose card it has drawn, and only while SHOWN
(`panel/shown.ts` `decidePanelAck`). Shown is the app's `window` CustomEvent `howdah:shown`
(`detail: {shown}`, false on screen lock, display sleep and screensaver), which is the only
authority once one has arrived; before that, a browser tab's visibility together with focus
stands in. A hidden panel sends nothing, so the OS ring still fires. `panel/bridge.ts` is the
whole vocabulary to the app — `{type:"close"}` (after an answer; on Esc when
`escapeLayerOpen()` is false), `{type:"openViewer", path}` (every link into the viewer),
`{type:"size", height}` — through `window.webkit.messageHandlers.howdah.postMessage`, and
nothing is sent when that is absent. `?replay=<since>[&until=<iso>]` feeds the same engine from
`GET /api/swarm/replay` at `replaySpeed` (600x): no ask, no acknowledgement.

THE MORNING RECAP IS THAT REPLAY INSIDE THE LIVE PAGE (HOW-155), and it changes nothing in
`mac/` or on the server. `panel/recap-plan.ts` is pure and holds every decision; `panel/recap.tsx`
is the hook and the one line under the field. "Last looked" is the page's own, localStorage
`howdah-panel-last-looked`: read, then written, each time the live panel becomes shown, and
written again when it stops being shown and on `pagehide` (the app's panel and a browser tab
each keep their own). Each open makes ONE `GET /api/swarm/replay?since=` (`recapSince`: the
earlier of last looked and twelve hours ago, at most a day back); a refusal draws nothing.
`recapPlan` tells the window from last looked when a run changed after it, else the whole span
read, and `recapSentence` prints it as DOM text with the counts final and the zeros kept:
"Since 23:10: 6 runs moved. 2 merged, 1 failed, 3 waited on you (2 still waiting)." Play feeds
the field `runsAt(replay, clock)` from just before the first change and ends at the window's
end, on Skip, or when the panel stops being shown; the field then gets the live runs back. The
first open of a local day (`howdah-panel-recap-day`) plays by itself (`shouldAutoPlay`) only
when something moved, NO ASK IS STANDING (an ask outranks it and the day stays unspent) and
reduced motion is off. THE RECAP ACKNOWLEDGES NOTHING: while it plays the page draws no ask
card, so `decidePanelAck` has nothing to send, and the "N more runs are waiting on you" line
still says an ask stands; `shown.ts` is unchanged. It is off in `?replay=` and in the
screensaver, whose `dataset.saver` mark `recapDisabled` reads (a test in `mac/` holds that), so
neither key is written there.

UI conventions worth preserving: one canonical `RunStatus` enum with one renderer
(`app/status.tsx` — an inline-SVG glyph whose SHAPE is the state, colour second), and
**needs-input outranks failed** — a parked run waiting on a human is never shown as merely
failed. Which card a park gets is decided by the ask's OWN kind where the cards are drawn
(`run/ask.tsx` StandingAsk): a question gets `AskQuestionCard`, an ambiguous effect gets
`EffectCard`, an approval gets the approval card itself (`slice.tsx` ApprovalCard, so Approve is
in the conversation), a park the reply route would REFUSE gets `NoReplyCard` (HOW-69: no
composer, "Retry this step" — the run's resume — where that is the remedy, and a way to the
Graph tab where the answer is a jump), and everything else is answered in prose by `AskCard`
(a harness permission ask shows the command and offers Allow / Deny). Whether a reply would be
refused is `RunDetail.ask_reply`, computed on the server by `replyVerdict` (engine/control.ts) —
the same function `decideReply` runs, over the same graph registry the route uses — never
re-derived in the browser. Every card keeps the same contract — the sending → delivered →
collapsing moment, a refusal shown VERBATIM rather than collapsed into "failed", and
`id="needs-input"` on exactly ONE element, so a notification's deep link and the `A` key land on
the control.

**`DESIGN.md` is the authority for how the viewer looks and behaves (HOW-68); `PRODUCT.md` says
who it is for.** It wins over `tokens.css` when they disagree and supersedes `shaping.md`'s
Design section. Its five rules are each held by something that fails:

- **The alarm is said once.** Amber (`--attention*`) means a run is waiting on you and nothing
  else: the status glyph, the nav count, and the one ask card at the foot of the Chat
  transcript. The card is written for a person — `core/park-summary.ts` `parkSummary()` derives
  a label, a one-sentence title and a hint from the park's CODE (never by parsing the reason),
  and the same summary feeds the Runs list, the inbox and the notification; the engine's own
  message is one click away under "Full message". The engine's `[failed: …]` line on a turn is
  a quiet notice, hidden while that step's park is the standing card (`run/activity.tsx`
  `splitEngineNotes`).
- **One scroller per pane.** The shell is `100dvh` and never scrolls. A screen is
  `screens/frame.tsx` `Screen`/`SplitScreen` (header fixed → body scrolls); the element that
  scrolls is `components/ui/scroll-pane.tsx` `ScrollPane`, which is a named focus stop only
  while it overflows. `overflow: hidden` is for corners, never layout. List + detail is ONE
  split (`components/ui/panel.tsx` `SplitView`, with `DetailPanel` and `useListKeys`): each side
  its own scroller, Esc closes the detail, and under 1100px of pane the detail REPLACES the
  list — a selection made outside the list (a step picked in Chat) asks for the detail through
  `openRequest`. Details is a `Drawer`: non-modal, in the layout, `⌘I`, remembered, CLOSED until
  the operator opens it (HOW-159), and
  resizable from its edge (a real `separator`: pointer or arrows, 280px to half the room,
  remembered; a width kept from a wider window is clamped at render, and a drag or an arrow
  starts from the width on screen). It leads with the run's pull request, which is also a chip
  in the header. FOCUS (`F`, or Esc to leave) gives the open pane the window: the rail, the
  run's header and the drawer stand down and the tab strip carries the run's name, status, PR
  and the way out; it is kept for the session (`sessionStorage`), not as a preference. The
  Plan pane is one scroller around an 880px column, with the acceptance contract and the
  answer box beside it, sticky, once the PANE is 1160px wide.
- **One voice.** Atkinson Hyperlegible Next for everything read (DESIGN.md, decided 2026-12-15
  for the Mac window; the viewer has been on it since HOW-159, upright only, so an italic is
  synthesised), DM Mono only for what you would paste; six sizes (13/14/15/18/22/28), nothing
  under 13px, no uppercase labels. `web/public/tokens.css` is the
  single token source — every colour one `light-dark()` pair, the ONLY place a hex or a
  `font-size: Npx` may appear, fonts bundled under `web/public/fonts/` — and `app/globals.css`
  re-exports it to Tailwind. The ONE colour that is not a pair is `--night`, the ground of every
  live surface (the well, the live strip), the same in both themes; what sits on it sets
  `color-scheme: dark`. `app/tokens.test.ts` proves each text token is 4.5:1 on each
  ground in both themes (and the dark halves on `--night`), that `--fg-disabled` is readable
  (≥3:1) yet still reads as off, and that the scale is those six sizes. The theme is `color-scheme` on `:root[data-theme]`, so
  Tailwind's `dark:` variant is refused (it follows the OS, not the toggle).
- **Quiet density, and the window's vocabulary on every screen (HOW-159, DESIGN.md Chrome and
  The window).** A RUN row is status, name and time, 46px, with content 32px in from the pane's
  edge (`screens/frame.tsx`: the 60px header, `px-8`); what left the columns — the sentence, the
  stage, graph, run id, feature, PR and cost — is the row's detail (`screens/runs.tsx`
  `rowDetail`), opened by a resting pointer or the row's keyboard focus, and the filter still
  searches all of it. An asking row's time reads "asks · 12m" in amber. A run shows four tabs —
  Chat (value `chat`, the transcript), Plan, Build (value `steps`, the step list), Report — and
  Context, Logs and Graph under More (`Tabs` `more`); the number keys are still 1–7 in that
  order. The rail is Runs, Needs you, Features, Graphs, with Settings at its foot; Prompts and
  Proposals are reached from Settings, the palette and `g p` / `g o`, and New run is Runs' own
  primary action. THE LIVE STRIP (`swarm/live-strip.tsx`) is the swarm field's `strip` variant
  in one row on `--night`, in the header of every screen but Runs: its provider is mounted once
  by the shell and fetches nothing on Runs or while the strip is switched off (a browser
  preference in Settings, `howdah.strip`, never config.json), and it renders nothing while no
  run is live. Where a header is short of room the strip is its words alone, and a name outranks
  it: a run's header drops it under 1100px of column, a feature's under 1500px (its busiest
  states overflowed with even the words) and the graph builder's bar under a 1200px window
  (`howdah.css` `.run-head-strip`, `.gb-strip`). THE STAGE TRACK (`run/stage-track.tsx`) sits under a run's header and draws the
  summary's own `stage` and `ending`: passed stops in `--primary`, the current one amber and
  breathing ONLY while the run is needs-input (the run screen's one loop, off under reduced
  motion). STAGE DIVIDERS in Chat (`run/chat.tsx` `withStages`) mark where the run entered a
  stage, through `web/stages.ts` — the stage table, moved out of `web/swarm.ts` (which
  re-exports it) because that module imports `deriveStatus` and cannot go into the browser
  bundle. Amber on a row's time, the track's head and a divider's mark all mean the one thing.
- **Keyboard first.** `app/lib/shortcuts.ts` is the ONE registry: a screen registers with
  `useShortcuts`, and the `?` sheet and the ⌘K palette are rendered from it, so a shortcut
  cannot exist unlisted. Single keys are ignored in a text field and can be turned off.
  `useEscapeLayer` gives Esc to the topmost of menu, dialog, detail panel, drawer, and focus
  goes back to what opened a layer (`lib/layer.ts` `useReturnFocus` — Dialog and the palette
  unmount on close, so the platform cannot do it); `Kbd` prints a key from the same string it
  was registered with. Lists move with J/K (`lib/list-nav.ts`), and a list is ONE tab stop — a
  roving tabindex there and in `useListKeys` — inside real `list`/`listitem` markup on Runs and
  Needs you. A tab strip has a name (`label`) and, where it switches a pane, the pane is its
  `tabpanel` (`tabPanelProps`). A poll folds to one row in the Details timeline AND in Build
  (`lib/timeline.ts` `foldTimeline`); the fold is a row J/K walk over, not a step they select.
  The Logs list is windowed (fixed 28px rows; the selected row is always in the DOM because
  J/K focus it), so the browser's find-in-page sees only rendered rows there — its own search
  filters them all. The Report is a sandboxed frame, which keeps its keystrokes: the page hands
  back exactly `Esc`, `F`, `?` and `1`–`7` by `postMessage` and the pane replays them, accepted
  only from its own frame and only from that list; every other shortcut needs Tab out first,
  and the pane says so.
- **Nothing is cut without a way to read it.** `Truncate` is the only way to ellipsize — it
  knows when it is cut and shows the full value on hover AND focus; raw `text-overflow` in a
  stylesheet is a test failure. Values wrap where there is room (`KeyValue` breaks a path at
  its slashes).

Motion is DESIGN.md's and mostly absence: nothing keyboard-triggered or high-frequency
animates (tabs, selection, palette, drawer, the transcript's scroll pin, a dialog or menu
opened from the keyboard — `data-instant`), nothing loops but a spinner on something loading,
and the one authored moment is the ask card arriving — played by `data-arriving`, which
`ask.tsx` sets only for an ask that is seconds old and not yet drawn, never on a tab switch.
A run that newly starts waiting posts a real browser `Notification` (`lib/notify.ts`;
permission is asked from Settings, never on load); sound is off unless `config.chime` is true,
and both fire only for NEWS (`lib/attention-sound.ts` `decideNews`), never on navigation. The
viewer CLAIMS delivery — and so silences the OS banner — only after the operator has confirmed
a test notification in Settings (`notifyDelivers`; "Did it appear?" → Yes; No shows what to
check and un-confirms).

A link that leaves the viewer opens in a new tab with `rel="noopener noreferrer"` (a pull
request, the report's Open), and the shell's router leaves any link with `target` or
`download` to the browser. The report frame's sandbox is `allow-scripts allow-popups
allow-popups-to-escape-sandbox` and nothing more: its links open as ordinary tabs, and it can
neither read this origin nor move this window.

**"Failed" on a tool call is the harness's word, never a reading of its output.** The log's
`chunk.is_error` (HOW-38) is carried through `log/coalesce.ts` to the transcript, and
`run/activity.tsx` `toolOutcome` decides: `true` is the red badge and opens itself; `false` is
nothing, whatever the text says ("0 failed — BUILD SUCCESSFUL" was badged failed by a regex);
ABSENT (a log from before HOW-38, or codex and cursor, which only report failures) falls back
to a narrow line-start pattern shown as a neutral "may have failed" — never red, never counted.

**ONE primitives library, and three controls that stay on the platform** (HOW-27). The layer —
one file each under `app/components/ui/`, wired to `shadcn add` by the root `components.json`
(style `base-vega`) and the `@/*` path in `tsconfig.json` — sits on `@base-ui/react`: `button`,
`badge`, `input`, `separator`, `tabs`, `tooltip`, and HOW-68's `menu` and `popover`. Radix is
refused, and so is a SECOND primitives library: `css-contract.test.ts` asserts that no
`@radix-ui/`, `@headlessui/` or `@ariakit/` package is installed. HOW-68 added the rest of what
DESIGN.md names — `Drawer`, `CommandPalette`, `ShortcutSheet`, `Kbd`, `Truncate`, `Toolbar`
(one row that never wraps; what does not fit goes behind a `Menu`), `KeyValue`, `ScrollPane`,
`SectionLabel` (13px/600, the one section-label style) — and `/dev/components`
(`screens/gallery.tsx`) renders every primitive in every state. Every control has hover,
focus-visible (a 2px `--ring` outline), active, disabled and, where it can wait, `loading`; a
target is at least 24px. `Button`'s disabled look hangs on `data-off`, not `:disabled`, because
a loading button is disabled in the DOM and must keep its colours.

`Select`, `Dialog` and `Checkbox` deliberately did NOT move, and the same test asserts each one
still says why in its own header. The original reason ("no Radix") expired when Base UI
arrived; the reason they stay is the one that never depended on it — the platform's version is
better. A native `<select>` is keyboard-, screen-reader- and touch-correct on every platform
in 28 lines where base-vega's listbox is 198; `showModal()` gets the focus trap, the inert
background, `::backdrop` and Esc in the top layer with no portal or z-index (so a tooltip or
menu opened INSIDE a dialog portals into it, `lib/layer.ts`); and a real
`<input type="checkbox">` keeps Space, form participation and `indeterminate` and does not
change `onChange(e)` into `onCheckedChange(checked)` at every call site. `Tooltip` is the
instructive middle: it took Base UI's collision-aware POSITIONING but kept its own
`role="tooltip"`, id and `aria-describedby`, because the primitive ships none of the three.

The APIs are Howdah's, not base-vega's: `Tabs items={[…]}` (with a `hint` per tab for its
key), `Menu items=`, `Tooltip content=`, `Checkbox label=`, `Dialog open/onClose`. Appearance
lives in the primitives and in utilities; `web/public/howdah.css` holds layout only, and it is
UNLAYERED, so a rule there beats every Tailwind utility whatever its specificity. Every
interactive element goes through a primitive — a raw `<button>`, `<input>`, `<select>`,
`<textarea>` or `<label>` outside `components/ui/` is a test failure, and so is a class emitted
with no rule, a rule with no consumer, a `title=` used as a tooltip, a hand-written ellipsis or
a `dark:` utility (`app/css-contract.test.ts`, `app/components/components.test.tsx`). Those
files exist because the seam between the component layer and hand-CSS shipped two invisible
defects (`.tab.on` matching nothing, `.chip` with modifiers but no base rule) that nothing else
could see: TypeScript does not read CSS, and a missing rule renders as plain text. A class may
be exempt from "every emitted class has a rule" in exactly three lists, each of which has to
say what feeds it: `COMPOSED_PREFIXES`/`COMPOSED_NAMES` (a name built at run time from data, so
the scan cannot see the value) and `BEHAVIOURAL` (HOW-24 — a name a LIBRARY reads in
JavaScript: React Flow's `nodrag`/`nopan` are its interaction opt-outs and its own sheet
deliberately gives them no rules, so listing them is honest where an empty rule would be a lie).

What the tests cannot see is looked at: `tools/visual/` seeds a demo home with the REAL engine
(every status and park kind, plus an empty home), serves the viewer from a private copy of the
repo, captures every screen in both themes and at 1024px, and measures each one in the page.
`analyze.py` ends with a `STANDARDS: PASS/FAIL` block and exits non-zero on any size off the
scale, foreign face, unreadable ellipsis, target under 24px, focus stop with no ring, clipped
or unreachable content, live-text contrast failure, or failed capture step. A UI change is not
done until that block passes and the captures have been looked at
(`docs/designs/design-overhaul.md` is the checklist and the loop's log).

## Conventions

- Tests sit next to their subject (`engine/run.ts` → `engine/engine.test.ts`), use
  `bun:test`, and write into `mkdtempSync` dirs with `HOWDAH_HOME` pointed at them. Real
  agent spawns are avoided two ways: `HOWDAH_STUB=1`, or the `engine/executors/fake-claude.ts`
  binary that speaks the real stream-json wire protocol for executor tests.
  `adapter/fixtures/*.jsonl` are captured real turns — the chunk-boundary replay tests over
  them pin a bug that manifested as a permanent hang, so keep them.
- `tsconfig.json` is strict with `noUncheckedIndexedAccess`; the codebase leans on it
  (`m[1] !== undefined` checks rather than `!`), so keep new code checking indexed access.
- File-header comments explain *why* with shaping IDs. Match that when adding a module —
  they are the design's index, not decoration.
- Adding a harness = one entry in `core/harnesses.ts` + one mapper in `adapter/` + a
  `capabilities.ts` entry + an executor in `engine/executors/` wired into `liveExecutors`;
  nothing downstream of `AgentEvent`, and no UI literal, should need to change.
- Cursor's adapter and executor are written against the DOCUMENTED `cursor-agent`
  stream-json envelope, not a captured one — cursor-agent is not installed on this machine,
  `capabilities.ts` marks its entries `untested`, and `engine/executors/fake-cursor.ts`
  speaks the same documented shapes. Capture a real turn into `adapter/fixtures/` and pin it
  the day the CLI is available.
- Every task in `shaping.md` (T1–T22) is now built. The remaining known gap is that the
  reviser only runs from the CLI; the UI's re-draft button spawns it detached because it
  spends tokens. `HOWDAH_STUB=1` short-circuits that spawn, which is how the route is tested.

## Importable config from another agent

An OpenAI Codex config exists at `~/.codex/config.toml`. If you want its MCP servers,
commands, or instructions brought into Claude Code, reply `/import` to scan and list what's
importable, then `/import --yes=<digest>` (the scan output names the digest) to apply the
user-level items.

## Skill routing

When the user's request matches an available skill, invoke it via the Skill tool. When in doubt, invoke the skill.

Key routing rules:
- Product ideas/brainstorming → invoke /office-hours
- Strategy/scope → invoke /plan-ceo-review
- Architecture → invoke /plan-eng-review
- Design system/plan review → invoke /design-consultation or /plan-design-review
- Full review pipeline → invoke /autoplan
- Bugs/errors → invoke /investigate
- QA/testing site behavior → invoke /qa or /qa-only
- Code review/diff check → invoke /review
- Visual polish → invoke /design-review
- Ship/deploy/PR → invoke /ship or /land-and-deploy
- Save progress → invoke /context-save
- Resume context → invoke /context-restore
- Author a backlog-ready spec/issue → invoke /spec

### Disambiguation (mattpocock-skills, installed 2026-09-26)

Most of that plugin's skills are `disable-model-invocation: true` — `to-spec`, `to-tickets`,
`implement`, `triage`, `wayfinder` and `improve-codebase-architecture` fire ONLY when typed
by name, so they never win a routing decision on their own. The rules below are for the ones
that CAN auto-fire, plus the two places where typing the wrong name writes to the wrong home.

**Reviewing a diff — three skills, split by the question being asked:**
- "Is this code correct?" (bugs in the diff) → `/code-review`, the built-in. It is the only
  one with effort levels, `--fix` and `--comment`.
- "Does this match the ticket it came from?" → `mattpocock-skills:code-review`. Two axes,
  Standards and Spec, in parallel sub-agents. It needs an originating ticket to check
  against, so it is worth reaching for only when the work started from a `.scratch/` ticket.
- "Is this ready to land?" (pre-landing gate) → `/review` (gstack), which stays the default
  for the routing line above.

**A bug — `/investigate` (gstack) stays the default.** `mattpocock-skills:diagnosing-bugs`
also auto-fires on "debug this" / "it's throwing"; prefer `/investigate` unless the user names
the other. `abstack:debugging` is the Kotlin-side one and does not apply to this repo.

**Writing a spec — the two are complementary, not rivals:**
- From a vague standing start, with an interview → `/spec` (gstack), five phases.
- From a design conversation that already happened → `mattpocock-skills:to-spec`, which
  explicitly does NOT interview and publishes straight to `.scratch/` (see Agent skills below).

**Breaking work into tickets → `mattpocock-skills:to-tickets`**, now that a tracker is
configured: it writes tracer-bullet slices with blocking edges into `.scratch/`.
`abstack:writing-user-stories` writes user stories with acceptance criteria and no tracker
home — use it only when the user asks for stories by name.

**No competitor, safe to route to:** `tdd`, `prototype`, `research`, `domain-modeling`,
`codebase-design`, `resolving-merge-conflicts`, `wizard`, `grilling`, `writing-for-agents`
(the last auto-fires whenever this file or a skill is edited, which is intended).

`/health` (gstack, a quality dashboard) and `improve-codebase-architecture` (deepening
opportunities as an HTML report) answer different questions; neither replaces the other.

## Agent skills

### Issue tracker

Issues live in **Linear**, team Howdah, as `HOW-<n>`, reached through the Linear MCP tools.
`shaping.md` and `TODOS.md` are design and backlog, not the tracker. See
`docs/agents/issue-tracker.md`.

### Triage labels

The five canonical roles, mapped to Linear issue states and labels. See
`docs/agents/triage-labels.md`.

### Domain docs

Single-context: `CONTEXT.md` + `docs/adr/` at the repo root. Neither exists yet; they are
created lazily by `/domain-modeling`. See `docs/agents/domain.md`.
