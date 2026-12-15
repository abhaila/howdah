// HOW-154: the web view that hosts the viewer in the app's window, and the `howdah` bridge
// the injected scripts speak on. What a message MEANS, and the scripts themselves, are in
// HowdahBarCore/WindowBridge.swift; this file is the WebKit wiring around them.
//
// The native code sends no write and holds no token. The page is the viewer's own shell,
// served with the write token in it (HOW-81) exactly as to a browser tab — which is why the
// main frame may load nothing but this server, and why only the main frame of this server may
// speak on the bridge.
//
// It uses the default, persistent data store, the one the panel's web view uses: the viewer
// keeps "the operator has seen a notification" and the theme in localStorage, and both have
// to survive a restart.
import AppKit
import HowdahBarCore
import WebKit

@MainActor
final class WindowWeb: NSObject, WKNavigationDelegate, WKUIDelegate, WKScriptMessageHandlerWithReply, WKDownloadDelegate {
    let view: WKWebView
    /// the server whose page is asked for; nil when none is
    private(set) var base: URL?

    /// A message from the page; the answer is the reply its promise resolves with.
    var onMessage: ((WindowMessage) async -> Any?)?
    /// the page finished loading: it has heard nothing from the app yet
    var onLoaded: (() -> Void)?
    var onFailed: ((String) -> Void)?

    override init() {
        let configuration = WKWebViewConfiguration()
        view = WKWebView(frame: NSRect(x: 0, y: 0, width: 1280, height: 800), configuration: configuration)
        super.init()
        configuration.userContentController.addScriptMessageHandler(WeakReplyHandler(self), contentWorld: .page, name: "howdah")
        view.navigationDelegate = self
        view.uiDelegate = self
        view.allowsBackForwardNavigationGestures = true
        view.allowsMagnification = false
        // `-inspect YES`: Safari's Web Inspector may attach, for a check of the page itself
        if UserDefaults.standard.bool(forKey: "inspect") { view.isInspectable = true }
    }

    /// The page's address now (the viewer routes with the History API, so this moves without a load).
    var url: URL? {
        guard let base, let url = view.url, isViewerURL(url, base: base) else { return nil }
        return url
    }

    /// Load a page of this server. `scripts` are injected before the page's own code runs;
    /// they are set again for each load because the permission one carries the system's answer.
    func load(_ url: URL, base: URL, scripts: [String]) {
        self.base = base
        let controller = view.configuration.userContentController
        controller.removeAllUserScripts()
        for source in scripts {
            controller.addUserScript(WKUserScript(source: source, injectionTime: .atDocumentStart, forMainFrameOnly: true))
        }
        view.load(URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData))
    }

    /// Forget the page: the window closed, its server is gone, or the home folder changed.
    func unload() {
        base = nil
        view.stopLoading()
        view.loadHTMLString("", baseURL: nil)
    }

    func send(_ script: String) {
        guard base != nil else { return }
        view.evaluateJavaScript(script, completionHandler: nil)
    }

    // MARK: WKScriptMessageHandlerWithReply

    func userContentController(_ controller: WKUserContentController, didReceive message: WKScriptMessage) async -> (Any?, String?) {
        // only the viewer's own page speaks on the bridge
        guard message.frameInfo.isMainFrame, let base, let url = message.frameInfo.request.url, isViewerURL(url, base: base) else {
            return (nil, "refused")
        }
        guard let decoded = decodeWindowMessage(message.body) else {
            log("window message refused")
            return (nil, "refused")
        }
        return (await onMessage?(decoded), nil)
    }

    // MARK: WKNavigationDelegate

    func webView(_ webView: WKWebView, decidePolicyFor action: WKNavigationAction) async -> WKNavigationActionPolicy {
        guard let url = action.request.url else { return .cancel }
        // a link with `download` (a report, a drawing's copy): a file, not a page
        if action.shouldPerformDownload { return .download }
        // a frame inside the page (the run report) is the page's business
        if let target = action.targetFrame, !target.isMainFrame { return .allow }
        if action.targetFrame != nil {
            if url.absoluteString == "about:blank" { return .allow }
            if let base, isViewerURL(url, base: base) { return .allow }
        }
        // anything else a person clicked (a pull request, a ticket) belongs in the browser
        if action.navigationType == .linkActivated { openInBrowser(url) }
        return .cancel
    }

    func webView(_ webView: WKWebView, decidePolicyFor response: WKNavigationResponse) async -> WKNavigationResponsePolicy {
        if !response.canShowMIMEType { return .download }
        guard response.isForMainFrame, let http = response.response as? HTTPURLResponse else { return .allow }
        if http.statusCode == 200 { return .allow }
        failed("status \(http.statusCode)")
        return .cancel
    }

    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
        guard url != nil else { return }
        onLoaded?()
    }

    func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: Error) {
        failed(error.localizedDescription)
    }

    func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) {
        // a cancelled policy and a navigation that became a download arrive here too
        let code = (error as NSError).code
        if code == 102 || code == NSURLErrorCancelled { return }
        failed(error.localizedDescription)
    }

    func webViewWebContentProcessDidTerminate(_ webView: WKWebView) {
        failed("web process ended")
    }

    func webView(_ webView: WKWebView, navigationAction: WKNavigationAction, didBecome download: WKDownload) {
        download.delegate = self
    }

    func webView(_ webView: WKWebView, navigationResponse: WKNavigationResponse, didBecome download: WKDownload) {
        download.delegate = self
    }

    // MARK: WKDownloadDelegate — into the Downloads folder, as a browser would

    func download(_ download: WKDownload, decideDestinationUsing response: URLResponse, suggestedFilename: String) async -> URL? {
        guard let folder = FileManager.default.urls(for: .downloadsDirectory, in: .userDomainMask).first else { return nil }
        let name = (suggestedFilename as NSString).lastPathComponent
        let safe = name.isEmpty || name.hasPrefix(".") ? "howdah-download" : name
        let stem = (safe as NSString).deletingPathExtension
        let ext = (safe as NSString).pathExtension
        var target = folder.appendingPathComponent(safe)
        var n = 1
        // never over a file that is there
        while FileManager.default.fileExists(atPath: target.path) {
            n += 1
            target = folder.appendingPathComponent(ext.isEmpty ? "\(stem) \(n)" : "\(stem) \(n).\(ext)")
        }
        log("window download \(target.lastPathComponent)")
        return target
    }

    func downloadDidFinish(_ download: WKDownload) {
        // the Downloads stack in the Dock bounces, as for a browser's download
        DistributedNotificationCenter.default().post(name: Notification.Name("com.apple.DownloadFileFinished"), object: nil)
    }

    func download(_ download: WKDownload, didFailWithError error: Error, resumeData: Data?) {
        log("window download failed: \(error.localizedDescription)")
    }

    // MARK: WKUIDelegate

    /// `target="_blank"` and `window.open`: the browser, and no second web view.
    func webView(_ webView: WKWebView, createWebViewWith configuration: WKWebViewConfiguration,
                 for action: WKNavigationAction, windowFeatures: WKWindowFeatures) -> WKWebView? {
        if let url = action.request.url { openInBrowser(url) }
        return nil
    }

    /// `<input type="file">`: the system's open panel.
    func webView(_ webView: WKWebView, runOpenPanelWith parameters: WKOpenPanelParameters, initiatedByFrame frame: WKFrameInfo) async -> [URL]? {
        let panel = NSOpenPanel()
        panel.allowsMultipleSelection = parameters.allowsMultipleSelection
        panel.canChooseDirectories = parameters.allowsDirectories
        panel.canChooseFiles = true
        guard let window = webView.window else { return panel.runModal() == .OK ? panel.urls : nil }
        return await panel.beginSheetModal(for: window) == .OK ? panel.urls : nil
    }

    private func failed(_ why: String) {
        guard base != nil else { return }
        onFailed?(why)
    }

    private func openInBrowser(_ url: URL) {
        guard url.scheme == "http" || url.scheme == "https" || url.scheme == "mailto" else { return }
        NSWorkspace.shared.open(url)
    }
}

/// WKUserContentController retains its handlers; this keeps that from being a cycle.
private final class WeakReplyHandler: NSObject, WKScriptMessageHandlerWithReply {
    private weak var target: (any WKScriptMessageHandlerWithReply)?

    init(_ target: any WKScriptMessageHandlerWithReply) { self.target = target }

    func userContentController(_ controller: WKUserContentController, didReceive message: WKScriptMessage) async -> (Any?, String?) {
        guard let target else { return (nil, "gone") }
        return await target.userContentController(controller, didReceive: message)
    }
}
