// HOW-150: the loop that keeps the app in step with the server (docs/designs/mac-app.md,
// "The native client loop"). It only reads: every request is a GET, no write token is read,
// and nothing about a run is worked out here — the counts are counts of the server's rows.
//
//  - Follow `/api/board/events`; on each change, refetch `GET /api/runs`.
//  - Poll `GET /api/attention` every 5 seconds.
//  - Refresh both every 60 seconds, because the board stream cannot see a runner die.
//  - When anything fails: wait (Backoff), LOCATE THE SERVER AGAIN — a restart on another port
//    writes a new server.json — and start over, fetching both at once.
//  - After 10 seconds with no answer the state is `notRunning` (Presence). A watch task
//    wakes at that deadline, so the change does not wait for a request to time out.
//
// HOW-151: the swarm's feed. Once connected the client also reports the rows themselves, with
// the colours (`GET /api/tokens`) and the dials (`/motion/swarm.json`) the swarm is drawn
// from. Those two are fetched once per connection and their failure is NOT a failure of the
// connection: a server from before them still connects, with no colours and the built-in
// dials, and the app keeps its count. Colours that did not arrive are asked for again at
// each refresh.
//
// The board stream has no keep-alive, so the stream is given no idle timeout and a server
// that hangs is noticed by the attention poll.
import Foundation

public protocol Transport: Sendable {
    /// The body of a 200 response; anything else throws.
    func get(_ url: URL) async throws -> Data
    /// The bytes of a streamed 200 response, in whatever chunks they come. The stream ending
    /// is a failure too: this endpoint never ends by itself.
    func stream(_ url: URL) -> AsyncThrowingStream<Data, Error>
}

public enum ClientState: Equatable, Sendable {
    case connecting
    case connected(base: URL, counts: Counts)
    case notRunning

    /// One line for stderr; the README's checks read it.
    public var logLine: String {
        switch self {
        case .connecting: return "connecting"
        case .connected(let base, let counts): return "connected base=\(base.absoluteString) live=\(counts.live) needs=\(counts.needsYou)"
        case .notRunning: return "not-running"
        }
    }
}

/// What the swarm is drawn from, while connected. `colours` is nil until the server has
/// given all five tokens.
public struct SwarmFeed: Equatable, Sendable {
    public let runs: [RunSummary]
    public let attention: [InboxItem]
    public let colours: SwarmColours?
    public let dials: SwarmDials

    public init(runs: [RunSummary], attention: [InboxItem], colours: SwarmColours?, dials: SwarmDials) {
        self.runs = runs
        self.attention = attention
        self.colours = colours
        self.dials = dials
    }
}

public struct Timing: Sendable {
    public var attentionEvery: TimeInterval = 5
    public var refreshEvery: TimeInterval = 60
    public var notRunningAfter: TimeInterval = Presence.defaultLimit
    public var backoffFirst: TimeInterval = 0.5
    public var backoffCap: TimeInterval = 5

    public init() {}
}

public actor ServerClient {
    private let transport: Transport
    private let locate: @Sendable () -> ServerLocation
    private let timing: Timing
    private let now: @Sendable () -> Date
    private let onChange: @Sendable (ClientState) -> Void
    private let onSwarm: (@Sendable (SwarmFeed?) -> Void)?

    private var presence: Presence
    private var backoff: Backoff
    private var base: URL?
    private var runs: [RunSummary]?
    private var attention: [InboxItem]?
    private var colours: SwarmColours?
    private var dials = SwarmDials()
    private var last: ClientState = .connecting
    private var lastFeed: SwarmFeed?
    private var tasks: [Task<Void, Never>] = []
    private var stopped = false

    /// `onChange` is called on each CHANGE of state, starting from `connecting`. `onSwarm` is
    /// called on each change of the feed while connected, and with nil when the state leaves
    /// connected; a state and the feed that goes with it are reported in that order.
    public init(
        transport: Transport,
        locate: @escaping @Sendable () -> ServerLocation,
        timing: Timing = Timing(),
        now: @escaping @Sendable () -> Date = { Date() },
        onChange: @escaping @Sendable (ClientState) -> Void,
        onSwarm: (@Sendable (SwarmFeed?) -> Void)? = nil
    ) {
        self.transport = transport
        self.locate = locate
        self.timing = timing
        self.now = now
        self.onChange = onChange
        self.onSwarm = onSwarm
        self.presence = Presence(launchedAt: now(), limit: timing.notRunningAfter)
        self.backoff = Backoff(first: timing.backoffFirst, cap: timing.backoffCap)
    }

    public func start() {
        guard tasks.isEmpty, !stopped else { return }
        presence = Presence(launchedAt: now(), limit: timing.notRunningAfter)
        tasks = [Task { await self.run() }, Task { await self.watch() }]
    }

    /// Nothing is reported after this returns.
    public func stop() {
        stopped = true
        for task in tasks { task.cancel() }
        tasks = []
    }

    // MARK: the loop

    private func run() async {
        while !Task.isCancelled {
            let location = locate()
            if location.base != base {
                // another server: the last one's rows say nothing about it
                base = location.base
                runs = nil
                attention = nil
                colours = nil
                dials = SwarmDials()
            }
            await session(location.base)
            if Task.isCancelled { return }
            publish()
            try? await Task.sleep(for: .seconds(backoff.next()))
        }
    }

    /// One connection to one address. Returns when either half fails.
    private func session(_ base: URL) async {
        await withTaskGroup(of: Void.self) { group in
            group.addTask { await self.follow(base) }
            group.addTask { await self.poll(base) }
            await group.next()
            group.cancelAll()
        }
    }

    private func follow(_ base: URL) async {
        var parser = BoardEventParser()
        do {
            for try await chunk in transport.stream(base.appendingPathComponent("api/board/events")) {
                contact()
                if !parser.feed(chunk).isEmpty { try await fetchRuns(base) }
            }
        } catch {}
    }

    private func poll(_ base: URL) async {
        do {
            try await fetchRuns(base)
            try await fetchAttention(base)
            await fetchLook(base)
            var sinceRefresh: TimeInterval = 0
            while true {
                try await Task.sleep(for: .seconds(timing.attentionEvery))
                sinceRefresh += timing.attentionEvery
                if sinceRefresh >= timing.refreshEvery {
                    sinceRefresh = 0
                    try await fetchRuns(base)
                    if colours == nil { await fetchLook(base) }
                }
                try await fetchAttention(base)
            }
        } catch {}
    }

    /// A body that does not decode is a failure: whatever answered is not Howdah.
    private func fetchRuns(_ base: URL) async throws {
        let list = try decodeRuns(try await transport.get(base.appendingPathComponent("api/runs")))
        try Task.checkCancellation()
        runs = list
        contact()
    }

    private func fetchAttention(_ base: URL) async throws {
        let list = try decodeAttention(try await transport.get(base.appendingPathComponent("api/attention")))
        try Task.checkCancellation()
        attention = list
        contact()
    }

    /// The colours and the dials. Neither failing fails the connection, and neither counts
    /// as contact: only the two endpoints every Howdah server has say that it is there.
    private func fetchLook(_ base: URL) async {
        let tokens = try? decodeTokens(try await transport.get(base.appendingPathComponent("api/tokens")))
        let motion = try? await transport.get(base.appendingPathComponent("motion/swarm.json"))
        if Task.isCancelled { return }
        if let tokens { colours = tokens }
        if let motion { dials = decodeDials(motion) }
        publish()
    }

    private func watch() async {
        while !Task.isCancelled {
            let wait = presence.deadline.timeIntervalSince(now())
            try? await Task.sleep(for: .seconds(wait > 0 ? wait + 0.01 : min(1, timing.notRunningAfter)))
            publish()
        }
    }

    // MARK: state

    private func contact() {
        presence.contact(at: now())
        backoff.reset()
        publish()
    }

    private func publish() {
        guard !stopped else { return }
        let state: ClientState
        switch presence.status(at: now()) {
        case .notRunning:
            // rows from before the silence are not shown again when the server returns
            runs = nil
            attention = nil
            state = .notRunning
        case .connecting:
            state = .connecting
        case .reachable:
            if let base, let runs, let attention {
                state = .connected(base: base, counts: Counts(runs: runs, attention: attention))
            } else {
                state = .connecting
            }
        }
        if state != last {
            last = state
            onChange(state)
        }
        var feed: SwarmFeed?
        if case .connected = state, let runs, let attention {
            feed = SwarmFeed(runs: runs, attention: attention, colours: colours, dials: dials)
        }
        if feed != lastFeed {
            lastFeed = feed
            onSwarm?(feed)
        }
    }
}

// MARK: - URLSession

public enum TransportError: Error, Equatable {
    case status(Int)
    case ended
}

/// The real transport. GETs time out after 3 seconds; the stream has no idle timeout. No
/// cache, no cookies, no proxy: the server is on this machine.
public struct URLSessionTransport: Transport {
    private let gets: URLSession
    private let streams: URLSession

    public init(getTimeout: TimeInterval = 3) {
        func configuration(timeout: TimeInterval) -> URLSessionConfiguration {
            let c = URLSessionConfiguration.ephemeral
            c.timeoutIntervalForRequest = timeout
            c.requestCachePolicy = .reloadIgnoringLocalCacheData
            c.urlCache = nil
            c.httpCookieStorage = nil
            c.httpShouldSetCookies = false
            c.connectionProxyDictionary = [:]
            c.waitsForConnectivity = false
            return c
        }
        let forever: TimeInterval = 60 * 60 * 24 * 365
        gets = URLSession(configuration: configuration(timeout: getTimeout))
        let streaming = configuration(timeout: forever)
        streaming.timeoutIntervalForResource = forever
        streams = URLSession(configuration: streaming)
    }

    public func get(_ url: URL) async throws -> Data {
        let (data, response) = try await gets.data(for: URLSessionTransport.request(url))
        try URLSessionTransport.check(response)
        return data
    }

    public func stream(_ url: URL) -> AsyncThrowingStream<Data, Error> {
        let session = streams
        return AsyncThrowingStream { continuation in
            let task = Task {
                do {
                    let (bytes, response) = try await session.bytes(for: URLSessionTransport.request(url))
                    try URLSessionTransport.check(response)
                    var line = Data()
                    for try await byte in bytes {
                        line.append(byte)
                        if byte == 0x0A {
                            continuation.yield(line)
                            line = Data()
                        }
                    }
                    continuation.finish(throwing: TransportError.ended)
                } catch {
                    continuation.finish(throwing: error)
                }
            }
            continuation.onTermination = { _ in task.cancel() }
        }
    }

    private static func request(_ url: URL) -> URLRequest {
        var request = URLRequest(url: url)
        request.httpMethod = "GET"
        return request
    }

    private static func check(_ response: URLResponse) throws {
        let code = (response as? HTTPURLResponse)?.statusCode ?? 0
        guard code == 200 else { throw TransportError.status(code) }
    }
}
