# HowdahBar

Howdah in the Mac menu bar. HowdahBar is an accessory app: it has a menu-bar item and no Dock
icon. It finds the Howdah viewer server on this machine and shows a count of live runs and of
runs that need you. It only reads. It sends no write and holds no token.

This is the foundation (HOW-150). The swarm in the menu bar (HOW-151), the panel and hotkey
(HOW-152) and CI for this folder (HOW-153) are later tickets.

## Requirements

- macOS 14 or later.
- A Swift 6 toolchain. The Command Line Tools are enough (`xcode-select --install`); Xcode is
  not needed.

Nothing here is part of the bun suite. `bun test` and `bun run check` do not read `mac/`.

## Build and run

Run these in `mac/`.

```bash
swift build                 # build the package (debug)
./test.sh                   # run the tests
./build-app.sh              # release build, wrapped into build/HowdahBar.app
open build/HowdahBar.app    # run it; quit from its menu
```

`build-app.sh` lays the bundle out by hand around `Info.plist` and signs it ad hoc. There is no
Xcode project, Developer ID signature or notarisation yet, so the app is for the machine that
built it.

Use `./test.sh`, not a bare `swift test`. The tests use swift-testing. With only the Command
Line Tools, SwiftPM does not find that framework by itself, and `test.sh` passes the flags that
point at it. `test.sh` also fails when no test ran.

## What the item shows

| Item | Meaning |
|---|---|
| `Howdah …` | Looking for the server. |
| `Howdah 3` | Three live runs, and none needs you. |
| `Howdah 3 · 1 needs you` | Three live runs, and one run is waiting on you. |
| `Howdah –` (dimmed) | Howdah isn't running. |

Both numbers are the server's. A live run is a row of `GET /api/runs` whose `ending` is null.
Runs that need you are the rows of `GET /api/attention`, which is the count in the viewer's
navigation.

The menu says the same in words, shows the address in use, and has Open Howdah (the viewer, in
your browser), Howdah Home Folder… and Quit.

## How it finds the server

A Mac app does not see your shell's `HOWDAH_HOME` or `HOWDAH_PORT`. HowdahBar has one setting,
the Howdah home folder. The default is `~/.howdah`. It looks in this order:

1. `server.json` in the home folder, which the server writes when it starts. It is ignored when
   its `pid` is not a running process.
2. `viewerBase` in the home folder's `config.json`.
3. `http://127.0.0.1:4711`.

An address is used only when it is `http://localhost:<port>` or `http://127.0.0.1:<port>`,
because the server refuses any other host.

Change the home folder from the menu (Howdah Home Folder…). To set it for one launch, pass
`-home`:

```bash
open build/HowdahBar.app --args -home /path/to/home
```

## How it follows the server

- It follows `/api/board/events` and refetches `GET /api/runs` on each change.
- It fetches `GET /api/attention` every 5 seconds.
- It fetches both every 60 seconds.
- When a request fails it waits (0.5 seconds, doubling, at most 5 seconds), looks for the
  server again and reconnects. A server restarted on another port is found through its new
  `server.json`.
- After 10 seconds with no answer the item shows "Howdah isn't running". It recovers when the
  server answers.

## Checking it from a terminal

HowdahBar prints one line to stderr on each change of state. Run the binary directly to see
them:

```bash
build/HowdahBar.app/Contents/MacOS/HowdahBar -home /path/to/home
# howdahbar: home /path/to/home
# howdahbar: connected base=http://127.0.0.1:4711 live=3 needs=1
# howdahbar: not-running
```

Compare `live` and `needs` with the server's own answers:

```bash
curl -s http://127.0.0.1:4711/api/runs | jq '[.[] | select(.ending == null)] | length'
curl -s http://127.0.0.1:4711/api/attention | jq length
```

## Layout

| Path | What |
|---|---|
| `Sources/HowdahBarCore/` | Foundation only, and everything the tests cover: finding the server, one decoder per response, the event-stream parser, the ten-second rule, and `ServerClient`, the loop. |
| `Sources/HowdahBar/` | The AppKit app: the status item and its menu. |
| `Tests/HowdahBarCoreTests/` | The tests, and `Fixtures/`, recorded from the real endpoints. |
| `Info.plist` | The bundle's: `LSUIElement` (no Dock icon) and `NSAllowsLocalNetworking`. |

## Re-recording the fixtures

The fixtures come from the demo home that `tools/visual` seeds, never from your own home,
which holds your runs' goals. Run these from the repo root.

```bash
export HOWDAH_VISUAL_OUT=/tmp/howdah-visual
bun tools/visual/seed.ts
bash tools/visual/serve.sh > $HOWDAH_VISUAL_OUT/serve.out 2>&1 < /dev/null   # viewer on :4799
F=mac/Tests/HowdahBarCoreTests/Fixtures
curl -s http://127.0.0.1:4799/api/runs > $F/runs.json
curl -s http://127.0.0.1:4799/api/attention > $F/attention.json
curl -sN --max-time 12 http://127.0.0.1:4799/api/board/events > $F/board-events.txt
cp $HOWDAH_VISUAL_OUT/home/server.json $F/server.json
bash tools/visual/serve.sh stop
```

The demo home has runs that are live and runs that ended, and runs waiting on you, which the
tests rely on.
