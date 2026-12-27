import AppKit
import SwiftUI

@main
struct AgentCanvasHostApp: App {
    @NSApplicationDelegateAdaptor(AgentCanvasHostAppDelegate.self) private var appDelegate

    var body: some Scene {
        MenuBarExtra {
            AgentCanvasHostMenu(model: appDelegate.model)
        } label: {
            Group {
                if appDelegate.model.supervisor.state == .running {
                    Image(nsImage: OrbitMenuBarIcon.image)
                        .renderingMode(.template)
                } else {
                    Image(systemName: appDelegate.model.supervisor.state.symbolName)
                        .symbolEffect(
                            .rotate,
                            options: .repeat(.continuous),
                            isActive: appDelegate.model.supervisor.state.isBusy
                        )
                }
            }
            .accessibilityLabel("Agent Canvas Host — \(appDelegate.model.supervisor.state.label)")
            .help("Agent Canvas Host — \(appDelegate.model.supervisor.state.label)")
        }
        .menuBarExtraStyle(.menu)
    }
}

@MainActor
final class AgentCanvasHostAppDelegate: NSObject, NSApplicationDelegate {
    let model = HostAppModel()

    func applicationDidFinishLaunching(_ notification: Notification) {
        NSApp.setActivationPolicy(.accessory)
        model.activate()
    }

    func applicationWillTerminate(_ notification: Notification) {
        model.supervisor.prepareForApplicationTermination()
    }

    func applicationShouldTerminateAfterLastWindowClosed(_ sender: NSApplication) -> Bool {
        false
    }
}
