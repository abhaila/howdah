// swift-tools-version: 6.0
// HOW-150: HowdahBar, the menu-bar app. A Swift package rather than an Xcode project, so it
// builds with the Command Line Tools alone (`swift build`); `build-app.sh` wraps the result
// into HowdahBar.app. Run the tests with `./test.sh`, which says why.
import PackageDescription

let package = Package(
    name: "HowdahBar",
    platforms: [.macOS(.v14)],
    targets: [
        // Everything that can be tested without a window server: Foundation only.
        .target(name: "HowdahBarCore"),
        .executableTarget(name: "HowdahBar", dependencies: ["HowdahBarCore"]),
        .testTarget(name: "HowdahBarCoreTests", dependencies: ["HowdahBarCore"], resources: [.copy("Fixtures")]),
    ]
)
