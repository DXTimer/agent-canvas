import AppKit
import SwiftUI

struct AgentCanvasHostMenu: View {
    let model: HostAppModel

    var body: some View {
        Group {
            statusSection
            Divider()
            daemonActions
            Divider()
            loginItemSection
            Divider()
            fileActions
            if model.updateService.isConfigured {
                Button("Check for Updates…") {
                    model.updateService.checkForUpdates()
                }
                .disabled(!model.updateService.isAvailable)
            }
            Divider()
            Button("Quit Agent Canvas Host") {
                NSApp.terminate(nil)
            }
        }
    }

    private var statusSection: some View {
        Group {
            Label(
                model.supervisor.state.label,
                systemImage: model.supervisor.state.symbolName
            )
            if let release = model.supervisor.health?.release {
                Text("Daemon \(release.version) · \(release.gitSha.prefix(12))")
            }
            if let pid = model.supervisor.processIdentifier {
                Text("PID \(pid)")
            }
            if let error = model.supervisor.lastError {
                Text(error)
            }
        }
    }

    @ViewBuilder
    private var daemonActions: some View {
        Button("Open Agent Canvas") {
            model.openControl()
        }
        .disabled(model.supervisor.health == nil)

        if model.supervisor.state == .external {
            Button("Take Ownership and Restart") {
                Task {
                    await model.supervisor.takeOwnership()
                }
            }
        } else {
            Button("Start Daemon") {
                model.supervisor.start()
            }
            .disabled(model.supervisor.state != .stopped && !isFailed)

            Button("Restart Daemon") {
                model.supervisor.restart()
            }
            .disabled(model.supervisor.state == .stopped)

            Button("Stop Daemon") {
                model.supervisor.stop()
            }
            .disabled(model.supervisor.state == .stopped)
        }
    }

    private var loginItemSection: some View {
        Group {
            Toggle(
                "Launch at Login",
                isOn: Binding(
                    get: { model.loginItem.isEnabled },
                    set: { model.setLaunchAtLogin($0) }
                )
            )
            Text("Login item: \(model.loginItem.statusLabel)")
            if model.loginItem.status == .requiresApproval {
                Button("Open Login Item Settings…") {
                    model.loginItem.openSystemSettings()
                }
            }
            if let error = model.loginItem.lastError {
                Text(error)
            }
        }
    }

    private var fileActions: some View {
        Group {
            Button("Open Logs") {
                model.openLogs()
            }
            Button("Open Daemon Folder") {
                model.openInstallation()
            }
        }
    }

    private var isFailed: Bool {
        if case .failed = model.supervisor.state { return true }
        return false
    }
}
