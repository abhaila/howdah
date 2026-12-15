// HOW-156: the web view that hosts /panel for the screensaver. What it may load and what is
// injected are decided in HowdahBarCore/Saver.swift; this file is the WebKit wiring.
//
// It differs from the app's panel host (HowdahBar/PanelBridge.swift) in what it leaves out:
// no `howdah` message handler (so the page's bridge finds nobody and posts nothing), no
// `howdah:shown` event, no clicks, no window opened, nothing kept on disk. And it adds the
// two guards that stop the page writing: the content rule and the read-only script.
import AppKit
import HowdahBarCore
import WebKit

/// A web view nothing can press: the page is a picture here.
final class InertWebView: WKWebView {
    override func hitTest(_ point: NSPoint) -> NSView? { nil }
    override var acceptsFirstResponder: Bool { false }
}

@MainActor
final class SaverWeb: NSObject, WKNavigationDelegate, WKUIDelegate {
    let view: InertWebView
    /// the server whose page is asked for; nil when none is
    private(set) var base: URL?
    /// has the rule that blocks the acknowledgement compiled
    private(set) var rule: SaverGuard = .pending

    var onRule: (() -> Void)?
    var onLoaded: (() -> Void)?
    /// the load failed, the server answered something that is not the page, or the web process died
    var onFailed: ((String) -> Void)?

    init(frame: NSRect) {
        let configuration = WKWebViewConfiguration()
        // no cookies, no cache, no storage: nothing of the page outlives the screensaver
        configuration.websiteDataStore = .nonPersistent()
        let content = configuration.userContentController
        content.addUserScript(WKUserScript(source: saverReadOnlyScript, injectionTime: .atDocumentStart, forMainFrameOnly: false))
        content.addUserScript(WKUserScript(source: saverStyleScript, injectionTime: .atDocumentStart, forMainFrameOnly: true))
        view = InertWebView(frame: frame, configuration: configuration)
        super.init()
        view.navigationDelegate = self
        view.uiDelegate = self
        view.appearance = NSAppearance(named: .darkAqua)
        view.setValue(false, forKey: "drawsBackground")
        view.allowsBackForwardNavigationGestures = false
        view.allowsMagnification = false
        compileRule(into: content)
    }

    /// The store is a folder of this process's own: the screensaver host is sandboxed, and
    /// its temporary directory is the one place it can surely write.
    private func compileRule(into content: WKUserContentController) {
        let folder = FileManager.default.temporaryDirectory.appendingPathComponent("howdah-saver-rules", isDirectory: true)
        try? FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
        guard let store = WKContentRuleListStore(url: folder) else {
            rule = .failed
            return
        }
        store.compileContentRuleList(forIdentifier: "howdah-saver-ack", encodedContentRuleList: saverAckRuleList) { [weak self] list, _ in
            MainActor.assumeIsolated {
                guard let self else { return }
                if let list {
                    content.add(list)
                    self.rule = .ready
                } else {
                    self.rule = .failed
                }
                self.onRule?()
            }
        }
    }

    func load(_ url: URL, base: URL) {
        self.base = base
        view.load(URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData))
    }

    /// Forget the page: its server is gone.
    func unload() {
        guard base != nil else { return }
        base = nil
        view.stopLoading()
        view.loadHTMLString("", baseURL: nil)
    }

    /// The colour the page painted its ground, for the native field behind it.
    func readGround(_ done: @escaping @MainActor (RGB) -> Void) {
        view.evaluateJavaScript(saverGroundScript) { value, _ in
            MainActor.assumeIsolated {
                if let text = value as? String, let colour = parseCSSRGB(text) { done(colour) }
            }
        }
    }

    // MARK: WKNavigationDelegate

    func webView(_ webView: WKWebView, decidePolicyFor action: WKNavigationAction) async -> WKNavigationActionPolicy {
        guard let url = action.request.url else { return .cancel }
        // a frame inside the page is the page's business
        if let target = action.targetFrame, !target.isMainFrame { return .allow }
        guard action.targetFrame != nil else { return .cancel }
        if url.absoluteString == "about:blank" { return .allow }
        // the page, read: a form posted at it is not a page load
        if let base, isSaverURL(url, base: base), (action.request.httpMethod ?? "GET") == "GET" { return .allow }
        return .cancel
    }

    func webView(_ webView: WKWebView, decidePolicyFor response: WKNavigationResponse) async -> WKNavigationResponsePolicy {
        guard response.isForMainFrame, let http = response.response as? HTTPURLResponse else { return .allow }
        if http.statusCode == 200 { return .allow }
        // an older server with no /panel answers 404: the quiet field, not its error page
        failed("status \(http.statusCode)")
        return .cancel
    }

    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
        guard let base, let url = webView.url, isSaverURL(url, base: base) else { return }
        onLoaded?()
    }

    func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: Error) {
        failed(error.localizedDescription)
    }

    func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) {
        // the cancel in the response policy above arrives here too, and was already reported
        if (error as NSError).code == 102 || (error as NSError).code == NSURLErrorCancelled { return }
        failed(error.localizedDescription)
    }

    func webViewWebContentProcessDidTerminate(_ webView: WKWebView) {
        failed("web process ended")
    }

    // MARK: WKUIDelegate

    /// `target="_blank"` and `window.open`: nowhere. A screensaver opens nothing.
    func webView(_ webView: WKWebView, createWebViewWith configuration: WKWebViewConfiguration,
                 for action: WKNavigationAction, windowFeatures: WKWindowFeatures) -> WKWebView? {
        nil
    }

    private func failed(_ why: String) {
        guard base != nil else { return }
        onFailed?(why)
    }
}
