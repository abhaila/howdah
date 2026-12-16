// HOW-156: the screensaver's decisions, and the contracts it holds with the /panel page by
// reading that page's source: the path it acknowledges on, the hooks the saver's style names,
// and the replay dial its loop is timed by.
import Foundation
import JavaScriptCore
import Testing
@testable import HowdahBarCore

private let base = URL(string: "http://127.0.0.1:4711")!

@Suite struct SaverContentTests {
    @Test func aServerWithLiveRunsIsTheLiveSwarm() {
        #expect(saverContent(for: .connected(base: base, counts: Counts(live: 3, needsYou: 1))) == .live(base: base))
        #expect(saverContent(for: .connected(base: base, counts: Counts(live: 1, needsYou: 0))) == .live(base: base))
    }

    @Test func aServerWithNoLiveRunIsTheReplay() {
        #expect(saverContent(for: .connected(base: base, counts: Counts(live: 0, needsYou: 0))) == .replay(base: base))
    }

    @Test func noServerIsTheQuietField() {
        #expect(saverContent(for: .connecting) == .quiet)
        #expect(saverContent(for: .notRunning) == .quiet)
    }

    /// New counts are not new content, so a poll never reloads the page.
    @Test func newCountsAreEqualContent() {
        let a = saverContent(for: .connected(base: base, counts: Counts(live: 3, needsYou: 0)))
        let b = saverContent(for: .connected(base: base, counts: Counts(live: 5, needsYou: 2)))
        #expect(a == b)
    }

    @Test func theLivePageWaitsForTheRuleAndFailsClosed() {
        #expect(saverSurface(.live(base: base), guard: .ready) == .live(base: base))
        #expect(saverSurface(.live(base: base), guard: .pending) == .quiet)
        #expect(saverSurface(.live(base: base), guard: .failed) == .replay(base: base))
        for rule in [SaverGuard.pending, .ready, .failed] {
            #expect(saverSurface(.replay(base: base), guard: rule) == .replay(base: base))
            #expect(saverSurface(.quiet, guard: rule) == .quiet)
        }
    }

    @Test func theLogLines() {
        #expect(SaverContent.live(base: base).logLine == "live base=http://127.0.0.1:4711")
        #expect(SaverContent.replay(base: base).logLine == "replay base=http://127.0.0.1:4711")
        #expect(SaverContent.quiet.logLine == "quiet")
    }
}

@Suite struct SaverURLTests {
    private let now = Date(timeIntervalSince1970: 1_797_321_600.7) // 2026-12-15T08:00:00.7Z

    @Test func theLivePageIsThePanel() {
        #expect(saverURL(.live(base: base), now: now)?.absoluteString == "http://127.0.0.1:4711/panel")
        #expect(saverURL(.quiet, now: now) == nil)
    }

    @Test func theReplayIsTheTwelveHoursBeforeNow() throws {
        let window = saverReplayWindow(now: now)
        #expect(window.until.timeIntervalSince(window.since) == 12 * 3600)
        #expect(window.until.timeIntervalSince1970 == 1_797_321_600)

        let url = try #require(saverURL(.replay(base: base), now: now))
        let parts = try #require(URLComponents(url: url, resolvingAgainstBaseURL: false))
        #expect(parts.path == "/panel")
        let query = Dictionary(uniqueKeysWithValues: (parts.queryItems ?? []).map { ($0.name, $0.value ?? "") })
        // the names web/app/panel/main.tsx `replayWindow` reads, as dates JavaScript parses
        #expect(query == ["replay": "2026-12-14T20:00:00Z", "until": "2026-12-15T08:00:00Z"])
        #expect(isSaverURL(url, base: base))
    }

    @Test func onlyThePanelOfThisServerMayLoad() {
        #expect(isSaverURL(URL(string: "http://127.0.0.1:4711/panel")!, base: base))
        #expect(isSaverURL(URL(string: "http://127.0.0.1:4711/panel?replay=2026-12-14T20:00:00Z")!, base: base))
        for other in [
            "http://127.0.0.1:4712/panel", "http://localhost:4711/panel", "https://127.0.0.1:4711/panel",
            "http://127.0.0.1:4711/", "http://127.0.0.1:4711/panel/x", "http://127.0.0.1:4711/run/abc",
            "http://example.com/panel", "http://user@127.0.0.1:4711/panel", "about:blank",
        ] {
            #expect(!isSaverURL(URL(string: other)!, base: base), "\(other)")
        }
    }

    @Test func theLoopIsTheReplayPlusAHold() {
        #expect(saverReplayLoop(window: 12 * 3600, speed: 600) == 82)
        #expect(saverReplayLoop(window: 12 * 3600, speed: 600, hold: 0) == 72)
        for junk in [0, -5, Double.nan, Double.infinity] {
            #expect(saverReplayLoop(window: 12 * 3600, speed: junk) == 82)
        }
        #expect(saverReplayLoop(window: -1, speed: 600) == 10)
    }
}

@Suite struct SaverGuardTests {
    @Test func theRuleListBlocksTheAcknowledgement() throws {
        let rules = try #require(JSONSerialization.jsonObject(with: Data(saverAckRuleList.utf8)) as? [[String: [String: String]]])
        #expect(rules.count == 1)
        #expect(rules[0]["action"] == ["type": "block"])
        let filter = try #require(rules[0]["trigger"]?["url-filter"])
        let ack = "http://127.0.0.1:4711" + saverAckPath
        #expect(ack.range(of: filter, options: .regularExpression) != nil)
        #expect("http://127.0.0.1:4711/api/attention".range(of: filter, options: .regularExpression) == nil)
        #expect("http://127.0.0.1:4711/api/runs".range(of: filter, options: .regularExpression) == nil)
    }

    /// If the page moves its acknowledgement, the rule above blocks nothing.
    @Test func thePathIsTheOneThePageAcknowledgesOn() throws {
        let page = try repoFile("web/app/lib/attention-ack.ts")
        #expect(page.contains("fetch(\"\(saverAckPath)\""))
        let server = try repoFile("web/server.ts")
        #expect(server.contains("\"\(saverAckPath)\""))
    }

    @Test func theScriptCoversEveryWayAPageWrites() {
        for name in ["window.fetch = ", "XMLHttpRequest.prototype.open = ", "Navigator.prototype.sendBeacon = "] {
            #expect(saverReadOnlyScript.contains(name), "\(name)")
        }
        #expect(saverReadOnlyScript.contains(#"m === "GET" || m === "HEAD""#))
    }

    /// The script itself, run: a page that calls `fetch` the way attention-ack.ts and the
    /// reply route do reaches the network only for a read.
    @Test func theScriptRefusesEveryWriteAndPassesEveryRead() throws {
        let js = try #require(JSContext())
        js.evaluateScript("""
        var sent = [];
        var window = this;
        window.fetch = function (input, init) { sent.push("fetch " + ((init && init.method) || input.method || "GET") + " " + (input.url || input)); return Promise.resolve("ok"); };
        function XMLHttpRequest() {}
        XMLHttpRequest.prototype.open = function (method, url) { sent.push("xhr " + method + " " + url); };
        function Navigator() {}
        Navigator.prototype.sendBeacon = function (url) { sent.push("beacon " + url); return true; };
        var navigator = new Navigator();
        var refused = [];
        """)
        js.evaluateScript(saverReadOnlyScript)
        #expect(js.exception == nil)
        js.evaluateScript("""
        var note = function (what) { return function () { refused.push(what); }; };
        fetch("/api/attention/ack", { method: "POST", body: "{}" }).catch(note("ack"));
        fetch("/api/runs/r1/reply", { method: "post" }).catch(note("reply"));
        fetch({ url: "/api/x", method: "DELETE" }).catch(note("request"));
        fetch("/api/runs");
        fetch("/api/attention", { method: "get" });
        fetch({ url: "/api/tokens", method: "HEAD" });
        var xhr = new XMLHttpRequest();
        try { xhr.open("PUT", "/api/settings"); } catch (e) { refused.push("xhr"); }
        xhr.open("GET", "/api/runs");
        var beacon = navigator.sendBeacon("/api/attention/ack");
        """)
        #expect(js.exception == nil)
        let sent = js.objectForKeyedSubscript("sent").toArray() as? [String]
        #expect(sent == ["fetch GET /api/runs", "fetch get /api/attention", "fetch HEAD /api/tokens", "xhr GET /api/runs"])
        // a rejected promise's handler runs once the script has returned
        let refused = js.objectForKeyedSubscript("refused").toArray() as? [String]
        #expect(Set(refused ?? []) == ["ack", "reply", "request", "xhr"])
        #expect(js.objectForKeyedSubscript("beacon").toBool() == false)
    }

    /// The page installs its token by wrapping whatever `fetch` it finds, so the guard under
    /// it still sees every request.
    @Test func thePageWrapsTheFetchItFinds() throws {
        #expect(try repoFile("web/app/lib/net.ts").contains("const original = win.fetch.bind(win);"))
    }
}

@Suite struct SaverStyleTests {
    /// HOW-155: the panel's morning recap reads the mark `saverStyleScript` sets at document
    /// start, so a screensaver never plays one, never moves "last looked" and never spends the
    /// day's automatic recap.
    @Test func theRecapStandsDownOnTheSaversMark() throws {
        #expect(saverStyleScript.contains("root.dataset.saver ="))
        let recap = try repoFile("web/app/panel/recap-plan.ts")
        #expect(recap.contains("document.documentElement.dataset.saver !== undefined"))
        let page = try repoFile("web/app/panel/main.tsx")
        #expect(page.contains("replaying === null && !recapDisabled()"))
    }

    @Test func thePageStillHasTheHooksTheStyleNames() throws {
        let page = try repoFile("web/app/panel/main.tsx") + (try repoFile("web/app/swarm/field.tsx"))
        for hook in saverPageHooks { #expect(page.contains(hook), "\(hook)") }
        #expect(page.contains("<header"))
        // the theme is the attribute tokens.css reads
        #expect(try repoFile("web/public/tokens.css").contains(#":root[data-theme="dark"] { color-scheme: dark; }"#))
    }

    @Test func theStyleNamesThoseHooksAndNoColour() {
        for hook in ["[data-slot=\\\"swarm-field\\\"]", "main[data-slot=\\\"panel\\\"]", "section[aria-label=\\\"Waiting on you\\\"]", "nav[aria-label=\\\"Runs\\\"]"] {
            #expect(saverStyleScript.contains(hook), "\(hook)")
        }
        #expect(saverStyleScript.contains("background: var(--bg)"))
        #expect(saverStyleScript.range(of: "#[0-9A-Fa-f]{3,8}\\b", options: .regularExpression) == nil)
    }

    @Test func thePagesGroundIsRead() {
        #expect(parseCSSRGB("rgb(13, 14, 20)") == RGB(red: 13 / 255, green: 14 / 255, blue: 20 / 255))
        #expect(parseCSSRGB("rgba(13, 14, 20, 1)") == RGB(red: 13 / 255, green: 14 / 255, blue: 20 / 255))
        for junk in ["", "rgba(0, 0, 0, 0)", "rgb(13, 14)", "rgb(300, 0, 0)", "color(srgb 0 0 0)", "rgb(a, b, c)", "transparent"] {
            #expect(parseCSSRGB(junk) == nil, "\(junk)")
        }
    }
}

@Suite struct SaverDialTests {
    @Test func theReplaySpeedIsTheFilesDial() throws {
        let file = try #require(JSONSerialization.jsonObject(with: try repoSwarmJSON()) as? [String: Any])
        #expect((file["replaySpeed"] as? NSNumber)?.doubleValue == SwarmDials().replaySpeed)
        #expect(decodeDials(Data(#"{"replaySpeed": 300}"#.utf8)).replaySpeed == 300)
        #expect(decodeDials(Data(#"{"replaySpeed": 0}"#.utf8)).replaySpeed == 600)
    }

    @Test func theHomeIsTheUsersOwn() {
        let home = realHomeDirectory()
        #expect(home.path.hasPrefix("/"))
        #expect(!home.path.contains("/Library/Containers/"))
    }
}

/// HOW-160: inside legacyScreenSaver, WebKit treats the saver's web view as a background view
/// and suspends the page, so `document.visibilityState` is never "visible" and the swarm's
/// canvas never starts. The saver must switch WebKit's window occlusion detection off on that
/// view — a private method, so only behind a guard — and still acknowledge nothing.
@Suite struct SaverOcclusionTests {
    @Test func theSaversWebViewTurnsOcclusionDetectionOff() throws {
        let source = try repoFile("mac/Sources/HowdahSaver/SaverWeb.swift")
        #expect(source.contains(#"NSSelectorFromString("_setWindowOcclusionDetectionEnabled:")"#))
        #expect(source.contains("view.responds(to: sel)"))
        #expect(source.contains("(view, sel, false)"))
        #expect(!source.contains("dispatchEvent"))
        #expect(!source.contains(#"name: "howdah""#))
    }
}
