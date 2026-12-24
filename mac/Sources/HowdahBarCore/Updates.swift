// HOW-162: Sparkle is wired in but OFF until it is configured. build-app.sh writes `SUFeedURL`
// and `SUPublicEDKey` into Info.plist only when both are given (repo vars in CI), so a build
// without them has no feed to ask and no key to check an update against — and then the app
// creates no updater and shows no "Check for Updates…". This is that one decision, over the
// bundle's Info.plist dictionary.
import Foundation

public func sparkleConfigured(info: [String: Any]?) -> Bool {
    guard let info,
          let feed = info["SUFeedURL"] as? String, let url = URL(string: feed), url.scheme == "https",
          let key = info["SUPublicEDKey"] as? String, !key.trimmingCharacters(in: .whitespaces).isEmpty
    else { return false }
    return true
}
