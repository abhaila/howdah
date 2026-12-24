# HowdahBar

Howdah as a Mac app. HowdahBar has a menu-bar item, a window and a Dock icon. It finds the
Howdah viewer server on this machine and shows its live runs as a swarm in the menu bar: one
small dot per run, amber when a run needs you. A click on the item, or a hotkey you set, opens a
panel under it where you can answer a run's question without leaving the app you are in. The
window is the whole viewer. The Dock icon shows the live runs too, and a badge that counts the
runs that need you.

The native code only reads. It sends no write and holds no token. The panel hosts the viewer's
own `/panel` page and the window hosts the viewer itself. Those pages carry the write token and
send the answers, exactly as they do in a browser tab.

The foundation is HOW-150, the swarm is HOW-151, the panel and hotkey are HOW-152, CI for this
folder is HOW-153, and the window, the Dock tile, launch at login and notifications are HOW-154.
The screensaver (HOW-156) is a second product of the same package; see The screensaver.

## Requirements

- macOS 14 or later.
- A Swift 6 toolchain. The Command Line Tools are enough (`xcode-select --install`); Xcode is
  not needed.
- The network, for the first build: SwiftPM fetches two dependencies, KeyboardShortcuts (see The
  hotkey) and Sparkle (see Releases).

Nothing here is part of the bun suite. `bun test` and `bun run check` do not read `mac/`.

## Build and run

Run these in `mac/`.

```bash
swift build                 # build the package (debug)
./test.sh                   # run the tests
./build-app.sh              # release build, wrapped into build/HowdahBar.app
open build/HowdahBar.app    # run it; quit from its menu
```

`build-app.sh` lays the bundle out by hand around `Info.plist`, embeds `Sparkle.framework` and
signs it all ad hoc, inside-out. There is no Xcode project, Developer ID signature or
notarisation yet (HOW-158). Built like this, without `--binary`, the app only follows a server
you start yourself; see The server (LaunchAgent) for the build that starts one.

```bash
bun install/build.ts --target darwin-arm64           # from the repo root: the howdah binary
mac/build-app.sh --binary dist/howdah-darwin-arm64 --version 0.0.1
mac/build-dmg.sh --out dist                          # dist/HowdahBar-0.0.1.dmg
```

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
the address in use, and has Open Howdah (the app's window), Howdah Home Folder…, Set Shortcut…,
the three settings (see Settings) and Quit.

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
- **Links leave the panel.** "All runs" and each run row open the app's window at that page.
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
| Page to app | `{type: "openViewer", path}` | Closes the panel and opens the app's window at `<server><path>`. A path that would leave the server is refused. |
| Page to app | `{type: "size", height}` | Fits the panel to the content. |

The web view's main frame loads only `<server>/panel`. Any other link you click opens in the
browser.

## The notch

On a Mac whose display has a notch, the panel can come out of the notch in place of hanging
under the menu-bar item. Switch it on with **Show Asks from the Notch** (Settings, below). It
is off by default. On a Mac with no notch the item is disabled and the menu-bar panel stays.

It is the same panel: the same `/panel` page, the same bridge, and the same rule for `shown`.
Only where it sits and what opens it differ.

- **A new ask opens it.** When `/api/attention` lists a run that was not listed before, the
  notch grows and shows the page. What was already waiting when HowdahBar started opens
  nothing. The app adds no request for this: it reads the list it already polls every 5
  seconds.
- **It does not take the keyboard when it opens by itself.** The page answers on `1`, `2` and
  Enter, and you may be typing. Click in it, or press the hotkey, and it has the keys. A second
  press of the hotkey closes it.
- **It waits for you.** An ask that arrives while the screen is locked, the display is asleep
  or the screensaver is running opens the notch when you are back, if it is still waiting.
- **It stays out of the way.** An ask that arrives while the app's window is focused, or while
  the panel is already open, opens nothing.
- **It closes** after an answer, on Esc once it has the keys, on a click anywhere else, and on
  a click on the menu-bar item.
- **A click on the menu-bar item and the hotkey** show the panel from the notch too, with the
  keys, while the setting is on.
- **The style is chosen at each show.** With the lid closed or the notched display gone, the
  panel is the menu-bar panel again. A notch panel whose screen leaves closes.
- **It grows** from the notch in 280ms for an ask or a click, and appears at once by hotkey.
  With Reduce Motion on, nothing animates.
- **It is dark,** on black, whatever the system's appearance: it is drawn as part of the notch.

The notch acknowledges exactly as the panel does (see "A hidden panel acknowledges nothing"):
only while it is open on an awake, unlocked screen. It is not a notifier. It rings nothing and
sends nothing; it shows the page, and the page acknowledges the ask whose card it has drawn.
That means an ask the notch showed on an awake, unlocked screen is acknowledged even if nobody
was at the desk, which stops the reminder for it. That is why the setting is off by default.

## The window

The window is the viewer, the same pages a browser tab shows, in a web view. Everything works
as it does in a tab, writes included: the page carries the write token.

- **It opens** when the app starts, on a click on the Dock icon, from Open Howdah in the
  status menu, from Window → Howdah (⌘0), and from every link in the panel. It does not open
  when macOS starts the app at login.
- **Closing it does not quit.** The menu-bar item and the Dock icon stay. Closing it unloads
  the page, as closing a tab does. It opens again where it was.
- **Its chrome is native.** There is no title bar. The traffic lights sit over the top of the
  viewer's sidebar, and the sidebar starts below them. Empty space in the top 40 points of the
  page moves the window, and a double click there zooms it. A button, link or field there keeps
  its click.
- **Links that leave the viewer** (a pull request, a ticket, anything that opens a new tab)
  open in your browser. A link with `download` saves into your Downloads folder.
- **When Howdah isn't running,** the window says so and shows the home folder. It loads the
  page when the server is back, and again when the server moves to another address.
- **Keys.** The viewer's own shortcuts work. The Edit menu gives its text fields ⌘C, ⌘V, ⌘X,
  ⌘A and ⌘Z. ⌘R reloads the page, ⌘W closes the window.

The viewer page is not changed for the app. The app injects three small scripts before the
page's own code runs (`Sources/HowdahBarCore/WindowBridge.swift`, where the tests run them):

| Script | What it does |
|---|---|
| chrome | Sets `data-host="mac"` on `<html>`, adds the sidebar's top padding, and reports a press on empty space in the top strip. |
| focus | Makes `document.hasFocus()` the app's answer. See below. |
| notifications | Gives the page a `Notification`. See Notifications. |

The chrome script names the shell's own classes (`.shell`, `.sidebar`, `main`). A test reads
`web/app/main.tsx` and fails if they are renamed.

### A window nobody is looking at acknowledges nothing

The viewer acknowledges every ask it lists while its page is visible and focused. A web view
behind a locked screen still says it has focus. So the app answers `document.hasFocus()`
itself: true only while the window is open, key, in the active app, and the screen is not
locked, asleep or under the screensaver. A page that has just loaded reads false until the app
has told it, and the app tells it again after every load.

## The Dock icon

The Dock icon is always there while the app runs, not only while the window is open.

- **The tile** is the mark on the night ground (`#0D0E14`, in both themes).
- **Live runs** are dots along its foot, in five columns: plan, build, review, publish, done.
  Which runs get a dot, which are amber and which merge into one larger dot are the menu-bar
  swarm's rules. A column draws at most six dots. Nothing on the tile moves, and it is redrawn
  only when the dots or the badge change. The colours are the dark halves of the server's
  (`GET /api/tokens`); without them there are no dots.
- **The badge** is the system's red badge. It counts the runs that need you: the length of
  `GET /api/attention`, which is the count in the viewer's navigation. There is no badge at
  zero, or while the app is not connected.

## Settings

Four settings, in the HowdahBar menu and in the status item's menu:

| Setting | What it does |
|---|---|
| Launch at Login | Registers the app as a login item (`SMAppService`). The system holds this setting. You can also change it in System Settings → General → Login Items. If the system refuses, the app shows the system's own message. |
| Live Runs on the Dock Icon | The dots on the tile. On by default. |
| Badge Runs That Need You | The red badge. On by default. |
| Show Asks from the Notch | The notch variant of the panel (see "The notch"). Off by default. Disabled on a Mac with no notch. |

Launch at Login needs the app bundle. In a copy started as a bare binary the item is disabled.

## Notifications

The app adds no notifier of its own. The viewer already has one for a browser tab, with rules
that keep one ask to one notification. A web view has no `Notification`, so the app gives the
page one that posts through the system's notification centre. The viewer's rules then apply
unchanged:

- **Permission** is asked from the viewer's Settings page, on a click. Never on launch.
- **The viewer claims delivery only after you confirm a test.** Settings sends a test
  notification and asks "Did it appear?". Until you answer yes, the server's own OS
  notification rings as before.
- **Once confirmed,** a run that starts waiting while the window is open but not in front of
  you posts one banner from HowdahBar, and the server's OS notification stands down for that
  first ring. A click on the banner opens the window at the ask.
- **Each ask the viewer showed is acknowledged** to the server. An ask left to the viewer and
  not acknowledged within a minute is rung again by the watchdog, through the OS.
- **Reminders always go through the OS.**
- **While the window is closed** there is no page, so nothing claims delivery and the OS
  notification rings.

A banner has no sound. Sound is the viewer's own setting. A banner replaces an earlier one for
the same run.

Notifications need the app bundle. A bare binary installs no `Notification`, the page reads
"unsupported", and the OS notification keeps ringing.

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

## The server (LaunchAgent)

HOW-162. An app built with `--binary` carries the howdah binary at
`HowdahBar.app/Contents/Resources/howdah`, and starts the server itself as a per-user
LaunchAgent, so no terminal is needed. At each launch and each change of home folder it decides
(`HowdahBarCore/LaunchAgent.swift`, pure and tested):

1. The home's `server.json` names a live process: that server is used and nothing is started.
   This is why quitting and reopening the app never starts a second server.
2. This copy carries no binary (a from-source `./build-app.sh`): nothing is started, and the
   item says "Howdah isn't running" until you start one.
3. `~/Library/LaunchAgents/dev.howdah.server.plist` is byte for byte the one wanted:
   `launchctl kickstart gui/$UID/dev.howdah.server`, without `-k`, so a running server is left
   alone. When it is not loaded, it is bootstrapped.
4. Otherwise (no plist yet, the app moved, the home changed, a new binary): the plist is
   written, the old agent booted out if loaded, and the new one bootstrapped.

After 3 or 4 the app waits up to 15 seconds for `server.json` before it starts looking, so it
never mistakes another home's server on :4711 for this one. One stderr line says what was done:

```
howdahbar: server-agent install plist=/Users/you/Library/LaunchAgents/dev.howdah.server.plist bootstrap status=0
howdahbar: server-agent ready after 0.4s
howdahbar: server-agent use-running
howdahbar: server-agent kickstart
```

The agent runs `howdah web` with `RunAtLoad`, restarts it only when it did not exit cleanly
(`KeepAlive {SuccessfulExit: false}`, at most every 30 seconds), and logs to
`~/Library/Logs/Howdah/server.log`. Its environment is `PATH`, plus `HOWDAH_HOME` for a home
other than `~/.howdah`, plus `HOWDAH_PORT` when the `serverPort` default is set
(`--args -serverPort 4799`, for a check beside a running viewer). Quitting the app leaves the
server running, so your runs keep being served. macOS shows a one-time "App Background
Activity" notice naming `howdah` the first time; it lists the agent under System Settings →
General → Login Items & Extensions.

**The PATH.** launchd gives an agent no shell, so the PATH is built from where the CLIs'
installers put them, in this order and only where the directory exists: `/opt/homebrew/bin`,
`/usr/local/bin`, `~/.local/bin` (claude's native installer), `~/.npm-global/bin`, the `prefix`
in `~/.npmrc` plus `/bin`, `~/.bun/bin`, nvm's default node (`~/.nvm/alias/default` matched
against `~/.nvm/versions/node/*`, else the highest installed), then
`/usr/bin:/bin:/usr/sbin:/sbin`. It is worked out again at each launch, so a CLI installed later
is found after you quit and reopen HowdahBar.

When the app connects it reads `GET /api/harnesses` (read-only) once, and when the server
cannot find a core CLI the menu says so in one line, for example "codex isn't on the PATH
Howdah's server uses — install it, then quit and reopen HowdahBar." To see what the server sees,
run doctor with the agent's PATH (and the USER and TMPDIR launchd also gives it; without USER,
claude cannot read its login from the keychain):

```bash
env -i HOME="$HOME" USER="$USER" LOGNAME="$USER" TMPDIR="$TMPDIR" \
  PATH="$(/usr/libexec/PlistBuddy -c 'Print :EnvironmentVariables:PATH' ~/Library/LaunchAgents/dev.howdah.server.plist)" \
  "$(/usr/libexec/PlistBuddy -c 'Print :ProgramArguments:0' ~/Library/LaunchAgents/dev.howdah.server.plist)" doctor
# ✓ claude CLI               2.1.348 (Claude Code)
# ✗ codex CLI                not on PATH — install codex (subscription auth)
```

To stop the server and remove the agent (the app writes it again at its next launch):

```bash
launchctl bootout gui/$UID/dev.howdah.server
rm ~/Library/LaunchAgents/dev.howdah.server.plist
```

## Releases

HOW-162. `.github/workflows/release.yml`'s `mac-app` job builds HowdahBar.app around the
release's own `howdah-darwin-arm64` binary, puts it in `HowdahBar-<version>.dmg`
(`build-dmg.sh`), checks the mounted copy (signature, `Info.plist`, `howdah --version`), and
renders the Homebrew cask `howdah-app` (`install/cask.ts`) with the DMG's sha256. Both are the
`howdah-mac` artifact of every run; only a version tag attaches them to a GitHub release and
pushes the cask to the tap's `Casks/`.

The DMG is arm64 and macOS 14 or later, and it is signed ad hoc only. The first time, open the
app with right-click → Open (or System Settings → Privacy & Security → Open Anyway).

**Updates (Sparkle 2.11.1, pinned exactly).** Off unless configured. `build-app.sh` writes
`SUFeedURL` and `SUPublicEDKey` into `Info.plist` only when `SPARKLE_FEED_URL` and
`SPARKLE_PUBLIC_ED_KEY` are both set (repo variables in CI). Without them the app creates no
updater and shows no "Check for Updates…". To turn it on: run Sparkle's `generate_keys`, store
the private key as the `SPARKLE_PRIVATE_KEY` secret, set the public key as the
`SPARKLE_PUBLIC_ED_KEY` variable and the feed address as `SPARKLE_FEED_URL`. The job then signs
an `appcast.xml` with `generate_appcast`; without the secret it says "appcast skipped" and
succeeds. Hosting the appcast is not done yet.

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
# howdahbar: panel shown by=hotkey style=menu-bar frontmost=com.apple.Terminal
# howdahbar: panel shown=false reason=locked
# howdahbar: panel shown=true
# howdahbar: panel hidden reason=page frontmost=com.apple.Terminal
```

`by` is `click`, `hotkey` or `ask` (the notch opening for a new ask). `style` is `menu-bar` or
`notch`. A hide's `reason` is `page` (the page asked: an answer, or Esc), `open-viewer`,
`click`, `hotkey`, `resign-key` (a click outside), `click-outside` (a click outside a notch
that did not have the keys), `screen` (the notch's screen left) or `escape` (Esc over the
native state). To open the panel once at launch, as the hotkey would, pass `-showPanel YES`.

The window and the Dock tile print their own lines:

```bash
# howdahbar: window shown by=launch
# howdahbar: window page url=http://127.0.0.1:4711/
# howdahbar: window page loaded strip=WKWebView
# howdahbar: window focused=true
# howdahbar: window focused=false reason=locked
# howdahbar: window closed
# howdahbar: dock badge=3 dots=5 amber=3
# howdahbar: notify permission=granted
# howdahbar: notify posted tag=<run id>
```

A window's `by` is `launch`, `dock`, `menu`, `panel` or `notification`. `strip` is the view under the top
of the window, and it must be `WKWebView`: the page gets the clicks there. A `focused=false`
line gives the reason: `locked`, `display-asleep`, `screensaver`, `app-inactive`, `not-key`,
`closed` or `no-page`. `dock badge=` must equal `curl -s <base>/api/attention | jq length`.

Seven launch arguments help a check with no hands:

| Argument | What it does |
|---|---|
| `-openWindow NO` | Does not open the window at launch. |
| `-dockTilePNG <path>` | Writes what the Dock tile draws to a PNG, on every change. |
| `-windowEval <javascript>` | Runs the script once in the first page the window loads and prints `window eval <answer>`. The script is a function body and may `await`. Wait for the app before a write: `window.fetch` carries the token only after the page's own code has started. |
| `-inspect YES` | Lets Safari's Web Inspector attach to the window's page. |
| `-notchAsks YES` | The notch setting, for this launch only. |
| `-fakeNotch YES` | Treats the menu-bar screen as having a 200pt by 32pt notch, to check the notch on a Mac without one. |
| `-notchEval <javascript>` | Runs the script once in the panel's page, one second after the notch first opens for an ask, and prints `notch eval <answer>`. The script is a function body and may `await`. |

To check the notch, start the app with `-notchAsks YES -fakeNotch YES -openWindow NO`, put
another app in front and raise a park. The line must read `panel shown by=ask style=notch`,
with a `frontmost` that is not HowdahBar's. With `-notchAsks NO` no `by=ask` line is ever
printed.

To check that a locked screen acknowledges nothing without locking yours, post the lock
notification yourself while the panel or the window is open, and read `acknowledged_at` in the home folder's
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
| `Sources/HowdahBarCore/` (HOW-154) | `WindowBridge.swift`: which addresses the window may load, the messages its page sends, the three injected scripts, and what "focused" means. `DockTile.swift`: the tile's dots and badge as a pure function, and the tile's own colours and mark, which a test holds equal to `tokens.css` and `logo.svg`. |
| `Sources/HowdahBar/` (HOW-154) | `Window.swift` (the window and its traffic lights), `WindowWeb.swift` (the web view, navigation, downloads), `WindowController.swift` (open, close, which page, what the page is told), `WindowNotifications.swift` (the notification centre), `DockTileView.swift` and `DockTileController.swift`, `AppSettings.swift`, `LoginItem.swift` and `MainMenu.swift`. |
| `Sources/HowdahBar/` | The AppKit app: the status item and its menu, `SwarmView.swift` (the layers that draw a plan) and `SwarmConditionsMonitor.swift` (Reduce Motion, Low Power Mode, display sleep, screen lock); `Panel.swift` (the window and the native state), `PanelBridge.swift` (the web view and the `howdah` handler), `PanelController.swift` (show, hide, place, motion), `ScreenWatcher.swift` (lock, display sleep, screensaver) and `Hotkey.swift`. |
| `Sources/HowdahBarCore/Notch.swift`, `Sources/HowdahBar/Notch*.swift` | HOW-157, the notch. The core file holds every decision: where the notch is, which style the panel takes, its frame, when a new ask opens it, and what the hotkey does to it. `NotchScreen.swift` reads the screens, `NotchPresentation.swift` dresses the panel as the notch and undresses it, and `NotchAsksController.swift` feeds the rule the attention list. |
| `Sources/HowdahSaver/` | HOW-156, the screensaver: `HowdahSaverView.swift` (the `ScreenSaverView`, which wires the client's state to the web view) and `SaverWeb.swift` (the web view, its two guards, and what it may load). Every decision is in `HowdahBarCore/Saver.swift`. |
| `Sources/HowdahSaverPreview/` | A window that hosts that view, for checks. |
| `Sources/HowdahBarCore/LaunchAgent.swift`, `Harnesses.swift`, `Updates.swift`; `Sources/HowdahBar/ServerAgent.swift`, `Updater.swift` | HOW-162: the server's LaunchAgent (the plist, its PATH, the start decision, the launchctl arguments) and its IO; the missing-CLI sentence from `GET /api/harnesses`; whether Sparkle is configured, and the updater. |
| `build-dmg.sh` | HOW-162: the DMG around `build/HowdahBar.app`. |
| `Tests/HowdahBarCoreTests/` | The tests, and `Fixtures/`, recorded from the real endpoints. |
| `Saver-Info.plist`, `build-saver.sh` | The screensaver bundle's plist (`NSPrincipalClass` is `HowdahSaverView`) and the script that lays the bundle out. |
| `Info.plist` | The bundle's: `NSAllowsLocalNetworking`. There is no `LSUIElement`: the app has a Dock icon. |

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

`harnesses.json` (HOW-162) is what a server over an EMPTY home answers on a machine with claude
and without codex, so the tests see a core CLI missing:

```bash
H=$(mktemp -d); HOWDAH_HOME=$H HOWDAH_PORT=47163 dist/howdah-darwin-arm64 web &
curl -s http://127.0.0.1:47163/api/harnesses | python3 -m json.tool > $F/harnesses.json; kill %1
```

The demo home has runs that are live and runs that ended, and runs waiting on you, which the
tests rely on. The dials have no fixture: the tests read `web/public/motion/swarm.json` from
the checkout, so the Swift defaults cannot differ from the file unnoticed.
