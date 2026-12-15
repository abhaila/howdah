# Bundled fonts

Atkinson Hyperlegible Next (variable, weights 200–800, upright) and DM Mono (400, 500), as
served by Google Fonts. Both are licensed under the SIL Open Font License 1.1
(https://openfontlicense.org): Copyright the Atkinson Hyperlegible Next Project Authors
(https://github.com/googlefonts/atkinson-hyperlegible-next) and the DM Mono Project Authors
(https://github.com/googlefonts/dm-mono).
The copyright notices and the full licence text are in `OFL.txt` beside this file. The licence
requires both to travel with every copy of the fonts, so keep that file with them.

Only the upright Atkinson file is bundled (HOW-159), so an italic is synthesised by the browser.

They are bundled, not fetched, so the viewer reads the same offline (DESIGN.md, Type).
The `@font-face` rules are in `web/public/tokens.css`.
