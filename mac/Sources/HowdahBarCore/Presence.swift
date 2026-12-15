// HOW-150: when the item says "Howdah isn't running". Pure, with the time passed in.
import Foundation

/// Is the server there? `notRunning` once `limit` seconds have passed with no answer from it,
/// counted from the last answer, or from launch when there has been none.
public struct Presence: Equatable, Sendable {
    public enum Status: Equatable, Sendable { case connecting, reachable, notRunning }

    public static let defaultLimit: TimeInterval = 10

    public let limit: TimeInterval
    private var since: Date
    private var answered = false

    public init(launchedAt: Date, limit: TimeInterval = Presence.defaultLimit) {
        self.since = launchedAt
        self.limit = limit
    }

    /// The server answered: a response, or a line on the stream.
    public mutating func contact(at now: Date) {
        since = now
        answered = true
    }

    /// When the status becomes `notRunning` unless the server answers first.
    public var deadline: Date { since.addingTimeInterval(limit) }

    public func status(at now: Date) -> Status {
        if now >= deadline { return .notRunning }
        return answered ? .reachable : .connecting
    }
}

/// The wait before the next attempt to reach the server: 0.5 s, doubling, at most 5 s — a low
/// cap, so a restarted server is found quickly. Reset when the server answers.
public struct Backoff: Equatable, Sendable {
    public let first: TimeInterval
    public let cap: TimeInterval
    private var current: TimeInterval

    public init(first: TimeInterval = 0.5, cap: TimeInterval = 5) {
        self.first = first
        self.cap = cap
        self.current = first
    }

    public mutating func next() -> TimeInterval {
        let wait = current
        current = min(current * 2, cap)
        return wait
    }

    public mutating func reset() { current = first }
}
