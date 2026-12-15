// HOW-157: the notch variant of the panel, as decisions with no window in them, so each one is
// tested. On a Mac with a notch, and with the setting on, the SAME panel (the same /panel page,
// the same bridge, the same PanelPresence) is shown growing out of the notch, and it opens by
// itself when a run starts waiting.
//
// What this file does NOT decide is acknowledgement. The page acknowledges under
// web/app/panel/shown.ts, told by PanelPresence.shown, and neither knows where the panel sits.
// So the notch counts as shown exactly when the menu-bar panel would: open, drawing the page,
// on an awake, unlocked screen.
//
// Rectangles are AppKit's: the origin is the bottom left and y grows upwards.
import CoreGraphics
import Foundation

// MARK: where the notch is

/// What a screen says about itself (NSScreen's frame, safeAreaInsets.top and the two
/// auxiliary areas beside the notch).
public struct NotchScreenFacts: Equatable, Sendable {
    public var frame: CGRect
    public var safeTop: Double
    public var left: CGRect?
    public var right: CGRect?

    public init(frame: CGRect, safeTop: Double, left: CGRect? = nil, right: CGRect? = nil) {
        self.frame = frame
        self.safeTop = safeTop
        self.left = left
        self.right = right
    }
}

/// A notch, and the screen it is cut out of.
public struct NotchPlace: Equatable, Sendable {
    public var rect: CGRect
    public var screen: CGRect

    public init(rect: CGRect, screen: CGRect) {
        self.rect = rect
        self.screen = screen
    }
}

/// The width assumed when a screen has a safe area at the top but does not say what is beside it.
public let notchFallbackWidth: Double = 200

/// The notch of this screen, or nil when it has none (`safeTop <= 0`). It lies between the two
/// auxiliary areas; when they are missing or make no sense it is centred at the fallback width.
public func notchRect(_ facts: NotchScreenFacts) -> CGRect? {
    guard facts.safeTop.isFinite, facts.safeTop > 0, facts.frame.width > 0, facts.frame.height > facts.safeTop else { return nil }
    let y = facts.frame.maxY - facts.safeTop
    if let left = facts.left, let right = facts.right, right.minX - left.maxX > 0,
       left.maxX >= facts.frame.minX, right.minX <= facts.frame.maxX {
        return CGRect(x: left.maxX, y: y, width: right.minX - left.maxX, height: facts.safeTop)
    }
    let width = Swift.min(notchFallbackWidth, Double(facts.frame.width))
    return CGRect(x: Double(facts.frame.midX) - width / 2, y: Double(y), width: width, height: facts.safeTop)
}

// MARK: which presentation

public enum PanelStyle: Equatable, Sendable {
    /// under the status item (HOW-152)
    case menuBar
    case notch(NotchPlace)

    public var logName: String {
        switch self {
        case .menuBar: return "menu-bar"
        case .notch: return "notch"
        }
    }
}

/// How the panel is presented now: from the notch only with the setting on AND a screen that
/// has one (the first that does). It is asked at every show, so a closed lid or an unplugged
/// display falls back to the menu-bar panel.
public func panelStyle(setting: Bool, screens: [NotchScreenFacts]) -> PanelStyle {
    guard setting else { return .menuBar }
    for facts in screens {
        if let rect = notchRect(facts) { return .notch(NotchPlace(rect: rect, screen: facts.frame)) }
    }
    return .menuBar
}

/// The notch panel's frame: its top edge is the screen's, it is centred on the notch, and the
/// page starts under the notch, so the height is the notch's plus the content's.
public func notchPanelFrame(_ place: NotchPlace, content: Double) -> CGRect {
    let margin = 8.0
    let inset = Double(place.rect.height)
    let room = Double(place.screen.height) - inset - margin
    let height = inset + panelHeight(content: content, max: room)
    let width = Swift.min(Swift.max(panelWidth, Double(place.rect.width)), Double(place.screen.width))
    let wanted = Double(place.rect.midX) - width / 2
    let x = Swift.max(Double(place.screen.minX), Swift.min(wanted, Double(place.screen.maxX) - width))
    return CGRect(x: x.rounded(), y: (Double(place.screen.maxY) - height).rounded(), width: width, height: height)
}

// MARK: when it opens by itself

/// When a new ask grows the notch. It is fed the ids `GET /api/attention` lists, on every
/// report and again whenever one of the other inputs changes.
///
///  - The first list is the baseline: what was already waiting at launch opens nothing.
///  - An id not listed before is new. It opens the notch once.
///  - While nobody can be looking (`away`: locked, display asleep, screensaver) a new ask is
///    HELD, and opens on return if it is still listed.
///  - A new ask that arrives while the notch is off, while the viewer window is focused
///    (DESIGN.md: "Nothing is posted over a viewer you are looking at") or while the panel is
///    already open is consumed: nothing opens for it later.
public struct NotchAsks: Equatable, Sendable {
    private var seen: Set<String>?
    private var pending: Set<String> = []

    public init() {}

    /// Another server: no baseline, nothing held.
    public mutating func reset() {
        seen = nil
        pending = []
    }

    /// True when the notch should open now.
    public mutating func step(listed: [String], enabled: Bool, away: Bool, viewerFocused: Bool, panelOpen: Bool) -> Bool {
        let now = Set(listed)
        guard let before = seen else {
            seen = now
            return false
        }
        seen = now
        pending.formUnion(now.subtracting(before))
        // an ask answered somewhere else is no longer waiting
        pending.formIntersection(now)
        guard !pending.isEmpty else { return false }
        guard enabled else {
            pending = []
            return false
        }
        if away { return false }
        pending = []
        return !viewerFocused && !panelOpen
    }
}

// MARK: the hotkey on an open notch

public enum NotchKeyAction: Equatable, Sendable { case focus, close }

/// A notch that opened by itself does not hold the keyboard: the page answers on `1`, `2` and
/// Enter, and you may be typing in your editor. So the hotkey first gives it the keys, and
/// closes it only once it has them.
public func notchKeyAction(isKey: Bool) -> NotchKeyAction {
    isKey ? .close : .focus
}
