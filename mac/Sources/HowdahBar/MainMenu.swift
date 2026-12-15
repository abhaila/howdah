// HOW-154: the app's menu bar. With a Dock icon the app is an ordinary app, and a web view
// gets its editing keys from here: without an Edit menu, ⌘C, ⌘V, ⌘X, ⌘A and ⌘Z do nothing
// in the viewer's text fields.
//
// No key here is one the viewer binds (⌘K, ⌘I, ⌘S, ⌘Enter): a menu's key equivalent is
// taken before the page sees the key.
import AppKit

@MainActor
func makeMainMenu(settings: AppSettings, target: App) -> NSMenu {
    let main = NSMenu()
    func add(_ title: String, _ items: [NSMenuItem]) -> NSMenu {
        let menu = NSMenu(title: title)
        for item in items { menu.addItem(item) }
        let holder = NSMenuItem(title: title, action: nil, keyEquivalent: "")
        holder.submenu = menu
        main.addItem(holder)
        return menu
    }
    func item(_ title: String, _ action: Selector?, _ key: String = "", shift: Bool = false, to: AnyObject? = nil) -> NSMenuItem {
        let made = NSMenuItem(title: title, action: action, keyEquivalent: key)
        if shift { made.keyEquivalentModifierMask = [.command, .shift] }
        made.target = to
        return made
    }

    _ = add("HowdahBar", [item("About HowdahBar", #selector(NSApplication.orderFrontStandardAboutPanel(_:))), .separator()]
        + settings.menuItems()
        + [.separator(),
           item("Hide HowdahBar", #selector(NSApplication.hide(_:)), "h"),
           item("Quit HowdahBar", #selector(NSApplication.terminate(_:)), "q")])

    _ = add("Edit", [
        item("Undo", Selector(("undo:")), "z"),
        item("Redo", Selector(("redo:")), "z", shift: true),
        .separator(),
        item("Cut", #selector(NSText.cut(_:)), "x"),
        item("Copy", #selector(NSText.copy(_:)), "c"),
        item("Paste", #selector(NSText.paste(_:)), "v"),
        item("Select All", #selector(NSText.selectAll(_:)), "a"),
    ])

    _ = add("View", [
        item("Reload", #selector(App.reloadWindow), "r", to: target),
        item("Enter Full Screen", #selector(NSWindow.toggleFullScreen(_:)), "f").with(modifiers: [.command, .control]),
    ])

    let window = add("Window", [
        item("Howdah", #selector(App.openWindow), "0", to: target),
        .separator(),
        item("Close", #selector(NSWindow.performClose(_:)), "w"),
        item("Minimize", #selector(NSWindow.performMiniaturize(_:)), "m"),
        item("Zoom", #selector(NSWindow.performZoom(_:))),
    ])
    NSApp.windowsMenu = window
    return main
}

private extension NSMenuItem {
    func with(modifiers: NSEvent.ModifierFlags) -> NSMenuItem {
        keyEquivalentModifierMask = modifiers
        return self
    }
}
