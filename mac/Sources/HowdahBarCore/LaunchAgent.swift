// HOW-162: the app starts the howdah server itself, through a per-user LaunchAgent. Everything
// here is pure (the file reads and the existence checks are passed in); HowdahBar's
// ServerAgent.swift does the IO and spawns /bin/launchctl.
//
// Why a LaunchAgent and not a child process: quitting the app must not stop the runs it was
// showing, and launchd restarts a server that crashed. Why the PATH is built here: a process
// launchd starts inherits no shell, so `claude` and `codex` are on its PATH only if the agent
// says where they are. The directories are the ones their installers use.
//
// The decision (`decideServerStart`) is taken at each launch and each home change:
//   a live server.json      → use it, start nothing (so a relaunch never makes a second server)
//   no bundled binary       → do nothing (a from-source build keeps "Howdah isn't running")
//   the plist is unchanged  → `launchctl kickstart` (no -k: a running server is left alone)
//   otherwise               → write the plist, bootout if loaded, bootstrap
import Foundation

public let serverAgentLabel = "dev.howdah.server"

public func serverAgentPlistURL(userHome: URL) -> URL {
    userHome.appendingPathComponent("Library/LaunchAgents/\(serverAgentLabel).plist")
}

public func serverAgentLogDir(userHome: URL) -> URL {
    userHome.appendingPathComponent("Library/Logs/Howdah", isDirectory: true)
}

/// Where the bundled binary sits in an app bundle built by build-app.sh.
public func bundledHowdah(bundle: URL) -> URL {
    bundle.appendingPathComponent("Contents/Resources/howdah")
}

/// The agent's PATH, in order, keeping only the directories that exist:
/// Homebrew (arm64, then Intel), the claude native installer's ~/.local/bin, npm's global
/// prefixes (~/.npm-global and ~/.npmrc's `prefix`), bun's, nvm's default node, then the
/// system's own four.
public func agentSearchPath(
    userHome: URL,
    exists: (String) -> Bool,
    read: (String) -> String?,
    list: (String) -> [String]
) -> String {
    let home = userHome.path
    var candidates = ["/opt/homebrew/bin", "/usr/local/bin", "\(home)/.local/bin", "\(home)/.npm-global/bin"]
    if let prefix = read("\(home)/.npmrc").flatMap(npmPrefix) {
        let expanded = prefix.hasPrefix("~/") ? home + prefix.dropFirst(1) : prefix
        candidates.append("\(expanded)/bin")
    }
    candidates.append("\(home)/.bun/bin")
    if let node = nvmDefaultBin(nvmDir: "\(home)/.nvm", read: read, list: list) { candidates.append(node) }
    var seen = Set<String>()
    var path = candidates.filter { exists($0) && seen.insert($0).inserted }
    for system in ["/usr/bin", "/bin", "/usr/sbin", "/sbin"] where seen.insert(system).inserted { path.append(system) }
    return path.joined(separator: ":")
}

/// `prefix=<dir>` (or `prefix = <dir>`) in an .npmrc; comments and other keys ignored.
public func npmPrefix(_ npmrc: String) -> String? {
    for raw in npmrc.split(whereSeparator: \.isNewline) {
        let line = raw.trimmingCharacters(in: .whitespaces)
        if line.hasPrefix("#") || line.hasPrefix(";") { continue }
        let parts = line.split(separator: "=", maxSplits: 1).map { $0.trimmingCharacters(in: .whitespaces) }
        if parts.count == 2, parts[0] == "prefix", !parts[1].isEmpty {
            let value = parts[1].trimmingCharacters(in: CharacterSet(charactersIn: "\"'"))
            return value.hasSuffix("/") ? String(value.dropLast()) : value
        }
    }
    return nil
}

/// nvm's default node: `alias/default` (`22`, `v22.1.0`, `node`, `lts/*`, …) matched against
/// the installed `versions/node/v*`, else the highest installed version.
public func nvmDefaultBin(nvmDir: String, read: (String) -> String?, list: (String) -> [String]) -> String? {
    let versions = list("\(nvmDir)/versions/node").filter { $0.hasPrefix("v") && parseVersion($0) != nil }
    guard !versions.isEmpty else { return nil }
    let sorted = versions.sorted { parseVersion($0)!.lexicographicallyPrecedes(parseVersion($1)!) }
    var chosen = sorted.last!
    if let alias = read("\(nvmDir)/alias/default")?.trimmingCharacters(in: .whitespacesAndNewlines), !alias.isEmpty {
        let wanted = alias.hasPrefix("v") ? String(alias.dropFirst()) : alias
        // a numeric alias (`22`, `22.1`, `22.1.0`) picks the highest installed version it prefixes;
        // anything else (`node`, `lts/*`, a name) leaves the highest installed version
        if wanted.first?.isNumber == true,
           let match = sorted.last(where: { v in
               let digits = String(v.dropFirst())
               return digits == wanted || digits.hasPrefix(wanted + ".")
           }) {
            chosen = match
        }
    }
    return "\(nvmDir)/versions/node/\(chosen)/bin"
}

private func parseVersion(_ name: String) -> [Int]? {
    let parts = name.dropFirst().split(separator: ".").map { Int($0) }
    guard parts.count == 3, parts.allSatisfy({ $0 != nil }) else { return nil }
    return parts.map { $0! }
}

/// The plist, as XML bytes: PropertyListSerialization sorts the keys, so equal inputs give
/// equal bytes and the installed file can be compared with the wanted one byte for byte.
/// HOWDAH_HOME is set only for a home other than the default, HOWDAH_PORT only when given.
public func serverAgentPlist(binary: URL, home: URL, defaultHome: URL, port: Int?, path: String, logDir: URL) -> Data {
    var env: [String: String] = ["PATH": path]
    if home.standardizedFileURL.path != defaultHome.standardizedFileURL.path { env["HOWDAH_HOME"] = home.path }
    if let port { env["HOWDAH_PORT"] = String(port) }
    let log = logDir.appendingPathComponent("server.log").path
    let plist: [String: Any] = [
        "Label": serverAgentLabel,
        "ProgramArguments": [binary.path, "web"],
        "RunAtLoad": true,
        "KeepAlive": ["SuccessfulExit": false],
        "ThrottleInterval": 30,
        "EnvironmentVariables": env,
        "StandardOutPath": log,
        "StandardErrorPath": log,
        "ProcessType": "Interactive",
    ]
    // swiftlint:disable:next force_try — a dictionary of strings, numbers and bools always serialises
    return try! PropertyListSerialization.data(fromPropertyList: plist, format: .xml, options: 0)
}

public enum ServerStart: String, Equatable, Sendable {
    /// A live server answers for this home: start nothing.
    case useRunning = "use-running"
    /// This copy carries no howdah binary (a from-source build): start nothing.
    case noBinary = "no-binary"
    /// The installed agent is the wanted one: ask launchd to start it if it is not running.
    case kickstart
    /// Missing or different (the app moved, the home changed, a new binary): write and load it.
    case install
}

public func decideServerStart(serverLive: Bool, binary: URL?, installed: Data?, wanted: Data?) -> ServerStart {
    if serverLive { return .useRunning }
    guard binary != nil, let wanted else { return .noBinary }
    return installed == wanted ? .kickstart : .install
}

/// The launchctl argv for each step, without `/bin/launchctl` itself.
public enum Launchctl {
    public static func domain(uid: UInt32) -> String { "gui/\(uid)" }
    public static func service(uid: UInt32) -> String { "\(domain(uid: uid))/\(serverAgentLabel)" }
    public static func bootstrap(uid: UInt32, plist: URL) -> [String] { ["bootstrap", domain(uid: uid), plist.path] }
    public static func bootout(uid: UInt32) -> [String] { ["bootout", service(uid: uid)] }
    public static func kickstart(uid: UInt32) -> [String] { ["kickstart", service(uid: uid)] }
    public static func printService(uid: UInt32) -> [String] { ["print", service(uid: uid)] }
}
