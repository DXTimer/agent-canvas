import { expect, test } from "bun:test";
import {
  defaultClaudeDiscoveryProfile,
  readClaudeAgents,
  readClaudeRegistry,
} from "./claude-telemetry-readers";
import { createClaudeSessionDiscovery } from "./claude-session-discovery";

/** Read-only acceptance: uses installed Claude and actual OS process identities, never fixtures. */
test.skipIf(process.env.AGENT_CANVAS_LIVE_CLAUDE_DISCOVERY !== "1")(
  "real Claude registry and agents CLI produce a scoped discovery snapshot",
  async () => {
    const profile = defaultClaudeDiscoveryProfile();
    const [registry, agents] = await Promise.all([
      readClaudeRegistry(profile),
      readClaudeAgents(profile),
    ]);
    expect(
      registry.every((record) => record.processVerified && record.pid && record.nativeSessionId),
    ).toBe(true);
    // This acceptance requires a real extant session, rather than claiming an empty source works.
    expect(registry.length).toBeGreaterThan(0);
    expect(agents.length).toBeGreaterThan(0);
    const observations: unknown[] = [];
    const native = registry.find((record) => record.nativeSessionId);
    const service = createClaudeSessionDiscovery({
      hostId: "live-read-only-host",
      profiles: [profile],
      managedSessions: () =>
        native
          ? [
              {
                sessionId: "acceptance-observation-only",
                nativeSessionId: native.nativeSessionId!,
                configDir: profile.configDir,
              },
            ]
          : [],
      emitObservation: (event) => {
        observations.push(event);
      },
    });
    try {
      await Promise.all([service.refreshRegistry(), service.refreshAgents()]);
      const snapshot = service.snapshot();
      expect(snapshot.sources.every((source) => source.lastSuccessAt && !source.error)).toBe(true);
      expect(snapshot.sessions.length).toBeGreaterThan(0);
      if (native) expect(observations.length).toBeGreaterThan(0);
      console.info(
        JSON.stringify({
          provider: "installed Claude Code",
          registry: registry.length,
          agents: agents.length,
          discovered: snapshot.sessions.length,
          verifiedProcesses: snapshot.sessions.filter((row) => row.processVerified).length,
          observations: observations.length,
          versions: [...new Set(registry.map((row) => row.version).filter(Boolean))],
        }),
      );
    } finally {
      service.stop();
    }
  },
  30_000,
);
