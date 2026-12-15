// HOW-154: the Dock tile's drawing (DESIGN.md "The window"). It draws a DockTilePlan and
// decides nothing: the mark on the night tile, and the plan's dots in five stage lanes along
// the foot. Nothing here animates; the controller redraws only when the plan changes.
//
// The badge is not drawn here. It is `NSDockTile.badgeLabel`, the system's own red badge.
import AppKit
import HowdahBarCore

@MainActor
final class DockTileView: NSView {
    private var plan = DockTilePlan.empty
    private var colours: SwarmColours?

    func show(_ plan: DockTilePlan, colours: SwarmColours?) {
        self.plan = plan
        self.colours = colours
        needsDisplay = true
    }

    private static func colour(_ hex: String, alpha: CGFloat = 1) -> NSColor {
        // the three hex colours are constants a test parses; black would be a failed build, not a state
        let rgb = parseHex(hex.uppercased()) ?? parseHex("#000000")!
        return colour(rgb, alpha: alpha)
    }

    private static func colour(_ rgb: RGB, alpha: CGFloat = 1) -> NSColor {
        NSColor(srgbRed: rgb.red, green: rgb.green, blue: rgb.blue, alpha: alpha)
    }

    override func draw(_ dirtyRect: NSRect) {
        // An app icon's shape sits inside its canvas: 824 of 1024 points, corners at 185.
        let side = min(bounds.width, bounds.height)
        let tile = NSRect(x: bounds.midX - side * 0.4025, y: bounds.midY - side * 0.4025, width: side * 0.805, height: side * 0.805)
        let unit = tile.width / 96 // the design's tile is 96 points
        let shape = NSBezierPath(roundedRect: tile, xRadius: tile.width * 0.2245, yRadius: tile.width * 0.2245)
        DockTileView.colour(dockNightHex).setFill()
        shape.fill()
        NSColor(white: 1, alpha: 0.1).setStroke()
        shape.lineWidth = max(1, unit)
        NSGraphicsContext.saveGraphicsState()
        shape.addClip()
        shape.stroke()
        drawMark(in: tile, unit: unit, quiet: plan.dots.isEmpty && plan.swarm.marks.isEmpty && colours == nil)
        drawDots(in: tile, unit: unit)
        NSGraphicsContext.restoreGraphicsState()
    }

    /// The mark: 60 of the tile's 96 points, 10 from its top (the design's placement).
    private func drawMark(in tile: NSRect, unit: CGFloat, quiet: Bool) {
        guard let segments = parseMarkPath(dockMarkPath) else { return }
        let scale = 60 * unit / dockMarkBox
        let left = tile.minX + 18 * unit
        let top = tile.maxY - 10 * unit
        func at(_ p: MarkPoint) -> NSPoint { NSPoint(x: left + p.x * scale, y: top - p.y * scale) }
        let path = NSBezierPath()
        for segment in segments {
            switch segment {
            case .move(let p): path.move(to: at(p))
            case .line(let p): path.line(to: at(p))
            case .curve(let a, let b, let to): path.curve(to: at(to), controlPoint1: at(a), controlPoint2: at(b))
            }
        }
        path.lineWidth = dockMarkStroke * scale
        path.lineCapStyle = .round
        path.lineJoinStyle = .round
        DockTileView.colour(dockMarkInkHex, alpha: quiet ? 0.8 : 1).setStroke()
        path.stroke()
        let eye = at(MarkPoint(x: dockMarkEye.x, y: dockMarkEye.y))
        let radius = dockMarkEye.radius * scale
        DockTileView.colour(dockMarkEyeHex).setFill()
        NSBezierPath(ovalIn: NSRect(x: eye.x - radius, y: eye.y - radius, width: radius * 2, height: radius * 2)).fill()
    }

    /// Five lanes across the foot; in a lane, two dots to a row, rows climbing. An asking dot
    /// is a little larger with a thin ring; the menu bar's full swell would run into its neighbours.
    private func drawDots(in tile: NSRect, unit: CGFloat) {
        guard let colours else { return }
        let margin = 9 * unit
        let lane = (tile.width - margin * 2) / 5
        let pitch = 6.6 * unit
        let radius = 2.1 * unit
        for dot in plan.dots {
            let column = CGFloat(dot.slot % 2)
            let row = CGFloat(dot.slot / 2)
            let centre = NSPoint(
                x: tile.minX + margin + lane * (CGFloat(dot.lane) + 0.5) + (column - 0.5) * pitch,
                y: tile.minY + 8 * unit + row * pitch)
            let r = radius * min(dot.scale, 1.15)
            if let halo = dot.halo {
                let ring = r + 0.7 * unit
                DockTileView.colour(colours.colour(halo, dark: true)).setFill()
                NSBezierPath(ovalIn: NSRect(x: centre.x - ring, y: centre.y - ring, width: ring * 2, height: ring * 2)).fill()
            }
            DockTileView.colour(colours.colour(dot.colour, dark: true)).setFill()
            NSBezierPath(ovalIn: NSRect(x: centre.x - r, y: centre.y - r, width: r * 2, height: r * 2)).fill()
        }
    }

    /// The tile as a PNG, for a check without eyes (`-dockTilePNG <path>`).
    func png(side: CGFloat = 256) -> Data? {
        let old = frame
        frame = NSRect(x: 0, y: 0, width: side, height: side)
        defer { frame = old }
        guard let rep = bitmapImageRepForCachingDisplay(in: bounds) else { return nil }
        cacheDisplay(in: bounds, to: rep)
        return rep.representation(using: .png, properties: [:])
    }
}
