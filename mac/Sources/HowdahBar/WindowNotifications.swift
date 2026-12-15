// HOW-154: the system's notification centre, as the backend of the viewer's own notifier.
//
// THIS IS NOT A SECOND NOTIFIER. Nothing here decides that an ask should ring, reads the
// attention list, or tells the server anything. The hosted viewer decides all of that with the
// rules it has in a browser tab (lib/notify.ts, lib/presence.ts, lib/attention-ack.ts); a web
// view simply has no `Notification`, so the app supplies one (HowdahBarCore
// `notificationShim`) and this class is what it posts through. So the one-notifier contract
// holds as written: the viewer claims delivery only after a test notification was confirmed
// in Settings, it acknowledges each ask it showed, and reminders stay with the OS path.
//
// A banner is posted with no sound: sound is the viewer's one setting (`config.chime`).
// A banner IS shown while the app is frontmost: the viewer posts only when its page is not in
// front of a person (a locked screen, another window), and the test in Settings is posted
// while it is.
//
// Only an app bundle has a notification centre. The bare binary has none, so no shim is
// installed there, the page reads `unsupported`, and the OS path keeps ringing — the safe side.
import AppKit
import HowdahBarCore
import UserNotifications

@MainActor
final class WindowNotifications: NSObject, UNUserNotificationCenterDelegate {
    static var available: Bool { Bundle.main.bundleURL.pathExtension == "app" && Bundle.main.bundleIdentifier != nil }

    /// the system's answer, as last read
    private(set) var permission = NotifyPermission.undecided
    /// the system's answer changed
    var onPermission: ((NotifyPermission) -> Void)?
    /// a banner was clicked; the page id is nil for one this launch did not post
    var onClick: ((String?) -> Void)?

    /// page id → the system's identifier, and back: a close removes only the banner it posted
    private var identifiers: [String: String] = [:]
    private var latest: [String: String] = [:]

    override init() {
        super.init()
        guard WindowNotifications.available else {
            log("notify unavailable: not an app bundle")
            return
        }
        UNUserNotificationCenter.current().delegate = self
        refresh()
    }

    nonisolated private static func permission(of status: UNAuthorizationStatus) -> NotifyPermission {
        switch status {
        case .authorized, .provisional: return .granted
        case .denied: return .denied
        default: return .undecided
        }
    }

    /// Read the system's answer again (at launch, and whenever the app becomes active: it can
    /// be changed in System Settings).
    func refresh() {
        guard WindowNotifications.available else { return }
        UNUserNotificationCenter.current().getNotificationSettings { settings in
            let now = WindowNotifications.permission(of: settings.authorizationStatus)
            DispatchQueue.main.async { MainActor.assumeIsolated { self.set(now) } }
        }
    }

    private func set(_ now: NotifyPermission) {
        guard now != permission else { return }
        permission = now
        log("notify permission=\(now.rawValue)")
        onPermission?(now)
    }

    /// The page asked (Settings, on a click). The system prompts once; after that this only reads.
    func request() async -> NotifyPermission {
        guard WindowNotifications.available else { return permission }
        let refusal: String? = await withCheckedContinuation { done in
            UNUserNotificationCenter.current().requestAuthorization(options: [.alert]) { _, error in
                done.resume(returning: error?.localizedDescription)
            }
        }
        if let refusal { log("notify request refused: \(refusal)") }
        let status: UNAuthorizationStatus = await withCheckedContinuation { done in
            UNUserNotificationCenter.current().getNotificationSettings { done.resume(returning: $0.authorizationStatus) }
        }
        set(WindowNotifications.permission(of: status))
        return permission
    }

    func post(id: String, title: String, body: String, tag: String) {
        guard WindowNotifications.available, permission == .granted else { return }
        let identifier = notificationIdentifier(id: id, tag: tag)
        identifiers[id] = identifier
        latest[identifier] = id
        let content = UNMutableNotificationContent()
        content.title = title
        content.body = body
        content.userInfo = ["page": id]
        UNUserNotificationCenter.current().add(UNNotificationRequest(identifier: identifier, content: content, trigger: nil)) { error in
            log("notify posted tag=\(identifier)" + (error.map { " error=\($0.localizedDescription)" } ?? ""))
        }
    }

    func close(id: String) {
        guard WindowNotifications.available, let identifier = identifiers.removeValue(forKey: id) else { return }
        // a banner since replaced by a newer one of the same tag is not this one's to remove
        guard latest[identifier] == id else { return }
        latest[identifier] = nil
        UNUserNotificationCenter.current().removeDeliveredNotifications(withIdentifiers: [identifier])
    }

    // MARK: UNUserNotificationCenterDelegate

    nonisolated func userNotificationCenter(_ center: UNUserNotificationCenter, willPresent notification: UNNotification,
                                            withCompletionHandler completionHandler: @escaping (UNNotificationPresentationOptions) -> Void) {
        completionHandler([.banner, .list])
    }

    nonisolated func userNotificationCenter(_ center: UNUserNotificationCenter, didReceive response: UNNotificationResponse,
                                            withCompletionHandler completionHandler: @escaping () -> Void) {
        let id = response.notification.request.content.userInfo["page"] as? String
        DispatchQueue.main.async { MainActor.assumeIsolated { self.onClick?(id) } }
        completionHandler()
    }
}
