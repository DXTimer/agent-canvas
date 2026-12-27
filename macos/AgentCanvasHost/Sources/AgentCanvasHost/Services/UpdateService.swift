import Foundation
import Observation
import Sparkle

@MainActor
@Observable
final class UpdateService {
    private(set) var isAvailable = false
    private(set) var isConfigured = false

    private var updaterController: SPUStandardUpdaterController?

    init(bundle: Bundle = .main) {
        guard DesktopOwner.applicationURL == nil else { return }
        let feed = bundle.object(forInfoDictionaryKey: "SUFeedURL") as? String
        let key = bundle.object(forInfoDictionaryKey: "SUPublicEDKey") as? String
        isConfigured = !(feed ?? "").isEmpty && !(key ?? "").isEmpty
        guard isConfigured else { return }

        let controller = SPUStandardUpdaterController(
            startingUpdater: false,
            updaterDelegate: nil,
            userDriverDelegate: nil
        )
        updaterController = controller
        do {
            try controller.updater.start()
            isAvailable = controller.updater.canCheckForUpdates
        } catch {
            isAvailable = false
        }
    }

    func checkForUpdates() {
        updaterController?.checkForUpdates(nil)
    }
}
