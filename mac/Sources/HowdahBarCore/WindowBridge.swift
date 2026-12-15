// HOW-154: every decision the app window makes, with no window in it, so each one is tested.
// The window hosts the WHOLE viewer (<base>/), not a page written for the app, so nothing in
// web/ knows it is inside the app: what the app needs of the page it injects as scripts, and
// those scripts are built here, where the tests run them in a JavaScript context.
//
// THE ONE-NOTIFIER CONTRACT (CLAUDE.md "Attention is durable before it is delivered"). The app
// adds no notifier. A web view has no `Notification`, so the hosted viewer would read
// `unsupported`, never claim delivery, and both paths would ring for ever. `notificationShim`
// gives the page a `Notification` whose backend is the system's notification centre, and the
// viewer's own rules then run unchanged: permission asked from Settings on a click, a test
// and "Did it appear?" before `notify: true`, an acknowledgement per record, reminders through
// the OS. The native code still sends no write and holds no token.
//
// `focusShim` is the panel's R12 rule for the window: the viewer acknowledges every listed ask
// while `document.hasFocus()` (lib/attention-ack.ts), and a web view behind a locked screen
// still says it has focus. So the page's `hasFocus` is the app's answer, which is false until
// the app has spoken (a page that has just loaded has heard nothing) and false whenever the
// screen is not in front of a person.
import Foundation

// MARK: addresses

/// Is this an address of this server — the only thing the window's main frame may load.
public func isViewerURL(_ url: URL, base: URL) -> Bool {
    url.scheme == base.scheme && url.host == base.host && url.port == base.port && url.user == nil
}

/// The address the window opens: the path asked for (a panel row, "All runs"), else where the
/// window was when it was last closed if that is still this server, else the server's root.
/// A path that would leave the server is not opened; the root is.
public func windowURL(base: URL, path: String?, last: URL?) -> URL {
    if let path, let url = viewerURL(base: base, path: path) { return url }
    if path == nil, let last, isViewerURL(last, base: base) { return last }
    return URL(string: "/", relativeTo: base)?.absoluteURL ?? base
}

/// The window opens at launch, except when macOS started the app at login: then only the
/// menu-bar item and the Dock icon appear, and the window waits to be asked for.
public func opensWindowAtLaunch(asLoginItem: Bool) -> Bool { !asLoginItem }

// MARK: page to app

/// What the viewer page can ask of the app, through the injected scripts.
public enum WindowMessage: Equatable, Sendable {
    /// `new Notification(title, {body, tag})`; `id` names it for a later click or close
    case notify(id: String, title: String, body: String, tag: String)
    /// `Notification.requestPermission()`; the reply is the permission
    case notifyRequest
    /// `notification.close()`
    case notifyClose(id: String)
    /// a mouse press on empty space in the top strip: move the window
    case drag
    /// a double click there
    case zoom
}

/// Read one message as WKWebView hands it over. Anything unknown or incomplete is nil.
public func decodeWindowMessage(_ body: Any) -> WindowMessage? {
    guard let message = body as? [String: Any], let type = message["type"] as? String else { return nil }
    switch type {
    case "notify":
        guard let id = message["id"] as? String, !id.isEmpty, let title = message["title"] as? String else { return nil }
        return .notify(id: id, title: title, body: message["body"] as? String ?? "", tag: message["tag"] as? String ?? "")
    case "notifyRequest":
        return .notifyRequest
    case "notifyClose":
        guard let id = message["id"] as? String, !id.isEmpty else { return nil }
        return .notifyClose(id: id)
    case "drag":
        return .drag
    case "zoom":
        return .zoom
    default:
        return nil
    }
}

/// The system's identifier for a notification: its tag, so a run that asks again REPLACES its
/// earlier banner (lib/notify.ts: the tag is the run id). With no tag, its own id.
public func notificationIdentifier(id: String, tag: String) -> String { tag.isEmpty ? id : tag }

// MARK: app to page

/// What the page's `Notification.permission` reads. The web's three words.
public enum NotifyPermission: String, Equatable, Sendable {
    case undecided = "default"
    case granted
    case denied
}

/// The event lib/presence.ts beats on (`PRESENCE_CHANGED`); a test reads that file to hold the
/// two equal. Dispatched when the permission changes, so the server learns at once.
public let presenceChangedEventName = "howdah:presence-changed"

/// The object the injected scripts hang on `window`, and the app calls into.
let hostObject = "__howdahHost"

private let hostPreamble = """
  var host = window.\(hostObject) = window.\(hostObject) || {};
  var bridge = window.webkit && window.webkit.messageHandlers && window.webkit.messageHandlers.howdah;
  function post(message) {
    try { return Promise.resolve(bridge ? bridge.postMessage(message) : undefined); } catch (e) { return Promise.reject(e); }
  }
"""

/// `window.Notification`, backed by the app. `permission` is the system's answer when the page
/// is loaded; the app corrects it later through `host.permission(...)`.
public func notificationShim(permission: NotifyPermission) -> String {
    """
    (function () {
    \(hostPreamble)
      if (!bridge || host.notify) return;
      host.notify = true;
      var permission = "\(permission.rawValue)";
      var live = {};
      var seq = 0;
      function HowdahNotification(title, options) {
        if (!(this instanceof HowdahNotification)) throw new TypeError("Notification is a constructor");
        options = options || {};
        this.title = String(title);
        this.body = options.body == null ? "" : String(options.body);
        this.tag = options.tag == null ? "" : String(options.tag);
        this.onclick = null;
        this.onclose = null;
        this.onerror = null;
        this.onshow = null;
        this.howdahId = "n" + Date.now().toString(36) + "-" + (++seq);
        // without permission a browser shows nothing; neither does the app
        if (permission !== "granted") return;
        live[this.howdahId] = this;
        post({ type: "notify", id: this.howdahId, title: this.title, body: this.body, tag: this.tag }).catch(function () {});
      }
      HowdahNotification.prototype.close = function () {
        if (!live[this.howdahId]) return;
        delete live[this.howdahId];
        post({ type: "notifyClose", id: this.howdahId }).catch(function () {});
      };
      Object.defineProperty(HowdahNotification, "permission", { enumerable: true, get: function () { return permission; } });
      function set(next) {
        if (next !== "granted" && next !== "denied" && next !== "default") return;
        if (next === permission) return;
        permission = next;
        window.dispatchEvent(new Event("\(presenceChangedEventName)"));
      }
      HowdahNotification.requestPermission = function (callback) {
        return post({ type: "notifyRequest" }).then(function (answer) { set(answer); }, function () {}).then(function () {
          if (typeof callback === "function") callback(permission);
          return permission;
        });
      };
      host.permission = set;
      host.clicked = function (id) {
        var shown = live[id];
        if (shown && typeof shown.onclick === "function") shown.onclick({ type: "click", target: shown });
      };
      window.Notification = HowdahNotification;
    })();
    """
}

/// Tell a loaded page the system's answer changed (System Settings, or the first prompt).
public func permissionScript(_ permission: NotifyPermission) -> String {
    "window.\(hostObject) && window.\(hostObject).permission && window.\(hostObject).permission(\"\(permission.rawValue)\");"
}

/// Tell the page its notification was clicked: its own `onclick` runs (the viewer goes to the ask).
public func clickedScript(id: String) -> String {
    // an id is the shim's own: ASCII letters, digits and "-"; anything else never reaches the script
    let safe = id.filter { $0.isASCII && ($0.isLetter || $0.isNumber || $0 == "-") }
    return "window.\(hostObject) && window.\(hostObject).clicked && window.\(hostObject).clicked(\"\(safe)\");"
}

/// `document.hasFocus()` is the app's answer, false until the app has given one.
public let focusShim = """
(function () {
\(hostPreamble)
  if (host.focused) return;
  var focused = false;
  host.focused = function (value) { focused = value === true; };
  try { document.hasFocus = function () { return focused; }; } catch (e) {}
})();
"""

/// Tell the page whether it is in front of a person (WindowPresence.focused).
public func focusScript(_ focused: Bool) -> String {
    "window.\(hostObject) && window.\(hostObject).focused && window.\(hostObject).focused(\(focused));"
}

/// The height of the strip at the top of the page that moves the window, and that the traffic
/// lights sit in.
public let windowStripHeight: Double = 40

/// The window's chrome, seen from the page. The window has no title bar of its own, so:
///  - a press on empty space in the top strip moves the window, and a double click zooms it
///    (a control, a link or a text field there keeps its press);
///  - the sidebar starts under the traffic lights, and while the rail is collapsed (49px, too
///    narrow for them) the screen beside it does too. `fullScreen` takes that room back:
///    there are no traffic lights over a full-screen window.
/// `data-host="mac"` on `<html>` is the one mark the page carries of where it is.
public func chromeShim(strip: Double = windowStripHeight) -> String {
    let height = Int(strip)
    return """
    (function () {
    \(hostPreamble)
      if (!bridge || host.chrome) return;
      host.chrome = true;
      var root = document.documentElement;
      root.setAttribute("data-host", "mac");
      host.fullScreen = function (on) { if (on === true) root.setAttribute("data-host-fullscreen", ""); else root.removeAttribute("data-host-fullscreen"); };
      var style = document.createElement("style");
      style.setAttribute("data-howdah-host", "");
      style.textContent =
        "html[data-host=mac]:not([data-host-fullscreen]) .sidebar { padding-top: \(height)px !important; }" +
        "html[data-host=mac]:not([data-host-fullscreen]) .shell[data-nav=rail] > main { padding-top: \(height - 12)px !important; }";
      (document.head || root).appendChild(style);
      var held = "a, button, input, select, textarea, label, summary, [role=button], [role=tab], [role=separator], [contenteditable], [draggable=true]";
      function empty(event) {
        if (event.button !== 0 || event.clientY >= \(height) || root.hasAttribute("data-host-fullscreen")) return false;
        var target = event.target;
        return !(target && target.closest && target.closest(held));
      }
      window.addEventListener("mousedown", function (event) {
        if (!empty(event)) return;
        if (event.detail === 2) post({ type: "zoom" }).catch(function () {});
        else if (event.detail === 1) post({ type: "drag" }).catch(function () {});
      }, true);
    })();
    """
}

/// Tell the page the window entered or left full screen.
public func fullScreenScript(_ on: Bool) -> String {
    "window.\(hostObject) && window.\(hostObject).fullScreen && window.\(hostObject).fullScreen(\(on));"
}

// MARK: focused

/// Is the window in front of a person. The viewer acknowledges every listed ask while its page
/// is visible and focused, so this must be false whenever nobody can be looking: the window
/// closed, miniaturised or behind another, another app in front, or the screen locked, asleep
/// or under the screensaver. The flags are independent.
public struct WindowPresence: Equatable, Sendable {
    /// the window is on screen (not closed, not miniaturised)
    public var open = false
    /// the window draws the page, not the native "isn't running" state
    public var page = false
    /// the window is the key window
    public var key = false
    /// the app is the active app
    public var active = false
    public var locked = false
    public var displayAsleep = false
    public var screensaver = false

    public init() {}

    public var focused: Bool { open && page && key && active && !locked && !displayAsleep && !screensaver }

    /// Why the page is told it is not focused — for the log line. nil while focused.
    public var hiddenReason: String? {
        if !open { return "closed" }
        if locked { return "locked" }
        if displayAsleep { return "display-asleep" }
        if screensaver { return "screensaver" }
        if !page { return "no-page" }
        if !active { return "app-inactive" }
        if !key { return "not-key" }
        return nil
    }
}
