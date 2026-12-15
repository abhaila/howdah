// HOW-151: the swarm in the status item — one Core Animation layer per mark of a SwarmPlan
// (docs/designs/mac-app.md, "Menu-bar swarm" and the energy rules). It only draws: which
// runs get a dot, which is amber and what may move is HowdahBarCore's SwarmPlan.
//
// ENERGY. There is no timer and no display link here. Drift and breath are looping keyframe
// animations the window server plays by itself; the app runs only when `apply` is called,
// which is when the data, the conditions or the menu bar's appearance change. A lane change
// is one animation of the mark's own position, and because the drift is ADDITIVE and sits on
// a layer inside it, the drift is not rebuilt for it. A plan that says nothing moves leaves
// no animation on any layer.
//
// Each mark is three layers, because a layer's timing is inherited by its sublayers:
//   holder  — the place in the lanes, the opacity, and the swell and breath (scale)
//   dot     — the circle and its colour; the drift, and the drift's slowed clock while another
//             run asks (so slowing the drift never slows a glide or a swell)
//   halo    — the ring of an asking dot
//
// Clicks are not this view's: `hitTest` answers nil, so they reach the status bar button.
import AppKit
import HowdahBarCore

@MainActor
final class SwarmView: NSView {
    // the lanes, in points. Five stage columns; marks in one stage stack three high, then
    // start a second column beside the first, and past six share places.
    private static let pad: CGFloat = 5
    private static let columnPitch: CGFloat = 11
    private static let subColumnPitch: CGFloat = 5
    private static let rowPitch: CGFloat = 6.5
    private static let rows = 3
    private static let dotSize: CGFloat = 4
    private static let haloGap: CGFloat = 1.25
    private static let driftReach: CGFloat = 1.1

    /// The status item's length while the swarm shows.
    static let width: CGFloat = pad * 2 + columnPitch * CGFloat(SwarmStage.allCases.count)

    private final class MarkLayers {
        let holder = CALayer()
        let dot = CALayer()
        let halo = CALayer()
        var mark: SwarmPlan.Mark
        init(_ mark: SwarmPlan.Mark) { self.mark = mark }
    }

    private var shown: [String: MarkLayers] = [:]
    private var plan = SwarmPlan.empty
    private var colours: SwarmColours?
    private var dials = SwarmDials()

    override init(frame: NSRect) {
        super.init(frame: frame)
        wantsLayer = true
        layer?.masksToBounds = false
    }

    @available(*, unavailable)
    required init?(coder: NSCoder) { fatalError("not in a nib") }

    override func hitTest(_ point: NSPoint) -> NSView? { nil }

    override func viewDidChangeEffectiveAppearance() {
        super.viewDidChangeEffectiveAppearance()
        recolour()
    }

    override func layout() {
        super.layout()
        // the bar's height is the system's: keep every mark on its lane
        CATransaction.begin()
        CATransaction.setDisableActions(true)
        for layers in shown.values { layers.holder.position = place(layers.mark) }
        CATransaction.commit()
    }

    // MARK: drawing a plan

    func apply(plan next: SwarmPlan, colours: SwarmColours, dials: SwarmDials) {
        guard let root = layer else { return }
        plan = next
        self.colours = colours
        self.dials = dials
        let animated = next.transition != .none
        let fade = dials.fadeMs / 1000

        CATransaction.begin()
        CATransaction.setDisableActions(true)

        let ids = Set(next.marks.map(\.id))
        for (id, layers) in shown where !ids.contains(id) {
            shown[id] = nil
            stopMoving(layers)
            guard animated else { layers.holder.removeFromSuperlayer(); continue }
            // a run leaves the menu bar the moment it ends: one fade, then the layer is gone.
            // Its own transaction, so the completion waits for this fade and not for a drift
            // added below, which never ends.
            let holder = layers.holder
            let out = CABasicAnimation(keyPath: "opacity")
            out.fromValue = holder.presentation()?.opacity ?? holder.opacity
            out.toValue = 0
            out.duration = fade
            CATransaction.begin()
            CATransaction.setCompletionBlock { holder.removeFromSuperlayer() }
            holder.opacity = 0
            holder.add(out, forKey: "leave")
            CATransaction.commit()
        }

        for mark in next.marks {
            if let layers = shown[mark.id] {
                update(layers, to: mark, plan: next)
            } else {
                let layers = MarkLayers(mark)
                build(layers)
                root.addSublayer(layers.holder)
                shown[mark.id] = layers
                if animated {
                    let arrive = CABasicAnimation(keyPath: "opacity")
                    arrive.fromValue = 0
                    arrive.toValue = mark.alpha
                    arrive.duration = fade
                    layers.holder.add(arrive, forKey: "arrive")
                }
                move(layers, from: nil, plan: next)
            }
        }
        CATransaction.commit()
    }

    /// Remove every layer: the swarm is not showing.
    func clear() {
        CATransaction.begin()
        CATransaction.setDisableActions(true)
        for layers in shown.values {
            stopMoving(layers)
            layers.holder.removeAllAnimations()
            layers.holder.removeFromSuperlayer()
        }
        shown = [:]
        plan = .empty
        CATransaction.commit()
    }

    private func build(_ layers: MarkLayers) {
        let mark = layers.mark
        let size = SwarmView.dotSize
        layers.holder.bounds = CGRect(x: 0, y: 0, width: size, height: size)
        layers.holder.position = place(mark)
        layers.holder.opacity = Float(mark.alpha)
        layers.holder.setAffineTransform(CGAffineTransform(scaleX: mark.scale, y: mark.scale))
        layers.dot.bounds = layers.holder.bounds
        layers.dot.position = CGPoint(x: size / 2, y: size / 2)
        layers.dot.cornerRadius = size / 2
        let ring = size + SwarmView.haloGap * 2
        layers.halo.bounds = CGRect(x: 0, y: 0, width: ring, height: ring)
        layers.halo.position = layers.dot.position
        layers.halo.cornerRadius = ring / 2
        layers.halo.borderWidth = 0.75
        layers.dot.addSublayer(layers.halo)
        layers.holder.addSublayer(layers.dot)
        paint(layers)
    }

    private func update(_ layers: MarkLayers, to mark: SwarmPlan.Mark, plan: SwarmPlan) {
        let old = layers.mark
        layers.mark = mark
        let holder = layers.holder
        let animated = plan.transition != .none
        if !animated {
            // paused: nothing is left running, not even a glide that had begun
            holder.removeAllAnimations()
            layers.dot.removeAllAnimations()
            resetClock(layers.dot)
        }

        let target = place(mark)
        if target != holder.position {
            if plan.transition == .animated {
                // one glide; started from where the dot is, so a retarget mid-glide keeps going
                let glide = CABasicAnimation(keyPath: "position")
                glide.fromValue = NSValue(point: holder.presentation()?.position ?? holder.position)
                glide.toValue = NSValue(point: target)
                glide.duration = dials.laneSpringMs / 1000
                glide.timingFunction = CAMediaTimingFunction(name: .easeInEaseOut)
                holder.add(glide, forKey: "lane")
            } else if plan.transition == .fade {
                // Reduce Motion: it does not travel. It is at its new place, fading in.
                holder.removeAnimation(forKey: "lane")
                let dip = CABasicAnimation(keyPath: "opacity")
                dip.fromValue = 0
                dip.toValue = mark.alpha
                dip.duration = dials.fadeMs / 1000
                holder.add(dip, forKey: "arrive")
            } else {
                holder.removeAnimation(forKey: "lane")
            }
            holder.position = target
        }

        if Float(mark.alpha) != holder.opacity {
            if animated {
                let dim = CABasicAnimation(keyPath: "opacity")
                dim.fromValue = holder.presentation()?.opacity ?? holder.opacity
                dim.toValue = mark.alpha
                dim.duration = dials.attentionMs / 1000
                holder.add(dim, forKey: "dim")
            }
            holder.opacity = Float(mark.alpha)
        }

        if mark.colour != old.colour || mark.halo != old.halo {
            if animated, let from = layers.dot.presentation()?.backgroundColor ?? layers.dot.backgroundColor {
                paint(layers)
                let turn = CABasicAnimation(keyPath: "backgroundColor")
                turn.fromValue = from
                turn.toValue = layers.dot.backgroundColor
                turn.duration = dials.attentionMs / 1000
                layers.dot.add(turn, forKey: "colour")
            } else {
                paint(layers)
            }
        }

        move(layers, from: old, plan: plan)
    }

    /// The scale, and whatever loops: the drift and the breath.
    private func move(_ layers: MarkLayers, from old: SwarmPlan.Mark?, plan: SwarmPlan) {
        let mark = layers.mark
        let holder = layers.holder
        let dot = layers.dot
        let animated = plan.transition != .none

        // the drift
        if case .drift(let speed) = mark.motion {
            if dot.animation(forKey: "drift") == nil {
                resetClock(dot)
                dot.add(drift(for: mark), forKey: "drift")
            }
            setClock(dot, speed: speed)
        } else if dot.animation(forKey: "drift") != nil {
            let from = dot.presentation()?.position ?? dot.position
            dot.removeAnimation(forKey: "drift")
            resetClock(dot)
            if plan.transition == .animated {
                // it stops: it comes to rest on its lane instead of jumping back to it
                let rest = CABasicAnimation(keyPath: "position")
                rest.fromValue = NSValue(point: from)
                rest.toValue = NSValue(point: dot.position)
                rest.duration = dials.attentionMs / 1000
                rest.timingFunction = CAMediaTimingFunction(name: .easeOut)
                dot.add(rest, forKey: "rest")
            }
        }

        // the swell
        let swell = dials.attentionMs / 1000
        let current = holder.presentation()?.affineTransform().a ?? holder.affineTransform().a
        if abs(holder.affineTransform().a - mark.scale) > 0.0001 || old == nil {
            holder.setAffineTransform(CGAffineTransform(scaleX: mark.scale, y: mark.scale))
            holder.removeAnimation(forKey: "swell")
            if animated, old != nil, abs(current - mark.scale) > 0.0001 {
                let grow = CABasicAnimation(keyPath: "transform.scale")
                grow.fromValue = current
                grow.toValue = mark.scale
                grow.duration = swell
                grow.timingFunction = CAMediaTimingFunction(name: .easeInEaseOut)
                holder.add(grow, forKey: "swell")
            }
        }

        // the breath
        if mark.motion == .breathing {
            if holder.animation(forKey: "breath") == nil {
                let breath = CAKeyframeAnimation(keyPath: "transform.scale")
                let depth = mark.scale * dials.breathDepth
                breath.values = [0, depth, 0, -depth, 0]
                breath.isAdditive = true
                breath.calculationMode = .cubic
                breath.duration = dials.breathPeriodMs / 1000
                breath.repeatCount = .infinity
                // after the swell, when this dot has only now begun to ask
                breath.beginTime = holder.convertTime(CACurrentMediaTime(), from: nil) + (old?.motion == .breathing ? 0 : swell)
                holder.add(breath, forKey: "breath")
            }
        } else {
            holder.removeAnimation(forKey: "breath")
        }
    }

    private func stopMoving(_ layers: MarkLayers) {
        layers.dot.removeAnimation(forKey: "drift")
        layers.holder.removeAnimation(forKey: "breath")
    }

    /// A small closed loop around the lane, as offsets: additive, so the lane's own position
    /// can change underneath it. Each mark starts at its own point of the loop.
    private func drift(for mark: SwarmPlan.Mark) -> CAKeyframeAnimation {
        let reach = SwarmView.driftReach
        let steps = 12
        let values: [NSValue] = (0...steps).map { i in
            let t = Double(i) / Double(steps) * 2 * .pi
            return NSValue(point: CGPoint(x: reach * CGFloat(sin(t)), y: reach * 0.8 * CGFloat(sin(2 * t + 0.6) - sin(0.6))))
        }
        let animation = CAKeyframeAnimation(keyPath: "position")
        animation.values = values
        animation.isAdditive = true
        animation.calculationMode = .cubic
        animation.duration = 1 / (dials.driftSpeed * 1000)
        animation.repeatCount = .infinity
        animation.timeOffset = SwarmPlan.phase(of: mark.id) * animation.duration
        return animation
    }

    /// Change how fast a layer's own clock runs without moving what it shows now.
    private func setClock(_ layer: CALayer, speed: Double) {
        guard abs(Double(layer.speed) - speed) > 0.0001 else { return }
        let now = CACurrentMediaTime()
        let local = layer.convertTime(now, from: nil)
        layer.speed = Float(speed)
        layer.timeOffset = local
        layer.beginTime = now
    }

    private func resetClock(_ layer: CALayer) {
        layer.speed = 1
        layer.timeOffset = 0
        layer.beginTime = 0
    }

    // MARK: place and colour

    private func place(_ mark: SwarmPlan.Mark) -> CGPoint {
        let places = SwarmView.rows * 2
        let slot = mark.slot % places
        let row = slot % SwarmView.rows
        let side = slot / SwarmView.rows
        // the first mark of a stage sits on the middle row; the next two go above and below
        let offsets: [CGFloat] = [0, 1, -1]
        let x = SwarmView.pad + SwarmView.columnPitch * CGFloat(mark.stage.rawValue) + SwarmView.dotSize / 2 + 1
            + CGFloat(side) * SwarmView.subColumnPitch
        return CGPoint(x: x, y: bounds.midY + offsets[row] * SwarmView.rowPitch)
    }

    private func recolour() {
        CATransaction.begin()
        CATransaction.setDisableActions(true)
        for layers in shown.values { paint(layers) }
        CATransaction.commit()
    }

    private func paint(_ layers: MarkLayers) {
        guard let colours else { return }
        let dark = effectiveAppearance.bestMatch(from: [.darkAqua, .aqua]) == .darkAqua
        func colour(_ token: SwarmToken) -> CGColor {
            let rgb = colours.colour(token, dark: dark)
            return CGColor(srgbRed: rgb.red, green: rgb.green, blue: rgb.blue, alpha: 1)
        }
        layers.dot.backgroundColor = colour(layers.mark.colour)
        layers.halo.borderColor = layers.mark.halo.map(colour)
        layers.halo.isHidden = layers.mark.halo == nil
        // an asking dot swells past its lane: it is drawn over its neighbours, never under
        layers.holder.zPosition = layers.mark.halo == nil ? 0 : 1
    }
}
