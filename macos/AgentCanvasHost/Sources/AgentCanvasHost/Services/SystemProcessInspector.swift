import Darwin

enum SystemProcessInspector {
    static func isRunning(_ processIdentifier: Int32) -> Bool {
        if Darwin.kill(processIdentifier, 0) == 0 {
            return true
        }
        return errno != ESRCH
    }
}
