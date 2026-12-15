// HOW-157: the notch variant's decisions. The screen facts are a 14-inch MacBook Pro's
// (1512 x 982 points, a 32pt safe area, the notch between the two auxiliary areas).
import Foundation
import Testing
@testable import HowdahBarCore

private let screen = CGRect(x: 0, y: 0, width: 1512, height: 982)
private let notched = NotchScreenFacts(
    frame: screen, safeTop: 32,
    left: CGRect(x: 0, y: 950, width: 663, height: 32),
    right: CGRect(x: 849, y: 950, width: 663, height: 32))
private let plain = NotchScreenFacts(frame: CGRect(x: 1512, y: 0, width: 1920, height: 1080), safeTop: 0)

@Suite struct NotchRectTests {
    @Test func theNotchLiesBetweenTheTwoAuxiliaryAreas() {
        #expect(notchRect(notched) == CGRect(x: 663, y: 950, width: 186, height: 32))
    }

    @Test func aScreenWithNoSafeAreaHasNoNotch() {
        #expect(notchRect(plain) == nil)
        #expect(notchRect(NotchScreenFacts(frame: screen, safeTop: -1)) == nil)
        #expect(notchRect(NotchScreenFacts(frame: screen, safeTop: .nan)) == nil)
        #expect(notchRect(NotchScreenFacts(frame: .zero, safeTop: 32)) == nil)
    }

    @Test func withoutAuxiliaryAreasItIsCentredAtTheFallbackWidth() {
        let rect = notchRect(NotchScreenFacts(frame: screen, safeTop: 32))
        #expect(rect == CGRect(x: 656, y: 950, width: 200, height: 32))
        // areas that leave no gap are not believed
        var odd = notched
        odd.right = CGRect(x: 600, y: 950, width: 100, height: 32)
        #expect(notchRect(odd) == rect)
    }
}

@Suite struct PanelStyleTests {
    @Test func theNotchNeedsTheSettingAndANotch() {
        let place = NotchPlace(rect: CGRect(x: 663, y: 950, width: 186, height: 32), screen: screen)
        #expect(panelStyle(setting: true, screens: [notched]) == .notch(place))
        #expect(panelStyle(setting: false, screens: [notched]) == .menuBar)
        #expect(panelStyle(setting: true, screens: [plain]) == .menuBar)
        #expect(panelStyle(setting: true, screens: []) == .menuBar)
    }

    @Test func theNotchedScreenIsFoundAmongOthers() {
        guard case .notch(let place) = panelStyle(setting: true, screens: [plain, notched]) else {
            Issue.record("no notch found")
            return
        }
        #expect(place.screen == screen)
    }

    @Test func theLogNames() {
        #expect(PanelStyle.menuBar.logName == "menu-bar")
        #expect(panelStyle(setting: true, screens: [notched]).logName == "notch")
    }
}

@Suite struct NotchPanelFrameTests {
    let place = NotchPlace(rect: CGRect(x: 663, y: 950, width: 186, height: 32), screen: screen)

    @Test func itHangsFromTheTopOfTheScreenCentredOnTheNotch() {
        let frame = notchPanelFrame(place, content: 300)
        #expect(frame.maxY == screen.maxY)
        #expect(frame.midX == place.rect.midX)
        #expect(Double(frame.width) == panelWidth)
        // the page starts under the notch
        #expect(frame.height == 332)
    }

    @Test func theHeightIsHeldBetweenTheMinimumAndTheRoom() {
        #expect(Double(notchPanelFrame(place, content: 10).height) == 32 + panelMinHeight)
        #expect(Double(notchPanelFrame(place, content: 5000).height) == 32 + panelMaxHeight)
        let short = NotchPlace(rect: CGRect(x: 300, y: 368, width: 200, height: 32), screen: CGRect(x: 0, y: 0, width: 800, height: 400))
        let frame = notchPanelFrame(short, content: 5000)
        #expect(Double(frame.height) == 392)
        #expect(frame.minY >= 0)
    }

    @Test func itStaysInsideTheScreen() {
        let narrow = NotchPlace(rect: CGRect(x: 0, y: 368, width: 100, height: 32), screen: CGRect(x: 0, y: 0, width: 800, height: 400))
        #expect(notchPanelFrame(narrow, content: 200).minX == 0)
        let right = NotchPlace(rect: CGRect(x: 700, y: 368, width: 100, height: 32), screen: CGRect(x: 0, y: 0, width: 800, height: 400))
        #expect(notchPanelFrame(right, content: 200).maxX == 800)
    }
}

@Suite struct NotchAsksTests {
    /// one step with everything in favour of opening
    func step(_ asks: inout NotchAsks, _ listed: [String], enabled: Bool = true, away: Bool = false,
              viewerFocused: Bool = false, panelOpen: Bool = false) -> Bool {
        asks.step(listed: listed, enabled: enabled, away: away, viewerFocused: viewerFocused, panelOpen: panelOpen)
    }

    @Test func whatWasWaitingAtLaunchOpensNothing() {
        var asks = NotchAsks()
        #expect(!step(&asks, ["a", "b"]))
        #expect(!step(&asks, ["a", "b"]))
    }

    @Test func aNewAskOpensOnce() {
        var asks = NotchAsks()
        _ = step(&asks, ["a"])
        #expect(step(&asks, ["a", "b"]))
        #expect(!step(&asks, ["a", "b"]))
        // an answered ask opens nothing; the same id raised again is a new ask
        #expect(!step(&asks, ["a"]))
        #expect(step(&asks, ["a", "b"]))
    }

    @Test func theFirstAskAfterAnEmptyListOpens() {
        var asks = NotchAsks()
        _ = step(&asks, [])
        #expect(step(&asks, ["a"]))
    }

    @Test func anAskBehindALockedScreenIsHeldUntilReturn() {
        var asks = NotchAsks()
        _ = step(&asks, [])
        #expect(!step(&asks, ["a"], away: true))
        #expect(!step(&asks, ["a"], away: true))
        #expect(step(&asks, ["a"]))
        #expect(!step(&asks, ["a"]))
    }

    @Test func aHeldAskAnsweredElsewhereOpensNothingOnReturn() {
        var asks = NotchAsks()
        _ = step(&asks, [])
        #expect(!step(&asks, ["a"], away: true))
        #expect(!step(&asks, [], away: true))
        #expect(!step(&asks, []))
    }

    @Test func anAskOverAFocusedViewerIsConsumed() {
        var asks = NotchAsks()
        _ = step(&asks, [])
        #expect(!step(&asks, ["a"], viewerFocused: true))
        #expect(!step(&asks, ["a"]))
    }

    @Test func nothingOpensOverAnOpenPanel() {
        var asks = NotchAsks()
        _ = step(&asks, [])
        #expect(!step(&asks, ["a"], panelOpen: true))
        #expect(!step(&asks, ["a"]))
    }

    @Test func withTheNotchOffNothingOpensAndNothingIsKeptForLater() {
        var asks = NotchAsks()
        _ = step(&asks, [], enabled: false)
        #expect(!step(&asks, ["a"], enabled: false))
        #expect(!step(&asks, ["a"]))
        #expect(step(&asks, ["a", "b"]))
    }

    @Test func resetForgetsTheBaseline() {
        var asks = NotchAsks()
        _ = step(&asks, [])
        asks.reset()
        #expect(!step(&asks, ["a"]))
        #expect(asks != NotchAsks())
    }
}

@Suite struct NotchKeyTests {
    @Test func theHotkeyGivesAnOpenNotchTheKeysBeforeItClosesIt() {
        #expect(notchKeyAction(isKey: false) == .focus)
        #expect(notchKeyAction(isKey: true) == .close)
    }
}

/// Done when 2: the notch feeds the SAME PanelPresence, which knows nothing of where the
/// panel sits. Open from the notch behind a lock, a sleeping display or a screensaver is not shown.
@Suite struct NotchShownTests {
    @Test func theNotchIsShownOnlyWhileOpenOnAnAwakeUnlockedScreen() {
        var presence = PanelPresence()
        presence.page = true
        #expect(!presence.shown)
        // PanelController sets `open` the same way whatever the style
        presence.open = true
        #expect(presence.shown)
        for away in [\PanelPresence.locked, \PanelPresence.displayAsleep, \PanelPresence.screensaver] {
            var hidden = presence
            hidden[keyPath: away] = true
            #expect(!hidden.shown)
        }
    }
}
