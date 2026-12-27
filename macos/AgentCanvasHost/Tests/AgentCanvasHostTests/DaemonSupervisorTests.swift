import Foundation
import Testing
@testable import AgentCanvasHost

@MainActor
struct DaemonSupervisorTests {
    @Test func allowsColdStartupWithinTheConfiguredGracePeriod() async throws {
        let healthClient = HealthClientStub(responses: [
            .failure(TestError.unavailable), .failure(TestError.unavailable),
            .failure(TestError.unavailable), .success(.healthy)
        ])
        let launcher = ProcessLauncherStub()
        let supervisor = makeSupervisor(
            healthClient: healthClient, processLauncher: launcher, startupGrace: .seconds(2)
        )
        supervisor.activate()
        try await waitUntil(timeout: .seconds(2)) { supervisor.state == .running }
        #expect(launcher.launchCount == 1)
        #expect(launcher.handles[0].terminateCount == 0)
        supervisor.stop()
    }

    @Test func launchesAndReportsHealthyDaemon() async throws {
        let healthClient = HealthClientStub(
            responses: [.failure(TestError.unavailable), .success(.healthy)]
        )
        let launcher = ProcessLauncherStub()
        let supervisor = makeSupervisor(
            healthClient: healthClient,
            processLauncher: launcher
        )

        supervisor.activate()

        try await waitUntil { supervisor.state == .running }
        #expect(launcher.launchCount == 1)
        #expect(supervisor.processIdentifier == 9_001)
        #expect(supervisor.health == .healthy)
    }

    @Test func doesNotCompeteWithAnExistingDaemon() async throws {
        let healthClient = HealthClientStub(responses: [.success(.healthy)])
        let launcher = ProcessLauncherStub()
        let supervisor = makeSupervisor(
            healthClient: healthClient,
            processLauncher: launcher
        )

        supervisor.activate()

        try await waitUntil { supervisor.state == .external }
        #expect(launcher.launchCount == 0)
        #expect(supervisor.processIdentifier == nil)
    }

    @Test func relaunchesAfterOwnedDaemonExits() async throws {
        let healthClient = HealthClientStub(
            responses: [
                .failure(TestError.unavailable),
                .success(.healthy),
                .success(.healthy),
            ]
        )
        let launcher = ProcessLauncherStub()
        let supervisor = makeSupervisor(
            healthClient: healthClient,
            processLauncher: launcher,
            backoff: RestartBackoff(
                baseDelay: 0.01,
                maximumDelay: 0.01,
                maximumAttempts: 2
            )
        )
        supervisor.activate()
        try await waitUntil { supervisor.state == .running }

        launcher.handles[0].exit(status: 17)

        try await waitUntil { launcher.launchCount == 2 }
        #expect(supervisor.processIdentifier == 9_002)
    }

    @Test func stoppingAnOwnedDaemonDoesNotRelaunchIt() async throws {
        let healthClient = HealthClientStub(
            responses: [.failure(TestError.unavailable), .success(.healthy)]
        )
        let launcher = ProcessLauncherStub()
        let supervisor = makeSupervisor(
            healthClient: healthClient,
            processLauncher: launcher
        )
        supervisor.activate()
        try await waitUntil { supervisor.state == .running }

        supervisor.stop()
        try await Task.sleep(for: .milliseconds(30))

        #expect(supervisor.state == .stopped)
        #expect(launcher.launchCount == 1)
        #expect(launcher.handles[0].terminateCount == 1)
    }

    @Test func deploymentCanTakeOwnershipOfAnExistingDaemon() async throws {
        let healthClient = HealthClientStub(
            responses: [
                .success(.healthy),
                .failure(TestError.unavailable),
                .failure(TestError.unavailable),
                .success(.healthy),
            ]
        )
        let launcher = ProcessLauncherStub()
        let supervisor = makeSupervisor(
            healthClient: healthClient,
            processLauncher: launcher
        )

        supervisor.activate(takeOwnershipOfExisting: true)

        try await waitUntil { supervisor.state == .running }
        #expect(healthClient.restartCount == 1)
        #expect(launcher.launchCount == 1)
    }

    @Test func reclaimsDaemonOrphanedByAPriorSupervisorCrash() async throws {
        let healthClient = HealthClientStub(
            responses: [
                .success(.healthy),
                .failure(TestError.unavailable),
                .failure(TestError.unavailable),
                .success(.healthy),
            ]
        )
        let launcher = ProcessLauncherStub()
        let priorState = SupervisorStateRecord(
            supervisorPID: 111,
            daemonPID: 222,
            state: DaemonLifecycleState.running.label,
            updatedAt: .now
        )
        let supervisor = makeSupervisor(
            healthClient: healthClient,
            processLauncher: launcher,
            stateStore: StateStoreSpy(record: priorState),
            isProcessRunning: { _ in false }
        )

        supervisor.activate()

        try await waitUntil { supervisor.state == .running }
        #expect(healthClient.restartCount == 1)
        #expect(launcher.launchCount == 1)
    }

    private func makeSupervisor(
        healthClient: HealthClientStub,
        processLauncher: ProcessLauncherStub,
        stateStore: StateStoreSpy = StateStoreSpy(),
        backoff: RestartBackoff = .standard,
        startupGrace: Duration = .seconds(120),
        isProcessRunning: @escaping (Int32) -> Bool = { _ in true }
    ) -> DaemonSupervisor {
        DaemonSupervisor(
            configuration: DaemonConfiguration(
                installDirectory: URL(fileURLWithPath: "/tmp/agent-canvas-tests"),
                port: 41_127
            ),
            healthClient: healthClient,
            processLauncher: processLauncher,
            stateStore: stateStore,
            backoff: backoff,
            startupGrace: startupGrace,
            isProcessRunning: isProcessRunning
        )
    }

    private func waitUntil(
        timeout: Duration = .seconds(1),
        condition: @escaping @MainActor () -> Bool
    ) async throws {
        let clock = ContinuousClock()
        let deadline = clock.now.advanced(by: timeout)
        while !condition() {
            guard clock.now < deadline else { throw TestError.timedOut }
            try await Task.sleep(for: .milliseconds(5))
        }
    }
}

private enum TestError: Error {
    case unavailable
    case timedOut
}

private extension DaemonHealth {
    static let healthy = DaemonHealth(
        ok: true,
        daemonVersion: "test",
        hostId: "host-id",
        dataDir: "/tmp/data",
        release: nil
    )
}

@MainActor
private final class HealthClientStub: DaemonHealthChecking {
    private var responses: [Result<DaemonHealth, Error>]
    private(set) var restartCount = 0

    init(responses: [Result<DaemonHealth, Error>]) {
        self.responses = responses
    }

    func fetchHealth(from url: URL) async throws -> DaemonHealth {
        guard !responses.isEmpty else { throw TestError.unavailable }
        let response = responses.count == 1 ? responses[0] : responses.removeFirst()
        return try response.get()
    }

    func requestRestart(at url: URL) async throws {
        restartCount += 1
    }
}

@MainActor
private final class ProcessLauncherStub: DaemonProcessLaunching {
    private(set) var handles: [ProcessHandleStub] = []

    var launchCount: Int {
        handles.count
    }

    func launch(
        configuration: DaemonConfiguration,
        onExit: @escaping @MainActor (Int32) -> Void
    ) throws -> any DaemonProcessHandle {
        let handle = ProcessHandleStub(
            processIdentifier: Int32(9_001 + handles.count),
            onExit: onExit
        )
        handles.append(handle)
        return handle
    }
}

@MainActor
private final class ProcessHandleStub: DaemonProcessHandle {
    let processIdentifier: Int32
    private(set) var isRunning = true
    private(set) var terminateCount = 0
    private let onExit: @MainActor (Int32) -> Void

    init(
        processIdentifier: Int32,
        onExit: @escaping @MainActor (Int32) -> Void
    ) {
        self.processIdentifier = processIdentifier
        self.onExit = onExit
    }

    func terminate() {
        terminateCount += 1
        exit(status: 0)
    }

    func exit(status: Int32) {
        guard isRunning else { return }
        isRunning = false
        onExit(status)
    }
}

private final class StateStoreSpy: SupervisorStateStoring {
    private let record: SupervisorStateRecord?

    init(record: SupervisorStateRecord? = nil) {
        self.record = record
    }

    func read(from url: URL) throws -> SupervisorStateRecord? {
        record
    }

    func write(_ record: SupervisorStateRecord, to url: URL) throws {}
}
