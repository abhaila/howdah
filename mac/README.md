# HowdahBar

Howdah in the Mac menu bar. HowdahBar is an accessory app: it has a menu-bar item and no Dock
icon. It finds the Howdah viewer server on this machine and shows its live runs as a swarm: one
small dot per run, amber when a run needs you. It only reads. It sends no write and holds no
token.

The foundation is HOW-150 and the swarm is HOW-151. The panel and hotkey (HOW-152) and CI for
this folder (HOW-153) are later tickets.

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
is the count in the viewer's navigation. The menu also shows the address in use, and has Open
Howdah (the viewer, in your browser), Howdah Home Folder… and Quit.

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

Compare `live` and `needs` with the server's own answers:

```bash
curl -s http://127.0.0.1:4711/api/runs | jq '[.[] | select(.ending == null)] | length'
curl -s http://127.0.0.1:4711/api/attention | jq length
```

## Layout

| Path | What |
|---|---|
| `Sources/HowdahBarCore/` | Foundation only, and everything the tests cover: finding the server, one decoder per response, the event-stream parser, the ten-second rule, and `ServerClient`, the loop. For the swarm: `SwarmPlan.swift` (which runs get a dot, the cluster, amber, and what may move, as a pure function), `SwarmDials.swift` and `SwarmTokens.swift`. |
| `Sources/HowdahBar/` | The AppKit app: the status item and its menu, `SwarmView.swift` (the layers that draw a plan) and `SwarmConditionsMonitor.swift` (Reduce Motion, Low Power Mode, display sleep, screen lock). |
| `Tests/HowdahBarCoreTests/` | The tests, and `Fixtures/`, recorded from the real endpoints. |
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
