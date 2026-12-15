// HOW-154: the app's three settings, and the menu items that show them. Two are the Dock
// tile's (DESIGN.md "The window": "Each can be switched off"), kept in UserDefaults and on
// until switched off. The third, launch at login, is not stored here at all: the system holds
// it, and LoginItem reads it each time.
//
// HOW-157 adds a fourth: asks from the notch. Off until switched on, because a notch that
// opens by itself is shown to whoever is (or is not) at the desk; and disabled, saying why,
// on a Mac with no notch.
//
// The items are in the app's menu and in the status item's menu; both sets are made here so
// the wording is written once.
import AppKit

@MainActor
final class AppSettings: NSObject {
    private static let dotsKey = "dockDots"
    private static let badgeKey = "dockBadge"
    private static let notchKey = "notchAsks"

    /// A setting changed; the Dock tile redraws.
    var onChange: (() -> Void)?
    private let login = LoginItem()
    private var items: [(NSMenuItem, Kind)] = []

    private enum Kind { case login, dots, badge, notch }

    override init() {
        UserDefaults.standard.register(defaults: [AppSettings.dotsKey: true, AppSettings.badgeKey: true])
        super.init()
    }

    var dockDots: Bool { UserDefaults.standard.bool(forKey: AppSettings.dotsKey) }
    var dockBadge: Bool { UserDefaults.standard.bool(forKey: AppSettings.badgeKey) }
    /// HOW-157: show the panel from the notch, and open it there when a run starts waiting.
    var notchAsks: Bool { UserDefaults.standard.bool(forKey: AppSettings.notchKey) }

    /// The four items, for one menu.
    func menuItems() -> [NSMenuItem] {
        let made: [(String, Selector, Kind)] = [
            ("Launch at Login", #selector(toggleLogin), .login),
            ("Live Runs on the Dock Icon", #selector(toggleDots), .dots),
            ("Badge Runs That Need You", #selector(toggleBadge), .badge),
            ("Show Asks from the Notch", #selector(toggleNotch), .notch),
        ]
        let fresh = made.map { title, action, kind -> NSMenuItem in
            let item = NSMenuItem(title: title, action: action, keyEquivalent: "")
            item.target = self
            items.append((item, kind))
            return item
        }
        refresh()
        return fresh
    }

    /// Set every item's tick from what is true now. Called before a menu opens: launch at
    /// login can be changed in System Settings behind the app's back.
    func refresh() {
        for (item, kind) in items {
            switch kind {
            case .login:
                item.state = login.enabled ? .on : .off
                item.isEnabled = login.available
                item.toolTip = login.available ? nil : "Needs HowdahBar.app: this copy was started outside an app bundle."
            case .dots: item.state = dockDots ? .on : .off
            case .badge: item.state = dockBadge ? .on : .off
            case .notch:
                let available = NotchScreen.available
                item.state = notchAsks ? .on : .off
                item.isEnabled = available
                item.toolTip = available ? nil : "Needs a display with a notch. Asks show in the menu-bar panel."
            }
        }
    }

    @objc private func toggleDots() { flip(AppSettings.dotsKey) }
    @objc private func toggleBadge() { flip(AppSettings.badgeKey) }
    @objc private func toggleNotch() { flip(AppSettings.notchKey) }

    private func flip(_ key: String) {
        UserDefaults.standard.set(!UserDefaults.standard.bool(forKey: key), forKey: key)
        log("setting \(key)=\(UserDefaults.standard.bool(forKey: key))")
        refresh()
        onChange?()
    }

    @objc private func toggleLogin() {
        if let refusal = login.set(!login.enabled) {
            // the system's own words: nothing here knows better why it refused
            let alert = NSAlert()
            alert.messageText = "Launch at Login could not be changed"
            alert.informativeText = refusal
            NSApp.activate(ignoringOtherApps: true)
            alert.runModal()
        }
        refresh()
    }
}

extension AppSettings: NSMenuItemValidation {
    func validateMenuItem(_ menuItem: NSMenuItem) -> Bool {
        refresh()
        switch items.first(where: { $0.0 === menuItem })?.1 {
        case .login: return login.available
        case .notch: return NotchScreen.available
        default: return true
        }
    }
}
