import AppKit
import Observation
import ServiceManagement

@MainActor
@Observable
final class LoginItemController {
    private var service: SMAppService {
        DesktopOwner.applicationURL == nil ? .mainApp : .loginItem(identifier: "com.simplyq.agentcanvas.host")
    }
    private(set) var status: SMAppService.Status = SMAppService.mainApp.status
    private(set) var lastError: String?

    var isEnabled: Bool {
        status == .enabled
    }

    var statusLabel: String {
        switch status {
        case .enabled:
            "Enabled"
        case .requiresApproval:
            "Requires approval"
        case .notRegistered:
            "Disabled"
        case .notFound:
            "Unavailable"
        @unknown default:
            "Unknown"
        }
    }

    func refresh() {
        status = service.status
    }

    func setEnabled(_ enabled: Bool) {
        do {
            if enabled {
                try service.register()
            } else {
                try service.unregister()
            }
            lastError = nil
        } catch {
            lastError = error.localizedDescription
        }
        refresh()
    }

    func openSystemSettings() {
        guard let url = URL(
            string: "x-apple.systempreferences:com.apple.LoginItems-Settings.extension"
        ) else {
            return
        }
        NSWorkspace.shared.open(url)
    }
}
