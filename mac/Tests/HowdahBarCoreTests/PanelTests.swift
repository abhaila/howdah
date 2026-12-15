// HOW-152: the panel's decisions. The messages are the shapes web/app/panel/bridge.ts posts,
// as WKWebView delivers them (dictionaries of NSString / NSNumber).
import Foundation
import Testing
@testable import HowdahBarCore

@Suite struct PanelMessageTests {
    @Test func theThreeMessagesThePageSends() {
        #expect(decodePanelMessage(["type": "close"] as NSDictionary) == .close)
        #expect(decodePanelMessage(["type": "openViewer", "path": "/runs/abc"] as NSDictionary) == .openViewer(path: "/runs/abc"))
        #expect(decodePanelMessage(["type": "size", "height": NSNumber(value: 412.5)] as NSDictionary) == .size(height: 412.5))
        #expect(decodePanelMessage(["type": "size", "height": 300] as [String: Any]) == .size(height: 300))
    }

    @Test func anythingElseIsRefused() {
        #expect(decodePanelMessage("close") == nil)
        #expect(decodePanelMessage(["type": "reload"]) == nil)
        #expect(decodePanelMessage(["path": "/runs"]) == nil)
        #expect(decodePanelMessage(["type": "openViewer"]) == nil)
        #expect(decodePanelMessage(["type": "openViewer", "path": 4]) == nil)
        #expect(decodePanelMessage(["type": "size"]) == nil)
        #expect(decodePanelMessage(["type": "size", "height": "400"]) == nil)
        #expect(decodePanelMessage(["type": "size", "height": 0]) == nil)
        #expect(decodePanelMessage(["type": "size", "height": -20]) == nil)
        #expect(decodePanelMessage(["type": "size", "height": Double.infinity]) == nil)
        #expect(decodePanelMessage(["type": "size", "height": Double.nan]) == nil)
        #expect(decodePanelMessage(["type": "size", "height": NSNumber(value: true)]) == nil)
    }
}

@Suite struct ViewerURLTests {
    let base = URL(string: "http://127.0.0.1:4711")!

    @Test func aPathOpensOnTheServer() {
        #expect(viewerURL(base: base, path: "/runs")?.absoluteString == "http://127.0.0.1:4711/runs")
        #expect(viewerURL(base: base, path: "/")?.absoluteString == "http://127.0.0.1:4711/")
        #expect(viewerURL(base: base, path: "/runs/abc?tab=plan#needs-input")?.absoluteString
            == "http://127.0.0.1:4711/runs/abc?tab=plan#needs-input")
        // a base written with a trailing slash is the same server
        #expect(viewerURL(base: URL(string: "http://localhost:5000/")!, path: "/runs")?.absoluteString == "http://localhost:5000/runs")
    }

    @Test func nothingThatLeavesTheServerOpens() {
        #expect(viewerURL(base: base, path: "//evil.com") == nil)
        #expect(viewerURL(base: base, path: "//evil.com/runs") == nil)
        #expect(viewerURL(base: base, path: "http://evil.com/") == nil)
        #expect(viewerURL(base: base, path: "https://127.0.0.1:4711/runs") == nil)
        #expect(viewerURL(base: base, path: "runs") == nil)
        #expect(viewerURL(base: base, path: "") == nil)
        #expect(viewerURL(base: base, path: "/\\evil.com") == nil)
        #expect(viewerURL(base: base, path: "/runs\n/x") == nil)
        #expect(viewerURL(base: base, path: "javascript:alert(1)") == nil)
        #expect(viewerURL(base: base, path: "file:///etc/passwd") == nil)
    }

    @Test func thePanelPage() {
        #expect(panelURL(base: base).absoluteString == "http://127.0.0.1:4711/panel")
        #expect(panelURL(base: URL(string: "http://localhost:5000/")!).absoluteString == "http://localhost:5000/panel")
        #expect(isPanelURL(panelURL(base: base), base: base))
        #expect(isPanelURL(URL(string: "http://127.0.0.1:4711/panel?replay=1")!, base: base))
        #expect(!isPanelURL(URL(string: "http://127.0.0.1:4711/runs")!, base: base))
        #expect(!isPanelURL(URL(string: "http://127.0.0.1:4712/panel")!, base: base))
        #expect(!isPanelURL(URL(string: "http://evil.com/panel")!, base: base))
    }
}

@Suite struct PanelPresenceTests {
    func open() -> PanelPresence {
        var p = PanelPresence()
        p.open = true
        p.page = true
        return p
    }

    @Test func aClosedPanelIsNotShown() {
        var p = PanelPresence()
        #expect(!p.shown)
        p.page = true
        #expect(!p.shown)
        #expect(p.hiddenReason == "closed")
    }

    @Test func anOpenPanelOnAnAwakeUnlockedScreenIsShown() {
        #expect(open().shown)
        #expect(open().hiddenReason == nil)
    }

    @Test func lockingWithThePanelOpenHidesItAndUnlockingShowsItAgain() {
        var p = open()
        p.locked = true
        #expect(!p.shown)
        #expect(p.hiddenReason == "locked")
        p.locked = false
        #expect(p.shown)
    }

    @Test func unlockingWithThePanelClosedShowsNothing() {
        var p = open()
        p.locked = true
        p.open = false
        p.locked = false
        #expect(!p.shown)
    }

    @Test func displaySleepAndTheScreensaverHideItToo() {
        var p = open()
        p.displayAsleep = true
        #expect(!p.shown)
        #expect(p.hiddenReason == "display-asleep")
        p.displayAsleep = false
        p.screensaver = true
        #expect(!p.shown)
        #expect(p.hiddenReason == "screensaver")
        p.screensaver = false
        #expect(p.shown)
    }

    @Test func aDisplayThatWakesBehindTheLockScreenIsStillNotShown() {
        var p = open()
        p.displayAsleep = true
        p.locked = true
        p.displayAsleep = false
        #expect(!p.shown)
        p.locked = false
        #expect(p.shown)
    }

    @Test func theNativeStateOverThePageIsNotThePageShown() {
        var p = open()
        p.page = false
        #expect(!p.shown)
        #expect(p.hiddenReason == "no-page")
    }
}

@Suite struct ShownScriptTests {
    @Test func theScriptDispatchesTheEventWithItsDetail() {
        #expect(shownScript(true) == #"window.dispatchEvent(new CustomEvent("howdah:shown", { detail: { shown: true } }));"#)
        #expect(shownScript(false) == #"window.dispatchEvent(new CustomEvent("howdah:shown", { detail: { shown: false } }));"#)
    }

    /// The page listens for the name in web/app/panel/shown.ts and reads `detail.shown`. If
    /// either side is renamed alone, the page falls back to tab visibility in silence.
    @Test func theEventIsTheOneThePageListensFor() throws {
        let repo = URL(fileURLWithPath: #filePath)
            .deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent()
        let page = try String(contentsOf: repo.appendingPathComponent("web/app/panel/shown.ts"), encoding: .utf8)
        #expect(page.contains("export const SHOWN_EVENT = \"\(shownEventName)\";"))
        #expect(page.contains("detail?.shown === true"))
        let bridge = try String(contentsOf: repo.appendingPathComponent("web/app/panel/bridge.ts"), encoding: .utf8)
        #expect(bridge.contains("messageHandlers?.howdah"))
        for type in ["close", "openViewer", "size"] { #expect(bridge.contains("type: \"\(type)\"")) }
    }
}

@Suite struct PanelSizeTests {
    @Test func theHeightIsTheContentsBetweenTheMinimumAndTheRoom() {
        #expect(panelHeight(content: 412.2, max: 900) == 413)
        #expect(panelHeight(content: 20, max: 900) == panelMinHeight)
        #expect(panelHeight(content: 2000, max: 900) == panelMaxHeight)
        #expect(panelHeight(content: 2000, max: 500) == 500)
        #expect(panelHeight(content: 300, max: 40) == panelMinHeight)
        #expect(panelHeight(content: .nan, max: 900) == panelMaxHeight)
    }
}

@Suite struct PanelContentTests {
    let base = URL(string: "http://127.0.0.1:4711")!
    let other = URL(string: "http://127.0.0.1:5000")!

    @Test func aServerThatIsThereIsItsPage() {
        let a = panelContent(for: .connected(base: base, counts: Counts(live: 1, needsYou: 0)), loaded: nil)
        let b = panelContent(for: .connected(base: base, counts: Counts(live: 4, needsYou: 2)), loaded: base)
        #expect(a == .page(base: base))
        // new counts are the same content: nothing reloads
        #expect(a == b)
        #expect(panelContent(for: .connected(base: other, counts: Counts(live: 0, needsYou: 0)), loaded: base) == .page(base: other))
    }

    @Test func lookingKeepsAPageAlreadyHeld() {
        #expect(panelContent(for: .connecting, loaded: nil) == .connecting)
        #expect(panelContent(for: .connecting, loaded: base) == .page(base: base))
    }

    @Test func noServerIsTheNativeStateWhateverIsLoaded() {
        #expect(panelContent(for: .notRunning, loaded: nil) == .notRunning)
        #expect(panelContent(for: .notRunning, loaded: base) == .notRunning)
    }
}
