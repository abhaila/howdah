// HOW-152: every decision the panel makes, with no window in it, so each one is tested.
// The page side of this vocabulary is web/app/panel/bridge.ts (page to app) and
// web/app/panel/shown.ts (app to page); the AppKit files only wire these to a window.
import Foundation

// MARK: page to app

/// What the /panel page can ask of the app. The whole vocabulary of bridge.ts.
public enum PanelMessage: Equatable, Sendable {
    case close
    case openViewer(path: String)
    case size(height: Double)
}

/// Read one message as WKWebView hands it over (a dictionary of property-list values). An
/// unknown type, a missing field or a height that is not a positive, finite number is nil:
/// the page is refused in silence, never guessed at.
public func decodePanelMessage(_ body: Any) -> PanelMessage? {
    guard let message = body as? [String: Any], let type = message["type"] as? String else { return nil }
    switch type {
    case "close":
        return .close
    case "openViewer":
        guard let path = message["path"] as? String else { return nil }
        return .openViewer(path: path)
    case "size":
        guard let number = message["height"] as? NSNumber,
              CFGetTypeID(number) != CFBooleanGetTypeID() else { return nil }
        let height = number.doubleValue
        guard height.isFinite, height > 0 else { return nil }
        return .size(height: height)
    default:
        return nil
    }
}

/// The viewer address an `openViewer` path names, or nil when it would leave the server. The
/// path must be one that starts at the server's root, and the result must keep the base's
/// scheme, host and port, so the page cannot make the app open an arbitrary URL.
public func viewerURL(base: URL, path: String) -> URL? {
    guard path.hasPrefix("/"), !path.hasPrefix("//") else { return nil }
    // a browser reads `\` as `/`, and a control character has no place in a path
    guard !path.unicodeScalars.contains(where: { $0 == "\\" || $0.value < 0x20 || $0.value == 0x7F }) else { return nil }
    guard let url = URL(string: path, relativeTo: base)?.absoluteURL else { return nil }
    guard url.scheme == base.scheme, url.host == base.host, url.port == base.port, url.user == nil else { return nil }
    return url
}

/// The page the panel hosts.
public func panelURL(base: URL) -> URL {
    URL(string: "/panel", relativeTo: base)?.absoluteURL ?? base.appendingPathComponent("panel")
}

/// Is this the panel page of this server — the only thing the web view's main frame may load.
public func isPanelURL(_ url: URL, base: URL) -> Bool {
    url.scheme == base.scheme && url.host == base.host && url.port == base.port && url.path == "/panel"
}

// MARK: app to page

/// The name shown.ts listens for (`SHOWN_EVENT`); a test reads that file to hold the two equal.
public let shownEventName = "howdah:shown"

/// The JavaScript that tells the page whether it is in front of a person.
public func shownScript(_ shown: Bool) -> String {
    "window.dispatchEvent(new CustomEvent(\"\(shownEventName)\", { detail: { shown: \(shown) } }));"
}

/// Is the panel in front of a person (design R12). `open` alone is not enough: a web view
/// behind a locked screen reports itself visible, and a panel that acknowledged an ask there
/// would silence a reminder nobody saw. The flags are independent, so a display that wakes
/// behind the lock screen is still not shown.
public struct PanelPresence: Equatable, Sendable {
    /// the panel is on screen
    public var open = false
    /// the panel draws the page, not the native "isn't running" state over it
    public var page = false
    public var locked = false
    public var displayAsleep = false
    public var screensaver = false

    public init() {}

    public var shown: Bool { open && page && !locked && !displayAsleep && !screensaver }

    /// Why the page is told `shown: false` — for the log line. nil while shown.
    public var hiddenReason: String? {
        if !open { return "closed" }
        if locked { return "locked" }
        if displayAsleep { return "display-asleep" }
        if screensaver { return "screensaver" }
        if !page { return "no-page" }
        return nil
    }
}

// MARK: size and content

public let panelWidth: Double = 420
/// The height until the page has sent its first `size`.
public let panelDefaultHeight: Double = 560
public let panelMinHeight: Double = 160
public let panelMaxHeight: Double = 640

/// The panel's height for this content: the content's, between the minimum and the room.
public func panelHeight(content: Double, max room: Double) -> Double {
    let ceiling = Swift.max(panelMinHeight, Swift.min(panelMaxHeight, room))
    guard content.isFinite else { return ceiling }
    return Swift.min(Swift.max(content.rounded(.up), panelMinHeight), ceiling)
}

/// What the panel draws.
public enum PanelContent: Equatable, Sendable {
    /// the /panel page of the server at this base
    case page(base: URL)
    case connecting
    case notRunning
}

/// What the panel draws for this state of the client. `loaded` is the base whose page the web
/// view holds. A server that is there is its page; equal bases are equal content, so new
/// counts never reload it. While the client is only looking again, a page already held stays.
/// When Howdah isn't running the answer is the native state, never a page that cannot answer.
public func panelContent(for state: ClientState, loaded: URL?) -> PanelContent {
    switch state {
    case .connected(let base, _): return .page(base: base)
    case .connecting: return loaded.map { .page(base: $0) } ?? .connecting
    case .notRunning: return .notRunning
    }
}
