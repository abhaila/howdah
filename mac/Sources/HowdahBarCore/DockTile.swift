// HOW-154: what the Dock tile shows, as a pure function of what the server sent and the two
// settings (DESIGN.md "The window": the mark on a night tile, live runs as dots in their stage
// lanes along its foot, and the system's red badge counting the runs that need you).
//
//  - THE BADGE is `Counts.needsYou`: the length of `GET /api/attention`, which is the number
//    the viewer's nav shows. Nothing at zero, when switched off, or when not connected (a
//    count from a server that is gone is not a count). It is the platform's badge, so it is
//    the platform's red; amber stays the viewer's.
//  - THE DOTS are SwarmPlan's, made with every motion paused: which runs get a dot, the
//    cluster, amber and the slot rule are the menu-bar swarm's, so the two cannot disagree.
//    Nothing on the tile moves. No colours from the server, no dots: the app draws no dot in a
//    colour the server did not give. A lane holds `laneRoom` dots and no more.
//  - THE TILE ITSELF is drawn with no server running, so its three colours are named here and
//    held equal to the viewer's by a test: the night ground and the mark's ink are the dark
//    halves of `--bg` and `--fg` in tokens.css, the eye is logo.svg's, and the mark's path is
//    logo.svg's own.
import Foundation

public struct DockTilePlan: Equatable, Sendable {
    public struct Dot: Equatable, Sendable {
        /// the stage's column, 0...4
        public let lane: Int
        /// its place among the dots of its lane, from 0
        public let slot: Int
        public let colour: SwarmToken
        public let halo: SwarmToken?
        public let scale: Double
        /// how many runs it stands for (above 1: the cluster)
        public let count: Int
    }

    public let dots: [Dot]
    /// `NSDockTile.badgeLabel`; nil is no badge
    public let badge: String?
    /// kept so a dot holds its slot while its run stays in its stage
    public let swarm: SwarmPlan

    /// How many dots a lane has room for on the tile (two to a row, three rows). A dot past
    /// that is not drawn: the tile is 26 points of foot, and the badge still counts every ask.
    public static let laneRoom = 6

    public static let empty = DockTilePlan(dots: [], badge: nil, swarm: .empty)

    /// One line for stderr; the README's checks read it.
    public var logLine: String {
        let amber = dots.filter { $0.colour == .attention }.count
        return "dock badge=\(badge ?? "none") dots=\(dots.count) amber=\(amber)"
    }

    public static func make(
        feed: SwarmFeed?,
        counts: Counts?,
        showDots: Bool,
        showBadge: Bool,
        previous: DockTilePlan? = nil
    ) -> DockTilePlan {
        var badge: String?
        if showBadge, let counts, counts.needsYou > 0 { badge = String(counts.needsYou) }

        var swarm = SwarmPlan.empty
        if showDots, counts != nil, let feed, feed.colours != nil {
            swarm = SwarmPlan.make(
                runs: feed.runs, attention: feed.attention, dials: feed.dials,
                conditions: SwarmConditions(lowPower: true), previous: previous?.swarm)
        }
        let dots = swarm.marks.filter { $0.slot < laneRoom }.map {
            Dot(lane: $0.stage.rawValue, slot: $0.slot, colour: $0.colour, halo: $0.halo, scale: $0.scale, count: $0.count)
        }
        return DockTilePlan(dots: dots, badge: badge, swarm: swarm)
    }
}

// MARK: the tile's own colours and mark

/// `--bg`'s dark half in web/public/tokens.css: the night ground, the same in both themes.
public let dockNightHex = "#0D0E14"
/// `--fg`'s dark half: the mark's line.
public let dockMarkInkHex = "#E7E8F2"
/// The mark's eye, as web/public/logo.svg fills it.
public let dockMarkEyeHex = "#cfac3f"

/// The one-line elephant: the `d` of web/public/logo.svg's path, on its 64 by 64 box.
public let dockMarkPath = "M 52 46 C 57 38 57 24 48 18 L 41 18 L 41 11 L 28 11 L 28 18 L 22 18 C 13 20 9 27 9 33 C 9 41 7 47 11 53 C 13 56 18 56 19 52"
public let dockMarkBox: Double = 64
public let dockMarkStroke: Double = 3.5
/// The eye: centre and radius, on the same box.
public let dockMarkEye: (x: Double, y: Double, radius: Double) = (21, 30, 3)

public struct MarkPoint: Equatable, Sendable {
    public let x: Double
    public let y: Double

    public init(x: Double, y: Double) {
        self.x = x
        self.y = y
    }
}

public enum MarkSegment: Equatable, Sendable {
    case move(MarkPoint)
    case line(MarkPoint)
    case curve(MarkPoint, MarkPoint, to: MarkPoint)
}

/// Read a path of absolute `M`, `L` and `C` commands, which is all the mark uses. Anything
/// else is nil: a mark half drawn is worse than none.
public func parseMarkPath(_ d: String) -> [MarkSegment]? {
    var segments: [MarkSegment] = []
    var words = d.split(whereSeparator: { $0 == " " || $0 == "," || $0.isNewline })[...]
    func points(_ count: Int) -> [MarkPoint]? {
        guard words.count >= count * 2 else { return nil }
        var found: [MarkPoint] = []
        for _ in 0..<count {
            guard let x = Double(words.removeFirst()), let y = Double(words.removeFirst()) else { return nil }
            found.append(MarkPoint(x: x, y: y))
        }
        return found
    }
    while let command = words.popFirst() {
        switch command {
        case "M":
            guard let p = points(1) else { return nil }
            segments.append(.move(p[0]))
        case "L":
            guard let p = points(1) else { return nil }
            segments.append(.line(p[0]))
        case "C":
            guard let p = points(3) else { return nil }
            segments.append(.curve(p[0], p[1], to: p[2]))
        default:
            return nil
        }
    }
    return segments.isEmpty ? nil : segments
}
