// HOW-154: launch at login. The system holds the setting (SMAppService, the app itself as the
// login item), so it is read from the system each time and never kept in a file of Howdah's:
// a copy would go stale the moment it is changed in System Settings → General → Login Items.
//
// Only an app bundle can be a login item. The bare binary (`swift run`, the README's checks)
// has none, so the menu item is disabled there.
import AppKit
import ServiceManagement

@MainActor
struct LoginItem {
    var available: Bool { Bundle.main.bundleURL.pathExtension == "app" && Bundle.main.bundleIdentifier != nil }

    var enabled: Bool { available && SMAppService.mainApp.status == .enabled }

    /// Turn it on or off. The answer is nil when it worked, else the system's own sentence.
    func set(_ on: Bool) -> String? {
        guard available else { return "This copy of HowdahBar was started outside an app bundle." }
        do {
            if on { try SMAppService.mainApp.register() } else { try SMAppService.mainApp.unregister() }
            log("login item \(on ? "on" : "off") status=\(SMAppService.mainApp.status.rawValue)")
            return nil
        } catch {
            log("login item refused: \(error.localizedDescription)")
            return error.localizedDescription
        }
    }

    /// Did macOS start the app at login. The launch's Apple event says so.
    static var launchedAtLogin: Bool {
        guard let event = NSAppleEventManager.shared().currentAppleEvent, event.eventID == kAEOpenApplication else { return false }
        return event.paramDescriptor(forKeyword: keyAEPropData)?.enumCodeValue == keyAELaunchedAsLogInItem
    }
}
