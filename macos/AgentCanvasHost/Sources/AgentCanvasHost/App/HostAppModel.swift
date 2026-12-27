import AppKit
import Foundation
import Observation

@MainActor
@Observable
final class HostAppModel {
    let supervisor: DaemonSupervisor
    let loginItem: LoginItemController
    let updateService: UpdateService

    private let launchArguments: [String]
    private let statusStore: any HostAppStatusStoring
    private var activated = false
    private let desktopControl = DesktopSupervisorControl()

    init(
        supervisor: DaemonSupervisor? = nil,
        loginItem: LoginItemController? = nil,
        updateService: UpdateService? = nil,
        launchArguments: [String] = ProcessInfo.processInfo.arguments,
        statusStore: (any HostAppStatusStoring)? = nil
    ) {
        self.supervisor = supervisor ?? DaemonSupervisor()
        self.loginItem = loginItem ?? LoginItemController()
        self.updateService = updateService ?? UpdateService()
        self.launchArguments = launchArguments
        self.statusStore = statusStore ?? FileHostAppStatusStore()
    }

    func activate() {
        guard !activated else { return }
        activated = true
        if launchArguments.contains("--register-login-item") {
            loginItem.setEnabled(true)
        } else {
            loginItem.refresh()
        }
        persistStatus()
        desktopControl.start(supervisor: supervisor)
        let paused = supervisor.configuration.installDirectory.appendingPathComponent("desktop-maintenance")
        if !FileManager.default.fileExists(atPath: paused.path) {
            supervisor.activate(
                takeOwnershipOfExisting: launchArguments.contains("--take-ownership")
            )
        }
    }

    func setLaunchAtLogin(_ enabled: Bool) {
        loginItem.setEnabled(enabled)
        persistStatus()
    }

    func openControl() {
        NSWorkspace.shared.open(DesktopOwner.applicationURL ?? supervisor.configuration.controlURL)
    }

    func openLogs() {
        NSWorkspace.shared.open(supervisor.configuration.logsDirectory)
    }

    func openInstallation() {
        NSWorkspace.shared.open(supervisor.configuration.installDirectory)
    }

    private func persistStatus() {
        let version = Bundle.main.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String
            ?? "unknown"
        let record = HostAppStatusRecord(
            processIdentifier: ProcessInfo.processInfo.processIdentifier,
            appVersion: version,
            loginItemStatus: loginItem.statusLabel,
            launchAtLoginEnabled: loginItem.isEnabled,
            loginItemError: loginItem.lastError,
            updatedAt: .now
        )
        let destination = supervisor.configuration.installDirectory
            .appendingPathComponent("host-app-state.json")
        try? statusStore.write(record, to: destination)
    }
}
