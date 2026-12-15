// HOW-157: when the notch opens by itself. The rule is HowdahBarCore's NotchAsks; this file
// feeds it what `GET /api/attention` lists (ServerClient already polls it every 5 seconds for
// the swarm; no request is added) and whether a person can be looking, and opens the panel
// when the rule says so.
//
// It is not a notifier. It rings nothing, sends nothing and records nothing: opening the panel
// only shows the page, and the page acknowledges under its own rule (web/app/panel/shown.ts).
import AppKit
import HowdahBarCore

@MainActor
final class NotchAsksController {
    /// the setting is on and a screen has a notch
    var enabled: () -> Bool = { false }
    var viewerFocused: () -> Bool = { false }
    var panelOpen: () -> Bool = { false }
    var open: () -> Void = {}

    private var asks = NotchAsks()
    private var listed: [String]?
    private var locked = ScreenWatcher.lockedNow
    private var displayAsleep = false
    private var screensaver = false
    private var watcher: ScreenWatcher?

    init() {
        watcher = ScreenWatcher { [weak self] in self?.screenChanged($0) }
    }

    /// What the server lists now. nil while there is no server: what was listed stands, so an
    /// ask raised while the server restarted still opens the notch.
    func update(_ attention: [InboxItem]?) {
        guard let attention else { return }
        listed = attention.map(\.id)
        step()
    }

    /// Another home folder: its asks are not this one's.
    func reset() {
        asks.reset()
        listed = nil
    }

    private func screenChanged(_ change: ScreenWatcher.Change) {
        switch change {
        case .locked(let on): locked = on
        case .displayAsleep(let on): displayAsleep = on
        case .screensaver(let on): screensaver = on
        }
        // an ask held behind the lock opens on return
        step()
    }

    private func step() {
        guard let listed else { return }
        let away = locked || displayAsleep || screensaver
        if asks.step(listed: listed, enabled: enabled(), away: away, viewerFocused: viewerFocused(), panelOpen: panelOpen()) {
            open()
        }
    }
}
