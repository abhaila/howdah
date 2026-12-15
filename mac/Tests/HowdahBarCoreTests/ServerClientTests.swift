// HOW-150: the loop, against a transport the test controls. Time is real but short: the
// ten-second rule itself is held exactly, with a passed-in clock, in PresenceTests.
import Foundation
import Testing
@testable import HowdahBarCore

struct Down: Error {}

/// A server that is up at one address or down, serving the recorded fixtures.
final class FakeTransport: Transport, @unchecked Sendable {
    private let lock = NSLock()
    private var up: URL?
    private var gets: [String: Int] = [:]
    private var methodsSeen = 0
    private var streams: [AsyncThrowingStream<Data, Error>.Continuation] = []
    private var runs: Data
    private var attention: Data
    /// HOW-151: nil is a server from before `/api/tokens` and `/motion/swarm.json`
    private var look: (tokens: Data, dials: Data)?

    init(up: URL?, look: Bool = true) throws {
        self.up = up
        runs = try fixture("runs.json")
        attention = try fixture("attention.json")
        self.look = look ? (try fixture("tokens.json"), try repoSwarmJSON()) : nil
    }

    func serve(runs: Data? = nil, attention: Data? = nil) {
        lock.withLock {
            if let runs { self.runs = runs }
            if let attention { self.attention = attention }
        }
    }

    func set(up base: URL?) {
        let open = lock.withLock { () -> [AsyncThrowingStream<Data, Error>.Continuation] in
            up = base
            defer { streams = [] }
            return streams
        }
        for stream in open { stream.finish(throwing: Down()) }
    }

    func count(_ path: String) -> Int { lock.withLock { gets[path] ?? 0 } }
    var openStreams: Int { lock.withLock { streams.count } }

    func push(_ text: String) {
        for stream in lock.withLock({ streams }) { stream.yield(Data(text.utf8)) }
    }

    private func serves(_ url: URL) -> Bool {
        guard let up else { return false }
        return url.absoluteString.hasPrefix(up.absoluteString + "/")
    }

    func get(_ url: URL) async throws -> Data {
        try lock.withLock {
            guard serves(url) else { throw Down() }
            gets[url.path, default: 0] += 1
            switch url.path {
            case "/api/runs": return runs
            case "/api/attention": return attention
            case "/api/tokens": if let look { return look.tokens } else { throw TransportError.status(404) }
            case "/motion/swarm.json": if let look { return look.dials } else { throw TransportError.status(404) }
            default: throw TransportError.status(404)
            }
        }
    }

    func stream(_ url: URL) -> AsyncThrowingStream<Data, Error> {
        AsyncThrowingStream { continuation in
            lock.withLock {
                guard serves(url), url.path == "/api/board/events" else {
                    continuation.finish(throwing: Down())
                    return
                }
                streams.append(continuation)
                continuation.yield(Data(": connected\n\n".utf8))
            }
        }
    }
}

/// The states a client reported, in order.
final class Seen: @unchecked Sendable {
    private let lock = NSLock()
    private var states: [ClientState] = []
    func add(_ state: ClientState) { lock.withLock { states.append(state) } }
    var all: [ClientState] { lock.withLock { states } }
    var last: ClientState? { all.last }
}

final class Where: @unchecked Sendable {
    private let lock = NSLock()
    private var base: URL
    init(_ base: URL) { self.base = base }
    func set(_ base: URL) { lock.withLock { self.base = base } }
    var location: ServerLocation { lock.withLock { ServerLocation(base: base, source: .serverRecord) } }
}

func eventually(_ what: Comment, within seconds: Double = 5, _ condition: @Sendable () -> Bool) async {
    let end = Date().addingTimeInterval(seconds)
    while Date() < end {
        if condition() { return }
        try? await Task.sleep(for: .milliseconds(10))
    }
    Issue.record("never happened: \(what)")
}

@Suite struct ServerClientTests {
    let a = URL(string: "http://127.0.0.1:5001")!
    let b = URL(string: "http://127.0.0.1:5002")!

    /// Polls far apart, so only what the test does causes a request.
    var quiet: Timing {
        var timing = Timing()
        timing.attentionEvery = 600
        timing.refreshEvery = 600
        timing.backoffFirst = 0.02
        timing.backoffCap = 0.05
        return timing
    }

    func expectedCounts() throws -> Counts {
        Counts(runs: try decodeRuns(fixture("runs.json")), attention: try decodeAttention(fixture("attention.json")))
    }

    @Test func itConnectsAndCountsWhatTheServerSent() async throws {
        let transport = try FakeTransport(up: a)
        let seen = Seen()
        let place = Where(a)
        let client = ServerClient(transport: transport, locate: { place.location }, timing: quiet, onChange: seen.add)
        await client.start()
        let want = ClientState.connected(base: a, counts: try expectedCounts())
        await eventually("connected") { seen.last == want }
        #expect(seen.all == [want])
        await client.stop()
    }

    @Test func aChangedLineRefetchesRunsOnce() async throws {
        let transport = try FakeTransport(up: a)
        let seen = Seen()
        let place = Where(a)
        let client = ServerClient(transport: transport, locate: { place.location }, timing: quiet, onChange: seen.add)
        await client.start()
        await eventually("connected") { seen.last != nil && transport.openStreams == 1 }
        #expect(transport.count("/api/runs") == 1)
        #expect(transport.count("/api/attention") == 1)

        transport.push(": a comment\n\n")
        transport.push("data: {\"chan")
        try await Task.sleep(for: .milliseconds(100))
        #expect(transport.count("/api/runs") == 1)

        transport.push("ged\":[\"run-1\"]}\n\n")
        await eventually("a refetch") { transport.count("/api/runs") == 2 }
        try await Task.sleep(for: .milliseconds(100))
        #expect(transport.count("/api/runs") == 2)
        #expect(transport.count("/api/attention") == 1)
        await client.stop()
    }

    @Test func attentionIsPolledAndBothAreRefreshed() async throws {
        let transport = try FakeTransport(up: a)
        var timing = quiet
        timing.attentionEvery = 0.05
        timing.refreshEvery = 0.2
        let place = Where(a)
        let client = ServerClient(transport: transport, locate: { place.location }, timing: timing, onChange: { _ in })
        await client.start()
        await eventually("polls and refreshes") { transport.count("/api/attention") >= 9 && transport.count("/api/runs") >= 3 }
        // with no change on the stream, runs are fetched only by the slower refresh
        #expect(transport.count("/api/runs") < transport.count("/api/attention"))
        await client.stop()
    }

    @Test func noServerBecomesNotRunning() async throws {
        let transport = try FakeTransport(up: nil)
        var timing = quiet
        timing.notRunningAfter = 0.3
        let seen = Seen()
        let place = Where(a)
        let started = Date()
        let client = ServerClient(transport: transport, locate: { place.location }, timing: timing, onChange: seen.add)
        await client.start()
        await eventually("not running") { seen.last == .notRunning }
        #expect(Date().timeIntervalSince(started) >= 0.3)
        #expect(seen.all == [.notRunning])
        await client.stop()
    }

    @Test func aServerThatStopsIsNoticedAndFoundAgainOnAnotherPort() async throws {
        let transport = try FakeTransport(up: a)
        var timing = quiet
        timing.attentionEvery = 0.05
        timing.notRunningAfter = 0.4
        let seen = Seen()
        let place = Where(a)
        let client = ServerClient(transport: transport, locate: { place.location }, timing: timing, onChange: seen.add)
        await client.start()
        let counts = try expectedCounts()
        await eventually("connected") { seen.last == .connected(base: a, counts: counts) }

        transport.set(up: nil)
        let stopped = Date()
        await eventually("not running") { seen.last == .notRunning }
        #expect(Date().timeIntervalSince(stopped) < 2)

        // the restart is on another port, and says so in server.json
        place.set(b)
        transport.set(up: b)
        await eventually("connected again") { seen.last == .connected(base: b, counts: counts) }
        #expect(!seen.all.contains(.connected(base: a, counts: Counts(live: 0, needsYou: 0))))
        await client.stop()
    }

    @Test func aDroppedStreamAloneNeverSaysNotRunning() async throws {
        let transport = try FakeTransport(up: a)
        var timing = quiet
        timing.attentionEvery = 0.05
        timing.notRunningAfter = 0.4
        let seen = Seen()
        let place = Where(a)
        let client = ServerClient(transport: transport, locate: { place.location }, timing: timing, onChange: seen.add)
        await client.start()
        await eventually("connected") { seen.last != nil && transport.openStreams == 1 }
        for _ in 0..<5 {
            transport.set(up: a) // ends every open stream; the server is still there
            try await Task.sleep(for: .milliseconds(150))
        }
        #expect(seen.all == [.connected(base: a, counts: try expectedCounts())])
        await client.stop()
    }

    @Test func nothingIsReportedAfterStop() async throws {
        let transport = try FakeTransport(up: a)
        var timing = quiet
        timing.notRunningAfter = 0.2
        let seen = Seen()
        let place = Where(a)
        let client = ServerClient(transport: transport, locate: { place.location }, timing: timing, onChange: seen.add)
        await client.start()
        await eventually("connected") { seen.last != nil }
        await client.stop()
        transport.set(up: nil)
        try await Task.sleep(for: .milliseconds(500))
        #expect(seen.all.count == 1)
    }
}
