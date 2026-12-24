// HOW-162: the LaunchAgent's plist, its PATH and the start decision. The decision table is what
// keeps a relaunch from starting a second server.
import Foundation
import Testing
@testable import HowdahBarCore

@Suite struct LaunchAgentTests {
    let user = URL(fileURLWithPath: "/Users/op", isDirectory: true)
    let binary = URL(fileURLWithPath: "/Applications/HowdahBar.app/Contents/Resources/howdah")
    var defaultHome: URL { user.appendingPathComponent(".howdah", isDirectory: true) }
    var logs: URL { serverAgentLogDir(userHome: user) }

    func plist(_ data: Data) throws -> [String: Any] {
        try #require(PropertyListSerialization.propertyList(from: data, format: nil) as? [String: Any])
    }

    @Test func thePlistRunsTheBundledBinaryAndRestartsOnlyACrash() throws {
        let data = serverAgentPlist(binary: binary, home: defaultHome, defaultHome: defaultHome, port: nil, path: "/usr/bin:/bin", logDir: logs)
        let p = try plist(data)
        #expect(p["Label"] as? String == "dev.howdah.server")
        #expect(p["ProgramArguments"] as? [String] == [binary.path, "web"])
        #expect(p["RunAtLoad"] as? Bool == true)
        #expect((p["KeepAlive"] as? [String: Bool]) == ["SuccessfulExit": false])
        #expect(p["ThrottleInterval"] as? Int == 30)
        #expect(p["StandardOutPath"] as? String == "/Users/op/Library/Logs/Howdah/server.log")
        #expect(p["StandardErrorPath"] as? String == "/Users/op/Library/Logs/Howdah/server.log")
        // the default home and no port: only PATH
        #expect((p["EnvironmentVariables"] as? [String: String]) == ["PATH": "/usr/bin:/bin"])
        #expect(serverAgentPlistURL(userHome: user).path == "/Users/op/Library/LaunchAgents/dev.howdah.server.plist")
    }

    @Test func anotherHomeAndAPortAreInTheEnvironment() throws {
        let other = URL(fileURLWithPath: "/tmp/h162", isDirectory: true)
        let p = try plist(serverAgentPlist(binary: binary, home: other, defaultHome: defaultHome, port: 4799, path: "/bin", logDir: logs))
        #expect((p["EnvironmentVariables"] as? [String: String]) == ["PATH": "/bin", "HOWDAH_HOME": "/tmp/h162", "HOWDAH_PORT": "4799"])
    }

    @Test func equalInputsGiveEqualBytes() {
        let a = serverAgentPlist(binary: binary, home: defaultHome, defaultHome: defaultHome, port: nil, path: "/bin", logDir: logs)
        let b = serverAgentPlist(binary: binary, home: defaultHome, defaultHome: defaultHome, port: nil, path: "/bin", logDir: logs)
        let moved = serverAgentPlist(binary: URL(fileURLWithPath: "/x/howdah"), home: defaultHome, defaultHome: defaultHome, port: nil, path: "/bin", logDir: logs)
        #expect(a == b)
        #expect(a != moved)
    }

    @Test func thePathKeepsOnlyWhatExistsInOrderThenTheSystem() {
        let present: Set<String> = [
            "/opt/homebrew/bin", "/Users/op/.local/bin", "/Users/op/.bun/bin", "/Users/op/.npm-global/bin",
            "/Users/op/npm-prefix/bin", "/Users/op/.nvm/versions/node/v22.1.0/bin",
        ]
        let files = ["/Users/op/.npmrc": "# mine\nprefix = ~/npm-prefix/\n", "/Users/op/.nvm/alias/default": "22\n"]
        let path = agentSearchPath(
            userHome: user,
            exists: { present.contains($0) },
            read: { files[$0] },
            list: { $0 == "/Users/op/.nvm/versions/node" ? ["v20.3.0", "v22.1.0", "v18.0.0", ".DS_Store"] : [] }
        )
        #expect(path == [
            "/opt/homebrew/bin", "/Users/op/.local/bin", "/Users/op/.npm-global/bin", "/Users/op/npm-prefix/bin",
            "/Users/op/.bun/bin", "/Users/op/.nvm/versions/node/v22.1.0/bin", "/usr/bin", "/bin", "/usr/sbin", "/sbin",
        ].joined(separator: ":"))
    }

    @Test func nothingInstalledIsTheSystemPathAlone() {
        let path = agentSearchPath(userHome: user, exists: { _ in false }, read: { _ in nil }, list: { _ in [] })
        #expect(path == "/usr/bin:/bin:/usr/sbin:/sbin")
    }

    @Test func nvmDefaultResolvesAnAliasElseTheHighestVersion() {
        let installed = ["v18.20.1", "v20.11.0", "v20.9.0", "v25.8.2"]
        func bin(_ alias: String?) -> String? {
            nvmDefaultBin(nvmDir: "/n", read: { $0 == "/n/alias/default" ? alias : nil }, list: { _ in installed })
        }
        #expect(bin("20") == "/n/versions/node/v20.11.0/bin")
        #expect(bin("v20.9.0") == "/n/versions/node/v20.9.0/bin")
        #expect(bin("18.20") == "/n/versions/node/v18.20.1/bin")
        #expect(bin("node") == "/n/versions/node/v25.8.2/bin")
        #expect(bin("lts/*") == "/n/versions/node/v25.8.2/bin")
        #expect(bin(nil) == "/n/versions/node/v25.8.2/bin")
        // an alias that matches nothing installed: the highest version, never a missing directory
        #expect(bin("16") == "/n/versions/node/v25.8.2/bin")
        #expect(nvmDefaultBin(nvmDir: "/n", read: { _ in "22" }, list: { _ in [] }) == nil)
    }

    @Test func npmrcPrefix() {
        #expect(npmPrefix("prefix=/opt/npm") == "/opt/npm")
        #expect(npmPrefix("registry=x\n; prefix=/no\nprefix = \"/q/\"") == "/q")
        #expect(npmPrefix("registry=x") == nil)
    }

    @Test func theDecisionTable() {
        let wanted = Data("a".utf8)
        // a live server for this home: nothing is started, whatever else is true
        #expect(decideServerStart(serverLive: true, binary: binary, installed: nil, wanted: wanted) == .useRunning)
        #expect(decideServerStart(serverLive: true, binary: nil, installed: nil, wanted: nil) == .useRunning)
        // a from-source build carries no binary
        #expect(decideServerStart(serverLive: false, binary: nil, installed: wanted, wanted: nil) == .noBinary)
        // the installed agent is the wanted one: kickstart, never a reinstall
        #expect(decideServerStart(serverLive: false, binary: binary, installed: wanted, wanted: wanted) == .kickstart)
        // missing, or different (moved app, other home, new binary): install
        #expect(decideServerStart(serverLive: false, binary: binary, installed: nil, wanted: wanted) == .install)
        #expect(decideServerStart(serverLive: false, binary: binary, installed: Data("b".utf8), wanted: wanted) == .install)
    }

    @Test func launchctlArguments() {
        let plist = URL(fileURLWithPath: "/Users/op/Library/LaunchAgents/dev.howdah.server.plist")
        #expect(Launchctl.bootstrap(uid: 501, plist: plist) == ["bootstrap", "gui/501", plist.path])
        #expect(Launchctl.bootout(uid: 501) == ["bootout", "gui/501/dev.howdah.server"])
        // no -k: a running server is not restarted
        #expect(Launchctl.kickstart(uid: 501) == ["kickstart", "gui/501/dev.howdah.server"])
        #expect(bundledHowdah(bundle: URL(fileURLWithPath: "/A/HowdahBar.app")).path == "/A/HowdahBar.app/Contents/Resources/howdah")
    }
}

@Suite struct HarnessesTests {
    @Test func theRecordedResponseNamesCodexMissing() throws {
        let rows = try decodeHarnesses(fixture("harnesses.json"))
        #expect(rows.map(\.name) == ["claude", "codex", "cursor", "opencode"])
        // opencode's `installed` is null (not probed) and still decodes
        #expect(rows.last?.installed == nil)
        #expect(missingCLISentence(rows) == "codex isn't on the PATH Howdah's server uses — install it, then quit and reopen HowdahBar.")
    }

    @Test func nothingMissingIsNoLine() throws {
        var json = try #require(JSONSerialization.jsonObject(with: fixture("harnesses.json")) as? [String: Any])
        var rows = try #require(json["harnesses"] as? [[String: Any]])
        for i in rows.indices where rows[i]["tier"] as? String == "core" { rows[i]["installed"] = true }
        json["harnesses"] = rows
        let data = try JSONSerialization.data(withJSONObject: json)
        // cursor is missing too, but it is optional: no line
        #expect(missingCLISentence(try decodeHarnesses(data)) == nil)
    }

    @Test func bothMissingAndAnUnknownTier() throws {
        let data = Data(#"{"harnesses":[{"name":"claude","tier":"core","binary":"claude","installed":false},{"name":"codex","tier":"core","installed":false},{"name":"new","tier":"someday","installed":false},{"name":"x"}]}"#.utf8)
        #expect(missingCLISentence(try decodeHarnesses(data)) == "claude and codex aren't on the PATH Howdah's server uses — install them, then quit and reopen HowdahBar.")
        #expect(try decodeHarnesses(Data("{}".utf8)) == [])
    }
}

@Suite struct UpdatesTests {
    @Test func onlyAFeedAndAKeyTurnTheUpdaterOn() {
        #expect(sparkleConfigured(info: ["SUFeedURL": "https://example.invalid/appcast.xml", "SUPublicEDKey": "abc="]))
        #expect(!sparkleConfigured(info: ["SUFeedURL": "https://example.invalid/appcast.xml"]))
        #expect(!sparkleConfigured(info: ["SUPublicEDKey": "abc="]))
        #expect(!sparkleConfigured(info: ["SUFeedURL": "http://example.invalid/appcast.xml", "SUPublicEDKey": "abc="]))
        #expect(!sparkleConfigured(info: ["SUFeedURL": "https://example.invalid/appcast.xml", "SUPublicEDKey": " "]))
        #expect(!sparkleConfigured(info: nil))
    }

    @Test func theCheckedInInfoPlistLeavesItOff() throws {
        let url = URL(fileURLWithPath: #filePath).deletingLastPathComponent().appendingPathComponent("../../Info.plist").standardizedFileURL
        let info = try PropertyListSerialization.propertyList(from: Data(contentsOf: url), format: nil) as? [String: Any]
        #expect(!sparkleConfigured(info: info))
    }
}
