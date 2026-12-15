// HOW-150: HowdahBar — Howdah in the menu bar. An accessory app: a status item, no Dock icon,
// no Dock window. It finds the viewer server from the Howdah home folder (ServerLocator) and
// follows it (ServerClient); this file only wires the two to the status item.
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

        follow(home)
        // `-showPanel YES`: open the panel once, as the hotkey would, for a check with no keyboard
        // (a moment after launch, once the menu bar has given the item its place)
        if UserDefaults.standard.bool(forKey: "showPanel") {
            DispatchQueue.main.asyncAfter(deadline: .now() + 0.5) {
                MainActor.assumeIsolated { panel.show(by: .hotkey) }
            }
        }
    }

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
            await next.start()
        }
    }

    private func show(_ state: ClientState, from home: URL) {
        // a report from a client that has since been replaced is not drawn
        guard controller?.home == home else { return }
        controller?.show(state)
        panel?.update(state)
    }

    private func showSwarm(_ feed: SwarmFeed?, from home: URL) {
        guard controller?.home == home else { return }
        controller?.showSwarm(feed)
    }
}

func log(_ line: String) {
    FileHandle.standardError.write(Data("howdahbar: \(line)\n".utf8))
}

let app = NSApplication.shared
let delegate = App()
app.delegate = delegate
app.setActivationPolicy(.accessory)
app.run()
