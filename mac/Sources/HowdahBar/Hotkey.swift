// HOW-152: the global hotkey that toggles the panel. sindresorhus/KeyboardShortcuts registers
// it and stores it in UserDefaults. There is NO default: you set it yourself from the menu
// (Set Shortcut…), so it cannot collide with a system shortcut on anyone's machine.
//
// `@preconcurrency`: the pinned 1.15.0 predates Sendable annotations on its `Name`.
import AppKit
@preconcurrency import KeyboardShortcuts

extension KeyboardShortcuts.Name {
    static let togglePanel = Self("togglePanel")
}

@MainActor
final class Hotkey {
    private var window: NSWindow?

    init(onPress: @escaping @MainActor () -> Void) {
        // Carbon delivers hot keys on the main thread
        KeyboardShortcuts.onKeyDown(for: .togglePanel) {
            MainActor.assumeIsolated { onPress() }
        }
    }

    /// The small window that holds the recorder.
    func showSettings() {
        if window == nil { window = makeWindow() }
        NSApp.activate(ignoringOtherApps: true)
        window?.center()
        window?.makeKeyAndOrderFront(nil)
    }

    private func makeWindow() -> NSWindow {
        let label = NSTextField(labelWithString: "Show or hide the Howdah panel:")
        let recorder = KeyboardShortcuts.RecorderCocoa(for: .togglePanel)
        let hint = NSTextField(wrappingLabelWithString:
            "Click the field and press the keys. The shortcut works in every app, and the app you are in keeps focus.")
        hint.font = .systemFont(ofSize: 11)
        hint.textColor = .secondaryLabelColor
        hint.preferredMaxLayoutWidth = 300

        let row = NSStackView(views: [label, recorder])
        row.orientation = .horizontal
        row.spacing = 8
        let stack = NSStackView(views: [row, hint])
        stack.orientation = .vertical
        stack.alignment = .leading
        stack.spacing = 10
        stack.edgeInsets = NSEdgeInsets(top: 20, left: 20, bottom: 20, right: 20)

        let window = NSWindow(
            contentRect: NSRect(x: 0, y: 0, width: 380, height: 110),
            styleMask: [.titled, .closable],
            backing: .buffered,
            defer: false
        )
        window.title = "HowdahBar Shortcut"
        window.isReleasedWhenClosed = false
        window.contentView = stack
        return window
    }
}
