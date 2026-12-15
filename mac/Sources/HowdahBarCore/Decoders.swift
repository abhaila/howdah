// HOW-150: one pure decoder per thing the app reads. Each ignores fields it does not name,
// so the server may add to a response without breaking the app, and none derives anything:
// `status`, `stage` and `ending` are kept as the server's own strings.
import Foundation

/// `$HOWDAH_HOME/server.json`, written by the server when it starts listening (HOW-147).
public struct ServerRecord: Decodable, Equatable, Sendable {
    public let base: String
    public let pid: Int32
    public let started_at: String?
}

/// One row of `GET /api/runs`. Only `id` is required.
public struct RunSummary: Decodable, Equatable, Sendable {
    public let id: String
    public let name: String?
    /// The server's RunStatus, as sent. A String, so a status this build has never heard of
    /// still decodes.
    public let status: String?
    public let stage: String?
    /// How the run ended (HOW-146). `nil` is the server saying the run is live.
    public let ending: String?
}

/// One row of `GET /api/attention`: a run that is waiting on the operator.
public struct InboxItem: Decodable, Equatable, Sendable {
    public let id: String
    public let run: String?
    public let href: String?
}

/// A torn or foreign file is "no record", never an error.
public func decodeServerRecord(_ data: Data) -> ServerRecord? {
    try? JSONDecoder().decode(ServerRecord.self, from: data)
}

/// `config.json` `viewerBase`, when it is set to a string.
public func decodeViewerBase(_ data: Data) -> String? {
    struct Config: Decodable { let viewerBase: String? }
    return (try? JSONDecoder().decode(Config.self, from: data))?.viewerBase
}

public func decodeRuns(_ data: Data) throws -> [RunSummary] {
    try JSONDecoder().decode([RunSummary].self, from: data)
}

public func decodeAttention(_ data: Data) throws -> [InboxItem] {
    try JSONDecoder().decode([InboxItem].self, from: data)
}
