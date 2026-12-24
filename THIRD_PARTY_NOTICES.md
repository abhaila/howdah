# Third-party notices

Howdah is released under the MIT License (see `LICENSE`). This file lists the third-party
material that is copied into this repository or built into the viewer, with the licence each
one keeps. Every licence here permits use in an MIT-licensed project.

## Copied into this repository

### Atkinson Hyperlegible Next and DM Mono

- Files: `web/public/fonts/atkinson-hyperlegible-next.woff2`, `dm-mono-400.woff2`,
  `dm-mono-500.woff2`
- Licence: SIL Open Font License 1.1
- Notice: `web/public/fonts/OFL.txt` holds both copyright notices and the full licence text.
  The fonts stay under that licence; the MIT License does not apply to them.

### shadcn/ui

- Copied, with the changes each file's header describes:
  `web/app/vendor/shadcn-tailwind.css` (unchanged below its header),
  `web/app/components/ui/message-scroller.tsx`, `web/app/components/ui/questionnaire.tsx`
- Vendored from the shadcn registry and restyled onto Howdah's tokens:
  `web/app/components/ui/button.tsx`, `web/app/components/ui/card.tsx`,
  `web/app/components/ui/table.tsx`
- Adapted from a shadcn registry component: `web/app/components/ui/badge.tsx`,
  `web/app/components/ui/input.tsx`, `web/app/components/ui/label.tsx`,
  `web/app/components/ui/separator.tsx`, `web/app/components/ui/skeleton.tsx`,
  `web/app/components/ui/tabs.tsx`, `web/app/components/ui/textarea.tsx`,
  `web/app/components/ui/tooltip.tsx`, and `web/app/lib/utils.ts` (the `cn` helper)

The other files under `web/app/components/ui/` are Howdah's own. `checkbox.tsx`, `chip.tsx`,
`dialog.tsx`, `empty-state.tsx`, `select.tsx` and `toast.tsx` name shadcn in their headers only
to say they are not its component.

- Source: https://github.com/shadcn-ui/ui
- Licence: MIT

```
MIT License

Copyright (c) 2023 shadcn

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

## Installed from npm and built into the viewer

These are not in git. `bun install` fetches them, and each package carries its own licence
file under `node_modules/`.

| Package | Licence |
|---|---|
| `@base-ui/react` | MIT |
| `@dagrejs/dagre` (with `@dagrejs/graphlib`) | MIT |
| `@excalidraw/excalidraw` | MIT |
| `@shadcn/react` | MIT |
| `@xyflow/react` | MIT |
| `class-variance-authority` | Apache-2.0 |
| `clsx` | MIT |
| `cn` | MIT |
| `lucide-react` | ISC |
| `react`, `react-dom` | MIT |
| `tailwind-merge` | MIT |
| `tailwindcss`, `bun-plugin-tailwind` | MIT |
| `web-tree-sitter`, `tree-sitter-java`, `tree-sitter-typescript`, `@tree-sitter-grammars/tree-sitter-kotlin` | MIT |

Their dependencies are under MIT, ISC, Apache-2.0, BSD-2-Clause, BSD-3-Clause, 0BSD, Zlib,
CC0-1.0 or the Unlicense. `dompurify` is offered under MPL-2.0 or Apache-2.0, and Howdah uses
it under Apache-2.0.

### Fonts that come with Excalidraw

The build copies Excalidraw's fonts from its npm package into `web/public/excalidraw/`, which
is not in git. They keep their own licences.

| Font | Licence |
|---|---|
| Assistant | SIL Open Font License 1.1 |
| Cascadia Code | SIL Open Font License 1.1 |
| Comic Shanns | MIT |
| Excalifont | SIL Open Font License 1.1 |
| Liberation Sans | SIL Open Font License 1.1 |
| Lilita One | SIL Open Font License 1.1 |
| Nunito | SIL Open Font License 1.1 |
| Virgil | SIL Open Font License 1.1 |
| Xiaolai | SIL Open Font License 1.1 |
