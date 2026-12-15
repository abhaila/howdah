// HOW-152 (design R12): "shown" needs an unlocked, awake screen. A web view behind the lock
// screen still calls itself visible, so the app watches the three ways a screen stops being
// in front of a person and tells the panel, which tells the page `shown: false`.
import AppKit

@MainActor
final class ScreenWatcher {
    enum Change: Equatable {
        case locked(Bool)
        case displayAsleep(Bool)
        case screensaver(Bool)
    }

    // the observers live as long as the app does: the one watcher is never released
    private var tokens: [NSObjectProtocol] = []

    /// Is the screen locked now. The notifications only report a change, and an app started
    /// behind the lock screen would otherwise believe it is in front of someone.
    static var lockedNow: Bool {
        let session = CGSessionCopyCurrentDictionary() as? [String: Any]
        return session?["CGSSessionScreenIsLocked"] as? Bool ?? false
    }

    init(onChange: @escaping @MainActor (Change) -> Void) {
        let distributed = DistributedNotificationCenter.default()
        let workspace = NSWorkspace.shared.notificationCenter
        let watched: [(NotificationCenter, Notification.Name, Change)] = [
            (distributed, Notification.Name("com.apple.screenIsLocked"), .locked(true)),
            (distributed, Notification.Name("com.apple.screenIsUnlocked"), .locked(false)),
            (distributed, Notification.Name("com.apple.screensaver.didstart"), .screensaver(true)),
            (distributed, Notification.Name("com.apple.screensaver.didstop"), .screensaver(false)),
            (workspace, NSWorkspace.screensDidSleepNotification, .displayAsleep(true)),
            (workspace, NSWorkspace.screensDidWakeNotification, .displayAsleep(false)),
        ]
        for (center, name, change) in watched {
            let token = center.addObserver(forName: name, object: nil, queue: .main) { _ in
                MainActor.assumeIsolated { onChange(change) }
            }
            tokens.append(token)
        }
    }
}
