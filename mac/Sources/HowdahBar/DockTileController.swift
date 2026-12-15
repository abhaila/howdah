// HOW-154: the Dock tile and its badge. It is fed what the status item is fed (the client's
// state and the swarm's rows) and the two settings; what those make is DockTilePlan's
// decision, in HowdahBarCore. This file sets `NSApp.dockTile` — and only when the plan
// changed, so an unchanged poll costs no drawing.
//
// Each change is one line on stderr (`dock badge=1 dots=3 amber=1`), which is how a check
// without eyes compares the badge with `curl /api/attention | jq length`.
import AppKit
import HowdahBarCore

@MainActor
final class DockTileController {
    private let view = DockTileView(frame: NSRect(x: 0, y: 0, width: 128, height: 128))
    private let settings: AppSettings
    private var counts: Counts?
    private var feed: SwarmFeed?
    private var plan: DockTilePlan?
    private var colours: SwarmColours?
    /// `-dockTilePNG <path>`: write what the tile draws there on every change
    private let snapshot = UserDefaults.standard.string(forKey: "dockTilePNG")

    init(settings: AppSettings) {
        self.settings = settings
        NSApp.dockTile.contentView = view
        draw()
    }

    func show(_ state: ClientState) {
        if case .connected(_, let now) = state { counts = now } else {
            counts = nil
            feed = nil
        }
        draw()
    }

    func showSwarm(_ feed: SwarmFeed?) {
        self.feed = feed
        draw()
    }

    /// A setting changed.
    func refresh() { draw() }

    private func draw() {
        let next = DockTilePlan.make(feed: feed, counts: counts, showDots: settings.dockDots, showBadge: settings.dockBadge, previous: plan)
        let nextColours = next.dots.isEmpty ? nil : feed?.colours
        guard next != plan || nextColours != colours else { return }
        let first = plan == nil
        let line = next.logLine
        if line != plan?.logLine, !(first && next == .empty) { log(line) }
        plan = next
        colours = nextColours
        view.show(next, colours: nextColours)
        NSApp.dockTile.badgeLabel = next.badge
        NSApp.dockTile.display()
        if let snapshot, let data = view.png() { try? data.write(to: URL(fileURLWithPath: snapshot)) }
    }
}
