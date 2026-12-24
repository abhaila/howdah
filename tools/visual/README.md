# Visual harness

Runs the viewer against a realistic demo home and captures every screen. It is what the
HOW-68 design loop checks against (`docs/designs/design-overhaul.md`).

Nothing is written into the repo: output goes to `$HOWDAH_VISUAL_OUT` (default
`$TMPDIR/howdah-visual`), and the viewer is served from a private copy of the repo made there,
because `bun web/server.ts` bundles into `web/public/` and writes proposals and feedback under
its repo root.

```bash
export HOWDAH_VISUAL_OUT=/tmp/howdah-visual
bash tools/visual/serve.sh stop            # the seed deletes home/, repo/ and work/
bun tools/visual/seed.ts                   # ~45 runs across every status and park kind, 4 workspaces, 4 local graphs, and an empty home (~3s)
bash tools/visual/serve.sh > $HOWDAH_VISUAL_OUT/serve.out 2>&1 < /dev/null
                                           # viewer on :4799 with two live runs, and the EMPTY home on :4800 (redirect it: piping its output hangs the shell)
node tools/visual/shoot.mjs                # ~570 PNGs and audit.json into $HOWDAH_VISUAL_OUT/shots (~17 min)
node tools/visual/shoot.mjs dark-run-done  # only shots whose name contains the argument
STEPS='^(gated-waive|drift-pane)$' node tools/visual/shoot.mjs light   # only the steps whose name matches
STEP_DEBUG=1 STEPS='^builder-empty$' node tools/visual/shoot.mjs dark  # a failed step prints Playwright's call log and leaves shots/FAILED-<step>.png
SHOOT_TIMEOUT_MS=10000 node tools/visual/shoot.mjs                     # a loaded machine: how long a click or a wait may take (default 3500)
(cd $HOWDAH_VISUAL_OUT && python3 "$OLDPWD/tools/visual/analyze.py"; python3 "$OLDPWD/tools/visual/list-shots.py")
```

`SHOOT_TIMEOUT_MS` changes how long a step waits, never what the audit measures; say so when a
PASS was produced with it raised. One chromium serves the whole run: if it dies, the next pass
relaunches it and the death is recorded as a failed step, so a run that lost its browser still
reports everything after it and can never be the PASS run.

Re-seed after changing app code: the server runs the copy, not the working tree.
`HOWDAH_VISUAL_PORT` moves both viewers (the empty home is always the next port).

**`analyze.py` is the gate.** It writes `shots/audit-summary.md` and ends with a
`STANDARDS: PASS/FAIL` block — font sizes off the six-step scale, faces other than Atkinson
Hyperlegible Next / DM Mono, an ellipsis with no way to read it, targets under 24px, focus stops with no ring, clipped
or unreachable content, contrast failures on live text, requests that left 127.0.0.1 (HOW-110:
every request of every page in the session is checked, so a font, an embed or a CDN fallback
cannot slip out), and capture steps that failed — and exits 1 unless every count is zero. Three things are measured and deliberately not counted:
a visually-hidden label (`sr-only` clips its own text by design), React Flow's canvas (content
past the pane is reached by panning, and a canvas the operator zoomed out shrinks its targets
as browser zoom would), and text on a DISABLED control (exempt from contrast; it is listed,
marked exempt).

| File | What |
|---|---|
| `seed.ts`, `lib.ts`, `content.ts` | drives the REAL engine with scripted executors, so logs, pinned prompts and rendered hashes are genuine; only the model's words are scripted. Section O adds one run per state a built-in graph does not reach on its own (a `parallel` step, a gated acceptance park, permission and MCP asks, a soft stop, drift, stale-base, turn-timeout, no-progress, repair-stalled, queued, failed-recoverable, failed evidence, an UNVERIFIED render, stale and orphaned proposals); each seam is named where it is used |
| `live.ts` | engines holding a real runner lock: one streaming turn that is steered (a delivered steer and a pending one), and a stacked run waiting in `deps.wait` — so "running" and "waiting" are not faked |
| `serve.sh` | starts and stops the viewer, the live runs and the empty-home viewer |
| `shoot.mjs` | Playwright captures plus in-page audits: fonts, sizes, clipping, truncation, hit areas, contrast, focus |
| `shoot.mjs` `canvasStep` | HOW-110, moved onto the Feature page by HOW-114: on Plan, `c` staying with the canvas and ⌘K still opening the palette, Esc unwinding one step per press, the colour picker with no amber in it and the theme following the viewer's; on Build, the status glyph's drift through a pan and a zoom — written to `shots/canvas.json` and printed by `analyze.py` (any broken promise is a failed step) |
| `shoot.mjs` `featureSteps` | HOW-114: the Features list (loaded, loading, empty home, the Closed fold, New feature) and every in-scope FCD-3 state of the Feature page from seed.ts section R — first visit, bound, approve blocked, unapproved changes, unreadable scene, building (with a glyph's tooltip), closed — plus the canvas chunk loading and failing (route delay / abort), "Not saved" (a 500 on the PUT) and a stale save (another tab saves first). HOW-122 adds Start a run disabled with its tooltip, the run header's "Part of <feature>" chip (and focused), and New run with a feature attached and with the picker. HOW-116 adds Review: every FC-6 state and both lanes (Order tracking), provisional marks while a child is still building (Gift cards), nothing finished yet, a caption's rule on focus, Present on its second step, and More open on Export ADR. HOW-126 adds Question my drawing: the question pinned beside its box with one earlier answer (Refund requests), Earlier questions opened, and a co-pilot parked on a ringing failure with its remedy in the panel (Seat invites). HOW-131 adds the co-pilot's sketch after Show me (Payment retries: the dashed overlay and the card's Accept / Dismiss, both reached with Tab), Pin as decision opened on the operator's own answer, and — once, on the dark pass — Accept pressed in the real canvas (Dunning emails), asserting the saved drawing gained a named box and an arrow bound to both of its ends. At 1440 in both themes, and at 1024×640 in both themes with the drawer shut and open |
| `shoot.mjs` `panelPass` | HOW-148: `/panel`, the page the menu-bar panel hosts, audited in BOTH themes at 1440×900 and 420×640: the seeded home (the standing ask, a painted field whose name says a run is waiting, at most four rows), scrolled to its foot, the empty home, a replay of the seed's last two hours, and a refused replay window. `node tools/visual/shoot.mjs panel` runs only these |
| `analyze.py`, `list-shots.py` | turn `audit.json` into `audit-summary.md` and the standards gate; index the shots |

Chords are pressed as `ControlOrMeta+…`: the viewer's `mod` is ⌘ on macOS, so a capture that
pressed `Control+i` never closed the Details drawer there and the steps after it timed out.

Playwright is expected to be resolvable by Node (`NODE_PATH=$(npm root -g)` if it is installed
globally). This directory is outside `tsconfig.json`'s `include` on purpose: it is a tool, not
part of the product, and it reaches into engine internals the way the tests do.
