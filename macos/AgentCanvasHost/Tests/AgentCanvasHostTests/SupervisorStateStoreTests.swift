import Foundation
import Testing
@testable import AgentCanvasHost

struct SupervisorStateStoreTests {
    @Test func writesAtomicPrivateStateWithoutCredentials() throws {
        let temporaryDirectory = FileManager.default.temporaryDirectory
            .appendingPathComponent(UUID().uuidString, isDirectory: true)
        try FileManager.default.createDirectory(
            at: temporaryDirectory,
            withIntermediateDirectories: true
        )
        defer { try? FileManager.default.removeItem(at: temporaryDirectory) }

        let destination = temporaryDirectory.appendingPathComponent("state.json")
        let record = SupervisorStateRecord(
            supervisorPID: 42,
            daemonPID: 84,
            state: "Running",
            updatedAt: Date(timeIntervalSince1970: 1_000)
        )

        try FileSupervisorStateStore().write(record, to: destination)

        let data = try Data(contentsOf: destination)
        let text = try #require(String(data: data, encoding: .utf8))
        let attributes = try FileManager.default.attributesOfItem(atPath: destination.path)
        let permissions = attributes[.posixPermissions] as? NSNumber

        #expect(text.contains("\"daemonPID\" : 84"))
        #expect(!text.localizedCaseInsensitiveContains("token"))
        #expect(permissions?.intValue == 0o600)
        #expect(try FileSupervisorStateStore().read(from: destination) == record)
    }
}
