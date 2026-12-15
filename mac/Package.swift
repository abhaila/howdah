// swift-tools-version: 6.0
// HOW-150: HowdahBar, the menu-bar app. A Swift package rather than an Xcode project, so it
// builds with the Command Line Tools alone (`swift build`); `build-app.sh` wraps the result
// into HowdahBar.app. Run the tests with `./test.sh`, which says why.
import PackageDescription

let package = Package(
    name: "HowdahBar",
    platforms: [.macOS(.v14)],
    dependencies: [
        // HOW-152: the global hotkey. Pinned EXACTLY: every tag from 1.16.0 carries #Preview
        // macros that need Xcode's PreviewsMacros plugin, and this package is built with the
        // Command Line Tools alone. Move it when mac/ has an Xcode project.
        .package(url: "https://github.com/sindresorhus/KeyboardShortcuts", exact: "1.15.0"),
    ],
    targets: [
        // Everything that can be tested without a window server: Foundation only.
        .target(name: "HowdahBarCore"),
        .executableTarget(name: "HowdahBar", dependencies: ["HowdahBarCore", "KeyboardShortcuts"]),
        .testTarget(name: "HowdahBarCoreTests", dependencies: ["HowdahBarCore"], resources: [.copy("Fixtures")]),
    ]
)
