# DESIGN.md

The design system for Howdah's viewer. `web/public/tokens.css` holds the values; this file
holds the rules that decide them. A value that contradicts a rule here is a bug.

Decided 2026-11-12 (HOW-68), replacing the T25 system. That system had the right central rule
and lost it in execution: the ask was shouted three times, two typefaces alternated inside
every row across ten sizes, the part the operator came to read got the smallest box, and at
1024px wide a parked run could not be answered at all. The audit behind every number here is
`docs/designs/design-overhaul-audit.md`; `PRODUCT.md` says who this is for.

## The five rules

1. **The alarm is said once.** Amber marks the single place the operator acts.
2. **One scroller per pane.** Every region either fits or scrolls, down to 1024×640.
3. **One voice.** One sans for everything read; mono only for what you would paste.
4. **Keyboard first.** Every action has a key, printed beside it; `?` lists them all.
5. **Nothing is cut without a way to read it.** Wrap where there is room; otherwise the full
   value shows on hover and on focus.

## Colour

Indigo: blue-tinted neutrals and one accent.

- **Amber (`--attention`) means a run is waiting on you. Nothing else may use it.** It
  appears as a status glyph, the nav count, and the one ask card. It is never a row tint, a
  banner that repeats the card, or a decorative highlight. Test: open a run that needs
  nothing; if amber appears, the screen is wrong.
- **Indigo (`--primary`) is what you press and where you are:** the primary button, the
  selected tab's rule, the focus ring, a running step's glyph, links. One primary button per
  view. It is a cool hue on purpose, so it cannot be read as the alarm.
- **Red (`--status-failed-*`)** is a failed attempt or a destructive action.
- Everything else is neutral. `--status-done` has no hue: done is the boring case.
- Light and dark are equals. Every colour is one `light-dark()` pair in `tokens.css`, and
  `web/app/tokens.test.ts` proves each text token clears 4.5:1 on each ground in both.
- Three grounds: `--bg` (the page), `--bg-raised` (a held object: card, input, menu, selected
  row), `--bg-inset` (the rail, code, wells). A hex appears only in `tokens.css`.
- **The live well is always night** (see "The live well"): it sets `color-scheme: dark` on
  itself, so every token inside it resolves to its dark half in both themes. It adds no colour;
  it is the same tokens, read at night.
- **`--night` is the ground of every live surface**, and the same value in both themes: the
  well on Runs, the live strip in the window's toolbar, the menu-bar panel's field and the Dock
  tile. It is the only token that does not change with the theme, because it is the one place
  that is always the same picture. Nothing that is not live sits on it.

## Status is a shape before it is a colour

Every status is an inline SVG glyph — triangle waiting on you, half-disc running, ring
waiting on something else, cross failed, check done — and the glyph alone must be enough.
Colour is the second channel. Never emoji or dingbats.

## Type

- **Atkinson Hyperlegible Next** for everything read: headings, names, prose, labels,
  buttons, tables. It was drawn for legibility, so the operator reads a row in the glance they
  give a side window. (DM Sans until 2026-12-15.)
- **DM Mono** only for what you would paste or match exactly: run and node ids, paths,
  branches, commands, hashes, code, diffs, raw JSON. A label is never mono. A number that is
  read (a duration, a cost, a count) is sans with `tabular-nums`.
- Six sizes: 13 timestamps, ids and section labels · 14 controls and rows · 15 body and
  transcript prose · 18 headings and the ask's question · 22 screen title and run name · 28
  page title. **Nothing below 13.** Fewer things at a larger size, not more things smaller.
- Three weights: 400, 500 for names and selected things, 600 for headings and the primary
  action. Hierarchy comes from weight and these steps, not from uppercase or letter-spacing:
  **no uppercase micro-labels.** A section label is 13px/600 in `--fg-muted`.
- Prose measure 65–75ch (the transcript column is 720px). A **plan** is a reference document
  you scan — headings, lists, tables, code — so its column runs to about 110ch (880px) and
  uses the width its pane has. Line height 1.5 for prose, 1.4 in rows.
- Fonts are bundled in `web/public/fonts/`. Nothing is fetched from another origin.

## Layout and scrolling

- **Shell:** a rail on the left (176px, collapsible to icons) and `main`. The shell is the
  viewport: `height: 100dvh`, and it never scrolls.
- **A screen is a column: header (fixed) → body (scrolls).** Exactly one element in each pane
  has `overflow-y: auto`, and it is the pane's body. `overflow: hidden` is for clipping
  corners, never for layout: a layout rule that hides overflow hides content.
- Split views (list + detail) give each side its own scroller and a minimum width; below
  1100px the detail replaces the list instead of squeezing it.
- **A run:** header (back, name, status, its pull request, actions) · tabs · body. The
  transcript is the body and gets all remaining height. **Details is a drawer** on the right:
  320px until the operator drags its edge (280px to half the room, by pointer or keyboard,
  remembered), closed by default below 1280px, toggled with `⌘I`, closed with `Esc`,
  remembered. It leads with what you leave the viewer for — the pull request.
- **The Plan pane** is one scroller: the plan in one column, and — once the *pane* is 1160px
  wide — the acceptance contract and the answer box beside it, sticky in that same scroller.
- **Focus** (`F`) gives the open pane the window: the rail, the run's header and the drawer
  stand down, and the tab strip carries the run's name, status and the way out. `F` or `Esc`
  leaves. It is remembered for the session, not as a preference.
- **A graph is drawn one way**, in the builder and read-only: the same canvas (React Flow) and
  the same card. Read-only, it is laid out for you (`@dagrejs/dagre`: layered, crossings
  minimised, every sideways run in a lane of its own), opens at 100%, pans by drag, and every
  card's tooltip carries what the card cannot print. A FINISHED run opens on the whole graph
  when that fits at 70% or more; otherwise on its last step, with `Home` back to the start.
  **A wire never crosses a card and a caption never sits on a card or another caption** — in
  the builder too, where the cards are wherever the operator put them.
- Secondary actions go behind one **More** menu. A header is one row at every supported width.
- Supported: 1024×640 and up. Below 1100px the rail collapses to icons by itself.

## Chrome

Density comes from removing chrome, not from shrinking text. Less is more: a screen shows what
the operator decides on, and everything else is one step away.

- **A row is its status, its name and its time.** The stage, the graph and the run id live on
  the run (and in the row's tooltip), not in columns.
- **Rows are rows.** A hairline and spacing separate them; no box per row. Row height 46px in
  lists you act on, 28px in dense read-only lists (logs, context). Content sits 32px in from
  the pane's edge.
- A run shows four tabs — Chat, Plan, Build, Report — and the rest under More.
- The selected row is `--bg-raised` with a 1px `--border-strong` outline. Never a coloured
  side stripe: no `border-left` wider than 1px anywhere.
- Radius: 8 controls and cards, 6 small controls and rows, 4 chips, 12 the composer only.
- Panels are separated by a 1px `--border` and a change of ground, not by a shadow. Only
  things that float (menu, popover, tooltip, toast, dialog, palette) cast a shadow.
- No nested cards.

## Asking the operator something

A park is one card, and the card is the ask.

- **It sits in the conversation**, at the foot of the transcript, once. The run header
  carries one line of status ("Waiting on you · 2h 53m") that scrolls the card into view. No
  banner repeats the card.
- **It is written for a person:** a one-sentence summary derived from the park's kind, then
  the items in question, then the actions. The engine's own message is unchanged and one
  click away ("Full message").
- **Whatever the run is waiting on renders as itself:** a question shows its options, an
  ambiguous effect shows its two verdicts with their consequences, an approval shows what is
  being approved, a prose park shows a reply box.
- **A refusal is shown verbatim**, and takes focus when what was pressed is gone.
- **A tool call "failed" only if the harness said so.** Its output's words are never read as a
  verdict; where the harness said nothing, a failure-shaped output is a neutral "may have
  failed", not the red badge.
- It keeps `id="needs-input"`, and the sending → delivered → collapsing moment.

## Components

One layer, on `@base-ui/react`, in `web/app/components/ui/`. Appearance lives in primitives;
`howdah.css` holds layout only. Every interactive element goes through a primitive.

- Every control has: default, hover, focus-visible, active, disabled, and loading where it
  can wait.
- **Targets:** 24px minimum, 32px for primary controls. A small glyph gets its hit area from
  padding, not from a bigger glyph.
- **Focus:** a 2px `--ring` outline, 2px offset, on everything focusable, including canvas
  nodes and splitters.
- **Truncate** is the only way to ellipsize. It exposes the full value in a tooltip on hover
  and on focus. Raw `text-overflow: ellipsis` in CSS is a test failure.
- **Kbd** prints a key. A control with a shortcut shows it.
- **Menu, Popover, Tooltip** open from their trigger. **Dialog** is for an interruption that
  must be answered; a detail view is a panel or the drawer, not a modal.
- `Select`, `Dialog` and `Checkbox` stay on the platform elements (see `CLAUDE.md`).
- Empty states say what will appear and how to make the first one. Loading is a skeleton in
  the shape of the content.

## Keyboard

| Scope | Keys |
|---|---|
| Anywhere | `⌘K` command palette · `?` shortcuts · `G` then `R` `N` `G` `P` `O` `S` go to a screen (`O` is Proposals) · `C` new run · `[` rail |
| Lists | `J` `K` or arrows move · `Home` `End` the ends · `Enter` open · `/` filter · a list is one tab stop |
| A run | `1`–`7` tabs · `⌘I` details · `F` focus the pane · `R` reply · `A` jump to the ask (into a question's options, so its numbers pick one) · `/` ask about the run, or search on Logs · `E` expand tool calls · `O` open in IDE · `.` more actions |
| A graph | on a step: arrows, `Home`, `End` move between steps · `Enter` selects · on the canvas: arrows pan (`Shift` for more) · `+` `−` zoom · `0` show all of it · `Home` the start |
| Forms | `⌘S` save (Settings, the graph builder) · `⌘↵` launch a run |
| Layers | `Esc` closes the topmost: menu, dialog, detail panel, drawer, then focus |

Single-key shortcuts are ignored while a text field has focus and can be turned off in
Settings (WCAG 2.1.4). `lib/shortcuts.ts` is the one registry; the `?` sheet and the palette
are rendered from it, so a shortcut cannot exist without being listed.

## Motion

From the animations.dev course. Motion states a change; it never decorates.

- **Nothing keyboard-triggered animates. Nothing seen dozens of times a day animates:** tab
  switches, list selection, the palette, the drawer on `⌘I`. Selection is instant.
- Press: `scale(0.97)`, 120ms. Hover: colour only, `ease`, 120ms. No hover lift or scale.
- Menus, popovers and tooltips enter from `scale(0.97)` + opacity at their trigger
  (`transform-origin: var(--transform-origin)`), 150ms on `--ease-out-strong`; exits are
  shorter and plain.
- Dialogs and toasts: 180ms, opacity plus 6px of travel. Never from `scale(0)`. Never
  `ease-in`.
- **One authored moment:** the ask card arriving (opacity, 6px rise, `scale(0.985)` → 1,
  320ms). It plays once per ask, never on navigation.
- No looping animation except a spinner on something actually loading, and the live well (see
  "The live well"). No pulse. No splash.
- Only `transform` and `opacity` animate. `prefers-reduced-motion` keeps fades and drops
  travel.

## The live well

Decided 2026-12-14 (HOW-145/HOW-148, then a coherence review): the swarm is the viewer's one
window onto work in motion, and the same picture wherever it appears: on Runs, above the list,
in `/panel` (the Mac app's menu-bar panel, or a browser tab), and in the overnight screensaver
(HOW-156), which is that page's well over the whole screen and nothing else.

- **One picture, one vocabulary.** Five stages (plan, build, review, publish, done) across the
  top; a run is a comet whose head sits in its stage. Rows beside a well are the runs it draws,
  in the Runs row language (ruled lines under a section label, never a box per row), and name a
  live run's stage with the same word the well prints.
- **It is the only exception to the rules on glow, gradient and continuous motion.** Inside the
  well: additive glow on comet heads and dust, a radial ground, drift, and a merge burst. All of
  it stays inside the well's border, and none of it is used anywhere else.
- **Amber still means waiting on you.** A waiting run's head stops and blooms amber; nothing else
  in the well is amber. A failed run stops where it failed, in its status colour, and leaves the
  picture after a day.
- **It moves only when it has something to say.** It draws only while a run is live, only while
  the page is visible, and only while the engine says something moves. Under reduced motion
  there is no drift, and a change is a fade. A board of finished runs shows no well at all.
- **It is a preference, not a page.** On Runs it can be hidden (`v`), and stays hidden; its
  label row stays, so the way back is on screen.
- **What you read is text.** The stage names and counts are DOM text. The canvas is one image,
  with a sentence for a name.
- The motion values live in `web/public/motion/swarm.json` (numbers only). A lane move is a 900ms
  glide that keeps its speed when retargeted, never a snap.

## The window

Decided 2026-12-15 (HOW-154, a design session): the Mac app's window carries the well's
vocabulary — night, five stages, a head that marks now — through every screen, so the live
picture and the rest of the app are one system. The reference is `docs/designs/mac-window/`.

- **A native full-height sidebar** with the system's vibrancy: the app's one translucent layer.
  It lists Runs, Needs you (with the amber count), Features and Graphs, with Settings at its
  foot; the traffic lights sit inset at its top. Nothing else is translucent.
- **A unified toolbar, 60px**, carrying the screen title at 22, the back control on a run, and
  the one primary action.
- **The live strip**: the swarm in one row on `--night`, in the toolbar of every screen except
  Runs (which has the well). It says how many run and how many ask in words, and opens Runs. It
  can be switched off in Settings.
- **The stage track** under a run's toolbar: the five stages as stops on one rule, those passed
  in `--primary`, the current one marked. When the run asks, its head is amber and breathes
  (the live well's breath, 2.4s); that is the run screen's only motion besides the ask arriving.
- **Stage dividers** in the transcript: a small mark and the stage's word on a hairline, where
  the run entered that stage. The ask card sits under its stage.
- **The details drawer starts closed** (`⌘I`).
- **The Dock tile** is the mark on a `--night` tile, with the live runs as dots in their stage
  lanes along its foot, and the system's red badge counting runs that need you. The badge is the
  platform's, not amber: the Dock is the OS's surface. Each can be switched off in Settings.

## Notifications and sound

- The viewer posts a real browser notification for a run that newly starts waiting: its name,
  what it is asking, and a click that opens it. Permission is asked from Settings, never on
  load.
- One ask, one notification — once the operator has SEEN one. A browser can say "allowed"
  while the OS shows nothing, so Settings sends a test and asks "Did it appear?". Only a yes
  makes the viewer tell the server it delivers (`viewer.json`, `notify: true`), and only then
  does the OS path (`engine/attention.ts`) stand down; until then both ring. The OS path also
  covers when no viewer is open. Nothing is posted over a viewer you are looking at.
- Sound is off by default, one setting governs every sound, and it plays only for news. When
  on it is one short soft tone (`tools/chime.ts`), never a jingle.

## Identity

The one-line elephant is the mark, in the rail and the favicon, whose trunk-raise frames are
the needs-you state. Identity lives at mark size; status lives in the glyph set.

## Do not

- Amber for anything but waiting-on-you; a second accent hue; gradients or glow outside the live
  well; glass anywhere but the window's sidebar.
- A coloured side stripe; a box per row; a card inside a card; a shadow on a panel.
- Uppercase labels; text under 13px; mono for labels or prose.
- `overflow: hidden` as layout; an ellipsis without `Truncate`.
- A control under 24px; a focus stop with no ring; a `title=` as a tooltip.
- A modal for something that is not an interruption.
- Motion on a keyboard action; a looping pulse; `ease-in`; `scale(0)`.
