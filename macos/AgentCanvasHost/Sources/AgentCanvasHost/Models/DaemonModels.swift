import Foundation

struct DaemonRelease: Codable, Equatable, Sendable {
    let id: String
    let version: String
    let gitSha: String
    let createdAt: String
    let sha256: String?
}

struct DaemonHealth: Codable, Equatable, Sendable {
    let ok: Bool
    let daemonVersion: String?
    let hostId: String?
    let dataDir: String?
    let release: DaemonRelease?
}

enum DaemonLifecycleState: Equatable, Sendable {
    case stopped
    case checking
    case external
    case starting
    case running
    case restarting
    case backingOff(attempt: Int, delay: TimeInterval)
    case failed(String)

    var label: String {
        switch self {
        case .stopped:
            "Stopped"
        case .checking:
            "Checking"
        case .external:
            "Running outside Agent Canvas Host"
        case .starting:
            "Starting"
        case .running:
            "Running"
        case .restarting:
            "Restarting"
        case .backingOff:
            "Recovering"
        case .failed:
            "Failed"
        }
    }

    var symbolName: String {
        switch self {
        case .running:
            "circle.fill"
        case .external:
            "circle.dashed"
        case .checking, .starting, .restarting, .backingOff:
            "arrow.trianglehead.2.clockwise.rotate.90"
        case .stopped:
            "stop.circle"
        case .failed:
            "exclamationmark.triangle.fill"
        }
    }

    var isBusy: Bool {
        switch self {
        case .checking, .starting, .restarting, .backingOff:
            true
        default:
            false
        }
    }
}

struct RestartBackoff: Equatable, Sendable {
    let baseDelay: TimeInterval
    let maximumDelay: TimeInterval
    let maximumAttempts: Int

    static let standard = RestartBackoff(
        baseDelay: 1,
        maximumDelay: 30,
        maximumAttempts: 8
    )

    func delay(forAttempt attempt: Int) -> TimeInterval? {
        guard attempt > 0, attempt <= maximumAttempts else { return nil }
        return min(baseDelay * pow(2, Double(attempt - 1)), maximumDelay)
    }
}
