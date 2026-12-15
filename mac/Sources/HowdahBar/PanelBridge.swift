// HOW-152: the web view that hosts /panel, and the `howdah` bridge. It is created at launch
// and kept alive, so showing the panel never waits on a load. What a message MEANS is decided
// in HowdahBarCore/PanelBridge.swift; this file is the WebKit wiring around it.
//
// The native code still sends no write and holds no token. The page it hosts is served by
// the viewer with the write token in its shell (HOW-81), as it would be in a browser tab —
// which is why the main frame may load nothing but <base>/panel.
import AppKit
import HowdahBarCore
import WebKit

@MainActor
final class PanelWeb: NSObject, WKNavigationDelegate, WKUIDelegate, WKScriptMessageHandler {
    let view: WKWebView
    /// the server whose page is asked for; nil when none is
    private(set) var base: URL?

    var onMessage: ((PanelMessage) -> Void)?
    /// the page finished loading: it has heard no `howdah:shown` yet
    var onLoaded: (() -> Void)?
    /// the load failed, the server answered something that is not the page, or the web process died
    var onFailed: ((String) -> Void)?

    /// howdah.css paints `body` with `--bg`, which would hide the vibrancy behind the web view.
    /// web/app/panel is not changed for the app, so the app adds this one rule itself.
    private static let transparentSheet = """
    (function () {
      var style = document.createElement("style");
      style.textContent = "html, body { background: transparent !important; }";
      (document.head || document.documentElement).appendChild(style);
    })();
    """

    override init() {
        let configuration = WKWebViewConfiguration()
        configuration.userContentController.addUserScript(
            WKUserScript(source: PanelWeb.transparentSheet, injectionTime: .atDocumentEnd, forMainFrameOnly: true))
        view = WKWebView(frame: NSRect(x: 0, y: 0, width: panelWidth, height: panelDefaultHeight), configuration: configuration)
        super.init()
        // the controller holds this object; the content controller must not hold it too
        configuration.userContentController.add(WeakMessageHandler(self), name: "howdah")
        view.navigationDelegate = self
        view.uiDelegate = self
        view.setValue(false, forKey: "drawsBackground")
        view.allowsBackForwardNavigationGestures = false
        view.allowsMagnification = false
    }

    func load(_ base: URL) {
        self.base = base
        view.load(URLRequest(url: panelURL(base: base), cachePolicy: .reloadIgnoringLocalCacheData))
    }

    /// Forget the page: its server is gone, or the home folder changed.
    func unload() {
        base = nil
        view.stopLoading()
        view.loadHTMLString("", baseURL: nil)
    }

    func sendShown(_ shown: Bool) {
        guard base != nil else { return }
        view.evaluateJavaScript(shownScript(shown), completionHandler: nil)
    }

    // MARK: WKScriptMessageHandler

    func userContentController(_ controller: WKUserContentController, didReceive message: WKScriptMessage) {
        // only the panel page itself speaks on the bridge
        guard message.frameInfo.isMainFrame, let base, let url = message.frameInfo.request.url, isPanelURL(url, base: base) else { return }
        guard let decoded = decodePanelMessage(message.body) else {
            log("panel message refused")
            return
        }
        onMessage?(decoded)
    }

    // MARK: WKNavigationDelegate

    func webView(_ webView: WKWebView, decidePolicyFor action: WKNavigationAction) async -> WKNavigationActionPolicy {
        guard let url = action.request.url else { return .cancel }
        // a frame inside the page is the page's business
        if let target = action.targetFrame, !target.isMainFrame { return .allow }
        if action.targetFrame != nil {
            if url.absoluteString == "about:blank" { return .allow }
            if let base, isPanelURL(url, base: base) { return .allow }
        }
        // anything else a person clicked belongs in the browser, never in the panel
        if action.navigationType == .linkActivated { openInBrowser(url) }
        return .cancel
    }

    func webView(_ webView: WKWebView, decidePolicyFor response: WKNavigationResponse) async -> WKNavigationResponsePolicy {
        guard response.isForMainFrame, let http = response.response as? HTTPURLResponse else { return .allow }
        if http.statusCode == 200 { return .allow }
        // an older server with no /panel answers 404: the native state, not its error page
        failed("status \(http.statusCode)")
        return .cancel
    }

    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
        guard let base, let url = webView.url, isPanelURL(url, base: base) else { return }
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

    /// `target="_blank"` and `window.open`: the browser, and no second web view.
    func webView(_ webView: WKWebView, createWebViewWith configuration: WKWebViewConfiguration,
                 for action: WKNavigationAction, windowFeatures: WKWindowFeatures) -> WKWebView? {
        if let url = action.request.url { openInBrowser(url) }
        return nil
    }

    private func failed(_ why: String) {
        guard base != nil else { return }
        onFailed?(why)
    }

    private func openInBrowser(_ url: URL) {
        guard url.scheme == "http" || url.scheme == "https" else { return }
        NSWorkspace.shared.open(url)
    }
}

/// WKUserContentController retains its handlers; this keeps that from being a cycle.
private final class WeakMessageHandler: NSObject, WKScriptMessageHandler {
    private weak var target: (any WKScriptMessageHandler)?

    init(_ target: any WKScriptMessageHandler) { self.target = target }

    func userContentController(_ controller: WKUserContentController, didReceive message: WKScriptMessage) {
        target?.userContentController(controller, didReceive: message)
    }
}
