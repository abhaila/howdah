// HOW-162: the IO half of LaunchAgent.swift. Reads server.json, the installed plist and the
// directories the PATH is built from, takes the pure decision, and carries it out with
// /bin/launchctl. These are local process spawns, never a request to the server: the app
// still sends no write and holds no token.
//
// It runs off the main thread (launchctl can take a moment) and logs one line,
// `server-agent <decision>`, which is how the README's checks see what it did.
//
// `-serverPort <n>` (a default, so `open … --args -serverPort 4799` sets it for a check) puts
// HOWDAH_PORT into the agent; nothing else in the app asks for a port.
import Foundation
import HowdahBarCore

enum ServerAgent {
    static func ensure(home: URL) -> ServerStart {
        let fm = FileManager.default
        let user = fm.homeDirectoryForCurrentUser
        let serverLive = locateServer(home: home).source == .serverRecord
        let candidate = bundledHowdah(bundle: Bundle.main.bundleURL)
        let binary = Bundle.main.bundleURL.pathExtension == "app" && fm.isExecutableFile(atPath: candidate.path) ? candidate : nil
        let plistURL = serverAgentPlistURL(userHome: user)
        let logDir = serverAgentLogDir(userHome: user)
        let port = UserDefaults.standard.integer(forKey: "serverPort")
        let wanted = binary.map { bin in
            serverAgentPlist(
                binary: bin,
                home: home,
                defaultHome: user.appendingPathComponent(".howdah", isDirectory: true),
                port: port > 0 ? port : nil,
                path: agentSearchPath(
                    userHome: user,
                    exists: { var dir: ObjCBool = false; return fm.fileExists(atPath: $0, isDirectory: &dir) && dir.boolValue },
                    read: { try? String(contentsOfFile: $0, encoding: .utf8) },
                    list: { (try? fm.contentsOfDirectory(atPath: $0)) ?? [] }
                ),
                logDir: logDir
            )
        }
        let decision = decideServerStart(serverLive: serverLive, binary: binary, installed: try? Data(contentsOf: plistURL), wanted: wanted)
        let uid = getuid()
        switch decision {
        case .useRunning, .noBinary:
            log("server-agent \(decision.rawValue)")
        case .kickstart:
            let status = launchctl(Launchctl.kickstart(uid: uid))
            if status == 0 {
                log("server-agent kickstart")
            } else {
                // listed in the plist but not loaded (a logout, a bootout by hand): load it
                let loaded = launchctl(Launchctl.bootstrap(uid: uid, plist: plistURL))
                log("server-agent kickstart status=\(status) bootstrap status=\(loaded)")
            }
        case .install:
            do {
                try fm.createDirectory(at: plistURL.deletingLastPathComponent(), withIntermediateDirectories: true)
                try fm.createDirectory(at: logDir, withIntermediateDirectories: true)
                try wanted!.write(to: plistURL, options: .atomic)
            } catch {
                log("server-agent install failed: \(error.localizedDescription)")
                return decision
            }
            // a loaded older copy goes first; "not loaded" is the ordinary answer and ignored
            if launchctl(Launchctl.printService(uid: uid)) == 0 {
                launchctl(Launchctl.bootout(uid: uid))
                // bootout returns before the service is gone, and bootstrap refuses a label still there
                for _ in 0..<30 where launchctl(Launchctl.printService(uid: uid)) == 0 { usleep(100_000) }
            }
            let status = launchctl(Launchctl.bootstrap(uid: uid, plist: plistURL))
            log("server-agent install plist=\(plistURL.path) bootstrap status=\(status)")
        }
        if decision == .kickstart || decision == .install { awaitRecord(home: home) }
        return decision
    }

    /// Until the server writes server.json the locator would fall back to config.json or :4711,
    /// which may be ANOTHER home's server. So the client starts once the record is there, or
    /// after `seconds` (then it says "Howdah isn't running" as before, and keeps looking).
    private static func awaitRecord(home: URL, seconds: Double = 15) {
        let started = Date()
        while Date().timeIntervalSince(started) < seconds {
            if locateServer(home: home).source == .serverRecord {
                log("server-agent ready after \(String(format: "%.1f", Date().timeIntervalSince(started)))s")
                return
            }
            usleep(200_000)
        }
        log("server-agent no server.json after \(Int(seconds))s; see ~/Library/Logs/Howdah/server.log")
    }

    /// Runs /bin/launchctl and waits; its output is not shown (only the status is used).
    @discardableResult
    private static func launchctl(_ arguments: [String]) -> Int32 {
        let process = Process()
        process.executableURL = URL(fileURLWithPath: "/bin/launchctl")
        process.arguments = arguments
        process.standardOutput = FileHandle.nullDevice
        process.standardError = FileHandle.nullDevice
        do { try process.run() } catch { return -1 }
        process.waitUntilExit()
        return process.terminationStatus
    }
}
