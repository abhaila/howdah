// HOW-151: the colours of the menu-bar swarm. They come from `GET /api/tokens` (HOW-149),
// which reads them out of tokens.css, the one place a colour may be written. So this file
// names the five tokens and parses what the server sent, and holds no colour of its own.
//
// Each token arrives as a light and a dark half. Which half is drawn is the menu bar's
// business (its own appearance, not the viewer's theme), so both are kept.
import Foundation

public enum SwarmToken: String, CaseIterable, Sendable {
    case running = "--status-running"
    case queued = "--status-queued"
    case waiting = "--status-waiting"
    case attention = "--attention"
    case attentionBorder = "--attention-border"
}

/// One colour, each part 0...1, in sRGB.
public struct RGB: Equatable, Sendable {
    public let red: Double
    public let green: Double
    public let blue: Double
}

/// `#RRGGBB`, the only form the route serves. Anything else is `nil`.
public func parseHex(_ text: String) -> RGB? {
    let digits = Array(text.utf8)
    guard digits.count == 7, digits[0] == UInt8(ascii: "#") else { return nil }
    var parts: [Double] = []
    for i in stride(from: 1, to: 7, by: 2) {
        guard let high = hexValue(digits[i]), let low = hexValue(digits[i + 1]) else { return nil }
        parts.append(Double(high * 16 + low) / 255)
    }
    return RGB(red: parts[0], green: parts[1], blue: parts[2])
}

private func hexValue(_ byte: UInt8) -> Int? {
    switch byte {
    case UInt8(ascii: "0")...UInt8(ascii: "9"): return Int(byte - UInt8(ascii: "0"))
    case UInt8(ascii: "a")...UInt8(ascii: "f"): return Int(byte - UInt8(ascii: "a")) + 10
    case UInt8(ascii: "A")...UInt8(ascii: "F"): return Int(byte - UInt8(ascii: "A")) + 10
    default: return nil
    }
}

public struct SwarmColours: Equatable, Sendable {
    public struct Pair: Equatable, Sendable {
        public let light: RGB
        public let dark: RGB
    }

    private let pairs: [SwarmToken: Pair]

    public func pair(_ token: SwarmToken) -> Pair {
        // decodeTokens is the only maker, and it refuses a response missing any of the five
        pairs[token]!
    }

    public func colour(_ token: SwarmToken, dark: Bool) -> RGB {
        dark ? pair(token).dark : pair(token).light
    }

    fileprivate init(pairs: [SwarmToken: Pair]) { self.pairs = pairs }
}

public struct TokensError: Error, Equatable {
    /// every token the response did not give as a pair of `#RRGGBB` colours
    public let missing: [String]
}

/// The body of `GET /api/tokens`. All five tokens, or an error naming each one missing: a
/// swarm with one colour guessed is worse than the count it replaces.
public func decodeTokens(_ data: Data) throws -> SwarmColours {
    struct Body: Decodable {
        struct Halves: Decodable {
            let light: String?
            let dark: String?
        }
        let tokens: [String: Halves]
    }
    let body = try JSONDecoder().decode(Body.self, from: data)
    var pairs: [SwarmToken: SwarmColours.Pair] = [:]
    var missing: [String] = []
    for token in SwarmToken.allCases {
        if let halves = body.tokens[token.rawValue],
           let light = halves.light.flatMap(parseHex),
           let dark = halves.dark.flatMap(parseHex) {
            pairs[token] = SwarmColours.Pair(light: light, dark: dark)
        } else {
            missing.append(token.rawValue)
        }
    }
    guard missing.isEmpty else { throw TokensError(missing: missing) }
    return SwarmColours(pairs: pairs)
}
