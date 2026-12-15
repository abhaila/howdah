// HOW-152: the panel's window and its two native views. A NON-ACTIVATING panel: it takes keys
// (1, 2, Enter, Esc) while the app you were in stays the active app, so closing it hands
// focus straight back with nothing to restore. Behind the transparent web view is vibrancy.
import AppKit
import HowdahBarCore

@MainActor
final class HowdahPanel: NSPanel {
    /// Esc reached the window. True when it was acted on.
    var onEscape: (() -> Bool)?

    init() {
        super.init(
            contentRect: NSRect(x: 0, y: 0, width: panelWidth, height: panelDefaultHeight),
            styleMask: [.borderless, .nonactivatingPanel],
            backing: .buffered,
            defer: true
        )
        // the level goes AFTER isFloatingPanel, which sets the floating level itself
        isFloatingPanel = true
        level = .statusBar
        collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary, .ignoresCycle]
        hidesOnDeactivate = false
        becomesKeyOnlyIfNeeded = false
        isReleasedWhenClosed = false
        isMovable = false
        isOpaque = false
        backgroundColor = .clear
        hasShadow = true
        // the controller animates the panel itself; AppKit's own window animation would add a second
        animationBehavior = .none
    }

    override var canBecomeKey: Bool { true }
    override var canBecomeMain: Bool { false }

    /// Esc closes the panel only when the controller says so (while the native state shows).
    /// Over the page, Esc belongs to the page: it unwinds its own layers and then asks to close.
    override func cancelOperation(_ sender: Any?) {
        _ = onEscape?()
    }

    /// A key the web view did not take ends here. NSWindow would beep; the panel stays quiet.
    override func keyDown(with event: NSEvent) {
        if event.keyCode == 53 { cancelOperation(nil) }
    }
}

/// The vibrancy behind everything the panel draws, with the panel's rounded corners.
@MainActor
func makePanelBackdrop() -> NSVisualEffectView {
    let effect = NSVisualEffectView()
    effect.material = .popover
    effect.blendingMode = .behindWindow
    effect.state = .active
    effect.wantsLayer = true
    effect.layer?.cornerRadius = 14
    effect.layer?.cornerCurve = .continuous
    effect.layer?.masksToBounds = true
    return effect
}

/// What the panel shows when there is no page to show: "Looking for Howdah", and the
/// "Howdah isn't running" state of HOW-150 — in the status item's own words.
@MainActor
final class PanelStateView: NSView {
    private let title = NSTextField(labelWithString: "")
    private let detail = NSTextField(wrappingLabelWithString: "")

    override init(frame: NSRect) {
        super.init(frame: frame)
        title.font = .systemFont(ofSize: 16, weight: .semibold)
        title.textColor = .labelColor
        title.alignment = .center
        detail.font = .systemFont(ofSize: 13)
        detail.textColor = .secondaryLabelColor
        detail.alignment = .center
        detail.isSelectable = false
        let stack = NSStackView(views: [title, detail])
        stack.orientation = .vertical
        stack.spacing = 6
        stack.translatesAutoresizingMaskIntoConstraints = false
        addSubview(stack)
        NSLayoutConstraint.activate([
            stack.centerXAnchor.constraint(equalTo: centerXAnchor),
            stack.centerYAnchor.constraint(equalTo: centerYAnchor),
            stack.widthAnchor.constraint(lessThanOrEqualTo: widthAnchor, constant: -48),
        ])
        setAccessibilityElement(true)
        setAccessibilityRole(.group)
    }

    @available(*, unavailable)
    required init?(coder: NSCoder) { fatalError("not used") }

    func show(_ content: PanelContent, home: URL) {
        switch content {
        case .notRunning:
            title.stringValue = "Howdah isn't running"
            detail.stringValue = "Home folder: \(home.path)\nStart it with `howdah web`, or choose another home folder from the menu."
        case .connecting, .page:
            title.stringValue = "Looking for Howdah"
            detail.stringValue = "Home folder: \(home.path)"
        }
        setAccessibilityLabel("\(title.stringValue). \(detail.stringValue)")
    }
}
