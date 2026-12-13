# Spike S1: Excalidraw inside the viewer — findings

HOW-110, spike S1 of HOW-109 (the Feature Canvas). Design: `docs/designs/feature-canvas.md`
FC-2 (the admission), FCD-6 (trim and restyle), FCD-7 (status as an HTML overlay), FCD-8 (no
amber, follows the theme), FCD-12 (Esc order and the accessible path), and "Spikes first" under
Phases.

**Verdict: admit `@excalidraw/excalidraw` 0.18.1 on FC-2's conditions.** Every condition held
on the real component in the real viewer. Two caveats are recorded below. The dependency tree
is large; nearly all of its weight is Mermaid, which only hidden UI can reach. And 0.18.1 has
no palette prop, so FCD-8 is kept by hiding swatches rather than by configuring them. Neither
caveat is a reason to fall back to React Flow.

## Method

- Installed `@excalidraw/excalidraw@0.18.1 --exact` (latest stable; peer `react ^17 || ^18 || ^19`).
- Mounted it on a developer route, `/dev/canvas` (`web/app/screens/canvas-spike.tsx`). The
  route reaches the component only through `import()` of `web/app/feature/canvas.tsx`, the
  one module that imports Excalidraw.
- Turned code splitting on in `buildApp` (`web/server.ts`).
- Measured the build three ways: `main` before the change, this branch, and this branch with
  the canvas module replaced by a stub that imports no Excalidraw. The stub isolates what
  Excalidraw itself costs the other screens.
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
| `@excalidraw/excalidraw` | 47 MB | itself (dev and prod builds, types, 13 MB of fonts) | The prod build, lazily. |
| `es-toolkit` | 18 MB | mermaid | as above |
| `sass` (+ `chokidar`, `readdirp`, `immutable`) | ~5 MB | listed as a *runtime* dependency | No: nothing imports it at runtime. Dead weight in `node_modules`. |
| 25 `@radix-ui/*` | small | `react-popover`, `react-tabs` and their internals | Yes, inside the lazy chunk only (see "Radix" below). |
| `jotai`, `roughjs`, `perfect-freehand`, `pica`, `pako`, `tunnel-rat`… | small | the editor itself | Yes, lazily. |

The full list of added packages is in `bun.lock`.

### Radix

`css-contract.test.ts` refuses a second primitives library. Its two package tests still pass,
because they read only `package.json`'s own dependency lists. But 25 `@radix-ui/*` packages
now sit in `node_modules`, as Excalidraw's private internals. That is consistent with the rule
as written ("nothing in the app IMPORTS Radix"), because no app code can reach them:

- `css-contract.test.ts` now asserts that `feature/canvas.tsx` is the only module importing
  `@excalidraw/`.
- Its existing "nothing IMPORTS Radix" scan still covers `web/app`.
- `bundle-split.test.ts` asserts that no Radix code is in app.js's static closure, and that it
  is in the lazy chunk.

## Chunk sizes

Measured with `Bun.build` and `splitting: true`, the way `buildApp` builds. "Served" means
unminified, which is how `buildApp` ships today. Minified figures are given for comparison.

| What | Served (raw / gzip) | Minified (raw / gzip) |
|---|---|---|
| **Canvas chunk closure on mount** (2 files, loaded only by `/dev/canvas`) | 2,352 KB / 499 KB | 1,111 KB / 364 KB |
| All JavaScript the build emits (145 files: Mermaid diagram types, 50+ locales, workers; on demand) | 15.5 MB / 3.6 MB | 9.0 MB / 3.0 MB |
| Excalidraw's stylesheet (`/excalidraw/index.css`, linked by the route) | 145 KB | — |
| Self-hosted fonts (`/excalidraw/fonts/`, 9 families; Xiaolai, the CJK face, is 12 MB) | 13 MB on disk | — |
| Howdah's restyle (`/feature-canvas.css`) | 7 KB | — |

What the canvas route actually requested, from the capture: `chunks/canvas-*.js` and its one
shared chunk; four small on-demand chunks (`file-open`, `directory-open`, `file-save`,
`roundRect`); the `en` locale; three Assistant weights; one Excalifont subset;
`/excalidraw/index.css` and `/feature-canvas.css`. Every request went to the viewer's own host.

### Does any other screen grow?

The entry is `app.js` plus every chunk it imports statically: everything a browser downloads
before a screen asks for more.

| Build | Entry closure (served raw / gzip) | app.css |
|---|---|---|
| `main` (no splitting) | 3,243.2 KB / 638.7 KB | 136.0 KB |
| this branch, canvas module stubbed (no Excalidraw) | 3,252.5 KB / 643.3 KB | — |
| this branch | 3,276.3 KB / 648.3 KB | 136.1 KB |

- **No Excalidraw or Radix code is in the entry.** `bundle-split.test.ts` holds this against
  the real build, and app.css carries no `.excalidraw` rule.
- **The source module list is identical to `main`'s plus one file**,
  `screens/canvas-spike.tsx`.
- **It still grows 33 KB raw, or 9.6 KB gzip (1.0% / 1.5%).** About 9 KB is the route stub
  and the interop that code splitting adds. About 24 KB comes from modules the entry shares
  with the canvas chunk. Splitting puts those in one shared chunk, and tree-shaking then keeps
  the union of what both sides use. The largest is `@floating-ui/*`, which Base UI and Radix's
  popper both use: +5 KB of floating-ui code the app alone never needed.

Read strictly, "no other screen's bundle grows" is therefore met for Excalidraw's own code and
missed by 9.6 KB gzip of shared-module overhead. Phase 1 can recover most of that cheaply:
minify the served bundle, which `buildApp` does not do today. Splitting the shared vendor code
differently is not worth it at this size. I judge the overhead acceptable and record it here
rather than hide it.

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

## Each acceptance check, with its evidence

| Check | Result | Evidence |
|---|---|---|
| Dev route renders Excalidraw as a lazily loaded chunk | Met | `/dev/canvas`. `bundle-split.test.ts`: Excalidraw is reachable only through `import()`. Captures `{dark,light}-dev-canvas.png`, `dark-dev-canvas-1024x700.png`. |
| No other screen's bundle grows | Met for Excalidraw's code; +1.0% shared-chunk overhead | The table above. `bundle-split.test.ts`. |
| Nothing leaves 127.0.0.1; fonts and assets self-hosted | Met | `shoot.mjs` checks EVERY request of every page and worker in the full run (all screens, both themes, 1024). `analyze.py` gates on "requests that left 127.0.0.1": 0. The font copy is asserted by test. One gap: no capture typed CJK text, so Xiaolai was never requested. It is served locally, but its *use* is unexercised. |
| `css-contract.test.ts` passes; Excalidraw's sheet outside the three scanned sheets | Met | It passes. New assertions: no scanned sheet contains `.excalidraw`; `feature-canvas.css` uses no hex value and no `font-size: Npx`; only `feature/canvas.tsx` imports Excalidraw. |
| FCD-6 trim and restyle, both themes | Met | By props: no `WelcomeScreen`/`MainMenu`/`Footer` children, no `renderTopRightUI`, not collaborating, every `canvasActions` off, `tools.image: false`, `aiEnabled: false`. By `feature-canvas.css`: the main-menu trigger, Library, Help, "More tools" (frame, embed, laser, Mermaid, text-to-diagram), the hint line and the 10px tool digits are hidden. `?`, which opens Excalidraw's Help with no prop to disable it, is stopped at the frame. What remains is the shape toolbar and zoom/undo, plus the properties panel Excalidraw shows beside a selection (it holds the colour picker FCD-8 needs). They take Howdah's accent through Excalidraw's own variables, and every face in Excalidraw's interface is DM Sans; the drawing's own text keeps the hand font, set inline. Zoom/undo text is 12px and controls are 13px. Excalidraw sets the zoom size with `!important`, so the override has to as well. `analyze.py` shows no face outside DM Sans/DM Mono and no size off the scale on the six canvas captures (rest and picker, both themes and at 1024). |
| No yellow or orange; follows the theme toggle (FCD-8) | Met, by hiding, not by a palette | The current-item defaults are already neutral (stroke `#1e1e1e`, transparent fill), so no colour is seeded. The full picker labels swatches by name, so Yellow, Orange and Bronze are hidden by name. The two amber quick picks are labelled only by value and are hidden by that value. The picker's letter keys `c`/`v`/`t` (yellow, orange, bronze) are stopped at the frame. Capture: `*-dev-canvas-colour-picker*.png`, with `amberSwatches: []` in `canvas.json`. Theme: `theme` follows `data-theme`, or the OS when unset, through a MutationObserver. The harness flips the viewer's theme both ways and reads Excalidraw's `theme--dark` class (dark→light→dark, light→dark→light). **Not covered:** the picker's hex field still accepts any colour, and a pasted scene keeps its own ink (FCD-8 keeps pasted colours on purpose). |
| Overlay glyph follows an element through pan and zoom (FCD-7); drift in px | Met | A `StatusGlyph` in a 24px `Button` with a `Tooltip`, never written into the scene. It sits 16px outside the box's top-right corner, so it never covers the resize handle. It is positioned by a direct style write from `onScrollChange`/`onChange`, with no React render in the path. A rAF loop compares its centre with where the LIVE app state puts the corner. **Measured: 0.5 px max while panning; 1.0 px max while zooming (to 79%) at 1440 in both themes, 1.1 px at 1024.** The residue is the whole-pixel rounding of the transform. |
| Keyboard contract (FC-2) | Met | `data-keys="canvas"` on the frame. The registry's new `SUSPENDS_SINGLE_KEYS` predicate suspends every single-key row inside it, as a text field does; rows stay registered and listed. Measured: `c` over the canvas stays on `/dev/canvas`, and `r` picks Excalidraw's rectangle. ⌘K opens the palette over the canvas, because the frame keeps any chord a live row would run (`isBoundChord`) away from Excalidraw and hands it to the registry. Excalidraw's link editor loses ⌘K; the selection's link button still reaches it. Tab walks Excalidraw's own controls (lock, tools, zoom, undo), every stop ringed, then leaves the canvas. It is not trapped. The `?` sheet lists the canvas's rows (⌘K, Esc, Tab) under "Feature drawing". |
| Esc order (FCD-12) | Met | One step per press, measured in every pass: `tool back to select → focus out to the frame`, and `popup closed → selection cleared → focus out to the frame`. Text editing, probed by hand: `text editing ended → selection cleared → focus out to the frame`. How: a capture listener on the frame reads the state before Excalidraw acts. A document listener stops that same event (matched by identity) from reaching Howdah's `window` layers. A task later, the code clears a level Excalidraw left (the selection) and restores one it dropped too early. With focus on the frame, Esc goes to `useEscapeLayer` as usual: the third press reached `window`. |
| `tools/visual` `analyze.py` reports STANDARDS: PASS | Met | Full run; the block is quoted in the PR. The picker capture is audited too. Getting the six canvas captures to pass took these restyle rules, all in `feature-canvas.css`. Excalidraw's tool and properties radios are shrunk to 13px under 36px labels, so they are stretched over the label: the input that takes focus is now the target. Swatches go from 22px to the 24px floor. The opacity slider's 4px track takes presses over 24px. The swatch letters (11px, under 4.5:1 on half the hues) are hidden; the title still says them. The canvas container is a focus stop whose outline Excalidraw removes; it gets the ring. No audit exemption was added for Excalidraw (unlike React Flow's canvas). The full run also had 10 failed capture steps that fail identically on unchanged `main` (re-run there to check). The harness pressed `Control+i`/`Control+k` for Howdah's `mod` chords, which are ⌘ on macOS, so the Details drawer never closed. And the paused run it opened for the folded poll no longer repeats a poll. Both are fixed in `shoot.mjs` (`ControlOrMeta+…`, and the 14-poll run). |

## What did not work, or is left for phase 1

- **The entry grows 1.0%** from shared-module overhead (above). Minifying the served bundle is
  the obvious recovery.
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
> `web/app/feature/canvas.tsx` (`css-contract.test.ts`). That module is reached only through
> `import()`, so Excalidraw and the Radix it carries are a separate lazy chunk that no other
> screen downloads (`web/bundle-split.test.ts`). Its stylesheet is never imported from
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
