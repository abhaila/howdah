// HOW-156: a window that hosts the screensaver's view, so it can be looked at and checked
// without installing it or locking the screen. `HowdahSaverPreview -home /some/home` points
// it at another Howdah home (Foundation reads the command line as defaults). Its stderr is
// the saver's own: one line per change of what is drawn.
import AppKit
import HowdahSaver

@MainActor
final class Host: NSObject, NSApplicationDelegate, NSWindowDelegate {
    private var window: NSWindow?
    private var saver: HowdahSaverView?

    func applicationDidFinishLaunching(_ notification: Notification) {
        let frame = NSRect(x: 0, y: 0, width: 1280, height: 720)
        guard let saver = HowdahSaverView(frame: frame, isPreview: false) else { return }
        if let path = UserDefaults.standard.string(forKey: "home"), !path.isEmpty {
            saver.home = URL(fileURLWithPath: (path as NSString).expandingTildeInPath, isDirectory: true)
        }
        let window = NSWindow(contentRect: frame, styleMask: [.titled, .closable, .resizable], backing: .buffered, defer: false)
        window.title = "Howdah screensaver"
        window.contentView = saver
        window.delegate = self
        window.center()
        window.makeKeyAndOrderFront(nil)
        NSApp.activate(ignoringOtherApps: true)
        self.window = window
        self.saver = saver
        saver.startAnimation()
    }

    func windowWillClose(_ notification: Notification) {
        saver?.stopAnimation()
        NSApp.terminate(nil)
    }
}

let app = NSApplication.shared
let host = Host()
app.delegate = host
app.setActivationPolicy(.regular)
app.run()
