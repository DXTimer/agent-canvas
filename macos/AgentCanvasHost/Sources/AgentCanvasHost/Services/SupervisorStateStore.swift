import Foundation

struct SupervisorStateRecord: Codable, Equatable, Sendable {
    let supervisorPID: Int32
    let daemonPID: Int32?
    let state: String
    let updatedAt: Date
}

protocol SupervisorStateStoring {
    func read(from url: URL) throws -> SupervisorStateRecord?
    func write(_ record: SupervisorStateRecord, to url: URL) throws
}

struct FileSupervisorStateStore: SupervisorStateStoring {
    func read(from url: URL) throws -> SupervisorStateRecord? {
        guard FileManager.default.fileExists(atPath: url.path) else { return nil }
        return try JSONDecoder.agentCanvas.decode(
            SupervisorStateRecord.self,
            from: Data(contentsOf: url)
        )
    }

    func write(_ record: SupervisorStateRecord, to url: URL) throws {
        let data = try JSONEncoder.agentCanvas.encode(record)
        try data.write(to: url, options: [.atomic])
        try FileManager.default.setAttributes(
            [.posixPermissions: 0o600],
            ofItemAtPath: url.path
        )
    }
}

private extension JSONDecoder {
    static let agentCanvas: JSONDecoder = {
        let decoder = JSONDecoder()
        decoder.dateDecodingStrategy = .iso8601
        return decoder
    }()
}

private extension JSONEncoder {
    static let agentCanvas: JSONEncoder = {
        let encoder = JSONEncoder()
        encoder.dateEncodingStrategy = .iso8601
        encoder.outputFormatting = [.prettyPrinted, .sortedKeys]
        return encoder
    }()
}
