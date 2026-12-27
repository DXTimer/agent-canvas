import Testing
@testable import AgentCanvasHost

struct RestartBackoffTests {
    @Test func appliesBoundedExponentialBackoff() {
        let policy = RestartBackoff(
            baseDelay: 1,
            maximumDelay: 5,
            maximumAttempts: 5
        )

        #expect(policy.delay(forAttempt: 0) == nil)
        #expect(policy.delay(forAttempt: 1) == 1)
        #expect(policy.delay(forAttempt: 2) == 2)
        #expect(policy.delay(forAttempt: 3) == 4)
        #expect(policy.delay(forAttempt: 4) == 5)
        #expect(policy.delay(forAttempt: 5) == 5)
        #expect(policy.delay(forAttempt: 6) == nil)
    }
}
