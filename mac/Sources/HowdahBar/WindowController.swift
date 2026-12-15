// HOW-154: the app's window. This file owns WHEN it opens and closes, which page it holds, and
// what the page is told; what each of those decisions is lives in HowdahBarCore
// (WindowBridge.swift), where it is tested.
//
// THE PAGE LIVES ONLY WHILE THE WINDOW IS OPEN. Closing the window unloads it, exactly as
// closing a browser tab would: the viewer's presence beat stops, the OS notifier takes over
// again once the beat is stale, and a ring that was left to the viewer and not acknowledged
// is rung again by the watchdog (HOW-94). A page kept alive in a closed window would beat
// "a notifying viewer is here" with nobody in front of it.
//
// THE PAGE IS TOLD WHETHER IT IS IN FRONT OF A PERSON (WindowPresence), and again after every
// load, because the viewer acknowledges every listed ask while it believes it is focused. A
// locked screen, a sleeping display and the screensaver all say "not focused".
//
// Each decision is one line on stderr.
import AppKit
import HowdahBarCore

@MainActor
final class WindowController: NSObject, NSWindowDelegate {
    private var window: HowdahWindow?
    private var web: WindowWeb?
    private let stateView = PanelStateView(frame: .zero)
    private let notifications = WindowNotifications()
    private var watcher: ScreenWatcher?
    private var observers: [NSObjectProtocol] = []
    private var mouseMonitor: Any?
    private var lastMouseDown: NSEvent?

    private var home: URL
    private var state: ClientState = .connecting
    private var presence = WindowPresence()
    /// HOW-157: is the window in front of a person now (what its page is told).
    var isFocused: Bool { presence.focused }
    /// what the page was last told; nil when it has been told nothing
    private var told: Bool?
    private var pageReady = false
    private var retry = 0
    /// where the window was when it was last closed
    private var lastURL: URL?

    init(home: URL) {
        self.home = home
        super.init()
        presence.locked = ScreenWatcher.lockedNow
        presence.active = NSApp.isActive
        watcher = ScreenWatcher { [weak self] in self?.screenChanged($0) }
        let center = NotificationCenter.default
        observers.append(center.addObserver(forName: NSApplication.didBecomeActiveNotification, object: nil, queue: .main) { [weak self] _ in
            MainActor.assumeIsolated { self?.appActive(true) }
        })
        observers.append(center.addObserver(forName: NSApplication.didResignActiveNotification, object: nil, queue: .main) { [weak self] _ in
            MainActor.assumeIsolated { self?.appActive(false) }
        })
        notifications.onPermission = { [weak self] in self?.web?.send(permissionScript($0)) }
        notifications.onClick = { [weak self] id in
            guard let self else { return }
            log("notify clicked")
            self.open(by: "notification")
            if let id { self.web?.send(clickedScript(id: id)) }
        }
    }

    // MARK: open and close

    /// Show the window, at `path` when one is asked for (a panel row, "All runs").
    func open(path: String? = nil, by trigger: String) {
        let (window, web) = build()
        if window.isMiniaturized { window.deminiaturize(nil) }
        NSApp.activate(ignoringOtherApps: true)
        window.makeKeyAndOrderFront(nil)
        presence.open = true
        presence.key = window.isKeyWindow
        presence.active = NSApp.isActive
        log("window shown by=\(trigger)")
        if case .connected(let base, _) = state {
            let target = windowURL(base: base, path: path, last: web.url ?? lastURL)
            // already there (a second click on the Dock): the page is not loaded again
            if web.base != base || (path != nil && web.url != target) { load(target, base: base) }
        }
        render()
    }

    private func build() -> (HowdahWindow, WindowWeb) {
        if let window, let web { return (window, web) }
        let window = HowdahWindow()
        let web = WindowWeb()
        let container = NSView(frame: window.contentLayoutRect)
        for view in [web.view, stateView] as [NSView] {
            view.frame = container.bounds
            view.autoresizingMask = [.width, .height]
            container.addSubview(view)
        }
        window.contentView = container
        window.delegate = self
        web.onMessage = { [weak self] in await self?.handle($0) }
        web.onLoaded = { [weak self] in self?.pageLoaded() }
        web.onFailed = { [weak self] in self?.pageFailed($0) }
        // the press that a `drag` message is about: the window can only be moved with its event
        mouseMonitor = NSEvent.addLocalMonitorForEvents(matching: .leftMouseDown) { [weak self] event in
            MainActor.assumeIsolated {
                if let self, event.window === self.window { self.lastMouseDown = event }
            }
            return event
        }
        self.window = window
        self.web = web
        return (window, web)
    }

    func windowWillClose(_ notification: Notification) {
        if let url = web?.url { lastURL = url }
        presence.open = false
        presence.key = false
        forgetPage()
        log("window closed")
    }

    func reload() {
        guard presence.open, let web, case .connected(let base, _) = state else { return }
        load(windowURL(base: base, path: nil, last: web.url), base: base)
        render()
    }

    // MARK: the server

    func update(_ next: ClientState) {
        state = next
        guard presence.open || window?.isMiniaturized == true, let web else { return }
        if next == .notRunning { forgetPage() }
        if case .connected(let base, _) = next, web.base != base {
            load(windowURL(base: base, path: nil, last: lastURL), base: base)
        }
        render()
    }

    /// Another home folder: nothing of the old server's stays.
    func reset(home: URL) {
        self.home = home
        state = .connecting
        lastURL = nil
        forgetPage()
        render()
    }

    private func load(_ url: URL, base: URL) {
        guard let web else { return }
        pageReady = false
        told = nil
        var scripts = [focusShim, chromeShim()]
        if WindowNotifications.available { scripts.append(notificationShim(permission: notifications.permission)) }
        log("window page url=\(url.absoluteString)")
        web.load(url, base: base, scripts: scripts)
    }

    private func forgetPage() {
        retry += 1
        pageReady = false
        told = nil
        web?.unload()
    }

    private func pageLoaded() {
        pageReady = true
        // this page has heard nothing yet, whatever the last one was told
        told = nil
        web?.send(permissionScript(notifications.permission))
        web?.send(fullScreenScript(window?.styleMask.contains(.fullScreen) == true))
        render()
        // `strip` is the view under the top of the window: the page's, so its controls there work
        log("window page loaded strip=\(window?.stripHitClass() ?? "none")")
        runCheck()
    }

    /// `-windowEval <javascript>`: run it once in the first page loaded and print its answer,
    /// for a check with no hands (the README's "Checking it from a terminal").
    private var check = UserDefaults.standard.string(forKey: "windowEval")

    private func runCheck() {
        guard let script = check, let web else { return }
        check = nil
        web.view.callAsyncJavaScript(script, arguments: [:], in: nil, in: .page) { result in
            switch result {
            case .success(let value): log("window eval \(value)")
            case .failure(let error): log("window eval failed: \(error.localizedDescription)")
            }
        }
    }

    /// Not a broken page: the native state, and another try while the server is there.
    private func pageFailed(_ why: String) {
        log("window load failed: \(why)")
        pageReady = false
        told = nil
        render()
        retry += 1
        let attempt = retry
        DispatchQueue.main.asyncAfter(deadline: .now() + 2) { [weak self] in
            MainActor.assumeIsolated {
                guard let self, self.retry == attempt, self.presence.open, case .connected(let base, _) = self.state else { return }
                self.load(windowURL(base: base, path: nil, last: self.lastURL), base: base)
            }
        }
    }

    /// Draw the page or the native state, and tell the page what that makes it.
    private func render() {
        guard let window, let web else { return }
        let content = panelContent(for: state, loaded: web.base)
        var showsPage = false
        if case .page = content { showsPage = pageReady }
        web.view.isHidden = !showsPage
        stateView.isHidden = showsPage
        stateView.show(content, home: home)
        presence.page = showsPage
        if showsPage, window.firstResponder !== web.view, presence.open { window.makeFirstResponder(web.view) }
        tellPage()
    }

    // MARK: focused

    private func screenChanged(_ change: ScreenWatcher.Change) {
        switch change {
        case .locked(let on): presence.locked = on
        case .displayAsleep(let on): presence.displayAsleep = on
        case .screensaver(let on): presence.screensaver = on
        }
        tellPage()
    }

    private func appActive(_ on: Bool) {
        presence.active = on
        // the system's answer may have been changed in System Settings while the app was behind
        if on { notifications.refresh() }
        tellPage()
    }

    func windowDidBecomeKey(_ notification: Notification) { presence.key = true; tellPage() }
    func windowDidResignKey(_ notification: Notification) { presence.key = false; tellPage() }
    func windowDidMiniaturize(_ notification: Notification) { presence.open = false; tellPage() }
    func windowDidDeminiaturize(_ notification: Notification) { presence.open = true; tellPage() }
    func windowDidResize(_ notification: Notification) { window?.placeTrafficLights() }
    func windowDidEnterFullScreen(_ notification: Notification) { web?.send(fullScreenScript(true)) }
    func windowDidExitFullScreen(_ notification: Notification) {
        web?.send(fullScreenScript(false))
        window?.placeTrafficLights()
    }

    /// Tell the page whether it is focused when that changed, or when it has not heard.
    private func tellPage() {
        guard pageReady, let web else { return }
        let focused = presence.focused
        guard told != focused else { return }
        log("window focused=\(focused)" + (presence.hiddenReason.map { " reason=\($0)" } ?? ""))
        told = focused
        web.send(focusScript(focused))
    }

    // MARK: the bridge

    private func handle(_ message: WindowMessage) async -> Any? {
        switch message {
        case .notify(let id, let title, let body, let tag):
            notifications.post(id: id, title: title, body: body, tag: tag)
        case .notifyRequest:
            return await notifications.request().rawValue
        case .notifyClose(let id):
            notifications.close(id: id)
        case .drag:
            // only while the button is still down: a press already released moves nothing
            if let event = lastMouseDown, NSEvent.pressedMouseButtons & 1 == 1 { window?.performDrag(with: event) }
        case .zoom:
            window?.zoom(nil)
        }
        return nil
    }
}
