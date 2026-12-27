import Foundation

protocol HostAppStatusStoring {
    func write(_ record: HostAppStatusRecord, to url: URL) throws
}

struct FileHostAppStatusStore: HostAppStatusStoring {
    func write(_ record: HostAppStatusRecord, to url: URL) throws {
        let encoder = JSONEncoder()
        encoder.dateEncodingStrategy = .iso8601
        encoder.outputFormatting = [.prettyPrinted, .sortedKeys]
        let data = try encoder.encode(record)
        try data.write(to: url, options: [.atomic])
        try FileManager.default.setAttributes(
            [.posixPermissions: 0o600],
            ofItemAtPath: url.path
        )
    }
}
