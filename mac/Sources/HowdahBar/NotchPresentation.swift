// HOW-157: the notch as a way to PRESENT the one panel. PanelController still owns when the
// panel shows and hides and what the page is told; this file only changes how it looks and
// where it sits while the style is `.notch`, and puts everything back afterwards:
//
//   dress    above the menu bar, a black ground with square top corners flush with the screen's
//            top edge, dark appearance (the page's tokens are `light-dark()` pairs and the page
//            sets no theme of its own, so it follows), and the content starting under the notch
//   undress  the menu-bar panel exactly as HOW-152 made it
//
// It also holds the one thing a notch that opened by itself needs and a key panel does not: a
// mouse-down anywhere else closes it. A key panel closes on resign-key; this one never was key.
// Mouse monitors need no permission.
//
// Nothing here sends a write, decides a ring or tells the page anything.
import AppKit
import HowdahBarCore
import QuartzCore
import WebKit

@MainActor
final class NotchPresentation {
    // Motion: the grow from the notch, on the viewer's --ease-out-strong like the panel's own.
    static let openDuration: TimeInterval = 0.28
    private static let radius: CGFloat = 18
    private static let level = NSWindow.Level(rawValue: NSWindow.Level.mainMenu.rawValue + 3)

    private let settings: AppSettings
    /// the notch the panel is dressed for; nil while it is the menu-bar panel
    private(set) var place: NotchPlace?
    private let ground = NSView()
    private var monitors: [Any] = []
    private var saved: (level: NSWindow.Level, radius: CGFloat, corners: CACornerMask)?

    init(settings: AppSettings) {
        self.settings = settings
        ground.wantsLayer = true
        ground.layer?.backgroundColor = NSColor.black.cgColor
        ground.autoresizingMask = [.width, .height]
    }

    /// Asked at every show.
    var style: PanelStyle { panelStyle(setting: settings.notchAsks, screens: NotchScreen.facts) }

    /// Is the notch the panel is dressed for still there.
    var stillThere: Bool {
        guard let place else { return true }
        return style == .notch(place)
    }

    func frame(content: Double) -> NSRect? {
        place.map { notchPanelFrame($0, content: content) }
    }

    // MARK: dress

    /// `content` are the views that draw the panel's content, which must start under the notch.
    func dress(_ panel: NSPanel, backdrop: NSView, content: [NSView], as place: NotchPlace) {
        if self.place == nil {
            saved = (panel.level, backdrop.layer?.cornerRadius ?? 0, backdrop.layer?.maskedCorners ?? [])
        }
        self.place = place
        panel.level = NotchPresentation.level
        backdrop.appearance = NSAppearance(named: .darkAqua)
        backdrop.layer?.cornerRadius = NotchPresentation.radius
        // the view is not flipped: its bottom edge is the layer's minimum y
        backdrop.layer?.maskedCorners = [.layerMinXMinYCorner, .layerMaxXMinYCorner]
        ground.frame = backdrop.bounds
        if ground.superview !== backdrop { backdrop.addSubview(ground, positioned: .below, relativeTo: content.first) }
        inset(content, in: backdrop, top: place.rect.height)
    }

    func undress(_ panel: NSPanel, backdrop: NSView, content: [NSView]) {
        stopWatching()
        guard place != nil else { return }
        place = nil
        ground.removeFromSuperview()
        backdrop.appearance = nil
        if let saved {
            panel.level = saved.level
            backdrop.layer?.cornerRadius = saved.radius
            backdrop.layer?.maskedCorners = saved.corners
        }
        saved = nil
        inset(content, in: backdrop, top: 0)
    }

    /// The autoresizing mask keeps the distance to the top edge as the panel's height changes.
    private func inset(_ views: [NSView], in backdrop: NSView, top: CGFloat) {
        let bounds = backdrop.bounds
        for view in views {
            view.frame = NSRect(x: 0, y: 0, width: bounds.width, height: max(0, bounds.height - top))
        }
    }

    // MARK: motion

    /// The panel as small as the notch, about the middle of its top edge: where the grow starts.
    func grownFrom(_ backdrop: NSView) -> CATransform3D {
        guard let place, let layer = backdrop.layer, layer.bounds.width > 0, layer.bounds.height > 0 else { return CATransform3DIdentity }
        let bounds = layer.bounds
        let sx = min(1, place.rect.width / bounds.width)
        let sy = min(1, place.rect.height / bounds.height)
        let pivot = CGPoint(x: bounds.midX, y: backdrop.isFlipped ? 0 : bounds.height)
        // a layer transforms about its anchor point, which AppKit chooses; work from wherever it is
        let dx = pivot.x - bounds.width * layer.anchorPoint.x
        let dy = pivot.y - bounds.height * layer.anchorPoint.y
        var transform = CATransform3DMakeTranslation(-dx, -dy, 0)
        transform = CATransform3DConcat(transform, CATransform3DMakeScale(sx, sy, 1))
        return CATransform3DConcat(transform, CATransform3DMakeTranslation(dx, dy, 0))
    }

    // MARK: a check with no hands

    /// `-notchEval <javascript>`: run it once in the page, a moment after the notch first opens
    /// for an ask, and print its answer (the README's "Checking it from a terminal"). The
    /// script is a function body and may `await`.
    private var check = UserDefaults.standard.string(forKey: "notchEval")

    func runCheck(in view: WKWebView) {
        guard let script = check else { return }
        check = nil
        DispatchQueue.main.asyncAfter(deadline: .now() + 1) {
            MainActor.assumeIsolated {
                view.callAsyncJavaScript(script, arguments: [:], in: nil, in: .page) { result in
                    switch result {
                    case .success(let value): log("notch eval \(value)")
                    case .failure(let error): log("notch eval failed: \(error.localizedDescription)")
                    }
                }
            }
        }
    }

    // MARK: a click anywhere else

    /// Call `outside` on the next mouse-down that is not in the panel. For a notch that is open
    /// and not key; `stopWatching` once it is key (resign-key closes it from then on) or closed.
    func watchOutside(of panel: NSPanel, _ outside: @escaping @MainActor () -> Void) {
        stopWatching()
        let mask: NSEvent.EventTypeMask = [.leftMouseDown, .rightMouseDown, .otherMouseDown]
        // another app's click
        if let global = NSEvent.addGlobalMonitorForEvents(matching: mask, handler: { _ in
            MainActor.assumeIsolated { outside() }
        }) { monitors.append(global) }
        // a click in one of HowdahBar's own windows
        if let local = NSEvent.addLocalMonitorForEvents(matching: mask, handler: { [weak panel] event in
            MainActor.assumeIsolated {
                if event.window !== panel { outside() }
            }
            return event
        }) { monitors.append(local) }
    }

    func stopWatching() {
        monitors.forEach(NSEvent.removeMonitor)
        monitors = []
    }
}
