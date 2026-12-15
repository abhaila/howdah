// HOW-156: the overnight screensaver. A glance at a sleeping Mac shows whether the runs are
// still working: the viewer's own swarm, live while the server has live runs, the last twelve
// hours replayed while it has none, and the bare night ground while there is no server.
//
// One engine: the picture is the /panel page in a web view (SaverWeb.swift), never a native
// port. Every decision is pure in HowdahBarCore/Saver.swift and tested there; this file wires
// the client's state to the web view.
//
// IT ACKNOWLEDGES NOTHING (see Saver.swift for how). The native code sends only GETs and
// holds no token, like the menu-bar app; the page it hosts is stopped from writing.
//
// The screensaver host (legacyScreenSaver) makes a view per display and one more for the
// System Settings preview, and on recent macOS does not reliably call `stopAnimation`, so the
// view also tears down on the `com.apple.screensaver.willstop` distributed notification.
//
// No timer drives a frame (`animateOneFrame` does nothing; the page animates itself). The
// only timers are the replay's reload and the retry after a failed load.
import AppKit
import HowdahBarCore
import ScreenSaver

@objc(HowdahSaverView)
public final class HowdahSaverView: ScreenSaverView {
    /// The Howdah home folder. `~/.howdah` of the real user; the preview host may set another
    /// before `startAnimation`.
    public var home: URL = realHomeDirectory().appendingPathComponent(".howdah", isDirectory: true)

    private var web: SaverWeb?
    private var client: ServerClient?
    /// reports from a client that has since been stopped are not drawn
    private var generation = 0
    private var state: ClientState = .connecting
    private var dials = SwarmDials()
    /// what is on screen, or asked for
    private var shown: SaverContent = .quiet
    /// a load failed: quiet, until the retry
    private var failedLoad = false
    /// invalidates a scheduled reload or retry
    private var ticket = 0
    private var stopObserver: NSObjectProtocol?

    public override init?(frame: NSRect, isPreview: Bool) {
        super.init(frame: frame, isPreview: isPreview)
        setUp()
    }

    public required init?(coder: NSCoder) {
        super.init(coder: coder)
        setUp()
    }

    private func setUp() {
        wantsLayer = true
        // until a page has said what the night ground is, the quiet field is black
        layer?.backgroundColor = NSColor.black.cgColor
        animationTimeInterval = 3600
    }

    public override var hasConfigureSheet: Bool { false }
    public override var configureSheet: NSWindow? { nil }
    public override func animateOneFrame() {}

    public override func startAnimation() {
        super.startAnimation()
        begin()
    }

    public override func stopAnimation() {
        super.stopAnimation()
        end()
    }

    // MARK: start and stop

    private func begin() {
        guard client == nil else { return }
        generation += 1
        let mine = generation
        let home = home
        log("home \(home.path)")

        let web = SaverWeb(frame: bounds)
        web.view.autoresizingMask = [.width, .height]
        web.view.isHidden = true
        addSubview(web.view)
        web.onRule = { [weak self] in self?.apply() }
        web.onLoaded = { [weak self] in self?.loaded() }
        web.onFailed = { [weak self] why in self?.loadFailed(why) }
        self.web = web

        let next = ServerClient(
            transport: URLSessionTransport(),
            locate: { locateServer(home: home) },
            onChange: { [weak self] state in
                DispatchQueue.main.async {
                    MainActor.assumeIsolated { self?.report(state, from: mine) }
                }
            },
            onSwarm: { [weak self] feed in
                DispatchQueue.main.async {
                    MainActor.assumeIsolated { self?.report(feed, from: mine) }
                }
            }
        )
        client = next
        Task { await next.start() }

        stopObserver = DistributedNotificationCenter.default().addObserver(
            forName: Notification.Name("com.apple.screensaver.willstop"), object: nil, queue: .main
        ) { [weak self] _ in
            MainActor.assumeIsolated { self?.end() }
        }
    }

    private func end() {
        guard let client else { return }
        generation += 1
        ticket += 1
        self.client = nil
        Task { await client.stop() }
        if let stopObserver { DistributedNotificationCenter.default().removeObserver(stopObserver) }
        stopObserver = nil
        web?.view.removeFromSuperview()
        web = nil
        state = .connecting
        shown = .quiet
        failedLoad = false
    }

    // MARK: the client's reports

    private func report(_ next: ClientState, from generation: Int) {
        guard generation == self.generation else { return }
        state = next
        // a server that came back is asked again at once, not at the retry
        if case .connected = next {} else { failedLoad = false }
        apply()
    }

    private func report(_ feed: SwarmFeed?, from generation: Int) {
        guard generation == self.generation, let feed else { return }
        dials = feed.dials
    }

    /// Draw what the state asks for. Equal content is left alone, so new counts never reload.
    private func apply() {
        guard let web else { return }
        let want = failedLoad ? SaverContent.quiet : saverSurface(saverContent(for: state), guard: web.rule)
        guard want != shown else { return }
        shown = want
        ticket += 1
        log(want.logLine)
        load()
    }

    private func load() {
        guard let web else { return }
        switch shown {
        case .quiet:
            web.view.isHidden = true
            web.unload()
        case .live(let base), .replay(let base):
            // hidden until it has loaded: the quiet field, never a half-drawn page
            web.view.isHidden = true
            guard let url = saverURL(shown, now: Date()) else { return }
            // each pass of a replay is a line, so its loop can be read from stderr
            if case .replay = shown, let window = url.query { log("replay window \(window)") }
            web.load(url, base: base)
        }
    }

    private func loaded() {
        guard let web, shown != .quiet else { return }
        web.view.isHidden = false
        web.readGround { [weak self] ground in
            self?.layer?.backgroundColor = CGColor(srgbRed: ground.red, green: ground.green, blue: ground.blue, alpha: 1)
        }
        // a replay ends; play the hours before now again
        if case .replay = shown {
            let wait = saverReplayLoop(window: saverReplayHours * 3600, speed: dials.replaySpeed)
            after(wait) { $0.load() }
        }
    }

    private func loadFailed(_ why: String) {
        guard shown != .quiet else { return }
        log("load failed: \(why)")
        failedLoad = true
        apply()
        // while the server still answers the client, ask for the page again
        after(2) {
            $0.failedLoad = false
            $0.apply()
        }
    }

    /// Run on the main actor after `seconds`, unless what is shown changed in between.
    private func after(_ seconds: TimeInterval, _ work: @escaping @MainActor (HowdahSaverView) -> Void) {
        let mine = ticket
        DispatchQueue.main.asyncAfter(deadline: .now() + seconds) { [weak self] in
            MainActor.assumeIsolated {
                guard let self, self.ticket == mine else { return }
                work(self)
            }
        }
    }
}

private func log(_ line: String) {
    FileHandle.standardError.write(Data("howdahsaver: \(line)\n".utf8))
}
