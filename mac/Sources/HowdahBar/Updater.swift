// HOW-162: the Sparkle updater, created only when this build is configured for it
// (HowdahBarCore/Updates.swift: a feed URL and a public key in Info.plist). Without them there
// is no updater and no menu item: an unconfigured Sparkle would ask a feed that does not exist.
//
// Sparkle checks the update's EdDSA signature against SUPublicEDKey before installing it, so the
// key in the bundle is the trust anchor; the matching private key exists only as a repo secret.
import AppKit
import HowdahBarCore
import Sparkle

@MainActor
final class Updater: NSObject {
    private let controller: SPUStandardUpdaterController

    /// nil when this build carries no feed or no key.
    static func makeIfConfigured() -> Updater? {
        guard sparkleConfigured(info: Bundle.main.infoDictionary) else {
            log("updates off (no SUFeedURL/SUPublicEDKey in this build)")
            return nil
        }
        return Updater()
    }

    private override init() {
        controller = SPUStandardUpdaterController(startingUpdater: true, updaterDelegate: nil, userDriverDelegate: nil)
        super.init()
        log("updates on feed=\(Bundle.main.object(forInfoDictionaryKey: "SUFeedURL") as? String ?? "")")
    }

    func menuItem() -> NSMenuItem {
        let item = NSMenuItem(title: "Check for Updates…", action: #selector(SPUStandardUpdaterController.checkForUpdates(_:)), keyEquivalent: "")
        item.target = controller
        return item
    }
}
