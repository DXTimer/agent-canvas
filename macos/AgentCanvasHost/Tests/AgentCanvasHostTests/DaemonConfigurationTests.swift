import Foundation
import Testing
@testable import AgentCanvasHost

struct DaemonConfigurationTests {
    @Test func defaultsToAgentCanvasDirectoryAndPort() {
        let home = URL(fileURLWithPath: "/Users/tester")
        let configuration = DaemonConfiguration.load(
            environment: [:],
            homeDirectory: home
        )

        #expect(configuration.installDirectory.path == "/Users/tester/.agent-canvas/daemon")
        #expect(configuration.port == 43_187)
        #expect(configuration.healthURL.absoluteString == "http://127.0.0.1:43187/health")
    }

    @Test func readsPersistedDaemonPortWithoutReadingSecrets() throws {
        let temporaryDirectory = FileManager.default.temporaryDirectory
            .appendingPathComponent(UUID().uuidString, isDirectory: true)
        try FileManager.default.createDirectory(
            at: temporaryDirectory,
            withIntermediateDirectories: true
        )
        defer { try? FileManager.default.removeItem(at: temporaryDirectory) }

        try """
        AGENT_CANVAS_DAEMON_HOST=0.0.0.0
        AGENT_CANVAS_DAEMON_PORT=5127
        """.write(
            to: temporaryDirectory.appendingPathComponent("daemon.env"),
            atomically: true,
            encoding: .utf8
        )

        let configuration = DaemonConfiguration.load(
            environment: ["AGENT_CANVAS_INSTALL_DIR": temporaryDirectory.path],
            homeDirectory: URL(fileURLWithPath: "/unused")
        )

        #expect(configuration.installDirectory == temporaryDirectory)
        #expect(configuration.port == 5_127)
    }

    @Test func environmentPortTakesPrecedenceAndRejectsInvalidValues() {
        let home = URL(fileURLWithPath: "/Users/tester")
        let valid = DaemonConfiguration.load(
            environment: ["AGENT_CANVAS_DAEMON_PORT": "6127"],
            homeDirectory: home
        )
        let invalid = DaemonConfiguration.load(
            environment: ["AGENT_CANVAS_DAEMON_PORT": "70000"],
            homeDirectory: home
        )

        #expect(valid.port == 6_127)
        #expect(invalid.port == 43_187)
    }
}
