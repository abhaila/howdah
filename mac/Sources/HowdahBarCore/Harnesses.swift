// HOW-162: under the LaunchAgent the server's environment IS the agent's, so the CLIs the server
// can find are the ones its runs can use. `GET /api/harnesses` (a read-only GET the viewer's
// Settings already uses) reports each harness as the server sees it; the app reads it once per
// connection and says, in one menu line, which core CLI is missing. Nothing is decided here
// beyond choosing the sentence: `installed` is the server's own answer.
import Foundation

/// One row of `GET /api/harnesses` `.harnesses`. Every field but `name` may be absent or null,
/// and `tier` is the server's own string, so a tier this build has never heard of still decodes.
public struct HarnessRow: Decodable, Equatable, Sendable {
    public let name: String
    public let tier: String?
    public let binary: String?
    public let installed: Bool?
    public let usable: Bool?
    public let reason: String?
}

public func decodeHarnesses(_ data: Data) throws -> [HarnessRow] {
    struct View: Decodable { let harnesses: [HarnessRow]? }
    return try JSONDecoder().decode(View.self, from: data).harnesses ?? []
}

/// The core-tier CLIs the server cannot find (`installed == false`; null is "not probed",
/// never "missing"), in the server's order. nil when none is missing.
public func missingCLISentence(_ rows: [HarnessRow]) -> String? {
    let missing = rows.filter { $0.tier == "core" && $0.installed == false }.map { $0.binary ?? $0.name }
    guard !missing.isEmpty else { return nil }
    let names = missing.count == 1 ? missing[0] : missing.dropLast().joined(separator: ", ") + " and " + missing.last!
    let verb = missing.count == 1 ? "isn't" : "aren't"
    let pronoun = missing.count == 1 ? "it" : "them"
    return "\(names) \(verb) on the PATH Howdah's server uses — install \(pronoun), then quit and reopen HowdahBar."
}
