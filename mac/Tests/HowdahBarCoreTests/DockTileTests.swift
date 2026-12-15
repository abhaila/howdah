// HOW-154: the Dock tile's plan, held against the ticket's sentences ("the badge matches the
// nav count"; live runs as dots in their stage lanes; each can be switched off), and the
// tile's own colours and mark held against the viewer's files.
import Foundation
import Testing
@testable import HowdahBarCore

private func feed(_ runs: [RunSummary], _ attention: [InboxItem] = [], colours: Bool = true) throws -> SwarmFeed {
    SwarmFeed(runs: runs, attention: attention, colours: colours ? try decodeTokens(fixture("tokens.json")) : nil, dials: SwarmDials())
}

@Suite struct DockBadgeTests {
    /// The nav shows `GET /api/attention`'s length (web/app/main.tsx `setWaiting(i.length)`).
    @Test func theBadgeIsTheLengthOfTheAttentionList() throws {
        let runs = try decodeRuns(fixture("runs.json"))
        let attention = try decodeAttention(fixture("attention.json"))
        #expect(!attention.isEmpty)
        let plan = DockTilePlan.make(feed: try feed(runs, attention), counts: Counts(runs: runs, attention: attention), showDots: true, showBadge: true)
        #expect(plan.badge == String(try rawRows("attention.json").count))
        #expect(try repoFile("web/app/main.tsx").contains("setWaiting(i.length)"))
    }

    @Test func noBadgeAtZeroSwitchedOffOrNotConnected() throws {
        let one = [run("a", "needs-input")]
        let asking = [asked("a")]
        #expect(DockTilePlan.make(feed: try feed(one, asking), counts: Counts(live: 1, needsYou: 1), showDots: true, showBadge: true).badge == "1")
        #expect(DockTilePlan.make(feed: try feed(one, asking), counts: Counts(live: 1, needsYou: 3), showDots: false, showBadge: true).badge == "3")
        #expect(DockTilePlan.make(feed: try feed(one), counts: Counts(live: 1, needsYou: 0), showDots: true, showBadge: true).badge == nil)
        #expect(DockTilePlan.make(feed: try feed(one, asking), counts: Counts(live: 1, needsYou: 1), showDots: true, showBadge: false).badge == nil)
        // connecting, or Howdah isn't running: the last count is not shown as if it were now
        #expect(DockTilePlan.make(feed: nil, counts: nil, showDots: true, showBadge: true) == .empty)
    }
}

@Suite struct DockDotsTests {
    @Test func aDotPerLiveRunInItsStageLane() throws {
        let runs = [
            run("a", "running", stage: "plan"), run("b", "running", stage: "build"), run("c", "queued", stage: "build"),
            run("d", "needs-input", stage: "review"), run("e", "waiting", stage: "publish"),
            run("gone", "succeeded", stage: "done", ending: "merged"),
        ]
        let plan = DockTilePlan.make(feed: try feed(runs), counts: Counts(runs: runs, attention: []), showDots: true, showBadge: true)
        #expect(plan.dots.map(\.lane) == [0, 1, 1, 2, 3])
        #expect(plan.dots.map(\.slot) == [0, 0, 1, 0, 0])
        #expect(plan.dots.map(\.colour) == [.running, .running, .queued, .attention, .waiting])
        #expect(plan.dots[3].halo == .attentionBorder)
        #expect(plan.logLine == "dock badge=none dots=5 amber=1")
    }

    /// The run turns amber on the tile when the attention list names it, as in the menu bar.
    @Test func aListedRunIsAmber() throws {
        let runs = [run("a", "running"), run("b", "running")]
        let plan = DockTilePlan.make(feed: try feed(runs, [asked("b")]), counts: Counts(runs: runs, attention: [asked("b")]), showDots: true, showBadge: true)
        #expect(plan.dots.map(\.colour) == [.running, .attention])
        #expect(plan.badge == "1")
    }

    @Test func nothingOnTheTileMoves() throws {
        let runs = [run("a", "running"), run("b", "needs-input")]
        let plan = DockTilePlan.make(feed: try feed(runs), counts: Counts(runs: runs, attention: []), showDots: true, showBadge: true)
        #expect(!plan.swarm.moves)
        #expect(plan.swarm.transition == .none)
    }

    @Test func noDotsSwitchedOffWithoutColoursOrNotConnected() throws {
        let runs = [run("a", "running"), run("b", "needs-input")]
        let counts = Counts(live: 2, needsYou: 1)
        #expect(DockTilePlan.make(feed: try feed(runs), counts: counts, showDots: false, showBadge: true).dots.isEmpty)
        // the badge needs no colour of the server's, so it stays
        let plain = DockTilePlan.make(feed: try feed(runs, colours: false), counts: counts, showDots: true, showBadge: true)
        #expect(plain.dots.isEmpty)
        #expect(plain.badge == "1")
        #expect(DockTilePlan.make(feed: try feed(runs), counts: nil, showDots: true, showBadge: true).dots.isEmpty)
    }

    @Test func manyRunsAreTheMenuBarsDotsAndCluster() throws {
        let stages = ["plan", "build", "review", "publish", "done"]
        let runs = (0..<20).map { run(String(format: "r%02d", $0), $0 < 2 ? "needs-input" : "running", stage: stages[$0 % 5]) }
        let plan = DockTilePlan.make(feed: try feed(runs), counts: Counts(live: 20, needsYou: 2), showDots: true, showBadge: true)
        #expect(plan.dots.filter { $0.count == 1 }.count == 8)
        #expect(plan.dots.filter { $0.count > 1 }.map(\.count) == [12])
        #expect(plan.dots.filter { $0.colour == .attention }.count == 2)
        #expect(plan.badge == "2")
    }

    /// A lane has room for six; the badge still counts every ask.
    @Test func aCrowdedLaneDrawsOnlyWhatFits() throws {
        let runs = (0..<12).map { run(String(format: "r%02d", $0), "needs-input", stage: "review") }
        let plan = DockTilePlan.make(feed: try feed(runs), counts: Counts(live: 12, needsYou: 12), showDots: true, showBadge: true)
        #expect(plan.dots.count == DockTilePlan.laneRoom)
        #expect(plan.dots.allSatisfy { $0.lane == 2 && $0.slot < DockTilePlan.laneRoom })
        #expect(plan.badge == "12")
    }

    @Test func aDotKeepsItsSlotWhileItsRunStaysInItsStage() throws {
        let before = DockTilePlan.make(feed: try feed([run("a", "running"), run("b", "running")]), counts: Counts(live: 2, needsYou: 0), showDots: true, showBadge: true)
        let after = DockTilePlan.make(feed: try feed([run("b", "running")]), counts: Counts(live: 1, needsYou: 0), showDots: true, showBadge: true, previous: before)
        #expect(after.dots.map(\.slot) == [1])
    }
}

@Suite struct DockTileLookTests {
    private func darkHalf(of token: String, in sheet: String) throws -> String {
        let line = try #require(sheet.split(separator: "\n").first { $0.trimmingCharacters(in: .whitespaces).hasPrefix("\(token):") })
        let dark = try #require(line.split(separator: ",").dropFirst().first)
        return String(dark.trimmingCharacters(in: .whitespaces).prefix(7))
    }

    @Test func theTilesColoursAreTheViewers() throws {
        let sheet = try repoFile("web/public/tokens.css")
        // `--night` once the design names it (HOW-159), `--bg`'s dark half until then
        let night = sheet.contains("\n  --night:") ? try #require(sheet.split(separator: "\n").first { $0.contains("--night:") }.map { String($0.drop { $0 != "#" }.prefix(7)) }) : try darkHalf(of: "--bg", in: sheet)
        #expect(night.lowercased() == dockNightHex.lowercased())
        #expect(parseHex(dockNightHex) != nil)
        #expect(parseHex(dockMarkInkHex) != nil)
        #expect(parseHex(dockMarkEyeHex) != nil)
        let logo = try repoFile("web/public/logo.svg")
        #expect(logo.contains("fill=\"\(dockMarkEyeHex)\""))
        #expect(logo.contains("<circle cx=\"\(Int(dockMarkEye.x))\" cy=\"\(Int(dockMarkEye.y))\" r=\"\(Int(dockMarkEye.radius))\""))
        #expect(logo.contains("stroke-width=\"\(dockMarkStroke)\""))
        #expect(logo.contains("viewBox=\"0 0 \(Int(dockMarkBox)) \(Int(dockMarkBox))\""))
    }

    @Test func theMarkIsTheLogosOwnPath() throws {
        let logo = try repoFile("web/public/logo.svg")
        let start = try #require(logo.range(of: " d=\""))
        let rest = logo[start.upperBound...]
        let d = rest[..<(try #require(rest.firstIndex(of: "\"")))]
        #expect(d.split(whereSeparator: { $0.isWhitespace }).joined(separator: " ") == dockMarkPath)
        let segments = try #require(parseMarkPath(dockMarkPath))
        #expect(segments.count == 10)
        #expect(segments.first == .move(MarkPoint(x: 52, y: 46)))
        #expect(segments.last == .curve(MarkPoint(x: 13, y: 56), MarkPoint(x: 18, y: 56), to: MarkPoint(x: 19, y: 52)))
    }

    @Test func aPathItCannotReadIsNoMark() {
        #expect(parseMarkPath("") == nil)
        #expect(parseMarkPath("M 1") == nil)
        #expect(parseMarkPath("M 1 2 Q 3 4 5 6") == nil)
        #expect(parseMarkPath("M 1 2 L x 4") == nil)
    }
}
