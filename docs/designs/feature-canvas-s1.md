# Spike S1: Excalidraw inside the viewer — findings

HOW-110, spike S1 of HOW-109 (the Feature Canvas). Design: `docs/designs/feature-canvas.md`
FC-2 (the admission), FCD-6 (trim and restyle), FCD-7 (status as an HTML overlay), FCD-8 (no
amber, follows the theme), FCD-12 (Esc order and the accessible path), and "Spikes first" under
Phases.

**Verdict: admit `@excalidraw/excalidraw` 0.18.1 on FC-2's conditions.** Each condition, with
its result on the real component in the real viewer:

- **Lazily loaded, and no other screen's bundle grows: met.** Excalidraw is a separately built
  bundle the dev route loads by URL. Against `main`, app.js gains only the route stub
  (`screens/canvas-spike.tsx`): +3.9 KB raw / +1.0 KB gzip, and no library module.
  `web/bundle-split.test.ts` holds it on every run. The first version of this spike used code
  splitting and MISSED this condition by 33 KB raw / 9.6 KB gzip; see finding 7.
- **Nothing leaves 127.0.0.1; fonts and assets self-hosted: met.** One gap: CJK text was never
  typed, so Xiaolai's local serving is asserted by test but not observed.
- **Excalidraw's stylesheet stays out of the three scanned sheets: met.**
- **Trimmed and restyled (FCD-6), both themes: met.**
- **No amber, follows the theme toggle (FCD-8): met by hiding, not by configuring.** 0.18.1 has
  no palette prop, so swatches are hidden; the picker's hex field still accepts any colour.
- **Overlay follows an element through pan and zoom (FCD-7): met**, 0.5 px drift panning and
  1.0 px zooming (1.1 px at 1024).
- **Keyboard contract and Esc order (FC-2, FCD-12): met**, by enforcing the order rather than
  trusting Excalidraw's own.
- **`analyze.py` STANDARDS: PASS: met.**

Two caveats remain, neither a reason to fall back to React Flow. The dependency tree is large;
nearly all of its weight is Mermaid, which only hidden UI can reach. And FCD-8 is kept by
hiding swatches rather than by a palette.

## Method

- Installed `@excalidraw/excalidraw@0.18.1 --exact` (latest stable; peer `react ^17 || ^18 || ^19`).
- Mounted it on a developer route, `/dev/canvas` (`web/app/screens/canvas-spike.tsx`).
  `web/app/feature/excalidraw-host.tsx` is the one module that imports Excalidraw, and it is
  NOT in the app bundle: `buildApp` (`web/server.ts`) builds the app exactly as `main` does
  (one app.js, no splitting) and then builds the host as a second bundle under
  `public/canvas/`. The route loads it by URL with `import()`.
- The host shares the app's React. Its build resolves `react`, `react-dom` and the two JSX
  runtimes to a small CommonJS shim that reads `globalThis.__howdahHost`, which the route
  fills from the app's own modules just before loading. Two Reacts would break every hook. A
  React specifier the app does not publish fails the build. The app's primitives the host uses
  (`Button`, `Tooltip`, `StatusGlyph`, `isBoundChord`, `isTextEntry`) arrive as one `host`
  prop, so the host carries no second copy of Base UI, the layer stack or the shortcut
  registry.
- Measured the app three ways, each built with a real `node_modules` at the repo root (a
  symlinked one makes Bun's per-module path comments longer and inflates raw sizes): `main`
  (the merge-base, `52e992e`; current `main` builds to the same bytes), this branch, and this
  branch with the route replaced by an empty component (the in-test baseline).
- Drove the route with Playwright through `tools/visual` (new `canvasStep`) in both themes at
  1440×900 and at 1024×700. The harness captures every request of the session and measures
  drift, the Esc order, the palette and the theme into `shots/canvas.json`.
- Unit tests: `web/bundle-split.test.ts`, the new block in `web/app/css-contract.test.ts`, and
  the new cases in `web/app/lib/shortcuts.test.ts`.

## The installed dependency tree

`bun add` grew the lockfile from 98 packages to 362: **264 new packages**, 195 of them at the
top level of `node_modules`, using **231 MB** on disk. Excalidraw's 31 direct dependencies:

```
@braintree/sanitize-url  @excalidraw/laser-pointer  @excalidraw/mermaid-to-excalidraw
@excalidraw/random-username  @radix-ui/react-popover  @radix-ui/react-tabs  browser-fs-access
canvas-roundrect-polyfill  clsx  cross-env  es6-promise-pool  fractional-indexing  fuzzy
image-blob-reduce  jotai  jotai-scope  lodash.debounce  lodash.throttle  nanoid  open-color
pako  perfect-freehand  pica  png-chunk-text  png-chunks-encode  png-chunks-extract
points-on-curve  pwacompat  roughjs  sass  tunnel-rat
```

The heavy subtrees, by size on disk:

| Subtree | On disk | Comes from | Reaches the browser? |
|---|---|---|---|
| `mermaid` + `@mermaid-js/parser`, `langium`, `chevrotain`, `cytoscape*`, `katex`, `dagre-d3-es`, 25 `d3-*` | ~135 MB | `@excalidraw/mermaid-to-excalidraw` | Only as on-demand chunks behind "More tools → Mermaid", which FCD-6 hides. Never requested in any capture. |
| `@excalidraw/excalidraw` | 47 MB | itself (dev and prod builds, types, 13 MB of fonts) | Its `dist/dev` build (Bun resolves the `development` condition, as it does for React in app.js), in the host bundle only. The fonts are copied from `dist/prod`; they are the same files. |
| `es-toolkit` | 18 MB | mermaid | as above |
| `sass` (+ `chokidar`, `readdirp`, `immutable`) | ~5 MB | listed as a *runtime* dependency | No: nothing imports it at runtime. Dead weight in `node_modules`. |
| 25 `@radix-ui/*` | small | `react-popover`, `react-tabs` and their internals | Yes, inside the host bundle only (see "Radix" below). |
| `jotai`, `roughjs`, `perfect-freehand`, `pica`, `pako`, `tunnel-rat`… | small | the editor itself | Yes, lazily. |

The full list of added packages is in `bun.lock`.

### Radix

`css-contract.test.ts` refuses a second primitives library. Its two package tests still pass,
because they read only `package.json`'s own dependency lists. But 25 `@radix-ui/*` packages
now sit in `node_modules`, as Excalidraw's private internals. That is consistent with the rule
as written ("nothing in the app IMPORTS Radix"), because no app code can reach them:

- `css-contract.test.ts` now asserts that `feature/excalidraw-host.tsx` is the only module
  importing `@excalidraw/`.
- Its existing "nothing IMPORTS Radix" scan still covers `web/app`.
- `bundle-split.test.ts` asserts that no Radix code is in app.js, and that it is in the host
  bundle.

## Chunk sizes

Measured on the host bundle as `buildApp` builds it (`splitting: true` inside the host only,
for Excalidraw's own on-demand chunks). "Served" means unminified, which is how `buildApp`
ships every bundle today. React is not in these figures: the host uses the app's copy.

| What | Served (raw / gzip) |
|---|---|
| **Host on mount**: `canvas/excalidraw-host.js` and its one static chunk, loaded only by `/dev/canvas` | 2,426 KB / 522 KB |
| All JavaScript the host build emits (143 files: Mermaid diagram types, 50+ locales, workers; on demand) | 12.5 MB / 3.0 MB |
| Excalidraw's stylesheet (`/excalidraw/index.css`, linked by the route) | 145 KB |
| Self-hosted fonts (`/excalidraw/fonts/`, 9 families; Xiaolai, the CJK face, is 12 MB) | 13 MB on disk |
| Howdah's restyle (`/feature-canvas.css`) | 7 KB |

The host carries its own copies of the few modules it has in common with the app
(`@floating-ui/*`, the CommonJS interop helpers) instead of sharing them through the entry.
That cost is paid only on `/dev/canvas`, which is the point. Sizes are in KB of 1,000 bytes.

What the canvas route requested, from the capture: `canvas/excalidraw-host.js` and its static
chunk; four small on-demand chunks (`file-open`, `directory-open`, `file-save`, `roundRect`);
the `en` locale; three Assistant weights; one Excalifont subset; `/excalidraw/index.css` and
`/feature-canvas.css`. Every request went to the viewer's own host.

### Does any other screen grow?

The app is one `app.js` and one `app.css`, as on `main`: everything a browser downloads before
a screen asks for more. Gzip is `gzip -9`.

| Build | app.js (raw / gzip) | app.css (raw / gzip) |
|---|---|---|
| `main` (`52e992e`) | 3,284,070 B / 646,185 B | 119,586 B / 15,936 B |
| this branch, route replaced by an empty component (the test's baseline) | 3,284,662 B / 646,333 B | 119,757 B / 15,965 B |
| this branch | 3,288,006 B / 647,209 B | 119,757 B / 15,965 B |
| **this branch − `main`** | **+3,936 B / +1,024 B** | **+171 B / +29 B** |

Module by module (the `// <path>` comment Bun writes before each module of an unminified
bundle), this branch's app.js is `main`'s 513 modules plus exactly one:
`web/app/screens/canvas-spike.tsx`. No `node_modules` module is added. The +3.9 KB is that
file plus the route line and palette row in `main.tsx` (592 B of it is the route and row alone,
the baseline row). The +171 B of CSS is the few Tailwind utilities only the canvas files use;
Tailwind scans the source tree, not the module graph, so they are in the baseline too.

`web/bundle-split.test.ts` holds this on every run, against a baseline it computes rather than
a recorded number: it builds the app twice, once with the route stubbed out, and asserts that
the module sets differ by `screens/canvas-spike.tsx` alone, that app.js grows by at most 6 KB
and app.css by at most 1 KB, that the app is a single file importing no chunk, and that the
host bundle holds Excalidraw and Radix but no React and no other `web/app` module.

## Findings that shaped the code

1. **A CSS import from a lazily loaded module is merged into the ENTRY's CSS.** Bun did this
   in the throwaway measurement: importing `@excalidraw/excalidraw/index.css` from the lazy
   module grew app.css to 266 KB. So Excalidraw's stylesheet is never imported from
   JavaScript. `buildApp` copies it to `web/public/excalidraw/`, and the route links it (then
   `/feature-canvas.css`) on mount and removes both on unmount.
2. **The font loader falls back to a CDN.** It reads `window.EXCALIDRAW_ASSET_PATH`, and when a
   local font fails it retries `https://esm.sh/@excalidraw/excalidraw@<v>/dist/prod/`. So every
   font directory is copied, Xiaolai included. The route sets the asset path before the module
   loads, and `bundle-split.test.ts` asserts that every directory is present, file for file.
   The bundle also holds links to libraries.excalidraw.com, the collaboration and AI backends,
   and YouTube/Vimeo/Twitter embeds. All of them sit behind hidden UI (library, collaboration,
   AI, the embed tool under "More tools"). The network gate below never saw one.
3. **0.18.1 has no palette prop.** `UIOptions` is only `canvasActions`, `tools.image` and
   `dockedSidebarBreakpoint`. FCD-8 is met another way (see the FCD-8 row below).
4. **Radix arrives transitively.** See "Radix" above.
5. **Excalidraw's own Esc behaviour is not FCD-12's order.** On its own, 0.18.1:
   - resets an active tool and swallows the key;
   - does NOT deselect on Esc, and swallows the key;
   - ends text editing and lets the key reach `window`, from a textarea already removed from
     the DOM.

   A Radix popover (the colour picker) closes itself from a *document* capture listener,
   before any listener on the canvas runs. So the order is enforced, not trusted (FCD-12 row).
6. **Excalidraw stops ⌘K for its link editor, with or without a selection.** Without a fix,
   the command palette could not be opened over the canvas.
7. **Code splitting grows the entry even when the lazy chunk is clean.** The first version of
   this spike turned on `splitting` for the whole app and loaded the canvas with `import()`.
   No Excalidraw code reached the entry, but it still grew 33 KB raw / 9.6 KB gzip: Bun hoists
   every module the entry shares with the chunk (`@floating-ui/*`, used by both Base UI and
   Radix's popper; React interop) into a shared chunk the entry imports statically,
   tree-shaking keeps the union of what both sides use, and the chunks need cross-chunk glue.
   With the canvas module stubbed out the overhead was still +9.3 KB, so it was structural.
   Building the host as a separate bundle removes it (see "Does any other screen grow?").
8. **A shim for React has to be CommonJS.** The first shim was an ES module with named
   exports. Once a CommonJS file in the host's tree `require`s React (use-sync-external-store
   does), Bun wraps the shim in `__commonJS` and drops its `export` statements, and the page
   failed with `React.memo is not a function`. `tools/visual` caught it as a page error. A
   shim that sets `module.exports`, as React itself does, works for both kinds of importer.

## Each acceptance check, with its evidence

| Check | Result | Evidence |
|---|---|---|
| Dev route renders Excalidraw as a lazily loaded chunk | Met | `/dev/canvas` loads the separately built host by URL. `bundle-split.test.ts`: app.js holds no Excalidraw and the host does. Captures `{dark,light}-dev-canvas.png`, `dark-dev-canvas-1024x700.png`. No `Invalid hook call` or other page error on the shared React. |
| No other screen's bundle grows | Met | Only `screens/canvas-spike.tsx` is added to app.js: +3.9 KB raw / +1.0 KB gzip against `main`, no library module. The table above; `bundle-split.test.ts`. |
| Nothing leaves 127.0.0.1; fonts and assets self-hosted | Met | `shoot.mjs` checks EVERY request of every page and worker in the full run (all screens, both themes, 1024). `analyze.py` gates on "requests that left 127.0.0.1": 0. The font copy is asserted by test. One gap: no capture typed CJK text, so Xiaolai was never requested. It is served locally, but its *use* is unexercised. |
| `css-contract.test.ts` passes; Excalidraw's sheet outside the three scanned sheets | Met | It passes. New assertions: no scanned sheet contains `.excalidraw`; `feature-canvas.css` uses no hex value and no `font-size: Npx`; only `feature/excalidraw-host.tsx` imports Excalidraw. |
| FCD-6 trim and restyle, both themes | Met | By props: no `WelcomeScreen`/`MainMenu`/`Footer` children, no `renderTopRightUI`, not collaborating, every `canvasActions` off, `tools.image: false`, `aiEnabled: false`. By `feature-canvas.css`: the main-menu trigger, Library, Help, "More tools" (frame, embed, laser, Mermaid, text-to-diagram), the hint line and the 10px tool digits are hidden. `?`, which opens Excalidraw's Help with no prop to disable it, is stopped at the frame. What remains is the shape toolbar and zoom/undo, plus the properties panel Excalidraw shows beside a selection (it holds the colour picker FCD-8 needs). They take Howdah's accent through Excalidraw's own variables, and every face in Excalidraw's interface is DM Sans; the drawing's own text keeps the hand font, set inline. Zoom/undo text is 12px and controls are 13px. Excalidraw sets the zoom size with `!important`, so the override has to as well. `analyze.py` shows no face outside DM Sans/DM Mono and no size off the scale on the six canvas captures (rest and picker, both themes and at 1024). |
| No yellow or orange; follows the theme toggle (FCD-8) | Met, by hiding, not by a palette | The current-item defaults are already neutral (stroke `#1e1e1e`, transparent fill), so no colour is seeded. The full picker labels swatches by name, so Yellow, Orange and Bronze are hidden by name. The two amber quick picks are labelled only by value and are hidden by that value. The picker's letter keys `c`/`v`/`t` (yellow, orange, bronze) are stopped at the frame. Capture: `*-dev-canvas-colour-picker*.png`, with `amberSwatches: []` in `canvas.json`. Theme: `theme` follows `data-theme`, or the OS when unset, through a MutationObserver. The harness flips the viewer's theme both ways and reads Excalidraw's `theme--dark` class (dark→light→dark, light→dark→light). **Not covered:** the picker's hex field still accepts any colour, and a pasted scene keeps its own ink (FCD-8 keeps pasted colours on purpose). |
| Overlay glyph follows an element through pan and zoom (FCD-7); drift in px | Met | A `StatusGlyph` in a 24px `Button` with a `Tooltip`, never written into the scene. It sits 16px outside the box's top-right corner, so it never covers the resize handle. It is positioned by a direct style write from `onScrollChange`/`onChange`, with no React render in the path. A rAF loop compares its centre with where the LIVE app state puts the corner. **Measured: 0.5 px max while panning; 1.0 px max while zooming (to 79%) at 1440 in both themes, 1.1 px at 1024.** The residue is the whole-pixel rounding of the transform. |
| Keyboard contract (FC-2) | Met | `data-keys="canvas"` on the frame. The registry's new `SUSPENDS_SINGLE_KEYS` predicate suspends every single-key row inside it, as a text field does; rows stay registered and listed. Measured: `c` over the canvas stays on `/dev/canvas`, and `r` picks Excalidraw's rectangle. ⌘K opens the palette over the canvas, because the frame keeps any chord a live row would run (`isBoundChord`) away from Excalidraw and hands it to the registry. Excalidraw's link editor loses ⌘K; the selection's link button still reaches it. Tab walks Excalidraw's own controls (lock, tools, zoom, undo), every stop ringed, then leaves the canvas. It is not trapped. The `?` sheet lists the canvas's rows (⌘K, Esc, Tab) under "Feature drawing". |
| Esc order (FCD-12) | Met | One step per press, measured in every pass: `tool back to select → focus out to the frame`, and `popup closed → selection cleared → focus out to the frame`. Text editing, probed with a one-off Playwright script on the shared-React build (double-click the box, type, then Esc three times): `text editing ended → selection cleared → focus out to the frame`. How: a capture listener on the frame reads the state before Excalidraw acts. A document listener stops that same event (matched by identity) from reaching Howdah's `window` layers. A task later, the code clears a level Excalidraw left (the selection) and restores one it dropped too early. With focus on the frame, Esc goes to `useEscapeLayer` as usual: the third press reached `window`. |
| `tools/visual` `analyze.py` reports STANDARDS: PASS | Met | Full run; the block is quoted in the PR. The picker capture is audited too. Getting the six canvas captures to pass took these restyle rules, all in `feature-canvas.css`. Excalidraw's tool and properties radios are shrunk to 13px under 36px labels, so they are stretched over the label: the input that takes focus is now the target. Swatches go from 22px to the 24px floor. The opacity slider's 4px track takes presses over 24px. The swatch letters (11px, under 4.5:1 on half the hues) are hidden; the title still says them. The canvas container is a focus stop whose outline Excalidraw removes; it gets the ring. No audit exemption was added for Excalidraw (unlike React Flow's canvas). The full run also had 10 failed capture steps that fail identically on unchanged `main` (re-run there to check). The harness pressed `Control+i`/`Control+k` for Howdah's `mod` chords, which are ⌘ on macOS, so the Details drawer never closed. And the paused run it opened for the folded poll no longer repeats a poll. Both are fixed in `shoot.mjs` (`ControlOrMeta+…`, and the 14-poll run). |

## What did not work, or is left for phase 1

- **The host is two builds' worth of plumbing.** The React shim and the `host` prop are
  confined to `buildApp` and `excalidraw-host.tsx`, and both say why in their headers. Phase 1
  should keep them there rather than spread the pattern. (Minifying the served bundles is a
  separate question for phase 1; it is not needed for the condition above.)
- **Hiding is not configuring.** FCD-8's "custom palette" needs a palette prop that 0.18.1 does
  not have; re-check each release before writing an override. The CSS rules that hide swatches match Excalidraw's markup, so a release that
  renames a class or title silently brings an amber swatch back. `canvasStep`'s
  `amberSwatches` check is what notices.
- **`sass` is a runtime dependency of the package** and drags a compiler into `node_modules`.
  It is harmless to the bundle; it is worth an upstream issue.
- **CJK glyphs were not exercised**, so Xiaolai's local serving is asserted (file for file) but
  not observed in a capture.

## Admission paragraph for CLAUDE.md (FC-2)

> `@excalidraw/excalidraw` (HOW-110, the Feature Canvas) draws the feature picture. It is
> admitted the way `@base-ui/react` was: as a larger commitment made on purpose. Its tree is
> 264 packages and 231 MB, most of it Mermaid, reachable only through the "More tools" menu
> Howdah hides. It buys what React Flow cannot: freeform sketching, hand-drawn rendering, and
> arrows that bind to shapes. Its limits are held by tests. It is imported ONLY by
> `web/app/feature/excalidraw-host.tsx` (`css-contract.test.ts`), which is not part of the app
> bundle: `buildApp` builds it as a separate bundle under `web/public/canvas/`, loaded by URL
> from the one screen that draws, and shares the app's React through a build-time shim (the
> route publishes React on `globalThis.__howdahHost`; the app's primitives arrive as a prop).
> So Excalidraw and the Radix it carries are confined to that bundle, and app.js gains only
> the route (`web/bundle-split.test.ts` compares it with a build without the route). Code
> splitting is deliberately not used: it hoisted shared modules into the entry. Its stylesheet is never imported from
> JavaScript, because Bun would merge it into app.css. `buildApp` copies it to
> `web/public/excalidraw/` with every font directory, and the screen links it on mount,
> followed by Howdah's restyle `web/public/feature-canvas.css`. Like React Flow's sheet, both
> stay outside the three scanned sheets, and the restyle paints only with tokens. Its asset path
> (`window.EXCALIDRAW_ASSET_PATH`) points at that copy, so its CDN font fallback never fires,
> and `tools/visual` fails any request that leaves 127.0.0.1. Single keys belong to the canvas
> while it has focus (`data-keys="canvas"`, `SUSPENDS_SINGLE_KEYS`). Howdah's chords still win
> (`isBoundChord`). Esc unwinds one step per press before Howdah's layers (FCD-12). Version
> 0.18.1 is pinned exactly, because the trim and the no-amber rules match its markup.

## Fallback

The fallback is not needed. If the admission is refused anyway, FC-2's fallback stands: draw
the feature picture on the existing React Flow canvas with a hand-drawn theme. Freeform
sketching is lost; binding and everything downstream of it are unchanged. Nothing in this
spike would be wasted. The keyboard predicate, the Esc-order pattern, the overlay positioning
and the network gate all apply to a React Flow canvas too.
