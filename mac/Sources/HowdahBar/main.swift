// HOW-150: HowdahBar — Howdah in the menu bar. It finds the viewer server from the Howdah home
// folder (ServerLocator) and follows it (ServerClient); this file only wires that to what
// draws it: the status item, the panel, and (HOW-154) the window and the Dock tile.
//
// HOW-154: the app is an ordinary app now, with a Dock icon that is ALWAYS there, not only
// while the window is open: the badge and the live dots matter most while the window is
// closed, and "open it from the Dock" needs an icon to click. Closing the window does not
// quit; the menu-bar item and the Dock tile stay.
//
// The one setting is the home folder, kept in UserDefaults under `home`. Foundation reads
// the command line as defaults too, so `HowdahBar -home /some/home` overrides it for one
// launch. Each change of state is also one line on stderr, which is how the README's checks
// (and anything without eyes on the menu bar) can tell what the item shows.
import AppKit
import HowdahBarCore

@MainActor
final class App: NSObject, NSApplicationDelegate {
    private var controller: StatusItemController?
    private var client: ServerClient?
    private let conditions = SwarmConditionsMonitor()
    private var panel: PanelController?
    private var hotkey: Hotkey?
    private let settings = AppSettings()
    private var window: WindowController?
    private var dock: DockTileController?
    private let notchAsks = NotchAsksController()
    private var updater: Updater?

    func applicationDidFinishLaunching(_ notification: Notification) {
        let home = App.savedHome()
        let controller = StatusItemController(home: home)
        controller.onHomeChosen = { [weak self] chosen in
            UserDefaults.standard.set(chosen.path, forKey: "home")
            self?.follow(chosen)
        }
        self.controller = controller
        controller.showSwarm(conditions: conditions.conditions)
        conditions.onChange = { [weak self] now in self?.controller?.showSwarm(conditions: now) }

        // HOW-152: the panel exists from launch, so its page is loaded before it is first shown
        let panel = PanelController(home: home)
        panel.anchor = { [weak controller] in controller?.buttonFrameOnScreen }
        let hotkey = Hotkey { [weak panel] in panel?.toggle(by: .hotkey) }
        controller.onTogglePanel = { [weak panel] in panel?.toggle(by: .click) }
        controller.onSetShortcut = { [weak hotkey] in hotkey?.showSettings() }
        self.panel = panel
        self.hotkey = hotkey

        // HOW-154: the window, the Dock tile and the menu bar
        let window = WindowController(home: home)
        let dock = DockTileController(settings: settings)
        settings.onChange = { [weak dock] in dock?.refresh() }
        controller.settings = settings
        controller.onOpenViewer = { [weak window] in window?.open(by: "menu") }
        panel.onOpenViewer = { [weak window] path in window?.open(path: path, by: "panel") }
        self.window = window
        self.dock = dock
        NSApp.mainMenu = makeMainMenu(settings: settings, target: self)

        // HOW-162: updates, only in a build configured for them
        if let updater = Updater.makeIfConfigured() {
            controller.addUpdatesItem(updater.menuItem())
            self.updater = updater
        }

        // HOW-157: the notch variant of the panel, and what opens it for a new ask
        let notch = NotchPresentation(settings: settings)
        panel.notch = notch
        notchAsks.enabled = { [weak notch] in notch.map { $0.style != .menuBar } ?? false }
        notchAsks.viewerFocused = { [weak window] in window?.isFocused ?? false }
        notchAsks.panelOpen = { [weak panel] in panel?.isOpen ?? false }
        notchAsks.open = { [weak panel] in panel?.show(by: .ask) }
        NotificationCenter.default.addObserver(
            forName: NSApplication.didChangeScreenParametersNotification, object: nil, queue: .main
        ) { [weak panel] _ in
            MainActor.assumeIsolated { panel?.screensChanged() }
        }

        follow(home)
        // the window opens with the app, except at login (and `-openWindow NO`, for a check)
        let asked = UserDefaults.standard.object(forKey: "openWindow") == nil || UserDefaults.standard.bool(forKey: "openWindow")
        if asked, opensWindowAtLaunch(asLoginItem: LoginItem.launchedAtLogin) { window.open(by: "launch") }
        // `-showPanel YES`: open the panel once, as the hotkey would, for a check with no keyboard
        // (a moment after launch, once the menu bar has given the item its place)
        if UserDefaults.standard.bool(forKey: "showPanel") {
            DispatchQueue.main.asyncAfter(deadline: .now() + 0.5) {
                MainActor.assumeIsolated { panel.show(by: .hotkey) }
            }
        }
    }

    /// A click on the Dock icon: the window, wherever it was left.
    func applicationShouldHandleReopen(_ sender: NSApplication, hasVisibleWindows flag: Bool) -> Bool {
        window?.open(by: "dock")
        return false
    }

    /// Closing the window is not quitting: the menu-bar item and the Dock tile stay.
    func applicationShouldTerminateAfterLastWindowClosed(_ sender: NSApplication) -> Bool { false }

    @objc func openWindow() { window?.open(by: "menu") }
    @objc func reloadWindow() { window?.reload() }

    static func savedHome() -> URL {
        let saved = UserDefaults.standard.string(forKey: "home") ?? ""
        let path = saved.isEmpty ? "~/.howdah" : saved
        return URL(fileURLWithPath: (path as NSString).expandingTildeInPath, isDirectory: true)
    }

    /// Start following the server of this home folder, in place of any other.
    private func follow(_ home: URL) {
        let previous = client
        log("home \(home.path)")
        controller?.show(.connecting)
        panel?.reset(home: home)
        window?.reset(home: home)
        dock?.show(.connecting)
        notchAsks.reset()
        let next = ServerClient(
            transport: URLSessionTransport(),
            locate: { locateServer(home: home) },
            onChange: { state in
                log(state.logLine)
                DispatchQueue.main.async {
                    MainActor.assumeIsolated { (NSApp.delegate as? App)?.show(state, from: home) }
                }
            },
            onSwarm: { feed in
                DispatchQueue.main.async {
                    MainActor.assumeIsolated { (NSApp.delegate as? App)?.showSwarm(feed, from: home) }
                }
            }
        )
        client = next
        Task {
            await previous?.stop()
            // HOW-162: start the server through its LaunchAgent first, when this app carries one
            await Task.detached { _ = ServerAgent.ensure(home: home) }.value
            await next.start()
        }
    }

    private func show(_ state: ClientState, from home: URL) {
        // a report from a client that has since been replaced is not drawn
        guard controller?.home == home else { return }
        if case .connected(let base, _) = state, connectedBase != base { checkHarnesses(at: base, home: home) }
        if case .connected(let base, _) = state { connectedBase = base } else { connectedBase = nil; controller?.showMissingCLI(nil) }
        controller?.show(state)
        panel?.update(state)
        window?.update(state)
        dock?.show(state)
    }

    /// HOW-162: once per connection, which core CLI the server cannot find. A read-only GET.
    private var connectedBase: URL?

    private func checkHarnesses(at base: URL, home: URL) {
        Task {
            let rows = try? decodeHarnesses(await URLSessionTransport().get(base.appendingPathComponent("api/harnesses")))
            let sentence = rows.flatMap(missingCLISentence)
            log("harnesses missing=\(sentence == nil ? "none" : sentence!)")
            await MainActor.run {
                guard self.controller?.home == home, self.connectedBase == base else { return }
                self.controller?.showMissingCLI(sentence)
            }
        }
    }

    private func showSwarm(_ feed: SwarmFeed?, from home: URL) {
        guard controller?.home == home else { return }
        controller?.showSwarm(feed)
        dock?.showSwarm(feed)
        notchAsks.update(feed?.attention)
    }
}

func log(_ line: String) {
    FileHandle.standardError.write(Data("howdahbar: \(line)\n".utf8))
}

let app = NSApplication.shared
let delegate = App()
app.delegate = delegate
app.setActivationPolicy(.regular)
app.run()
