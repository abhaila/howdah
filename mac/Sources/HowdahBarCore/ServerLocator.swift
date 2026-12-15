// HOW-150: where the viewer server is. A GUI app inherits no shell environment, so it cannot
// see HOWDAH_HOME or HOWDAH_PORT; the one setting is the Howdah home folder. The order is the
// design's R6: that folder's `server.json` (ignored when its pid is dead), then `config.json`
// `viewerBase`, then http://127.0.0.1:4711.
import Foundation

public struct ServerLocation: Equatable, Sendable {
    public enum Source: String, Sendable {
        case serverRecord = "server.json"
        case viewerBase = "config.json"
        case fallback = "default"
    }

    public let base: URL
    public let source: Source

    public init(base: URL, source: Source) {
        self.base = base
        self.source = source
    }
}

public let defaultServerBase = URL(string: "http://127.0.0.1:4711")!

/// The server refuses any Host but `localhost:<port>` and `127.0.0.1:<port>` (guardRequest),
/// so only such an address is usable. The same pattern as engine/attention.ts
/// resolveViewerBase; a trailing slash is allowed.
public func loopbackBase(_ text: String) -> URL? {
    guard text.range(of: #"^http://(localhost|127\.0\.0\.1):[0-9]{1,5}/?$"#, options: .regularExpression) != nil else { return nil }
    return URL(string: text.hasSuffix("/") ? String(text.dropLast()) : text)
}

/// Pure: the file read and the pid check are passed in. An unreadable or torn file is absent.
public func locateServer(
    home: URL,
    pidAlive: (Int32) -> Bool = processIsAlive,
    read: (URL) -> Data? = { try? Data(contentsOf: $0) }
) -> ServerLocation {
    if let data = read(home.appendingPathComponent("server.json")),
       let record = decodeServerRecord(data),
       record.pid > 0, pidAlive(record.pid),
       let base = loopbackBase(record.base) {
        return ServerLocation(base: base, source: .serverRecord)
    }
    if let data = read(home.appendingPathComponent("config.json")),
       let text = decodeViewerBase(data),
       let base = loopbackBase(text) {
        return ServerLocation(base: base, source: .viewerBase)
    }
    return ServerLocation(base: defaultServerBase, source: .fallback)
}

/// `kill(pid, 0)` sends nothing. It fails with ESRCH when there is no such process; EPERM
/// means the process exists and belongs to someone else.
public func processIsAlive(_ pid: Int32) -> Bool {
    kill(pid, 0) == 0 || errno == EPERM
}
