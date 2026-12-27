import Foundation
import Observation
import os

@MainActor
@Observable
final class DaemonSupervisor {
    private(set) var state: DaemonLifecycleState = .stopped
    private(set) var health: DaemonHealth?
    private(set) var processIdentifier: Int32?
    private(set) var lastError: String?

    let configuration: DaemonConfiguration

    private let healthClient: any DaemonHealthChecking
    private let processLauncher: any DaemonProcessLaunching
    private let stateStore: any SupervisorStateStoring
    private let backoff: RestartBackoff
    private let startupGrace: Duration
    private let isProcessRunning: (Int32) -> Bool
    private let logger = Logger(
        subsystem: "com.simplyq.agentcanvas.host",
        category: "DaemonSupervisor"
    )

    private var process: (any DaemonProcessHandle)?
    private var desiredRunning = false
    private var restartAttempts = 0
    private var launchGeneration = 0
    private var monitorTask: Task<Void, Never>?
    private var restartTask: Task<Void, Never>?

    init(
        configuration: DaemonConfiguration? = nil,
        healthClient: (any DaemonHealthChecking)? = nil,
        processLauncher: (any DaemonProcessLaunching)? = nil,
        stateStore: (any SupervisorStateStoring)? = nil,
        backoff: RestartBackoff = .standard,
        startupGrace: Duration = .seconds(120),
        isProcessRunning: ((Int32) -> Bool)? = nil
    ) {
        self.configuration = configuration ?? .load()
        self.healthClient = healthClient ?? URLSessionDaemonHealthClient()
        self.processLauncher = processLauncher ?? FoundationDaemonProcessLauncher()
        self.stateStore = stateStore ?? FileSupervisorStateStore()
        self.backoff = backoff
        self.startupGrace = startupGrace
        self.isProcessRunning = isProcessRunning ?? SystemProcessInspector.isRunning
    }

    func activate(takeOwnershipOfExisting: Bool = false) {
        guard !desiredRunning else { return }
        let shouldReclaimExisting = shouldReclaimOrphanedDaemon()
        desiredRunning = true
        state = .checking
        persistState()
        Task {
            await reconcileAtLaunch(
                takeOwnershipOfExisting: takeOwnershipOfExisting || shouldReclaimExisting
            )
        }
    }

    func start() {
        desiredRunning = true
        restartAttempts = 0
        guard process == nil else { return }
        launchOwnedProcess()
    }

    func stop() {
        desiredRunning = false
        restartTask?.cancel()
        restartTask = nil
        monitorTask?.cancel()
        monitorTask = nil

        if let process {
            state = .stopped
            self.process = nil
            processIdentifier = nil
            process.terminate()
        } else {
            state = .stopped
            processIdentifier = nil
        }
        persistState()
    }

    func restart() {
        desiredRunning = true
        restartAttempts = 0
        restartTask?.cancel()
        restartTask = nil

        if let process {
            state = .restarting
            persistState()
            process.terminate()
            return
        }

        if state == .external {
            Task {
                await takeOwnership()
            }
            return
        }
        launchOwnedProcess()
    }

    func takeOwnership() async {
        desiredRunning = true
        restartAttempts = 0
        state = .restarting
        persistState()
        do {
            try await healthClient.requestRestart(at: configuration.restartURL)
            for _ in 0..<40 {
                if Task.isCancelled { return }
                if await currentHealth() == nil { break }
                try? await Task.sleep(for: .milliseconds(250))
            }
            guard await currentHealth() == nil else {
                fail("The existing daemon did not stop; ownership remains unchanged.")
                return
            }
            launchOwnedProcess()
        } catch {
            fail("Could not stop the externally managed daemon: \(error.localizedDescription)")
        }
    }

    func refreshHealth() {
        Task {
            if let health = await currentHealth() {
                self.health = health
                if process != nil { state = .running }
                persistState()
            }
        }
    }

    func prepareForApplicationTermination() {
        stop()
    }

    private func reconcileAtLaunch(takeOwnershipOfExisting: Bool) async {
        if let health = await currentHealth() {
            self.health = health
            if takeOwnershipOfExisting || shouldReclaimOrphanedDaemon() {
                await takeOwnership()
                return
            }
            state = .external
            persistState()
            return
        }
        launchOwnedProcess()
    }

    private func launchOwnedProcess() {
        guard desiredRunning, process == nil else { return }
        monitorTask?.cancel()
        restartTask?.cancel()
        launchGeneration += 1
        let generation = launchGeneration
        state = .starting
        lastError = nil
        persistState()

        do {
            let launched = try processLauncher.launch(configuration: configuration) { [weak self] status in
                self?.processExited(status: status, generation: generation)
            }
            process = launched
            processIdentifier = launched.processIdentifier
            logger.notice("Started daemon process \(launched.processIdentifier, privacy: .public)")
            persistState()
            monitorTask = Task { [weak self] in
                await self?.monitorLaunchedProcess(generation: generation)
            }
        } catch {
            scheduleRecovery(after: error)
        }
    }

    private func monitorLaunchedProcess(generation: Int) async {
        // The standalone bundle performs first-run extraction and catalog
        // discovery before binding HTTP. A ten-second probe window repeatedly
        // killed healthy cold starts before they could become ready.
        let clock = ContinuousClock()
        let deadline = clock.now.advanced(by: startupGrace)
        while clock.now < deadline {
            guard !Task.isCancelled else { return }
            guard desiredRunning, generation == launchGeneration else { return }
            if let health = await currentHealth() {
                self.health = health
                state = .running
                restartAttempts = 0
                persistState()
                break
            }
            try? await Task.sleep(for: .milliseconds(250))
        }

        guard state == .running else {
            if process?.isRunning == true {
                process?.terminate()
            } else {
                scheduleRecovery(message: "The daemon did not become healthy after launch.")
            }
            return
        }

        while desiredRunning, generation == launchGeneration {
            try? await Task.sleep(for: .seconds(2))
            guard !Task.isCancelled else { return }
            if let health = await currentHealth() {
                self.health = health
                lastError = nil
                persistState()
            } else {
                lastError = "The daemon health endpoint is temporarily unavailable."
            }
        }
    }

    private func processExited(status: Int32, generation: Int) {
        guard generation == launchGeneration else { return }
        logger.notice("Daemon process exited with status \(status, privacy: .public)")
        process = nil
        processIdentifier = nil
        monitorTask?.cancel()
        monitorTask = nil

        guard desiredRunning else {
            state = .stopped
            persistState()
            return
        }
        scheduleRecovery(message: "The daemon exited with status \(status).")
    }

    private func scheduleRecovery(after error: Error) {
        scheduleRecovery(message: error.localizedDescription)
    }

    private func scheduleRecovery(message: String) {
        restartAttempts += 1
        guard let delay = backoff.delay(forAttempt: restartAttempts) else {
            fail("The daemon repeatedly failed to start. Last error: \(message)")
            return
        }

        lastError = message
        state = .backingOff(attempt: restartAttempts, delay: delay)
        persistState()
        restartTask?.cancel()
        restartTask = Task { [weak self] in
            try? await Task.sleep(for: .seconds(delay))
            guard !Task.isCancelled else { return }
            self?.launchOwnedProcess()
        }
    }

    private func currentHealth() async -> DaemonHealth? {
        try? await healthClient.fetchHealth(from: configuration.healthURL)
    }

    private func shouldReclaimOrphanedDaemon() -> Bool {
        guard let prior = try? stateStore.read(from: configuration.supervisorStateFile),
              prior.daemonPID != nil,
              prior.state == DaemonLifecycleState.running.label
        else {
            return false
        }
        return !isProcessRunning(prior.supervisorPID)
    }
}

private extension DaemonSupervisor {
    private func fail(_ message: String) {
        lastError = message
        state = .failed(message)
        desiredRunning = false
        persistState()
        logger.error("\(message, privacy: .public)")
    }

    private func persistState() {
        let record = SupervisorStateRecord(
            supervisorPID: ProcessInfo.processInfo.processIdentifier,
            daemonPID: processIdentifier,
            state: state.label,
            updatedAt: Date()
        )
        do {
            try stateStore.write(record, to: configuration.supervisorStateFile)
        } catch {
            logger.error("Could not persist supervisor state: \(error.localizedDescription, privacy: .public)")
        }
    }
}
