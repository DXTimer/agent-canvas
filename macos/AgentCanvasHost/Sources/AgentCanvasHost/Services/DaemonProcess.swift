import Foundation

@MainActor
protocol DaemonProcessHandle: AnyObject {
    var processIdentifier: Int32 { get }
    var isRunning: Bool { get }
    func terminate()
}

@MainActor
protocol DaemonProcessLaunching {
    func launch(
        configuration: DaemonConfiguration,
        onExit: @escaping @MainActor (Int32) -> Void
    ) throws -> any DaemonProcessHandle
}

enum DaemonProcessError: LocalizedError {
    case missingRunScript(String)

    var errorDescription: String? {
        switch self {
        case .missingRunScript(let path):
            "The daemon runner is missing or not executable: \(path)"
        }
    }
}

@MainActor
final class FoundationDaemonProcessHandle: DaemonProcessHandle {
    private let process: Process

    init(process: Process) {
        self.process = process
    }

    var processIdentifier: Int32 {
        process.processIdentifier
    }

    var isRunning: Bool {
        process.isRunning
    }

    func terminate() {
        guard process.isRunning else { return }
        process.terminate()
    }
}

@MainActor
struct FoundationDaemonProcessLauncher: DaemonProcessLaunching {
    private let fileManager: FileManager

    init(fileManager: FileManager = .default) {
        self.fileManager = fileManager
    }

    func launch(
        configuration: DaemonConfiguration,
        onExit: @escaping @MainActor (Int32) -> Void
    ) throws -> any DaemonProcessHandle {
        guard fileManager.isExecutableFile(atPath: configuration.runScript.path) else {
            throw DaemonProcessError.missingRunScript(configuration.runScript.path)
        }

        try fileManager.createDirectory(
            at: configuration.logsDirectory,
            withIntermediateDirectories: true
        )
        createLogFileIfNeeded(at: configuration.standardOutputLog)
        createLogFileIfNeeded(at: configuration.standardErrorLog)

        let standardOutput = try FileHandle(forWritingTo: configuration.standardOutputLog)
        let standardError = try FileHandle(forWritingTo: configuration.standardErrorLog)
        try standardOutput.seekToEnd()
        try standardError.seekToEnd()

        let process = Process()
        process.executableURL = configuration.runScript
        process.currentDirectoryURL = configuration.installDirectory
        process.standardInput = FileHandle.nullDevice
        process.standardOutput = standardOutput
        process.standardError = standardError
        var environment = ProcessInfo.processInfo.environment
        environment["AGENT_CANVAS_SUPERVISED"] = "1"
        environment["AGENT_CANVAS_SUPERVISOR_PID"] = String(ProcessInfo.processInfo.processIdentifier)
        process.environment = environment
        process.terminationHandler = { terminatedProcess in
            try? standardOutput.close()
            try? standardError.close()
            let status = terminatedProcess.terminationStatus
            Task { @MainActor in
                onExit(status)
            }
        }

        do {
            try process.run()
            return FoundationDaemonProcessHandle(process: process)
        } catch {
            try? standardOutput.close()
            try? standardError.close()
            throw error
        }
    }

    private func createLogFileIfNeeded(at url: URL) {
        guard !fileManager.fileExists(atPath: url.path) else { return }
        fileManager.createFile(atPath: url.path, contents: nil)
    }
}
