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
    private var base: URL?
    private let swarm = SwarmView(frame: .zero)
    private var title = ""
    private var feed: SwarmFeed?
    private var conditions = SwarmConditions()
    private var plan = SwarmPlan.empty
    private var swarmLine = ""

    /// Asked for a new Howdah home folder; the app restarts the client on it.
    var onHomeChosen: ((URL) -> Void)?
    var home: URL

    init(home: URL) {
        self.home = home
        super.init()
        let menu = NSMenu()
        menu.autoenablesItems = false
        summary.isEnabled = false
        address.isEnabled = false
        open.target = self
        let chooseHome = NSMenuItem(title: "Howdah Home Folder…", action: #selector(chooseHome), keyEquivalent: "")
        chooseHome.target = self
        let quit = NSMenuItem(title: "Quit HowdahBar", action: #selector(NSApplication.terminate(_:)), keyEquivalent: "q")
        for entry in [summary, address, .separator(), open, chooseHome, .separator(), quit] { menu.addItem(entry) }
        item.menu = menu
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
        open.isEnabled = base != nil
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

    @objc private func openViewer() {
        if let base { NSWorkspace.shared.open(base) }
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
