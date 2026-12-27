import Foundation
import Testing
@testable import AgentCanvasHost

struct HostAppStatusStoreTests {
    @Test func writesPrivateStatusWithoutCredentials() throws {
        let temporaryDirectory = FileManager.default.temporaryDirectory
            .appendingPathComponent(UUID().uuidString, isDirectory: true)
        try FileManager.default.createDirectory(
            at: temporaryDirectory,
            withIntermediateDirectories: true
        )
        defer { try? FileManager.default.removeItem(at: temporaryDirectory) }

        let destination = temporaryDirectory.appendingPathComponent("host-app-state.json")
        let record = HostAppStatusRecord(
            processIdentifier: 42,
            appVersion: "1.0.0",
            loginItemStatus: "Enabled",
            launchAtLoginEnabled: true,
            loginItemError: nil,
            updatedAt: Date(timeIntervalSince1970: 1_000)
        )

        try FileHostAppStatusStore().write(record, to: destination)

        let data = try Data(contentsOf: destination)
        let text = try #require(String(data: data, encoding: .utf8))
        let attributes = try FileManager.default.attributesOfItem(atPath: destination.path)
        let permissions = attributes[.posixPermissions] as? NSNumber

        #expect(text.contains("\"loginItemStatus\" : \"Enabled\""))
        #expect(!text.localizedCaseInsensitiveContains("token"))
        #expect(permissions?.intValue == 0o600)
    }
}
