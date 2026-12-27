import Foundation

struct DaemonConfiguration: Equatable, Sendable {
    let installDirectory: URL
    let port: Int

    var runScript: URL {
        installDirectory.appendingPathComponent("run-daemon.sh")
    }

    var daemonEnvironmentFile: URL {
        installDirectory.appendingPathComponent("daemon.env")
    }

    var logsDirectory: URL {
        installDirectory.appendingPathComponent("logs", isDirectory: true)
    }

    var standardOutputLog: URL {
        logsDirectory.appendingPathComponent("daemon.log")
    }

    var standardErrorLog: URL {
        logsDirectory.appendingPathComponent("daemon.err.log")
    }

    var supervisorStateFile: URL {
        installDirectory.appendingPathComponent("supervisor-state.json")
    }

    var healthURL: URL {
        URL(string: "http://127.0.0.1:\(port)/health")!
    }

    var restartURL: URL {
        URL(string: "http://127.0.0.1:\(port)/api/host/restart-daemon")!
    }

    var controlURL: URL {
        URL(string: "http://127.0.0.1:\(port)")!
    }

    static func load(
        environment: [String: String] = ProcessInfo.processInfo.environment,
        homeDirectory: URL = FileManager.default.homeDirectoryForCurrentUser,
        fileManager: FileManager = .default
    ) -> DaemonConfiguration {
        let installDirectory: URL
        if let override = environment["AGENT_CANVAS_INSTALL_DIR"], !override.isEmpty {
            installDirectory = URL(fileURLWithPath: NSString(string: override).expandingTildeInPath)
        } else {
            installDirectory = homeDirectory
                .appendingPathComponent(".agent-canvas", isDirectory: true)
                .appendingPathComponent("daemon", isDirectory: true)
        }

        let environmentFile = installDirectory.appendingPathComponent("daemon.env")
        let persisted = readEnvironmentFile(at: environmentFile, fileManager: fileManager)
        let rawPort = environment["AGENT_CANVAS_DAEMON_PORT"]
            ?? persisted["AGENT_CANVAS_DAEMON_PORT"]
        let port = rawPort.flatMap(Int.init).flatMap { (1...65_535).contains($0) ? $0 : nil }
            ?? 43_187

        return DaemonConfiguration(installDirectory: installDirectory, port: port)
    }

    private static func readEnvironmentFile(
        at url: URL,
        fileManager: FileManager
    ) -> [String: String] {
        guard fileManager.isReadableFile(atPath: url.path),
              let contents = try? String(contentsOf: url, encoding: .utf8)
        else {
            return [:]
        }

        return contents
            .split(whereSeparator: \.isNewline)
            .reduce(into: [:]) { values, rawLine in
                let line = rawLine.trimmingCharacters(in: .whitespaces)
                guard !line.isEmpty, !line.hasPrefix("#"),
                      let separator = line.firstIndex(of: "=")
                else {
                    return
                }
                let key = String(line[..<separator])
                    .trimmingCharacters(in: .whitespaces)
                let value = String(line[line.index(after: separator)...])
                    .trimmingCharacters(in: .whitespaces)
                guard !key.isEmpty else { return }
                values[key] = value
            }
    }
}
