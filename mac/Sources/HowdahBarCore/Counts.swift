// HOW-150: the two numbers the menu-bar item shows. Both are counts of rows the server sent.
import Foundation

public struct Counts: Equatable, Sendable {
    /// Runs the server calls live: `ending` is null (HOW-146). `status` is not read.
    public let live: Int
    /// The length of `GET /api/attention`, the number the viewer's nav shows.
    public let needsYou: Int

    public init(live: Int, needsYou: Int) {
        self.live = live
        self.needsYou = needsYou
    }

    public init(runs: [RunSummary], attention: [InboxItem]) {
        self.init(live: runs.filter { $0.ending == nil }.count, needsYou: attention.count)
    }

    /// The state in words, for the menu's first line and the tooltip.
    public var sentence: String {
        let runs = live == 1 ? "1 live run" : "\(live) live runs"
        return needsYou == 0 ? runs : "\(runs), \(needsYou) \(needsYou == 1 ? "needs" : "need") you"
    }

    /// The status item's title.
    public var title: String {
        needsYou == 0 ? "Howdah \(live)" : "Howdah \(live) · \(needsYou) \(needsYou == 1 ? "needs" : "need") you"
    }
}
