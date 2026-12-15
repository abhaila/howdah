// HOW-157: which screen has a notch. NSScreen's own facts (safeAreaInsets.top and the two
// auxiliary areas beside the notch) are handed to HowdahBarCore/Notch.swift, which decides.
//
// `-fakeNotch YES` gives the menu-bar screen a 32pt safe area with no auxiliary areas, which
// the core reads as a centred 200pt notch: the way to check the notch on a Mac without one.
import AppKit
import HowdahBarCore

@MainActor
enum NotchScreen {
    static var faked: Bool { UserDefaults.standard.bool(forKey: "fakeNotch") }

    static var facts: [NotchScreenFacts] {
        let screens = NSScreen.screens
        return screens.enumerated().map { index, screen in
            // the first screen is the one with the menu bar
            if faked, index == 0 { return NotchScreenFacts(frame: screen.frame, safeTop: 32) }
            return NotchScreenFacts(
                frame: screen.frame,
                safeTop: Double(screen.safeAreaInsets.top),
                left: screen.auxiliaryTopLeftArea,
                right: screen.auxiliaryTopRightArea)
        }
    }

    /// Is there a notch to show asks from, whatever the setting says.
    static var available: Bool { panelStyle(setting: true, screens: facts) != .menuBar }
}
