import AppKit
import Foundation

/// The enclosing desktop owns presentation, login registration and updates.
enum DesktopOwner {
    static var applicationURL: URL? {
        let bundle = Bundle.main.bundleURL
        guard bundle.deletingLastPathComponent().lastPathComponent == "LoginItems" else {
            return nil
        }
        let parent = bundle.deletingLastPathComponent().deletingLastPathComponent()
            .deletingLastPathComponent().deletingLastPathComponent()
        guard Bundle(url: parent)?.bundleIdentifier == "com.simplyq.agentcanvas" else {
            return nil
        }
        return parent
    }
}

/// A private, fixed-path protocol; it exposes no executable or filesystem arguments.
@MainActor
final class DesktopSupervisorControl {
    private var task: Task<Void, Never>?
    private var lastRequest: String?

    func start(supervisor: DaemonSupervisor) {
        guard DesktopOwner.applicationURL != nil else { return }
        // Requests survive application replacement. Never replay a previously
        // acknowledged shutdown when the new helper starts after an update.
        let resultURL = supervisor.configuration.installDirectory
            .appendingPathComponent("desktop-supervisor-result.json")
        if let data = try? Data(contentsOf: resultURL),
           let result = try? JSONDecoder().decode(Response.self, from: data) {
            lastRequest = result.id
        }
        task = Task { [weak self, weak supervisor] in
            while !Task.isCancelled {
                if let self, let supervisor { self.poll(supervisor) }
                try? await Task.sleep(for: .milliseconds(250))
            }
        }
    }

    private func poll(_ supervisor: DaemonSupervisor) {
        let directory = supervisor.configuration.installDirectory
        let requestURL = directory.appendingPathComponent("desktop-supervisor.json")
        guard let data = try? Data(contentsOf: requestURL),
              let request = try? JSONDecoder().decode(Request.self, from: data),
              request.id != lastRequest else { return }
        var error: String?
        switch request.mode {
        case "pause", "shutdown":
            if supervisor.state == .external {
                error = "A different supervisor owns the daemon. Stop it before migration."
            } else {
                supervisor.stop()
            }
        case "run":
            supervisor.activate()
        default:
            error = "Unknown desktop supervisor request."
        }
        lastRequest = request.id
        let acknowledgement = Response(id: request.id, error: error)
        if let result = try? JSONEncoder().encode(acknowledgement) {
            let destination = directory.appendingPathComponent("desktop-supervisor-result.json")
            try? result.write(to: destination, options: .atomic)
            try? FileManager.default.setAttributes([.posixPermissions: 0o600], ofItemAtPath: destination.path)
        }
        if request.mode == "shutdown", error == nil { NSApp.terminate(nil) }
    }

    private struct Request: Decodable { let id: String; let mode: String }
    private struct Response: Codable { let id: String; let error: String? }
}
