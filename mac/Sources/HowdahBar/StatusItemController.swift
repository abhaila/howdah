// HOW-150: the menu-bar item. For now it is a plain count — live runs, and runs that need you
// — and a small menu. HOW-151 replaces the title with the swarm in this same status item.
// It draws what ServerClient reports and decides nothing itself.
import AppKit
import HowdahBarCore

@MainActor
final class StatusItemController: NSObject {
    private let item = NSStatusBar.system.statusItem(withLength: NSStatusItem.variableLength)
    private let summary = NSMenuItem(title: "", action: nil, keyEquivalent: "")
    private let address = NSMenuItem(title: "", action: nil, keyEquivalent: "")
    private let open = NSMenuItem(title: "Open Howdah", action: #selector(openViewer), keyEquivalent: "o")
    private var base: URL?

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
        show(.connecting)
    }

    func show(_ state: ClientState) {
        let title: String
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
        item.button?.title = title
        item.button?.appearsDisabled = state == .notRunning
        item.button?.toolTip = sentence
        item.button?.setAccessibilityLabel("Howdah: \(sentence)")
        summary.title = sentence
        address.title = base.map { "At \($0.absoluteString)" } ?? "Home folder: \(home.path)"
        open.isEnabled = base != nil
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
