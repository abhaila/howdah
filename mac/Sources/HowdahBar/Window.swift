// HOW-154: the app's window (DESIGN.md "The window"). Its chrome is native and nearly absent:
// a full-size content view, no title, and the traffic lights inset over the viewer's own
// sidebar. Everything else in it is the viewer, in a web view (WindowWeb.swift).
//
// The traffic lights are placed by hand. A toolbar would inset them too, but a toolbar's view
// lies over the top of the content and would take the clicks meant for the page under it. So
// the title bar's own container is made as tall as the strip the page leaves free
// (`windowStripHeight`) and the three buttons are centred in it, again after every resize,
// because AppKit lays the title bar out afresh each time.
import AppKit
import HowdahBarCore

@MainActor
final class HowdahWindow: NSWindow {
    /// the traffic lights' left edge, and the gap between them
    private static let lightsLeft: CGFloat = 14
    private static let lightsPitch: CGFloat = 20

    init() {
        super.init(
            contentRect: NSRect(x: 0, y: 0, width: 1280, height: 800),
            styleMask: [.titled, .closable, .miniaturizable, .resizable, .fullSizeContentView],
            backing: .buffered,
            defer: true
        )
        title = "Howdah"
        titleVisibility = .hidden
        titlebarAppearsTransparent = true
        isReleasedWhenClosed = false
        minSize = NSSize(width: 720, height: 480)
        tabbingMode = .disallowed
        collectionBehavior = [.fullScreenPrimary]
        // the night ground under a page that has not painted yet, so a dark theme never flashes white
        backgroundColor = .windowBackgroundColor
        center()
        setFrameAutosaveName("HowdahWindow")
    }

    override func layoutIfNeeded() {
        super.layoutIfNeeded()
        placeTrafficLights()
    }

    /// Centre the three buttons in a strip `windowStripHeight` tall. In full screen the title
    /// bar is the system's own, shown on hover, and is left alone.
    func placeTrafficLights() {
        guard !styleMask.contains(.fullScreen),
              let close = standardWindowButton(.closeButton),
              let container = close.superview?.superview,
              let frameView = container.superview else { return }
        let strip = CGFloat(windowStripHeight)
        let wanted = NSRect(x: 0, y: frameView.bounds.height - strip, width: frameView.bounds.width, height: strip)
        if container.frame != wanted { container.frame = wanted }
        for (index, kind) in [NSWindow.ButtonType.closeButton, .miniaturizeButton, .zoomButton].enumerated() {
            guard let button = standardWindowButton(kind) else { continue }
            let origin = NSPoint(x: HowdahWindow.lightsLeft + CGFloat(index) * HowdahWindow.lightsPitch,
                                 y: ((strip - button.frame.height) / 2).rounded())
            if button.frame.origin != origin { button.setFrameOrigin(origin) }
        }
    }

    /// What is under a point of the top strip, for the log: the page must get the clicks there.
    func stripHitClass() -> String {
        guard let frameView = contentView?.superview else { return "none" }
        let point = NSPoint(x: frameView.bounds.midX, y: frameView.bounds.maxY - 10)
        return frameView.hitTest(point).map { String(describing: type(of: $0)) } ?? "none"
    }
}
