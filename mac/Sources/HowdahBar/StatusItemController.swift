// HOW-150: the menu-bar item and its small menu. It draws what ServerClient reports and
// decides nothing itself.
//
// HOW-151: while connected with live runs the item shows the swarm (SwarmView) in place of a
// title. Every other state keeps a title: looking for the server, not running, connected
// with nothing live ("Howdah"), and connected to a server that gave no colours (the HOW-150
// count, because a swarm in invented colours is worse than a number). The tooltip, the
// accessibility label and the menu's first line say the same sentence either way.
import AppKit
import HowdahBarCore

@MainActor
final class StatusItemController: NSObject {
    private let item = NSStatusBar.system.statusItem(withLength: NSStatusItem.variableLength)
    private let summary = NSMenuItem(title: "", action: nil, keyEquivalent: "")
    private let address = NSMenuItem(title: "", action: nil, keyEquivalent: "")
    private let open = NSMenuItem(title: "Open Howdah", action: #selector(openViewer), keyEquivalent: "o")
    /// HOW-162: a core CLI the server cannot find, in one disabled line; hidden when none is missing.
    private let missingCLI = NSMenuItem(title: "", action: nil, keyEquivalent: "")
    private var base: URL?
    private let swarm = SwarmView(frame: .zero)
    private var title = ""
    private var feed: SwarmFeed?
    private var conditions = SwarmConditions()
    private var plan = SwarmPlan.empty
    private var swarmLine = ""
    private let menu = NSMenu()

    /// HOW-152: a left click asks for the panel; the menu is on a right or control click.
    var onTogglePanel: (() -> Void)?
    var onSetShortcut: (() -> Void)?
    /// HOW-154: Open Howdah is the app's window, not the browser.
    var onOpenViewer: (() -> Void)?
    /// HOW-154: the three settings, shown in this menu too.
    var settings: AppSettings? {
        didSet {
            guard let settings, oldValue == nil else { return }
            let at = menu.index(of: setShortcutItem) + 1
            for (offset, entry) in ([.separator()] + settings.menuItems()).enumerated() { menu.insertItem(entry, at: at + offset) }
        }
    }
    private let setShortcutItem = NSMenuItem(title: "Set Shortcut…", action: #selector(setShortcut), keyEquivalent: "")

    /// Asked for a new Howdah home folder; the app restarts the client on it.
    var onHomeChosen: ((URL) -> Void)?
    var home: URL

    init(home: URL) {
        self.home = home
        super.init()
        menu.autoenablesItems = false
        summary.isEnabled = false
        address.isEnabled = false
        missingCLI.isEnabled = false
        missingCLI.isHidden = true
        open.target = self
        let chooseHome = NSMenuItem(title: "Howdah Home Folder…", action: #selector(chooseHome), keyEquivalent: "")
        chooseHome.target = self
        let quit = NSMenuItem(title: "Quit HowdahBar", action: #selector(NSApplication.terminate(_:)), keyEquivalent: "q")
        let setShortcut = setShortcutItem
        setShortcut.target = self
        for entry in [summary, address, missingCLI, .separator(), open, chooseHome, setShortcut, .separator(), quit] { menu.addItem(entry) }
        // HOW-152: no `item.menu`, or every click would open the menu and none would reach `clicked`
        item.button?.target = self
        item.button?.action = #selector(clicked)
        item.button?.sendAction(on: [.leftMouseUp, .rightMouseUp])
        if let button = item.button {
            swarm.frame = button.bounds
            swarm.autoresizingMask = [.width, .height]
            swarm.isHidden = true
            button.addSubview(swarm)
        }
        show(.connecting)
    }

    func show(_ state: ClientState) {
        let sentence: String
        switch state {
        case .connecting:
            title = "Howdah …"
            sentence = "Looking for Howdah"
            base = nil
        case .connected(let at, let counts):
            title = counts.title
            sentence = counts.sentence
            base = at
        case .notRunning:
            title = "Howdah –"
            sentence = "Howdah isn't running"
            base = nil
        }
        // a feed is only of a connected server; the client's own nil follows, this does not wait
        if base == nil { feed = nil }
        drawItem()
        item.button?.appearsDisabled = state == .notRunning
        item.button?.toolTip = sentence
        item.button?.setAccessibilityLabel("Howdah: \(sentence)")
        summary.title = sentence
        address.title = base.map { "At \($0.absoluteString)" } ?? "Home folder: \(home.path)"
        // HOW-154: the window has a state of its own for a server that is not there
        open.isEnabled = true
    }

    /// HOW-162: the sentence from missingCLISentence, or nil for no line.
    func showMissingCLI(_ sentence: String?) {
        missingCLI.title = sentence ?? ""
        missingCLI.isHidden = sentence == nil
    }

    /// HOW-162: "Check for Updates…", only when Sparkle is configured in this build.
    func addUpdatesItem(_ entry: NSMenuItem) {
        menu.insertItem(entry, at: menu.index(of: setShortcutItem) + 1)
    }

    /// The rows the swarm is drawn from; nil when not connected.
    func showSwarm(_ feed: SwarmFeed?) {
        self.feed = feed
        drawItem()
    }

    /// Reduce Motion, Low Power Mode, the display asleep, the screen locked.
    func showSwarm(conditions: SwarmConditions) {
        self.conditions = conditions
        drawItem()
    }

    /// The swarm when there is one to draw, else the title.
    private func drawItem() {
        var next = SwarmPlan.empty
        if let feed {
            next = SwarmPlan.make(runs: feed.runs, attention: feed.attention, dials: feed.dials, conditions: conditions, previous: plan)
        }
        plan = next
        let line = feed == nil ? "" : next.logLine + (feed?.colours == nil ? " colours=none" : "")
        if line != swarmLine {
            swarmLine = line
            if !line.isEmpty { log(line) }
        }
        if let feed, let colours = feed.colours, !next.marks.isEmpty {
            item.button?.title = ""
            item.length = SwarmView.width
            swarm.isHidden = false
            swarm.apply(plan: next, colours: colours, dials: feed.dials)
        } else {
            swarm.clear()
            swarm.isHidden = true
            item.length = NSStatusItem.variableLength
            // connected with nothing live: the name alone, and nothing moves
            item.button?.title = feed?.colours != nil ? "Howdah" : title
        }
    }

    /// HOW-152: where the button is on screen, for the panel to hang under.
    var buttonFrameOnScreen: NSRect? {
        guard let button = item.button, let window = button.window else { return nil }
        return window.convertToScreen(button.convert(button.bounds, to: nil))
    }

    @objc private func clicked() {
        let event = NSApp.currentEvent
        if event?.type == .rightMouseUp || event?.modifierFlags.contains(.control) == true {
            // the menu is attached only for this one click, so the next left click is the panel's again
            settings?.refresh()
            item.menu = menu
            item.button?.performClick(nil)
            item.menu = nil
        } else {
            onTogglePanel?()
        }
    }

    @objc private func setShortcut() {
        onSetShortcut?()
    }

    @objc private func openViewer() {
        onOpenViewer?()
    }

    @objc private func chooseHome() {
        let panel = NSOpenPanel()
        panel.title = "Howdah Home Folder"
        panel.message = "The folder Howdah keeps its state in. The default is ~/.howdah."
        panel.prompt = "Use This Folder"
        panel.canChooseDirectories = true
        panel.canChooseFiles = false
        panel.allowsMultipleSelection = false
        panel.showsHiddenFiles = true
        panel.directoryURL = home
        NSApp.activate(ignoringOtherApps: true)
        guard panel.runModal() == .OK, let chosen = panel.url else { return }
        home = chosen
        onHomeChosen?(chosen)
    }
}
