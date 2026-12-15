// HOW-151: what the machine says about motion (docs/designs/mac-app.md, the energy rules).
// The swarm does not drift with Reduce Motion on, and does not animate at all in Low Power
// Mode, while the display sleeps or while the screen is locked. This watches those four and
// reports a SwarmConditions on each change. It decides nothing: SwarmPlan reads the result.
//
// Each is a notification, so nothing polls. The lock has no public notification; the
// distributed `com.apple.screenIsLocked` / `screenIsUnlocked` pair is what loginwindow posts.
import AppKit
import HowdahBarCore

@MainActor
final class SwarmConditionsMonitor {
    private(set) var conditions: SwarmConditions
    var onChange: ((SwarmConditions) -> Void)?
    private var tokens: [(NotificationCenter, NSObjectProtocol)] = []

    init() {
        conditions = SwarmConditions(
            reduceMotion: NSWorkspace.shared.accessibilityDisplayShouldReduceMotion,
            lowPower: ProcessInfo.processInfo.isLowPowerModeEnabled
        )
        let workspace = NSWorkspace.shared.notificationCenter
        watch(workspace, NSWorkspace.accessibilityDisplayOptionsDidChangeNotification) {
            $0.reduceMotion = NSWorkspace.shared.accessibilityDisplayShouldReduceMotion
        }
        watch(NotificationCenter.default, .NSProcessInfoPowerStateDidChange) {
            $0.lowPower = ProcessInfo.processInfo.isLowPowerModeEnabled
        }
        watch(workspace, NSWorkspace.screensDidSleepNotification) { $0.displayAsleep = true }
        watch(workspace, NSWorkspace.screensDidWakeNotification) { $0.displayAsleep = false }
        let distributed = DistributedNotificationCenter.default()
        watch(distributed, Notification.Name("com.apple.screenIsLocked")) { $0.locked = true }
        watch(distributed, Notification.Name("com.apple.screenIsUnlocked")) { $0.locked = false }
    }

    private func watch(_ center: NotificationCenter, _ name: Notification.Name, _ change: @escaping @MainActor (inout SwarmConditions) -> Void) {
        // delivered on the main queue, whatever thread posted it
        let token = center.addObserver(forName: name, object: nil, queue: .main) { [weak self] _ in
            MainActor.assumeIsolated {
                guard let self else { return }
                var next = self.conditions
                change(&next)
                guard next != self.conditions else { return }
                self.conditions = next
                self.onChange?(next)
            }
        }
        tokens.append((center, token))
    }
}
