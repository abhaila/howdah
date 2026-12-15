// HOW-150: a parser for `/api/board/events`. The server writes `: connected` once and then
// one `data: {"changed": [...]}` line per change, each followed by a blank line. Bytes arrive
// in arbitrary chunks, so the parser keeps the unfinished line between calls. A line it
// cannot read is skipped: the 60-second refresh covers anything missed.
import Foundation

public struct BoardEventParser: Sendable {
    private var pending = Data()

    public init() {}

    /// Feed the next bytes. Returns one list of changed run ids per complete `data:` line.
    public mutating func feed(_ chunk: Data) -> [[String]] {
        pending.append(chunk)
        var out: [[String]] = []
        while let newline = pending.firstIndex(of: 0x0A) {
            var line = Data(pending[pending.startIndex..<newline])
            pending = Data(pending[pending.index(after: newline)...])
            if line.last == 0x0D { line.removeLast() }
            if let changed = BoardEventParser.changed(inLine: line) { out.append(changed) }
        }
        return out
    }

    /// The changed ids of one line, or nil for a comment, a blank line, another field or a
    /// payload that is not `{"changed": [strings]}`.
    static func changed(inLine line: Data) -> [String]? {
        let prefix = Data("data:".utf8)
        guard line.starts(with: prefix) else { return nil }
        struct Payload: Decodable { let changed: [String] }
        return (try? JSONDecoder().decode(Payload.self, from: Data(line.dropFirst(prefix.count))))?.changed
    }
}
