// swift-tools-version: 6.0
// HOW-150: HowdahBar, the menu-bar app. A Swift package rather than an Xcode project, so it
// builds with the Command Line Tools alone (`swift build`); `build-app.sh` wraps the result
// into HowdahBar.app. Run the tests with `./test.sh`, which says why.
import PackageDescription

let package = Package(
    name: "HowdahBar",
    platforms: [.macOS(.v14)],
    products: [
        // HOW-156: the screensaver's binary. `build-saver.sh` wraps it into Howdah.saver.
        .library(name: "HowdahSaver", type: .dynamic, targets: ["HowdahSaver"]),
    ],
    dependencies: [
        // HOW-152: the global hotkey. Pinned EXACTLY: every tag from 1.16.0 carries #Preview
        // macros that need Xcode's PreviewsMacros plugin, and this package is built with the
        // Command Line Tools alone. Move it when mac/ has an Xcode project.
        .package(url: "https://github.com/sindresorhus/KeyboardShortcuts", exact: "1.15.0"),
        // HOW-162: updates. Pinned EXACTLY like KeyboardShortcuts, so the framework build-app.sh
        // embeds is the one this was checked with. A binary target (an XCFramework), so the
        // Command Line Tools build it; it is OFF until Info.plist carries a feed and a key
        // (HowdahBarCore/Updates.swift).
        .package(url: "https://github.com/sparkle-project/Sparkle", exact: "2.11.1"),
    ],
    targets: [
        // Everything that can be tested without a window server: Foundation only.
        .target(name: "HowdahBarCore"),
        .executableTarget(
            name: "HowdahBar",
            dependencies: ["HowdahBarCore", "KeyboardShortcuts", .product(name: "Sparkle", package: "Sparkle")],
            // HOW-162: Sparkle.framework is embedded in Contents/Frameworks by build-app.sh
            linkerSettings: [.unsafeFlags(["-Xlinker", "-rpath", "-Xlinker", "@executable_path/../Frameworks"])]
        ),
        // HOW-156: the screensaver, its own target and files: a ScreenSaverView that hosts the
        // viewer's /panel page. HowdahSaverPreview shows that view in a window, for checks.
        .target(name: "HowdahSaver", dependencies: ["HowdahBarCore"]),
        .executableTarget(name: "HowdahSaverPreview", dependencies: ["HowdahSaver"]),
        .testTarget(name: "HowdahBarCoreTests", dependencies: ["HowdahBarCore"], resources: [.copy("Fixtures")]),
    ]
)
