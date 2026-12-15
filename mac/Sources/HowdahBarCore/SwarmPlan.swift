// HOW-151: what the menu-bar swarm shows, as a pure function of the server's rows, the dials
// and the machine's conditions (docs/designs/mac-app.md, "The swarm model", R7, R11 and the
// energy rules). The layers in Sources/HowdahBar only draw a plan; every decision is here,
// where `./test.sh` reaches it.
//
//  - WHICH RUNS. A row gets a dot only while the server calls it live (`ending` is null) and
//    its status is running, queued, waiting or needs-input. Nothing is worked out about a
//    run: status, stage and ending are the server's strings.
//  - AMBER. A run is asking when its status is needs-input, or when `GET /api/attention`
//    lists it. The second half is what makes a run turn amber within one attention poll
//    (5 seconds), without waiting for the run list to be refetched.
//  - MANY RUNS (R11). Up to `maxDots` live runs, one dot each. Above that, an asking run
//    always keeps its own dot, calm runs take the dots that are left (in id order, so the
//    choice does not shuffle between refreshes), and the rest are ONE cluster sized by their
//    count. A cluster never stands for a single run. The web panel merges every calm run
//    above `maxDots`; the menu bar keeps `maxDots` dots, which is what HOW-151's Done-when
//    asks for (20 runs, 2 asks: 8 dots, a cluster, the 2 amber dots apart from it).
//  - MOTION. Running dots and the cluster drift; queued and waiting dots are still; an asking
//    dot is swollen and breathes, and while one asks the others dim and slow. With Reduce
//    Motion nothing drifts or breathes and changes are fades. Paused (Low Power Mode, the
//    display asleep, the screen locked) nothing is animated at all.
//  - PLACE. A mark's column is its stage. Marks in one stage take slots; a mark keeps its
//    slot while it stays in its stage (`previous`), so a dot moves only when its own run
//    changes stage.
import Foundation

public struct SwarmConditions: Equatable, Sendable {
    /// the macOS Reduce Motion setting
    public var reduceMotion = false
    public var lowPower = false
    public var displayAsleep = false
    public var locked = false

    public init(reduceMotion: Bool = false, lowPower: Bool = false, displayAsleep: Bool = false, locked: Bool = false) {
        self.reduceMotion = reduceMotion
        self.lowPower = lowPower
        self.displayAsleep = displayAsleep
        self.locked = locked
    }

    /// nothing may animate
    public var paused: Bool { lowPower || displayAsleep || locked }
}

/// The five columns, in order. The names are the server's (web/swarm.ts).
public enum SwarmStage: Int, CaseIterable, Sendable {
    case plan, build, review, publish, done

    /// The server's rule for what it cannot name: `plan` before any step, `build` otherwise.
    public init(server stage: String?) {
        switch stage {
        case nil, "plan": self = .plan
        case "review": self = .review
        case "publish": self = .publish
        case "done": self = .done
        default: self = .build
        }
    }
}

public struct SwarmPlan: Equatable, Sendable {
    public enum Kind: Equatable, Sendable { case run, cluster }

    public enum Motion: Equatable, Sendable {
        case still
        /// drifting, at this part of full speed
        case drift(speed: Double)
        /// asking, and not allowed to breathe
        case swollen
        /// asking
        case breathing
    }

    public enum Transition: Equatable, Sendable {
        /// glides and eases
        case animated
        /// Reduce Motion: changes are fades
        case fade
        /// paused: changes are applied with no animation
        case none
    }

    public struct Mark: Equatable, Sendable {
        /// the run's id, or `SwarmPlan.clusterID`
        public let id: String
        public let kind: Kind
        /// how many runs it stands for
        public let count: Int
        public let colour: SwarmToken
        public let halo: SwarmToken?
        public let stage: SwarmStage
        /// its place among the marks of its stage, from 0
        public let slot: Int
        public let scale: Double
        public let alpha: Double
        public let motion: Motion
    }

    public static let clusterID = "~cluster"
    static let liveStatuses: Set<String> = ["running", "queued", "waiting", "needs-input"]

    public let marks: [Mark]
    public let transition: Transition

    public static let empty = SwarmPlan(marks: [], transition: .none)

    public var cluster: Mark? { marks.first { $0.kind == .cluster } }
    public var amber: [Mark] { marks.filter { $0.colour == .attention } }
    /// whether anything moves without a change of data: a drift or a breath
    public var moves: Bool { marks.contains { $0.motion != .still && $0.motion != .swollen } }

    /// One line for stderr; the README's checks read it.
    public var logLine: String {
        let dots = marks.filter { $0.kind == .run }.count
        return "swarm dots=\(dots) cluster=\(cluster?.count ?? 0) amber=\(amber.count) drift=\(moves ? "on" : "off")"
    }

    public static func make(
        runs: [RunSummary],
        attention: [InboxItem],
        dials: SwarmDials,
        conditions: SwarmConditions,
        previous: SwarmPlan? = nil
    ) -> SwarmPlan {
        var seen = Set<String>()
        let live = runs
            .filter { $0.ending == nil && liveStatuses.contains($0.status ?? "") && seen.insert($0.id).inserted }
            .sorted { $0.id < $1.id }
        let listed = Set(attention.compactMap(\.run))
        func asks(_ run: RunSummary) -> Bool { run.status == "needs-input" || listed.contains(run.id) }

        let asking = live.filter(asks)
        var calm = live.filter { !asks($0) }
        var merged: [RunSummary] = []
        if live.count > dials.maxDots {
            let room = max(0, dials.maxDots - asking.count)
            merged = Array(calm.dropFirst(room))
            calm = Array(calm.prefix(room))
            if merged.count == 1 {
                // a cluster of one says nothing a dot does not
                if let joins = calm.popLast() { merged.insert(joins, at: 0) } else { calm = merged; merged = [] }
            }
        }

        let still = conditions.paused || conditions.reduceMotion
        let dimmed = !asking.isEmpty
        let calmAlpha = dimmed ? dials.dimAlpha : 1
        let drift: Motion = still ? .still : .drift(speed: dimmed ? dials.dimSpeed : 1)

        struct Draft {
            let id: String, kind: Kind, count: Int, colour: SwarmToken, halo: SwarmToken?
            let stage: SwarmStage, scale: Double, alpha: Double, motion: Motion
        }
        var drafts: [Draft] = (asking + calm).sorted { $0.id < $1.id }.map { run in
            let stage = SwarmStage(server: run.stage)
            if asks(run) {
                return Draft(id: run.id, kind: .run, count: 1, colour: .attention, halo: .attentionBorder,
                             stage: stage, scale: dials.attentionScale, alpha: 1, motion: still ? .swollen : .breathing)
            }
            let colour: SwarmToken = run.status == "queued" ? .queued : run.status == "waiting" ? .waiting : .running
            return Draft(id: run.id, kind: .run, count: 1, colour: colour, halo: nil,
                         stage: stage, scale: 1, alpha: calmAlpha, motion: colour == .running ? drift : .still)
        }
        if !merged.isEmpty {
            drafts.append(Draft(id: clusterID, kind: .cluster, count: merged.count, colour: .running, halo: nil,
                                stage: commonStage(merged), scale: dials.clusterScale * clusterGrowth(merged.count),
                                alpha: calmAlpha, motion: drift))
        }

        // slots: a mark that stays in its stage keeps its slot; the others take the lowest free
        var was: [String: Mark] = [:]
        for mark in previous?.marks ?? [] { was[mark.id] = mark }
        var taken: [SwarmStage: Set<Int>] = [:]
        var slots: [String: Int] = [:]
        for draft in drafts {
            if let old = was[draft.id], old.stage == draft.stage, taken[draft.stage, default: []].insert(old.slot).inserted {
                slots[draft.id] = old.slot
            }
        }
        for draft in drafts where slots[draft.id] == nil {
            var slot = 0
            while taken[draft.stage, default: []].contains(slot) { slot += 1 }
            taken[draft.stage, default: []].insert(slot)
            slots[draft.id] = slot
        }

        let marks = drafts.map {
            Mark(id: $0.id, kind: $0.kind, count: $0.count, colour: $0.colour, halo: $0.halo, stage: $0.stage,
                 slot: slots[$0.id] ?? 0, scale: $0.scale, alpha: $0.alpha, motion: $0.motion)
        }
        return SwarmPlan(marks: marks, transition: conditions.paused ? .none : conditions.reduceMotion ? .fade : .animated)
    }

    /// The stage most of the merged runs are in; the earliest of equals.
    static func commonStage(_ runs: [RunSummary]) -> SwarmStage {
        var counts: [SwarmStage: Int] = [:]
        for run in runs { counts[SwarmStage(server: run.stage), default: 0] += 1 }
        return SwarmStage.allCases.max { (counts[$0] ?? 0, -$0.rawValue) < (counts[$1] ?? 0, -$1.rawValue) } ?? .build
    }

    /// The cluster is sized by its count: a little larger per run, and never past 1.4 times,
    /// because the menu bar is 22 points high.
    static func clusterGrowth(_ count: Int) -> Double {
        min(1.4, 1 + 0.03 * Double(max(0, count - 2)))
    }

    /// Where in its loop a mark's drift starts, 0..<1. The same for the same id on every
    /// launch (FNV-1a, not `Hasher`, which is seeded per process), so dots do not move in step.
    public static func phase(of id: String) -> Double {
        var hash: UInt32 = 2_166_136_261
        for byte in id.utf8 { hash = (hash ^ UInt32(byte)) &* 16_777_619 }
        return Double(hash % 1000) / 1000
    }
}
