// HOW-151: the dials of the menu-bar swarm (docs/designs/mac-app.md, "Motion spec"). They are
// the viewer's own `web/public/motion/swarm.json`, fetched from the server it serves them on
// (`/motion/swarm.json`), so the native swarm and the web swarm are tuned by one file.
//
// Only the dials the menu bar uses are named here. The defaults below are that file's values
// (SwarmDialsTests reads the repo's file and holds them equal); they are what the swarm runs
// on when a server does not serve the file.
import Foundation

public struct SwarmDials: Equatable, Sendable {
    /// one dot per live run up to this many; above it the calm runs merge (R11)
    public var maxDots: Int = 8
    /// how large an asking dot swells
    public var attentionScale: Double = 1.4
    /// the swell, and the others' dimming
    public var attentionMs: Double = 320
    public var breathPeriodMs: Double = 2400
    /// the breath, as a part of the swollen size
    public var breathDepth: Double = 0.12
    /// the other dots while one is asking
    public var dimAlpha: Double = 0.6
    /// the other dots' drift while one is asking, as a part of full speed
    public var dimSpeed: Double = 0.4
    /// one glide between stages
    public var laneSpringMs: Double = 900
    public var fadeMs: Double = 400
    /// loops per millisecond at full speed
    public var driftSpeed: Double = 0.00012
    public var clusterScale: Double = 1.25
    /// HOW-156: how many times faster than the night a replay plays; the screensaver times
    /// its loop by it
    public var replaySpeed: Double = 600

    public init() {}
}

/// Dials from anything the server sent. Each key falls back to its default unless it is a
/// finite number above 0, which is the web's `parseDials` rule. Never throws.
public func decodeDials(_ data: Data) -> SwarmDials {
    var dials = SwarmDials()
    guard let given = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any] else { return dials }
    func number(_ key: String) -> Double? {
        guard let n = given[key] as? NSNumber, CFGetTypeID(n) != CFBooleanGetTypeID() else { return nil }
        let v = n.doubleValue
        return v.isFinite && v > 0 ? v : nil
    }
    func set(_ key: String, _ path: WritableKeyPath<SwarmDials, Double>) {
        if let v = number(key) { dials[keyPath: path] = v }
    }
    if let v = number("maxDots"), v >= 1, v <= 1000 { dials.maxDots = Int(v) }
    set("attentionScale", \.attentionScale)
    set("attentionMs", \.attentionMs)
    set("breathPeriodMs", \.breathPeriodMs)
    set("breathDepth", \.breathDepth)
    set("dimAlpha", \.dimAlpha)
    set("dimSpeed", \.dimSpeed)
    set("laneSpringMs", \.laneSpringMs)
    set("fadeMs", \.fadeMs)
    set("driftSpeed", \.driftSpeed)
    set("clusterScale", \.clusterScale)
    set("replaySpeed", \.replaySpeed)
    return dials
}
