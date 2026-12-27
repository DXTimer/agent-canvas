import Foundation

struct HostAppStatusRecord: Codable, Equatable, Sendable {
    let processIdentifier: Int32
    let appVersion: String
    let loginItemStatus: String
    let launchAtLoginEnabled: Bool
    let loginItemError: String?
    let updatedAt: Date
}
