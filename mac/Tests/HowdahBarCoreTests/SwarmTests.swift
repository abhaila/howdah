// HOW-151: the swarm's pure half. The plan is held against the ticket's own sentences, the
// dials against the repo's `web/public/motion/swarm.json` (the file the web swarm reads), the
// colours against what `GET /api/tokens` answers, and the feed against a transport the test
// controls.
import Foundation
import Testing
@testable import HowdahBarCore

/// The dial file itself, from the checkout this test was built in: not a copy, so the Swift
/// defaults cannot drift from it unnoticed.
func repoSwarmJSON(file: String = #filePath) throws -> Data {
    let root = URL(fileURLWithPath: file).deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent()
    return try Data(contentsOf: root.appendingPathComponent("web/public/motion/swarm.json"))
}

func run(_ id: String, _ status: String, stage: String? = "build", ending: String? = nil) -> RunSummary {
    RunSummary(id: id, name: nil, status: status, stage: stage, ending: ending)
}

func asked(_ run: String) -> InboxItem { InboxItem(id: "\(run):step:1", run: run, href: nil) }

/// `count` live runs named r00, r01, …: the calm statuses in turn, and the given ones asking.
func crowd(_ count: Int, asking: Set<Int> = []) -> [RunSummary] {
    let calm = ["running", "queued", "waiting"]
    return (0..<count).map { i in
        run(String(format: "r%02d", i), asking.contains(i) ? "needs-input" : calm[i % 3], stage: ["plan", "build", "review", "publish"][i % 4])
    }
}

func plan(_ runs: [RunSummary], attention: [InboxItem] = [], dials: SwarmDials = SwarmDials(), _ conditions: SwarmConditions = SwarmConditions(), previous: SwarmPlan? = nil) -> SwarmPlan {
    SwarmPlan.make(runs: runs, attention: attention, dials: dials, conditions: conditions, previous: previous)
}

@Suite struct SwarmPlanTests {
    let dials = SwarmDials()

    @Test func twentyRunsAndTwoAsksAreEightDotsAClusterAndTheTwoAmberDotsApart() {
        let made = plan(crowd(20, asking: [7, 15]))
        let dots = made.marks.filter { $0.kind == .run }
        #expect(dots.count == 8)
        #expect(made.marks.filter { $0.kind == .cluster }.count == 1)
        #expect(made.cluster?.count == 12)
        #expect(dots.count - 2 + (made.cluster?.count ?? 0) + 2 == 20)

        #expect(made.amber.map(\.id) == ["r07", "r15"])
        for mark in made.amber {
            #expect(mark.kind == .run)
            #expect(mark.count == 1)
            #expect(mark.halo == .attentionBorder)
            #expect(mark.motion == .breathing)
            #expect(mark.scale == dials.attentionScale)
            #expect(mark.alpha == 1)
        }
        #expect(made.cluster?.colour == .running)
        #expect(made.cluster?.halo == nil)
        #expect(made.logLine == "swarm dots=8 cluster=12 amber=2 drift=on")
        // no two marks share a place
        #expect(Set(made.marks.map { "\($0.stage.rawValue)/\($0.slot)" }).count == made.marks.count)
    }

    @Test func atOrUnderMaxDotsNothingMerges() {
        for count in [1, 7, 8] {
            let made = plan(crowd(count, asking: [0]))
            #expect(made.marks.count == count)
            #expect(made.cluster == nil)
        }
    }

    @Test func oneRunOverIsAClusterOfTwoNeverOfOne() {
        let made = plan(crowd(9))
        #expect(made.marks.filter { $0.kind == .run }.count == 7)
        #expect(made.cluster?.count == 2)
        // the dots are the first by id, so a refresh does not reshuffle them
        #expect(made.marks.filter { $0.kind == .run }.map(\.id) == (0..<7).map { String(format: "r%02d", $0) })
    }

    @Test func anAskingRunIsNeverMerged() {
        // more asks than dots: every one keeps its own, and the calm runs are the cluster
        let made = plan(crowd(14, asking: Set(0..<10)))
        #expect(made.amber.count == 10)
        #expect(made.amber.allSatisfy { $0.kind == .run && $0.count == 1 })
        #expect(made.cluster?.count == 4)
        #expect(made.marks.count == 11)

        // one calm run left over is a dot, not a cluster of one
        let one = plan(crowd(11, asking: Set(0..<10)))
        #expect(one.cluster == nil)
        #expect(one.marks.count == 11)
    }

    @Test func theClusterIsSizedByItsCount() {
        let small = plan(crowd(9)).cluster
        let large = plan(crowd(30)).cluster
        let huge = plan(crowd(300)).cluster
        #expect(small!.scale >= dials.clusterScale)
        #expect(large!.scale > small!.scale)
        #expect(huge!.scale == dials.clusterScale * 1.4)
    }

    @Test func onlyLiveRunsOfTheFourStatusesGetADot() {
        let rows = [
            run("a", "running"), run("b", "queued"), run("c", "waiting"), run("d", "needs-input"),
            run("e", "done", ending: "merged"), run("f", "failed-recoverable", ending: "failed"),
            run("g", "running", ending: "failed"), run("h", "something-new"), run("a", "running"),
            RunSummary(id: "i", name: nil, status: nil, stage: nil, ending: nil),
        ]
        // an ended run that is still in the inbox gets no dot either
        let made = plan(rows, attention: [asked("f")])
        #expect(made.marks.map(\.id) == ["a", "b", "c", "d"])
        #expect(made.marks.map(\.colour) == [.running, .queued, .waiting, .attention])
    }

    @Test func runningDriftsQueuedAndWaitingAreStill() {
        let made = plan([run("a", "running"), run("b", "queued"), run("c", "waiting")])
        #expect(made.marks.map(\.motion) == [.drift(speed: 1), .still, .still])
        #expect(made.marks.allSatisfy { $0.alpha == 1 && $0.scale == 1 && $0.halo == nil })
        #expect(made.transition == .animated)
    }

    @Test func whileOneAsksTheOthersDimAndSlow() {
        let made = plan(crowd(12, asking: [3]))
        for mark in made.marks where mark.colour != .attention {
            #expect(mark.alpha == dials.dimAlpha)
            if mark.colour == .running { #expect(mark.motion == .drift(speed: dials.dimSpeed)) }
        }
        #expect(made.cluster?.motion == .drift(speed: dials.dimSpeed))
    }

    @Test func aRunTheInboxListsIsAmberBeforeItsRowSaysSo() {
        // the attention poll is every 5 seconds; the run list may be up to 60 seconds old
        let made = plan([run("a", "running"), run("b", "running")], attention: [asked("b")])
        #expect(made.amber.map(\.id) == ["b"])
        #expect(made.marks[1].motion == .breathing)
        #expect(made.marks[0].alpha == dials.dimAlpha)
        #expect(Timing().attentionEvery == 5)
    }

    @Test func withReduceMotionNothingDriftsOrBreathesAndChangesAreFades() {
        let made = plan(crowd(20, asking: [7, 15]), SwarmConditions(reduceMotion: true))
        #expect(!made.moves)
        #expect(made.marks.allSatisfy { $0.motion == .still || $0.motion == .swollen })
        #expect(made.amber.allSatisfy { $0.motion == .swollen && $0.scale == dials.attentionScale })
        #expect(made.transition == .fade)
        #expect(made.logLine.hasSuffix("drift=off"))
    }

    @Test func pausedNothingIsAnimated() {
        for conditions in [SwarmConditions(lowPower: true), SwarmConditions(displayAsleep: true), SwarmConditions(locked: true)] {
            #expect(conditions.paused)
            let made = plan(crowd(20, asking: [7, 15]), conditions)
            #expect(!made.moves)
            #expect(made.transition == .none)
            // what is shown is unchanged: only the motion goes
            #expect(made.marks.count == 9)
            #expect(made.amber.count == 2)
        }
        #expect(!SwarmConditions(reduceMotion: true).paused)
    }

    @Test func noLiveRunsIsNoMarks() {
        #expect(plan([]).marks.isEmpty)
        #expect(plan([run("a", "done", ending: "finished")]).marks.isEmpty)
        #expect(!plan([]).moves)
    }

    @Test func aDotMovesOnlyWhenItsOwnRunChangesStage() {
        let first = plan([run("a", "running"), run("b", "running"), run("c", "running")])
        #expect(first.marks.map(\.slot) == [0, 1, 2])
        // a leaves: b and c stay where they are
        let second = plan([run("b", "running"), run("c", "running")], previous: first)
        #expect(second.marks.map(\.slot) == [1, 2])
        // a newcomer takes the free place
        let third = plan([run("b", "running"), run("c", "running"), run("d", "running")], previous: second)
        #expect(third.marks.map(\.slot) == [1, 2, 0])
        // c changes stage: only c has a new place
        let fourth = plan([run("b", "running"), run("c", "running", stage: "review"), run("d", "running")], previous: third)
        #expect(fourth.marks.map(\.stage) == [.build, .review, .build])
        #expect(fourth.marks.map(\.slot) == [1, 0, 0])
    }

    @Test func stagesAreTheServersFiveAndItsFallbacks() {
        #expect(["plan", "build", "review", "publish", "done"].map { SwarmStage(server: $0) } == SwarmStage.allCases)
        #expect(SwarmStage(server: nil) == .plan)
        #expect(SwarmStage(server: "a-stage-from-the-future") == .build)
    }

    @Test func aMarksPhaseIsStable() {
        #expect(SwarmPlan.phase(of: "run-1") == SwarmPlan.phase(of: "run-1"))
        #expect(SwarmPlan.phase(of: "run-1") != SwarmPlan.phase(of: "run-2"))
        #expect((0..<1).contains(SwarmPlan.phase(of: "")))
    }

    @Test func theRecordedRunListMakesAPlan() throws {
        let runs = try decodeRuns(fixture("runs.json"))
        let attention = try decodeAttention(fixture("attention.json"))
        let made = plan(runs, attention: attention)
        let live = runs.filter { $0.ending == nil && SwarmPlan.liveStatuses.contains($0.status ?? "") }
        #expect(!live.isEmpty)
        #expect(made.marks.reduce(0) { $0 + $1.count } == live.count)
        #expect(made.amber.count == live.filter { r in r.status == "needs-input" || attention.contains { $0.run == r.id } }.count)
    }
}

@Suite struct SwarmDialsTests {
    @Test func theDefaultsAreTheWebsFile() throws {
        let data = try repoSwarmJSON()
        #expect(decodeDials(data) == SwarmDials())
        // and the file does carry every dial the menu bar reads, so that is not a fallback
        let file = try #require(JSONSerialization.jsonObject(with: data) as? [String: Any])
        for key in ["maxDots", "attentionScale", "attentionMs", "breathPeriodMs", "breathDepth", "dimAlpha", "dimSpeed", "laneSpringMs", "fadeMs", "driftSpeed", "clusterScale", "replaySpeed"] {
            #expect(file[key] is NSNumber, "swarm.json has no \(key)")
        }
        #expect(SwarmDials().maxDots == 8)
    }

    @Test func aDialIsReadFromTheFile() {
        let dials = decodeDials(Data(#"{"maxDots": 3, "dimAlpha": 0.25, "laneSpringMs": 1200, "unknown": 9}"#.utf8))
        #expect(dials.maxDots == 3)
        #expect(dials.dimAlpha == 0.25)
        #expect(dials.laneSpringMs == 1200)
        #expect(dials.attentionMs == SwarmDials().attentionMs)
    }

    @Test func aBadValueFallsBackPerKey() {
        let dials = decodeDials(Data(#"{"maxDots": 0, "dimAlpha": -1, "attentionMs": "fast", "breathDepth": true, "fadeMs": null, "dimSpeed": 0.5}"#.utf8))
        var want = SwarmDials()
        want.dimSpeed = 0.5
        #expect(dials == want)
        for junk in ["", "[]", "not json", "3"] { #expect(decodeDials(Data(junk.utf8)) == SwarmDials()) }
    }
}

@Suite struct SwarmTokensTests {
    @Test func theFiveTokensDecodeAsPairs() throws {
        let colours = try decodeTokens(fixture("tokens.json"))
        let raw = try #require(JSONSerialization.jsonObject(with: fixture("tokens.json")) as? [String: [String: [String: String]]])
        for token in SwarmToken.allCases {
            let sent = try #require(raw["tokens"]?[token.rawValue])
            #expect(colours.pair(token).light == parseHex(try #require(sent["light"])))
            #expect(colours.pair(token).dark == parseHex(try #require(sent["dark"])))
            #expect(colours.colour(token, dark: true) == colours.pair(token).dark)
            #expect(colours.colour(token, dark: false) == colours.pair(token).light)
        }
        #expect(SwarmToken.allCases.count == 5)
    }

    @Test func aMissingOrMalformedTokenIsRefusedByName() throws {
        let body = ##"{"tokens":{"--status-running":{"light":"#4347C9","dark":"#A5A8FF"},"--status-queued":{"light":"#5E6285","dark":"#8589A6"},"--status-waiting":{"light":"#5E6285"},"--attention":{"light":"amber","dark":"#F2A93B"}}}"##
        #expect(throws: TokensError(missing: ["--status-waiting", "--attention", "--attention-border"])) {
            try decodeTokens(Data(body.utf8))
        }
        #expect(throws: (any Error).self) { try decodeTokens(Data(#"{"error":"tokens.css has no pair"}"#.utf8)) }
    }

    @Test func hexIsSixDigitsAfterAHash() {
        #expect(parseHex("#000000") == RGB(red: 0, green: 0, blue: 0))
        #expect(parseHex("#FFffFF") == RGB(red: 1, green: 1, blue: 1))
        #expect(parseHex("#F2A93B") == RGB(red: 242.0 / 255, green: 169.0 / 255, blue: 59.0 / 255))
        for bad in ["", "#FFF", "F2A93B", "#F2A93", "#F2A93BB", "#GGGGGG", "#F2A9 3B", "rgb(1,2,3)", "#F2A93é"] {
            #expect(parseHex(bad) == nil, "\(bad)")
        }
    }
}

/// The feeds a client reported, in order.
final class Feeds: @unchecked Sendable {
    private let lock = NSLock()
    private var feeds: [SwarmFeed?] = []
    func add(_ feed: SwarmFeed?) { lock.withLock { feeds.append(feed) } }
    var all: [SwarmFeed?] { lock.withLock { feeds } }
    var last: SwarmFeed? { all.last ?? nil }
}

@Suite struct SwarmFeedTests {
    let a = URL(string: "http://127.0.0.1:5001")!

    var quiet: Timing {
        var timing = Timing()
        timing.attentionEvery = 600
        timing.refreshEvery = 600
        timing.backoffFirst = 0.02
        timing.backoffCap = 0.05
        return timing
    }

    @Test func theFeedCarriesTheRowsTheColoursAndTheDials() async throws {
        let transport = try FakeTransport(up: a)
        let feeds = Feeds()
        let place = Where(a)
        let client = ServerClient(transport: transport, locate: { place.location }, timing: quiet, onChange: { _ in }, onSwarm: feeds.add)
        await client.start()
        let want = SwarmFeed(
            runs: try decodeRuns(fixture("runs.json")),
            attention: try decodeAttention(fixture("attention.json")),
            colours: try decodeTokens(fixture("tokens.json")),
            dials: decodeDials(try repoSwarmJSON())
        )
        await eventually("the whole feed") { feeds.last == want }
        // fetched once for the connection, not on every poll
        #expect(transport.count("/api/tokens") == 1)
        #expect(transport.count("/motion/swarm.json") == 1)
        await client.stop()
    }

    @Test func aRunThatStartsWaitingIsAmberWithinOneAttentionPoll() async throws {
        let transport = try FakeTransport(up: a)
        transport.serve(runs: Data(#"[{"id":"r1","status":"running","stage":"build","ending":null},{"id":"r2","status":"running","stage":"plan","ending":null}]"#.utf8), attention: Data("[]".utf8))
        var timing = quiet
        timing.attentionEvery = 0.05
        let feeds = Feeds()
        let place = Where(a)
        let client = ServerClient(transport: transport, locate: { place.location }, timing: timing, onChange: { _ in }, onSwarm: feeds.add)
        await client.start()
        await eventually("a calm feed") { feeds.last?.colours != nil }
        let calm = try #require(feeds.last)
        #expect(plan(calm.runs, attention: calm.attention).amber.isEmpty)

        // the run parks. Nothing is pushed on the board stream and the run list still says
        // "running": only the attention poll can tell.
        transport.serve(attention: Data(#"[{"id":"r2:step:1","run":"r2","href":"/run/r2#needs-input"}]"#.utf8))
        let parked = Date()
        await eventually("amber") { feeds.last.map { plan($0.runs, attention: $0.attention).amber.map(\.id) == ["r2"] } ?? false }
        #expect(Date().timeIntervalSince(parked) < 1)
        #expect(transport.count("/api/runs") == 1)
        await client.stop()
    }

    @Test func aServerWithoutTokensOrDialsStillConnects() async throws {
        let transport = try FakeTransport(up: a, look: false)
        let seen = Seen()
        let feeds = Feeds()
        let place = Where(a)
        let client = ServerClient(transport: transport, locate: { place.location }, timing: quiet, onChange: seen.add, onSwarm: feeds.add)
        await client.start()
        await eventually("connected") { seen.last != nil && feeds.last != nil }
        try await Task.sleep(for: .milliseconds(100))
        guard case .connected = seen.last else { Issue.record("not connected: \(String(describing: seen.last))"); return }
        #expect(seen.all.count == 1)
        #expect(feeds.last?.colours == nil)
        #expect(feeds.last?.dials == SwarmDials())
        await client.stop()
    }

    @Test func theFeedIsNilOnceTheServerIsGone() async throws {
        let transport = try FakeTransport(up: a)
        var timing = quiet
        timing.attentionEvery = 0.05
        timing.notRunningAfter = 0.3
        let seen = Seen()
        let feeds = Feeds()
        let place = Where(a)
        let client = ServerClient(transport: transport, locate: { place.location }, timing: timing, onChange: seen.add, onSwarm: feeds.add)
        await client.start()
        await eventually("a feed") { feeds.last != nil }
        transport.set(up: nil)
        await eventually("not running") { seen.last == .notRunning }
        await eventually("no feed") { feeds.all.last == .some(nil) }
        await client.stop()
    }
}
