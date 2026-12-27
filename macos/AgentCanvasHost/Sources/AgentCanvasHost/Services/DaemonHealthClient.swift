import Foundation

enum DaemonHealthError: LocalizedError {
    case invalidResponse
    case unhealthyStatus(Int)

    var errorDescription: String? {
        switch self {
        case .invalidResponse:
            "The daemon returned an invalid health response."
        case .unhealthyStatus(let status):
            "The daemon health request returned HTTP \(status)."
        }
    }
}

@MainActor
protocol DaemonHealthChecking {
    func fetchHealth(from url: URL) async throws -> DaemonHealth
    func requestRestart(at url: URL) async throws
}

struct URLSessionDaemonHealthClient: DaemonHealthChecking {
    private let session: URLSession

    init(session: URLSession = .shared) {
        self.session = session
    }

    func fetchHealth(from url: URL) async throws -> DaemonHealth {
        var request = URLRequest(url: url)
        request.cachePolicy = .reloadIgnoringLocalAndRemoteCacheData
        request.timeoutInterval = 2
        let (data, response) = try await session.data(for: request)
        guard let httpResponse = response as? HTTPURLResponse else {
            throw DaemonHealthError.invalidResponse
        }
        guard (200..<300).contains(httpResponse.statusCode) else {
            throw DaemonHealthError.unhealthyStatus(httpResponse.statusCode)
        }
        let health = try JSONDecoder().decode(DaemonHealth.self, from: data)
        guard health.ok else { throw DaemonHealthError.invalidResponse }
        return health
    }

    func requestRestart(at url: URL) async throws {
        var request = URLRequest(url: url)
        request.httpMethod = "POST"
        request.timeoutInterval = 5
        let (_, response) = try await session.data(for: request)
        guard let httpResponse = response as? HTTPURLResponse else {
            throw DaemonHealthError.invalidResponse
        }
        guard (200..<300).contains(httpResponse.statusCode) else {
            throw DaemonHealthError.unhealthyStatus(httpResponse.statusCode)
        }
    }
}
