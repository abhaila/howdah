// HOW-150: the pure parts, over JSON RECORDED from the real endpoints (Fixtures/, see
// mac/README.md for how they were recorded).
import Foundation
import Testing
@testable import HowdahBarCore

func fixture(_ name: String) throws -> Data {
    let url = try #require(Bundle.module.url(forResource: "Fixtures/\(name)", withExtension: nil))
    return try Data(contentsOf: url)
}

/// What a JSON reader with no model says about the same bytes.
func rawRows(_ name: String) throws -> [[String: Any]] {
    try #require(JSONSerialization.jsonObject(with: fixture(name)) as? [[String: Any]])
}

@Suite struct LocatorTests {
    let home = URL(fileURLWithPath: "/h")

    func files(_ files: [String: String]) -> (URL) -> Data? {
        { url in files[url.lastPathComponent].map { Data($0.utf8) } }
    }

    @Test func aLiveServerRecordWins() {
        let read = files([
            "server.json": #"{"base":"http://127.0.0.1:5123","pid":42,"started_at":"2026-12-15T07:55:54.785Z"}"#,
            "config.json": #"{"viewerBase":"http://localhost:6000"}"#,
        ])
        let found = locateServer(home: home, pidAlive: { $0 == 42 }, read: read)
        #expect(found == ServerLocation(base: URL(string: "http://127.0.0.1:5123")!, source: .serverRecord))
    }

    @Test func aDeadPidFallsToViewerBase() {
        let read = files([
            "server.json": #"{"base":"http://127.0.0.1:5123","pid":42}"#,
            "config.json": #"{"viewerBase":"http://localhost:6000/","workspaces":{}}"#,
        ])
        let found = locateServer(home: home, pidAlive: { _ in false }, read: read)
        #expect(found == ServerLocation(base: URL(string: "http://localhost:6000")!, source: .viewerBase))
    }

    @Test func nothingUsableFallsToTheDefault() {
        #expect(locateServer(home: home, pidAlive: { _ in true }, read: files([:])).base.absoluteString == "http://127.0.0.1:4711")
        let noBase = locateServer(home: home, pidAlive: { _ in true }, read: files(["config.json": #"{"chime":true}"#]))
        #expect(noBase == ServerLocation(base: defaultServerBase, source: .fallback))
    }

    @Test func anAddressTheServerWouldRefuseIsSkipped() {
        let read = files([
            "server.json": #"{"base":"http://192.168.1.4:5123","pid":42}"#,
            "config.json": #"{"viewerBase":"https://howdah.example.com"}"#,
        ])
        #expect(locateServer(home: home, pidAlive: { _ in true }, read: read).source == .fallback)
        #expect(loopbackBase("http://localhost:4711") != nil)
        #expect(loopbackBase("http://127.0.0.1:4711/") != nil)
        #expect(loopbackBase("http://127.0.0.1:4711/x") == nil)
        #expect(loopbackBase("http://127.0.0.1") == nil)
        #expect(loopbackBase("http://localhost.evil.com:4711") == nil)
    }

    @Test func aTornServerRecordIsSkipped() {
        let read = files([
            "server.json": #"{"base":"http://127.0.0.1:51"#,
            "config.json": #"{"viewerBase":"http://localhost:6000"}"#,
        ])
        #expect(locateServer(home: home, pidAlive: { _ in true }, read: read).source == .viewerBase)
    }

    @Test func theRecordedServerRecordDecodes() throws {
        let record = try #require(decodeServerRecord(fixture("server.json")))
        #expect(loopbackBase(record.base) != nil)
        #expect(record.pid > 0)
    }

    @Test func thePidCheckTellsThisProcessFromNone() {
        #expect(processIsAlive(getpid()))
        #expect(processIsAlive(1)) // launchd: alive, and not ours (EPERM)
        #expect(!processIsAlive(Int32.max - 1))
    }
}

@Suite struct DecoderTests {
    @Test func runsDecodeAndKeepTheServersWords() throws {
        let raw = try rawRows("runs.json")
        let runs = try decodeRuns(fixture("runs.json"))
        #expect(runs.count == raw.count)
        #expect(!runs.isEmpty)
        for (run, row) in zip(runs, raw) {
            #expect(run.id == row["id"] as? String)
            #expect(run.status == row["status"] as? String)
            #expect(run.stage == row["stage"] as? String)
            #expect(run.ending == row["ending"] as? String)
        }
    }

    @Test func attentionDecodes() throws {
        let raw = try rawRows("attention.json")
        let items = try decodeAttention(fixture("attention.json"))
        #expect(items.map(\.id) == raw.map { $0["id"] as? String })
        #expect(!items.isEmpty)
    }

    @Test func anUnknownStatusAndExtraFieldsStillDecode() throws {
        let runs = try decodeRuns(Data(#"[{"id":"r1","status":"levitating","ending":null,"new_field":{"a":[1]}},{"id":"r2","ending":"merged"}]"#.utf8))
        #expect(runs.map(\.id) == ["r1", "r2"])
        #expect(runs[0].status == "levitating")
        #expect(Counts(runs: runs, attention: []).live == 1)
    }

    @Test func aBodyThatIsNotTheListThrows() {
        #expect(throws: (any Error).self) { try decodeRuns(Data("<html>".utf8)) }
        #expect(throws: (any Error).self) { try decodeAttention(Data(#"{"error":"no"}"#.utf8)) }
    }

    @Test func countsAreTheFixturesOwn() throws {
        let rawRuns = try rawRows("runs.json")
        let live = rawRuns.filter { $0["ending"] is NSNull || $0["ending"] == nil }.count
        let counts = Counts(runs: try decodeRuns(fixture("runs.json")), attention: try decodeAttention(fixture("attention.json")))
        #expect(counts.live == live)
        #expect(live > 0 && live < rawRuns.count) // the fixture has both kinds
        #expect(counts.needsYou == (try rawRows("attention.json")).count)
    }

    @Test func theWords() {
        #expect(Counts(live: 3, needsYou: 0).title == "Howdah 3")
        #expect(Counts(live: 3, needsYou: 1).title == "Howdah 3 · 1 needs you")
        #expect(Counts(live: 1, needsYou: 2).sentence == "1 live run, 2 need you")
        #expect(Counts(live: 0, needsYou: 0).sentence == "0 live runs")
    }
}

@Suite struct BoardEventTests {
    @Test func theRecordedStreamParsesAtEveryByteBoundary() throws {
        let bytes = try fixture("board-events.txt")
        var whole = BoardEventParser()
        let expected = whole.feed(bytes)
        #expect(!expected.isEmpty)
        #expect(expected.allSatisfy { !$0.isEmpty })
        for cut in 0...bytes.count {
            var parser = BoardEventParser()
            let got = parser.feed(bytes.prefix(cut)) + parser.feed(bytes.dropFirst(cut))
            #expect(got == expected, "split at byte \(cut)")
        }
        var byByte = BoardEventParser()
        #expect(bytes.flatMap { byByte.feed(Data([$0])) } == expected)
    }

    @Test func commentsAndMalformedLinesAreIgnored() {
        var parser = BoardEventParser()
        let text = ": connected\n\ndata: {\"changed\":[\"a\",\"b\"]}\r\n\r\ndata: not json\n\nevent: x\ndata: {\"other\":1}\n\ndata:{\"changed\":[\"c\"]}\n\ndata: {\"changed\":[\"unfinished\"]}"
        #expect(parser.feed(Data(text.utf8)) == [["a", "b"], ["c"]])
        #expect(parser.feed(Data("\n".utf8)) == [["unfinished"]])
    }
}

@Suite struct PresenceTests {
    let t0 = Date(timeIntervalSince1970: 1_000_000)

    @Test func launchWithNoServerIsNotRunningAtTenSeconds() {
        let presence = Presence(launchedAt: t0)
        #expect(presence.status(at: t0) == .connecting)
        #expect(presence.status(at: t0.addingTimeInterval(9.999)) == .connecting)
        #expect(presence.status(at: t0.addingTimeInterval(10)) == .notRunning)
    }

    @Test func tenSecondsCountFromTheLastAnswer() {
        var presence = Presence(launchedAt: t0)
        presence.contact(at: t0.addingTimeInterval(4))
        #expect(presence.status(at: t0.addingTimeInterval(13.999)) == .reachable)
        #expect(presence.status(at: t0.addingTimeInterval(14)) == .notRunning)
        #expect(presence.deadline == t0.addingTimeInterval(14))
    }

    @Test func anAnswerBringsItBack() {
        var presence = Presence(launchedAt: t0)
        #expect(presence.status(at: t0.addingTimeInterval(60)) == .notRunning)
        presence.contact(at: t0.addingTimeInterval(61))
        #expect(presence.status(at: t0.addingTimeInterval(61)) == .reachable)
    }

    @Test func backoffDoublesToItsCapAndResets() {
        var backoff = Backoff()
        #expect((0..<6).map { _ in backoff.next() } == [0.5, 1, 2, 4, 5, 5])
        backoff.reset()
        #expect(backoff.next() == 0.5)
    }
}
