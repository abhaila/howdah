// HOW-152: the panel under the menu-bar item. This file owns WHEN it shows and hides, where it
// sits, and what the page is told; what each of those decisions is lives in HowdahBarCore
// (PanelBridge.swift), where it is tested.
//
// The rule that matters most (design R12): the page acknowledges an ask only while it is told
// `shown: true`, so it is told `false` on every hide and whenever the screen stops being in
// front of a person. A page that has just loaded has heard nothing and would fall back to its
// browser-tab rule, so the current value is sent again after every load.
//
// Every show and hide is one line on stderr, with the frontmost app's bundle id: the panel
// never activates HowdahBar, and that line is how a check without eyes can tell.
import AppKit
import HowdahBarCore
import QuartzCore

@MainActor
final class PanelController: NSObject, NSWindowDelegate {
    /// `ask` (HOW-157): the notch opening by itself for a new ask. Only the notch opens so.
    enum Trigger: String { case click, hotkey, ask }
    private enum Phase { case closed, opening, open, closing }

    /// Where the status item's button is on screen; the panel hangs under it.
    var anchor: () -> NSRect? = { nil }
    /// HOW-154: a link out of the panel ("All runs", a run row) opens the app's window at this
    /// path. The path was checked against the server before this is called.
    var onOpenViewer: ((String) -> Void)?
    /// HOW-157: with the setting on and a notched screen, the panel is shown from the notch.
    /// The page, the bridge and what the page is told are the same either way.
    var notch: NotchPresentation?
    var isOpen: Bool { phase == .open || phase == .opening }

    private let panel = HowdahPanel()
    private let backdrop = makePanelBackdrop()
    private let stateView = PanelStateView(frame: .zero)
    private let web = PanelWeb()
    private var watcher: ScreenWatcher?

    private var home: URL
    private var state: ClientState = .connecting
    private var presence = PanelPresence()
    /// what the page was last told; nil when it has been told nothing
    private var told: Bool?
    private var pageReady = false
    private var contentHeight: Double?
    private var phase = Phase.closed
    /// bumped by every show and close, so a finished animation knows whether it still counts
    private var motion = 0
    private var retry = 0
    private var resignedAt: TimeInterval = 0

    // Motion (design: "Motion spec"). The curve is the viewer's --ease-out-strong token,
    // cubic-bezier(0.19, 1, 0.22, 1) in web/public/tokens.css.
    private static let openDuration: TimeInterval = 0.15
    private static let closeDuration: TimeInterval = 0.10
    private static let openScale: CGFloat = 0.97
    private static var easeOutStrong: CAMediaTimingFunction { CAMediaTimingFunction(controlPoints: 0.19, 1, 0.22, 1) }

    init(home: URL) {
        self.home = home
        super.init()
        let container = NSView(frame: NSRect(x: 0, y: 0, width: panelWidth, height: panelDefaultHeight))
        container.wantsLayer = true
        for (view, parent) in [(backdrop as NSView, container), (web.view, backdrop), (stateView, backdrop)] {
            view.frame = parent.bounds
            view.autoresizingMask = [.width, .height]
            parent.addSubview(view)
        }
        panel.contentView = container
        panel.delegate = self
        panel.onEscape = { [weak self] in self?.escape() ?? false }

        web.onMessage = { [weak self] in self?.handle($0) }
        web.onLoaded = { [weak self] in self?.pageLoaded() }
        web.onFailed = { [weak self] in self?.pageFailed($0) }
        presence.locked = ScreenWatcher.lockedNow
        watcher = ScreenWatcher { [weak self] in self?.screenChanged($0) }
        render()
    }

    // MARK: the server

    /// The client's state changed. The page is loaded as soon as there is a server, long
    /// before the panel is first shown.
    func update(_ next: ClientState) {
        state = next
        if next == .notRunning { forgetPage() }
        if case .page(let base) = panelContent(for: next, loaded: web.base), web.base != base {
            pageReady = false
            told = nil
            web.load(base)
        }
        render()
    }

    /// Another home folder: nothing of the old server's stays.
    func reset(home: URL) {
        self.home = home
        state = .connecting
        forgetPage()
        render()
    }

    private func forgetPage() {
        retry += 1
        pageReady = false
        told = nil
        contentHeight = nil
        web.unload()
    }

    private func pageLoaded() {
        pageReady = true
        // this page has heard no event yet, whatever the last one was told
        told = nil
        render()
    }

    /// Not a broken page: the native state, and another try while the server is there.
    private func pageFailed(_ why: String) {
        log("panel load failed: \(why)")
        pageReady = false
        told = nil
        render()
        retry += 1
        let attempt = retry
        DispatchQueue.main.asyncAfter(deadline: .now() + 2) { [weak self] in
            MainActor.assumeIsolated {
                guard let self, self.retry == attempt, case .connected(let base, _) = self.state else { return }
                self.web.load(base)
            }
        }
    }

    /// Draw the page or the native state, and tell the page what that makes it.
    private func render() {
        let content = panelContent(for: state, loaded: web.base)
        var showsPage = false
        if case .page = content { showsPage = pageReady }
        web.view.isHidden = !showsPage
        stateView.isHidden = showsPage
        stateView.show(content, home: home)
        presence.page = showsPage
        if phase == .open || phase == .opening { panel.makeFirstResponder(showsPage ? web.view : nil) }
        place()
        tellPage()
    }

    // MARK: shown

    private func screenChanged(_ change: ScreenWatcher.Change) {
        switch change {
        case .locked(let on): presence.locked = on
        case .displayAsleep(let on): presence.displayAsleep = on
        case .screensaver(let on): presence.screensaver = on
        }
        tellPage()
    }

    /// Send `howdah:shown` when the value changed, or when the page has not heard one.
    private func tellPage() {
        guard pageReady else { return }
        let shown = presence.shown
        guard told != shown else { return }
        // a closed panel logs its own "hidden" line; this one is for a screen that went away
        if told != nil, presence.open { log("panel shown=\(shown)" + (presence.hiddenReason.map { " reason=\($0)" } ?? "")) }
        told = shown
        web.sendShown(shown)
    }

    // MARK: show and hide

    func toggle(by trigger: Trigger) {
        switch phase {
        case .open, .opening:
            // HOW-157: a notch that opened by itself has no keys yet; the hotkey gives it them first
            if trigger == .hotkey, notch?.place != nil, notchKeyAction(isKey: panel.isKeyWindow) == .focus {
                panel.makeKeyAndOrderFront(nil)
                return
            }
            close(reason: trigger.rawValue, animated: trigger == .click)
        case .closed, .closing:
            // the click that just took key from the panel has already closed it
            if trigger == .click, ProcessInfo.processInfo.systemUptime - resignedAt < 0.3 { return }
            show(by: trigger)
        }
    }

    func show(by trigger: Trigger) {
        let reversing = phase == .closing
        guard phase == .closed || reversing else { return }
        // HOW-157: the style is chosen at each show; a panel on its way out keeps the one it has
        if !reversing, case .notch(let at) = notch?.style ?? .menuBar {
            notch?.dress(panel, backdrop: backdrop, content: [web.view, stateView], as: at)
        }
        let fromNotch = notch?.place != nil
        guard trigger != .ask || fromNotch else { return }
        motion += 1
        let current = motion
        let animated = trigger != .hotkey && !NSWorkspace.shared.accessibilityDisplayShouldReduceMotion
        place()
        if !reversing { panel.alphaValue = animated ? 0 : 1 }
        phase = animated ? .opening : .open

        if trigger == .ask {
            // HOW-157: on screen, without the keyboard. The page answers on 1, 2 and Enter, and
            // the operator may be typing in another app. A click in it, or the hotkey, gives it keys.
            panel.orderFrontRegardless()
            notch?.runCheck(in: web.view)
            notch?.watchOutside(of: panel) { [weak self] in
                guard let self else { return }
                // a click on the status item is "outside" too, and must not open it again
                self.resignedAt = ProcessInfo.processInfo.systemUptime
                self.close(reason: "click-outside")
            }
        } else {
            // key without activating: the app in front stays in front
            panel.makeKeyAndOrderFront(nil)
        }
        panel.makeFirstResponder(presence.page ? web.view : nil)
        presence.open = true
        log("panel shown by=\(trigger.rawValue) style=\(fromNotch ? "notch" : "menu-bar") frontmost=\(frontmost())")
        tellPage()

        guard animated else {
            backdrop.layer?.removeAnimation(forKey: "howdah.scale")
            panel.alphaValue = 1
            return
        }
        let start = fromNotch ? notch?.grownFrom(backdrop) ?? CATransform3DIdentity : scaleTransform(PanelController.openScale)
        let duration = fromNotch ? NotchPresentation.openDuration : PanelController.openDuration
        scale(from: reversing ? presentedScale() : start, to: CATransform3DIdentity, duration: duration)
        fade(to: 1, duration: duration) { [weak self] in
            guard let self, self.motion == current else { return }
            self.phase = .open
            self.panel.invalidateShadow()
        }
    }

    /// Hide the panel. The frontmost app never changed, so its key window has focus again.
    func close(reason: String, animated: Bool = false) {
        guard phase == .open || phase == .opening else { return }
        let reversing = phase == .opening
        motion += 1
        let current = motion
        presence.open = false
        notch?.stopWatching()
        tellPage()
        log("panel hidden reason=\(reason) frontmost=\(frontmost())")

        guard animated, !NSWorkspace.shared.accessibilityDisplayShouldReduceMotion else {
            finishClose()
            return
        }
        phase = .closing
        // a plain fade; a click in the middle of the open also takes the scale back
        if reversing {
            scale(from: presentedScale(), to: scaleTransform(PanelController.openScale), duration: PanelController.closeDuration)
        }
        fade(to: 0, duration: PanelController.closeDuration) { [weak self] in
            guard let self, self.motion == current else { return }
            self.finishClose()
        }
    }

    private func finishClose() {
        phase = .closed
        panel.orderOut(nil)
        backdrop.layer?.removeAnimation(forKey: "howdah.scale")
        panel.alphaValue = 1
        notch?.undress(panel, backdrop: backdrop, content: [web.view, stateView])
    }

    /// HOW-157: a notch with the keys closes on resign-key, like the menu-bar panel.
    func windowDidBecomeKey(_ notification: Notification) { notch?.stopWatching() }

    /// HOW-157: the screens changed. A notch panel whose notch left (a closed lid) closes.
    func screensChanged() {
        if isOpen, notch?.stillThere == false { close(reason: "screen") }
    }

    func windowDidResignKey(_ notification: Notification) {
        guard phase == .open || phase == .opening else { return }
        resignedAt = ProcessInfo.processInfo.systemUptime
        close(reason: "resign-key")
    }

    private func escape() -> Bool {
        // over the page, Esc is the page's: it unwinds its own layers, then sends `close`
        guard !presence.page else { return false }
        close(reason: "escape")
        return true
    }

    private func frontmost() -> String {
        NSWorkspace.shared.frontmostApplication?.bundleIdentifier ?? "unknown"
    }

    // MARK: the bridge

    private func handle(_ message: PanelMessage) {
        switch message {
        case .close:
            close(reason: "page")
        case .openViewer(let path):
            guard let base = web.base, let url = viewerURL(base: base, path: path) else {
                log("panel openViewer refused")
                return
            }
            log("panel openViewer \(url.absoluteString)")
            close(reason: "open-viewer")
            if let onOpenViewer { onOpenViewer(path) } else { NSWorkspace.shared.open(url) }
        case .size(let height):
            contentHeight = height
            place()
        }
    }

    // MARK: place

    /// Under the status item, centred on it, inside the screen; the top edge stays where it is
    /// when the height changes.
    private func place() {
        // HOW-157: from the notch, the frame is the notch's
        if let frame = notch?.frame(content: pageReady ? contentHeight ?? panelDefaultHeight : panelDefaultHeight) {
            if frame != panel.frame { panel.setFrame(frame, display: true) }
            if panel.isVisible { panel.invalidateShadow() }
            return
        }
        let anchor = self.anchor()
        let screen = anchor.flatMap { rect in NSScreen.screens.first { $0.frame.contains(NSPoint(x: rect.midX, y: rect.midY)) } }
            ?? NSScreen.main ?? NSScreen.screens.first
        guard let visible = screen?.visibleFrame else { return }
        let gap: CGFloat = 6
        let margin: CGFloat = 8
        let top = min(anchor?.minY ?? visible.maxY, visible.maxY) - gap
        let room = top - visible.minY - margin
        let height = CGFloat(panelHeight(content: pageReady ? contentHeight ?? panelDefaultHeight : panelDefaultHeight, max: Double(room)))
        let width = CGFloat(panelWidth)
        let wanted = (anchor?.midX ?? visible.maxX - margin - width / 2) - width / 2
        // an open panel keeps its place when the item beside it changes width
        let x = phase == .closed ? max(visible.minX + margin, min(wanted, visible.maxX - margin - width)) : panel.frame.minX
        let frame = NSRect(x: x.rounded(), y: (top - height).rounded(), width: width, height: height)
        guard frame != panel.frame else { return }
        panel.setFrame(frame, display: true)
        if panel.isVisible { panel.invalidateShadow() }
    }

    // MARK: motion

    /// A scale about the point of the panel nearest the status item: the middle of the item,
    /// on the panel's top edge.
    private func scaleTransform(_ factor: CGFloat) -> CATransform3D {
        guard let layer = backdrop.layer else { return CATransformIdentity }
        let bounds = layer.bounds
        let anchorX = anchor().map { $0.midX - panel.frame.minX } ?? bounds.midX
        let pivot = CGPoint(x: max(0, min(anchorX, bounds.width)), y: backdrop.isFlipped ? 0 : bounds.height)
        // a layer transforms about its anchor point, which AppKit chooses; work from wherever it is
        let dx = pivot.x - bounds.width * layer.anchorPoint.x
        let dy = pivot.y - bounds.height * layer.anchorPoint.y
        var transform = CATransform3DMakeTranslation(-dx, -dy, 0)
        transform = CATransform3DConcat(transform, CATransform3DMakeScale(factor, factor, 1))
        return CATransform3DConcat(transform, CATransform3DMakeTranslation(dx, dy, 0))
    }

    /// The scale on screen at this moment, so a reversal starts from where the eye is.
    private func presentedScale() -> CATransform3D {
        backdrop.layer?.presentation()?.transform ?? CATransform3DIdentity
    }

    private func scale(from: CATransform3D, to: CATransform3D, duration: TimeInterval) {
        guard let layer = backdrop.layer else { return }
        let animation = CABasicAnimation(keyPath: "transform")
        animation.fromValue = NSValue(caTransform3D: from)
        animation.toValue = NSValue(caTransform3D: to)
        animation.duration = duration
        animation.timingFunction = PanelController.easeOutStrong
        // held at its end until the panel is ordered out, which removes it
        animation.fillMode = .forwards
        animation.isRemovedOnCompletion = CATransform3DIsIdentity(to)
        layer.add(animation, forKey: "howdah.scale")
    }

    /// Fade the window from the opacity it has now, so a second fade takes over the first.
    private func fade(to alpha: CGFloat, duration: TimeInterval, then done: @escaping @MainActor () -> Void) {
        NSAnimationContext.runAnimationGroup({ context in
            context.duration = duration
            context.timingFunction = PanelController.easeOutStrong
            panel.animator().alphaValue = alpha
        }, completionHandler: {
            MainActor.assumeIsolated { done() }
        })
    }
}

private let CATransformIdentity = CATransform3DIdentity
