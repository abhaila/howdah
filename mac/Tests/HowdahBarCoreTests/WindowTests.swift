// HOW-154: the window's decisions, and the scripts the app injects into the viewer. The
// scripts are run for real, in a JavaScript context with a small stand-in for `window` and
// `document`, and held against the viewer's own files where a name has to match.
import Foundation
import JavaScriptCore
import Testing
@testable import HowdahBarCore

private let server = URL(string: "http://127.0.0.1:4711")!

/// A file of the repository, as text. Shared by every test file in this target.
func repoFile(_ path: String, file: String = #filePath) throws -> String {
    let root = URL(fileURLWithPath: file).deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent()
    return try String(contentsOf: root.appendingPathComponent(path), encoding: .utf8)
}

/// A page with nothing in it but what the scripts touch. `posted` is what reached the app;
/// `reply` is what the app answers a post with.
private func page() throws -> JSContext {
    let context = try #require(JSContext())
    context.exceptionHandler = { _, error in Issue.record("script threw: \(error?.toString() ?? "?")") }
    context.evaluateScript("""
    var window = this;
    var posted = [];
    var reply = undefined;
    var events = [];
    var listeners = {};
    var sheets = [];
    function Event(type) { this.type = type; }
    window.dispatchEvent = function (event) { events.push(event.type); };
    window.addEventListener = function (type, listener) { listeners[type] = listener; };
    window.webkit = { messageHandlers: { howdah: { postMessage: function (message) { posted.push(JSON.stringify(message)); return Promise.resolve(reply); } } } };
    var attributes = {};
    var document = {
      hasFocus: function () { return true; },
      documentElement: {
        setAttribute: function (name, value) { attributes[name] = value; },
        removeAttribute: function (name) { delete attributes[name]; },
        hasAttribute: function (name) { return name in attributes; }
      },
      head: { appendChild: function (element) { sheets.push(element); } },
      createElement: function () { return { setAttribute: function () {}, textContent: "" }; }
    };
    function press(y, detail, held) {
      listeners.mousedown({ button: 0, clientY: y, detail: detail, target: { closest: function () { return held ? {} : null; } } });
    }
    """)
    return context
}

private func posted(_ context: JSContext) -> [WindowMessage?] {
    let lines = context.evaluateScript("posted")?.toArray() as? [String] ?? []
    return lines.map { line in (try? JSONSerialization.jsonObject(with: Data(line.utf8))).flatMap(decodeWindowMessage) }
}

@Suite struct WindowAddressTests {
    @Test func onlyThisServerIsTheViewer() {
        #expect(isViewerURL(URL(string: "http://127.0.0.1:4711/run/abc#needs-input")!, base: server))
        #expect(isViewerURL(URL(string: "http://127.0.0.1:4711/")!, base: server))
        #expect(!isViewerURL(URL(string: "http://127.0.0.1:4712/")!, base: server))
        #expect(!isViewerURL(URL(string: "http://localhost:4711/")!, base: server))
        #expect(!isViewerURL(URL(string: "https://127.0.0.1:4711/")!, base: server))
        #expect(!isViewerURL(URL(string: "http://user@127.0.0.1:4711/")!, base: server))
        #expect(!isViewerURL(URL(string: "https://github.com/a/b/pull/1")!, base: server))
    }

    @Test func theWindowOpensWhereItWasAsked() {
        let last = URL(string: "http://127.0.0.1:4711/settings")!
        // a panel row, or "All runs"
        #expect(windowURL(base: server, path: "/run/abc", last: last).absoluteString == "http://127.0.0.1:4711/run/abc")
        #expect(windowURL(base: server, path: "/", last: last).absoluteString == "http://127.0.0.1:4711/")
        // the Dock: where it was
        #expect(windowURL(base: server, path: nil, last: last) == last)
        #expect(windowURL(base: server, path: nil, last: nil).absoluteString == "http://127.0.0.1:4711/")
        // another server's address is not carried over, and a path may not leave the server
        #expect(windowURL(base: server, path: nil, last: URL(string: "http://127.0.0.1:4799/settings")!).absoluteString == "http://127.0.0.1:4711/")
        #expect(windowURL(base: server, path: "//evil.example/x", last: last).absoluteString == "http://127.0.0.1:4711/")
    }

    @Test func aLoginLaunchOpensNoWindow() {
        #expect(opensWindowAtLaunch(asLoginItem: false))
        #expect(!opensWindowAtLaunch(asLoginItem: true))
    }
}

@Suite struct WindowMessageTests {
    @Test func theMessagesTheScriptsSend() {
        #expect(decodeWindowMessage(["type": "notify", "id": "n1", "title": "Run", "body": "Asks", "tag": "run-1"])
            == .notify(id: "n1", title: "Run", body: "Asks", tag: "run-1"))
        #expect(decodeWindowMessage(["type": "notify", "id": "n1", "title": "Run"]) == .notify(id: "n1", title: "Run", body: "", tag: ""))
        #expect(decodeWindowMessage(["type": "notifyRequest"]) == .notifyRequest)
        #expect(decodeWindowMessage(["type": "notifyClose", "id": "n1"]) == .notifyClose(id: "n1"))
        #expect(decodeWindowMessage(["type": "drag"]) == .drag)
        #expect(decodeWindowMessage(["type": "zoom"]) == .zoom)
    }

    @Test func anythingElseIsRefused() {
        #expect(decodeWindowMessage("notify") == nil)
        #expect(decodeWindowMessage(["type": "notify", "title": "Run"]) == nil)
        #expect(decodeWindowMessage(["type": "notify", "id": "", "title": "Run"]) == nil)
        #expect(decodeWindowMessage(["type": "notify", "id": "n1"]) == nil)
        #expect(decodeWindowMessage(["type": "notifyClose"]) == nil)
        // the panel's vocabulary is not the window's
        #expect(decodeWindowMessage(["type": "openViewer", "path": "/"]) == nil)
        #expect(decodeWindowMessage(["type": "write"]) == nil)
    }

    /// lib/notify.ts tags a notification with its run id so a second ask replaces the first.
    @Test func aTagIsTheSystemsIdentifier() throws {
        #expect(notificationIdentifier(id: "n1", tag: "run-1") == "run-1")
        #expect(notificationIdentifier(id: "n1", tag: "") == "n1")
        #expect(try repoFile("web/app/lib/notify.ts").contains("tag: news.id"))
    }
}

@Suite struct NotificationShimTests {
    @Test func thePageReadsTheSystemsPermission() throws {
        for permission in [NotifyPermission.undecided, .granted, .denied] {
            let context = try page()
            context.evaluateScript(notificationShim(permission: permission))
            #expect(context.evaluateScript("Notification.permission")?.toString() == permission.rawValue)
            #expect(context.evaluateScript("typeof Notification.requestPermission")?.toString() == "function")
        }
    }

    @Test func aNotificationReachesTheAppOnlyWithPermission() throws {
        let refused = try page()
        refused.evaluateScript(notificationShim(permission: .undecided))
        refused.evaluateScript("new Notification('Run', { body: 'Asks', tag: 'run-1' });")
        #expect(posted(refused).isEmpty)

        let context = try page()
        context.evaluateScript(notificationShim(permission: .granted))
        context.evaluateScript("var shown = new Notification('Run', { body: 'Asks', tag: 'run-1' });")
        let id = try #require(context.evaluateScript("shown.howdahId")?.toString())
        #expect(posted(context) == [.notify(id: id, title: "Run", body: "Asks", tag: "run-1")])
    }

    /// What lib/notify.ts does with one: `onclick` navigates, then `close()`.
    @Test func aClickRunsThePagesOwnHandlerAndCloseReachesTheApp() throws {
        let context = try page()
        context.evaluateScript(notificationShim(permission: .granted))
        context.evaluateScript("var clicks = 0; var shown = new Notification('Run', { tag: 'run-1' }); shown.onclick = function () { clicks += 1; shown.close(); };")
        let id = try #require(context.evaluateScript("shown.howdahId")?.toString())
        context.evaluateScript(clickedScript(id: id))
        #expect(context.evaluateScript("clicks")?.toInt32() == 1)
        #expect(posted(context).last == .notifyClose(id: id))
        // a closed notification is gone: a second click, or one for an id the page never made, does nothing
        context.evaluateScript(clickedScript(id: id))
        context.evaluateScript(clickedScript(id: "n-unknown"))
        #expect(context.evaluateScript("clicks")?.toInt32() == 1)
    }

    @Test func aClickScriptCarriesNoCode() {
        #expect(clickedScript(id: "n1\"); alert(1); (\"").contains("clicked(\"n1alert1\")"))
    }

    /// Settings asks on a click; the answer is the system's, and the beat is corrected at once.
    @Test func askingResolvesWithTheSystemsAnswerAndBeatsPresence() throws {
        let context = try page()
        context.evaluateScript(notificationShim(permission: .undecided))
        context.evaluateScript("reply = 'granted'; var answer = null; Notification.requestPermission().then(function (p) { answer = p; });")
        #expect(posted(context) == [.notifyRequest])
        #expect(context.evaluateScript("answer")?.toString() == "granted")
        #expect(context.evaluateScript("Notification.permission")?.toString() == "granted")
        #expect(context.evaluateScript("events")?.toArray() as? [String] == [presenceChangedEventName])
    }

    @Test func theAppCorrectsALoadedPage() throws {
        let context = try page()
        context.evaluateScript(notificationShim(permission: .granted))
        context.evaluateScript(permissionScript(.granted))
        #expect((context.evaluateScript("events")?.toArray() ?? []).isEmpty)
        context.evaluateScript(permissionScript(.denied))
        #expect(context.evaluateScript("Notification.permission")?.toString() == "denied")
        #expect(context.evaluateScript("events")?.toArray() as? [String] == [presenceChangedEventName])
    }

    /// With no bridge (the page in a browser, were the script ever to run there) nothing is replaced.
    @Test func withoutTheAppNothingIsInstalled() throws {
        let context = try page()
        context.evaluateScript("delete window.webkit;")
        context.evaluateScript(notificationShim(permission: .granted))
        #expect(context.evaluateScript("typeof Notification")?.toString() == "undefined")
    }

    /// The viewer's side of the contract, by name: if any is renamed the shim has to follow.
    @Test func theViewerUsesWhatTheShimProvides() throws {
        let presence = try repoFile("web/app/lib/presence.ts")
        #expect(presence.contains("export const PRESENCE_CHANGED = \"\(presenceChangedEventName)\";"))
        #expect(presence.contains("window.addEventListener(PRESENCE_CHANGED, beat)"))
        let notify = try repoFile("web/app/lib/notify.ts")
        for used in ["n.permission", "n.requestPermission()", "new n(news.title, { body: news.body, tag: news.id })", "shown.onclick", "shown.close?.()"] {
            #expect(notify.contains(used), "lib/notify.ts no longer has \(used)")
        }
        let ack = try repoFile("web/app/lib/attention-ack.ts")
        #expect(ack.contains("document.hasFocus()"))
    }
}

@Suite struct FocusShimTests {
    @Test func aPageThatHasHeardNothingIsNotFocused() throws {
        let context = try page()
        context.evaluateScript(focusShim)
        #expect(context.evaluateScript("document.hasFocus()")?.toBool() == false)
    }

    @Test func focusIsTheAppsAnswer() throws {
        let context = try page()
        context.evaluateScript(focusShim)
        context.evaluateScript(focusScript(true))
        #expect(context.evaluateScript("document.hasFocus()")?.toBool() == true)
        context.evaluateScript(focusScript(false))
        #expect(context.evaluateScript("document.hasFocus()")?.toBool() == false)
    }

    @Test func focusNeedsAWindowInFrontOfAPerson() {
        var presence = WindowPresence()
        #expect(!presence.focused)
        #expect(presence.hiddenReason == "closed")
        presence.open = true
        presence.page = true
        presence.key = true
        presence.active = true
        #expect(presence.focused)
        #expect(presence.hiddenReason == nil)
        for (change, reason) in [
            (\WindowPresence.locked, "locked"), (\.displayAsleep, "display-asleep"), (\.screensaver, "screensaver"),
        ] as [(WritableKeyPath<WindowPresence, Bool>, String)] {
            var away = presence
            away[keyPath: change] = true
            #expect(!away.focused)
            #expect(away.hiddenReason == reason)
        }
        for (change, reason) in [
            (\WindowPresence.open, "closed"), (\.page, "no-page"), (\.active, "app-inactive"), (\.key, "not-key"),
        ] as [(WritableKeyPath<WindowPresence, Bool>, String)] {
            var away = presence
            away[keyPath: change] = false
            #expect(!away.focused)
            #expect(away.hiddenReason == reason)
        }
        // a display that wakes behind the lock screen is still not in front of anyone
        presence.locked = true
        presence.displayAsleep = true
        presence.displayAsleep = false
        #expect(!presence.focused)
    }
}

@Suite struct ChromeShimTests {
    @Test func aPressOnEmptySpaceInTheStripMovesTheWindow() throws {
        let context = try page()
        context.evaluateScript(chromeShim())
        #expect(context.evaluateScript("attributes['data-host']")?.toString() == "mac")
        context.evaluateScript("press(10, 1, false);")
        #expect(posted(context) == [.drag])
        context.evaluateScript("press(10, 2, false);")
        #expect(posted(context) == [.drag, .zoom])
    }

    @Test func aControlKeepsItsPressAndTheRestOfThePageIsThePages() throws {
        let context = try page()
        context.evaluateScript(chromeShim())
        context.evaluateScript("press(10, 1, true); press(\(Int(windowStripHeight)), 1, false); press(300, 2, false);")
        #expect(posted(context).isEmpty)
    }

    @Test func aFullScreenWindowHasNoStrip() throws {
        let context = try page()
        context.evaluateScript(chromeShim())
        context.evaluateScript(fullScreenScript(true))
        context.evaluateScript("press(10, 1, false);")
        #expect(posted(context).isEmpty)
        context.evaluateScript(fullScreenScript(false))
        context.evaluateScript("press(10, 1, false);")
        #expect(posted(context) == [.drag])
    }

    /// The injected rules name the shell's own classes; if the shell renames them the traffic
    /// lights would sit on the mark, so this fails first.
    @Test func theRulesNameTheShellsOwnClasses() throws {
        let context = try page()
        context.evaluateScript(chromeShim())
        let sheet = try #require(context.evaluateScript("sheets[0].textContent")?.toString())
        #expect(sheet.contains(".sidebar { padding-top: 40px"))
        #expect(sheet.contains(".shell[data-nav=rail] > main"))
        let shell = try repoFile("web/app/main.tsx")
        #expect(shell.contains("<div className=\"shell\" data-nav={collapsed ? \"rail\" : \"full\"}>"))
        #expect(shell.contains("<nav className=\"sidebar\""))
        #expect(shell.contains("<main id=\"main\">"))
    }
}
