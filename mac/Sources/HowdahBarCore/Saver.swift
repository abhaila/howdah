// HOW-156: every decision the screensaver makes, with no view in it, so each one is tested.
// The saver (Sources/HowdahSaver) hosts the viewer's own /panel page in a web view: one swarm
// engine, never a native port. This file says WHICH page, and what is injected into it.
//
// THE SCREENSAVER ACKNOWLEDGES NOTHING. Nobody is in front of a screensaver, so an ask it
// happened to draw must still ring through the OS (HOW-94). The /panel page acknowledges the
// ask it draws while it believes it is shown, and with no `howdah:shown` event it falls back
// to "visible and focused". Telling it `shown: false` is not the answer: the same flag stops
// the field drawing. So the saver says nothing to the page and stops the write itself, twice:
//
//   1. `saverAckRuleList`: a content rule that blocks any request to /api/attention/ack. While
//      it has not compiled the live page is not loaded at all (`saverSurface`).
//   2. `saverReadOnlyScript`: at document start, `fetch`, `XMLHttpRequest` and `sendBeacon`
//      refuse everything but GET and HEAD, so no reply or other write leaves the page either.
//
// The saver also registers no `howdah` message handler and takes no clicks.
import Foundation

// MARK: what is shown

/// What the screensaver draws.
public enum SaverContent: Equatable, Sendable {
    /// the live swarm: `<base>/panel`
    case live(base: URL)
    /// the last hours, replayed: `<base>/panel?replay=…&until=…`
    case replay(base: URL)
    /// the night ground and nothing else
    case quiet

    /// One line for stderr; the README's checks read it.
    public var logLine: String {
        switch self {
        case .live(let base): return "live base=\(base.absoluteString)"
        case .replay(let base): return "replay base=\(base.absoluteString)"
        case .quiet: return "quiet"
        }
    }
}

/// What the screensaver draws for this state of the client. A server with live runs is the
/// live swarm; a server with none is the replay, because an empty live field says nothing
/// about the night. No server is the quiet field: both pages are served by the server, so
/// there is nothing to host, and an error page is never shown.
public func saverContent(for state: ClientState) -> SaverContent {
    switch state {
    case .connected(let base, let counts): return counts.live > 0 ? .live(base: base) : .replay(base: base)
    case .connecting, .notRunning: return .quiet
    }
}

/// Has the rule that blocks the acknowledgement compiled.
public enum SaverGuard: Equatable, Sendable {
    case pending
    case ready
    case failed
}

/// What may actually be loaded. The live page is the only one that can acknowledge, so it
/// waits for the rule, and without the rule the replay stands in (no ask, no acknowledgement
/// by construction). Fails closed.
public func saverSurface(_ content: SaverContent, guard rule: SaverGuard) -> SaverContent {
    guard case .live(let base) = content else { return content }
    switch rule {
    case .ready: return content
    case .pending: return .quiet
    case .failed: return .replay(base: base)
    }
}

// MARK: addresses

/// How much of the past the replay shows.
public let saverReplayHours: Double = 12

/// The replay's window: the hours before `now`, to the second.
public func saverReplayWindow(now: Date) -> (since: Date, until: Date) {
    let until = Date(timeIntervalSince1970: now.timeIntervalSince1970.rounded(.down))
    return (until.addingTimeInterval(-saverReplayHours * 3600), until)
}

/// The page for this content; nil for the quiet field, which is native.
public func saverURL(_ content: SaverContent, now: Date) -> URL? {
    switch content {
    case .quiet:
        return nil
    case .live(let base):
        return panelURL(base: base)
    case .replay(let base):
        let window = saverReplayWindow(now: now)
        let format = ISO8601DateFormatter()
        guard var parts = URLComponents(url: panelURL(base: base), resolvingAgainstBaseURL: true) else { return nil }
        parts.queryItems = [
            URLQueryItem(name: "replay", value: format.string(from: window.since)),
            URLQueryItem(name: "until", value: format.string(from: window.until)),
        ]
        return parts.url
    }
}

/// Is this the /panel page of this server, with or without a replay window: the only thing
/// the saver's main frame may load.
public func isSaverURL(_ url: URL, base: URL) -> Bool {
    isPanelURL(url, base: base) && url.user == nil && url.fragment == nil
}

/// Wall seconds until a replay of `window` seconds has shown everything, plus a hold on its
/// last frame; the saver then loads a fresh window. A speed that is not a positive number is
/// the default dial's.
public func saverReplayLoop(window: TimeInterval, speed: Double, hold: TimeInterval = 10) -> TimeInterval {
    let rate = speed.isFinite && speed > 0 ? speed : SwarmDials().replaySpeed
    return max(0, window) / rate + hold
}

// MARK: what is injected

/// The path the page acknowledges on (web/app/lib/attention-ack.ts; a test reads that file).
public let saverAckPath = "/api/attention/ack"

/// WebKit content-rule JSON: block every request to the acknowledgement route.
public let saverAckRuleList = #"[{"trigger":{"url-filter":".*/api/attention/ack"},"action":{"type":"block"}}]"#

/// Document start, main frame: the page can only read. It runs before the page's own
/// `installApiToken`, which wraps whatever `fetch` it finds.
public let saverReadOnlyScript = """
(function () {
  var reads = function (method) {
    var m = String(method || "GET").toUpperCase();
    return m === "GET" || m === "HEAD";
  };
  var refused = function () { return new TypeError("Howdah screensaver: read-only"); };
  var fetch0 = window.fetch;
  window.fetch = function (input, init) {
    var method = (init && init.method) || (input && typeof input === "object" && input.method) || "GET";
    if (!reads(method)) return Promise.reject(refused());
    return fetch0.apply(this, arguments);
  };
  var open0 = XMLHttpRequest.prototype.open;
  XMLHttpRequest.prototype.open = function (method) {
    if (!reads(method)) throw refused();
    return open0.apply(this, arguments);
  };
  Navigator.prototype.sendBeacon = function () { return false; };
})();
"""

/// The hooks of the /panel page the style below names (web/app/panel/main.tsx and
/// web/app/swarm/field.tsx; a test reads both files, so a rename there fails here).
public let saverPageHooks = [
    #"data-slot="swarm-field""#,
    #"data-slot="panel""#,
    #"aria-label="Waiting on you""#,
    #"aria-label="Runs""#,
]

/// Document start, main frame: the page as a screensaver. Night theme (`--bg`'s dark half is
/// the night ground, so no colour is written here), the field over the whole screen, and
/// nothing else of the page: no ask card, no rows, no header. A replay keeps its one caption
/// line, so a glance can tell the past from the present.
public let saverStyleScript = """
(function () {
  var root = document.documentElement;
  root.dataset.theme = "dark";
  root.dataset.saver = /[?&]replay=/.test(location.search) ? "replay" : "live";
  var style = document.createElement("style");
  style.textContent = [
    ":root { color-scheme: dark !important; }",
    "html, body { background: var(--bg) !important; overflow: hidden !important; cursor: none !important; }",
    "header, section[aria-label=\\"Waiting on you\\"], nav[aria-label=\\"Runs\\"] { display: none !important; }",
    "html[data-saver=\\"live\\"] main[data-slot=\\"panel\\"] > :not([data-slot=\\"swarm-field\\"]) { display: none !important; }",
    "html[data-saver=\\"replay\\"] main[data-slot=\\"panel\\"] > :not([data-slot=\\"swarm-field\\"]):not(p) { display: none !important; }",
    "[data-slot=\\"swarm-field\\"] { position: fixed !important; inset: 0 !important; width: auto !important; height: auto !important; border: 0 !important; border-radius: 0 !important; }",
    "html[data-saver=\\"replay\\"] main[data-slot=\\"panel\\"] > p { position: fixed; left: 24px; bottom: 20px; z-index: 1; }"
  ].join("\\n");
  root.appendChild(style);
})();
"""

/// Asked of a loaded page: the colour its ground was painted, so the native quiet field can
/// match it without Swift holding a colour.
public let saverGroundScript = "getComputedStyle(document.body).backgroundColor"

/// `rgb(13, 14, 20)` or `rgba(13, 14, 20, 1)`, as `getComputedStyle` answers. A colour that
/// is not opaque, or anything else, is nil.
public func parseCSSRGB(_ text: String) -> RGB? {
    guard let open = text.firstIndex(of: "("), text.hasSuffix(")"),
          ["rgb", "rgba"].contains(text[..<open].trimmingCharacters(in: .whitespaces)) else { return nil }
    let parts = text[text.index(after: open)...].dropLast().split(separator: ",").map { Double($0.trimmingCharacters(in: .whitespaces)) }
    guard parts.count == 3 || parts.count == 4, !parts.contains(nil) else { return nil }
    let values = parts.compactMap { $0 }
    guard values[0...2].allSatisfy({ $0 >= 0 && $0 <= 255 }), values.count == 3 || values[3] == 1 else { return nil }
    return RGB(red: values[0] / 255, green: values[1] / 255, blue: values[2] / 255)
}

// MARK: the home folder

/// The user's real home directory. Inside the screensaver host `NSHomeDirectory()` is the
/// host's sandbox container, where there is no `.howdah`.
public func realHomeDirectory() -> URL {
    if let entry = getpwuid(getuid()), let dir = entry.pointee.pw_dir {
        return URL(fileURLWithPath: String(cString: dir), isDirectory: true)
    }
    return URL(fileURLWithPath: NSHomeDirectory(), isDirectory: true)
}
