# HowdahBar

Howdah in the Mac menu bar. HowdahBar is an accessory app: it has a menu-bar item and no Dock
icon. It finds the Howdah viewer server on this machine and shows its live runs as a swarm: one
small dot per run, amber when a run needs you. A click on the item, or a hotkey you set, opens a
panel under it where you can answer a run's question without leaving the app you are in.

The native code only reads. It sends no write and holds no token. The panel hosts the viewer's
own `/panel` page, and that page carries the write token and sends the answer, exactly as it
does in a browser tab.

The foundation is HOW-150, the swarm is HOW-151, the panel and hotkey are HOW-152 and CI for
this folder is HOW-153. The screensaver (HOW-156) is a second product of the same package; see
The screensaver.

## Requirements

- macOS 14 or later.
- A Swift 6 toolchain. The Command Line Tools are enough (`xcode-select --install`); Xcode is
  not needed.
- The network, for the first build: SwiftPM fetches one dependency, KeyboardShortcuts (see The
  hotkey).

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

While Howdah has live runs, the item is the swarm.

- **One dot per live run.** A live run is a row of `GET /api/runs` whose `ending` is null and
  whose status is running, queued, waiting or needs-input. A run's dot leaves when the run ends.
- **Colour.** A running dot is `--status-running`, a queued dot `--status-queued`, a waiting dot
  `--status-waiting`. The colours come from `GET /api/tokens`, and the light or dark half is
  chosen by the menu bar's own appearance.
- **Amber.** A run that needs you is `--attention` with an `--attention-border` ring. A run
  needs you when its status is needs-input or `GET /api/attention` lists it, so a run turns
  amber within one attention poll (5 seconds). Its dot stops, swells and then breathes. The
  other dots dim and slow.
- **Motion.** Running dots drift slowly. Queued and waiting dots are still.
- **Place.** The five columns are the stages: plan, build, review, publish, done. A dot moves
  only when its run changes stage, in one glide.
- **Many runs.** Up to `maxDots` (8) live runs, each has a dot. Above that, each run that needs
  you keeps its own dot, the calm runs take the dots that are left (first by run id), and the
  rest are one larger dot, the cluster, sized by how many runs it stands for. So 20 live runs
  with 2 that need you are 8 dots (2 amber) and a cluster of 12. The web panel differs here: it
  merges every calm run above `maxDots`.
- **Dials.** The timings and sizes are `web/public/motion/swarm.json`, which the viewer serves
  at `/motion/swarm.json` and the web swarm also reads.

The swarm stops for the machine:

| Condition | What the swarm does |
|---|---|
| Reduce Motion is on | Nothing drifts or breathes. Changes are fades. Amber still swells. |
| Low Power Mode is on, the display is asleep, or the screen is locked | Nothing is animated. |
| No live runs | There are no dots. The item reads `Howdah`. |

Every other state is a title:

| Item | Meaning |
|---|---|
| `Howdah …` | Looking for the server. |
| `Howdah` | Connected, and no run is live. |
| `Howdah 3 · 1 needs you` | Connected to a server that did not answer `GET /api/tokens`. The app draws no dot in a colour the server did not give, so it shows the counts. |
| `Howdah –` (dimmed) | Howdah isn't running. |

The tooltip and the menu's first line always say the counts in words. A live run there is a
row whose `ending` is null, and runs that need you are the rows of `GET /api/attention`, which
is the count in the viewer's navigation.

A left click opens the panel. A right click or a control-click opens the menu. The menu also shows
the address in use, and has Open Howdah (the viewer, in your browser), Howdah Home Folder…,
Set Shortcut… and Quit.

## The panel

The panel shows the viewer's `/panel` page: the swarm, the run that is waiting on you with its
options numbered, and a few run rows.

- **It never takes focus from your app.** It is a non-activating panel. It takes keys (`1`,
  `2`, Enter, Esc) while the app you were in stays the active app. When it closes, your app has
  focus again.
- **It is ready before you ask.** The page is loaded when HowdahBar finds the server and is
  kept alive, so showing the panel waits on nothing.
- **It closes** after an answer, on Esc, on a click outside it, and on a second click or a
  second press of the hotkey.
- **Links leave the panel.** "All runs" and each run row open the viewer in your browser.
- **Its height** follows the page, up to 640pt or the room under the menu bar.
- **By hotkey it appears at once.** By click it opens in 150ms and closes in 100ms. With Reduce
  Motion on, nothing animates.
- **When Howdah isn't running,** the panel says so and shows the home folder. It never shows a
  broken page. The same view says "Looking for Howdah" until the page has loaded. A page that
  fails to load is tried again every 2 seconds while the server is there.

### A hidden panel acknowledges nothing

The page acknowledges an ask only while the app tells it that it is shown. The app sends
`shown: true` when the panel opens and `shown: false` when it closes. It also sends `false`
when the screen locks, the display sleeps or the screensaver starts, and `true` again on
return if the panel is still open. So an ask that arrives behind a locked screen still rings.
The app sends the current value again after every page load, because a page that has just
loaded has heard nothing.

### The bridge

The page and the app speak through the script message handler `howdah`
(`web/app/panel/bridge.ts` is the page's side).

| Direction | Message | What the app does |
|---|---|---|
| App to page | `window` event `howdah:shown`, `detail: {shown}` | See above. |
| Page to app | `{type: "close"}` | Closes the panel. |
| Page to app | `{type: "openViewer", path}` | Opens `<server><path>` in the default browser and closes the panel. A path that would leave the server is refused. |
| Page to app | `{type: "size", height}` | Fits the panel to the content. |

The web view's main frame loads only `<server>/panel`. Any other link you click opens in the
browser.

## The hotkey

There is no default hotkey, so it cannot collide with a system shortcut. Choose Set Shortcut…
from the menu (right click the item), click the field and press the keys. The shortcut is kept
in the app's preferences.

The hotkey uses [KeyboardShortcuts](https://github.com/sindresorhus/KeyboardShortcuts), pinned
to exactly 1.15.0. Later versions use `#Preview` macros, which need Xcode, and this package is
built with the Command Line Tools alone. The recorder's strings are read from SwiftPM's build
folder (`.build/`), because copying that resource bundle into the app breaks the ad-hoc
signature. This is one more reason the built app is for the machine that built it.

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
- Once per connection it fetches `GET /api/tokens` and `/motion/swarm.json`. A failure of
  either does not end the connection. Colours that did not arrive are asked for again every 60
  seconds.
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
# howdahbar: swarm dots=3 cluster=0 amber=1 drift=on
# howdahbar: not-running
```

The `swarm` line is what the item draws: `dots` is the number of single-run dots, `cluster` is
the number of runs in the cluster (0 when there is none), `amber` is the number of amber dots,
and `drift=on` means something is moving (a drift or a breath). It ends with `colours=none`
while the server's colours have not arrived. With Reduce Motion or Low Power Mode on it reads
`drift=off`.

The panel prints a line for each show and hide. `frontmost` is the bundle id of the active
app, and it must never be HowdahBar's: the panel does not activate the app.

```bash
# howdahbar: panel shown by=hotkey frontmost=com.apple.Terminal
# howdahbar: panel shown=false reason=locked
# howdahbar: panel shown=true
# howdahbar: panel hidden reason=page frontmost=com.apple.Terminal
```

`by` is `click` or `hotkey`. A hide's `reason` is `page` (the page asked: an answer, or Esc),
`open-viewer`, `click`, `hotkey`, `resign-key` (a click outside) or `escape` (Esc over the
native state). To open the panel once at launch, as the hotkey would, pass `-showPanel YES`.

To check that a locked screen acknowledges nothing without locking yours, post the lock
notification yourself while the panel is open, and read `acknowledged_at` in the home folder's
`attention/` records:

```bash
swift -e 'import Foundation; DistributedNotificationCenter.default().postNotificationName(.init("com.apple.screenIsLocked"), object: nil, userInfo: nil, deliverImmediately: true)'
# howdahbar: panel shown=false reason=locked
```

Post `com.apple.screenIsUnlocked` the same way afterwards. Other apps hear these too.

Compare `live` and `needs` with the server's own answers:

```bash
curl -s http://127.0.0.1:4711/api/runs | jq '[.[] | select(.ending == null)] | length'
curl -s http://127.0.0.1:4711/api/attention | jq length
```

## The screensaver

HOW-156. `Howdah.saver` is the swarm as a macOS screensaver, so a glance at a sleeping Mac
shows whether the runs are still working. It is its own target (`Sources/HowdahSaver/`) and
hosts the viewer's own `/panel` page in a web view, so there is one swarm engine.

```bash
./build-saver.sh             # release build, wrapped into build/Howdah.saver
./build-saver.sh --install   # and copy it to ~/Library/Screen Savers/
```

Then choose Howdah in System Settings > Screen Saver, under Other. Like the app, the bundle is
signed ad hoc and is for the machine that built it. It follows the server of `~/.howdah`.

What it draws:

| The server | The screensaver |
|---|---|
| is up and has live runs | the live swarm (`/panel`), over the whole screen |
| is up and has no live run | the last 12 hours, replayed and looped (`/panel?replay=…&until=…`), with the page's one caption line saying it is a replay |
| is not there | a quiet field: the night ground and nothing else, never an error page |

Of the page it shows only the field. The ask card, the run rows and the header are hidden, and
nothing in it can be pressed.

### It acknowledges nothing

Nobody is in front of a screensaver, so an ask it happens to draw must still ring through the
OS. The `/panel` page acknowledges the ask it draws while it believes it is shown, and without
the app's `howdah:shown` event it falls back to "visible and focused". Telling it `shown:
false` would also stop the field drawing. So the saver tells the page nothing and stops the
write itself:

- A WebKit content rule blocks every request to `/api/attention/ack`. Until it has compiled the
  live page is not loaded, and if it cannot compile the replay is shown in its place (a replay
  has no ask and no acknowledgement).
- A script at document start makes the page read-only: `fetch`, `XMLHttpRequest` and
  `sendBeacon` refuse everything but GET and HEAD. So no reply and no other write leaves the
  page either.
- There is no `howdah` message handler, the web view takes no clicks and opens no window, and
  it keeps nothing on disk.

The native code sends only GETs and holds no token, as in the app.

### Checking it without locking the screen

`HowdahSaverPreview` shows the screensaver's view in a window and prints one line per change:

```bash
swift build
.build/debug/HowdahSaverPreview -home /path/to/home
# howdahsaver: home /path/to/home
# howdahsaver: live base=http://127.0.0.1:4711
# howdahsaver: replay base=http://127.0.0.1:4711
# howdahsaver: replay window replay=2026-12-14T20:00:00Z&until=2026-12-15T08:00:00Z
# howdahsaver: quiet
```

To see that nothing is acknowledged, run it over a home with waiting runs (the demo home under
Re-recording the fixtures has some), leave its window in front for over a minute, and count
the records that carry a stamp. The count does not move:

```bash
grep -l acknowledged_at /path/to/home/attention/* | wc -l
```

Under the real screensaver host the saver runs inside that host's sandbox. It can read
`~/.howdah/server.json` and reach the loopback server, but it cannot ask whether another
process is alive, so there a `server.json` left by a dead server reads as live and the saver
stays on the quiet field until a server starts.

Not here yet: a replay while the server is down (both the replay and the engine are served by
the server), and a setting for another home folder.

## Layout

| Path | What |
|---|---|
| `Sources/HowdahBarCore/` | Foundation only, and everything the tests cover: finding the server, one decoder per response, the event-stream parser, the ten-second rule, and `ServerClient`, the loop. For the swarm: `SwarmPlan.swift` (which runs get a dot, the cluster, amber, and what may move, as a pure function), `SwarmDials.swift` and `SwarmTokens.swift`. For the panel: `PanelBridge.swift`, every decision the panel makes (the bridge's messages, which address a path may open, what "shown" means, the height, page or native state). |
| `Sources/HowdahBar/` | The AppKit app: the status item and its menu, `SwarmView.swift` (the layers that draw a plan) and `SwarmConditionsMonitor.swift` (Reduce Motion, Low Power Mode, display sleep, screen lock); `Panel.swift` (the window and the native state), `PanelBridge.swift` (the web view and the `howdah` handler), `PanelController.swift` (show, hide, place, motion), `ScreenWatcher.swift` (lock, display sleep, screensaver) and `Hotkey.swift`. |
| `Sources/HowdahSaver/` | HOW-156, the screensaver: `HowdahSaverView.swift` (the `ScreenSaverView`, which wires the client's state to the web view) and `SaverWeb.swift` (the web view, its two guards, and what it may load). Every decision is in `HowdahBarCore/Saver.swift`. |
| `Sources/HowdahSaverPreview/` | A window that hosts that view, for checks. |
| `Tests/HowdahBarCoreTests/` | The tests, and `Fixtures/`, recorded from the real endpoints. |
| `Saver-Info.plist`, `build-saver.sh` | The screensaver bundle's plist (`NSPrincipalClass` is `HowdahSaverView`) and the script that lays the bundle out. |
| `Info.plist` | The bundle's: `LSUIElement` (no Dock icon) and `NSAllowsLocalNetworking`. |

## Measuring energy

The swarm has no timer and no display link. Drift and breath are looping Core Animation
animations that the window server plays, and the app runs only when the server's data, the
conditions above or the menu bar's appearance change. The target is under 1% CPU and an Energy
Impact of Low with eight live runs.

To measure it, run the app against a home with eight live runs for a few minutes, then read
HowdahBar's row in Activity Monitor (the CPU tab and the Energy tab). From a terminal:

```bash
PID=$(pgrep -x HowdahBar)
ps -o cputime,etime -p $PID                               # CPU seconds used, over time running
top -l 7 -s 10 -pid $PID -stats pid,command,cpu,power     # CPU % and energy impact, every 10 s
```

To see what the drawing costs the window server, compare WindowServer's CPU in Activity Monitor
with the swarm drifting and with Reduce Motion on.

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
curl -s http://127.0.0.1:4799/api/tokens > $F/tokens.json
curl -sN --max-time 12 http://127.0.0.1:4799/api/board/events > $F/board-events.txt
cp $HOWDAH_VISUAL_OUT/home/server.json $F/server.json
bash tools/visual/serve.sh stop
```

The demo home has runs that are live and runs that ended, and runs waiting on you, which the
tests rely on. The dials have no fixture: the tests read `web/public/motion/swarm.json` from
the checkout, so the Swift defaults cannot differ from the file unnoticed.
