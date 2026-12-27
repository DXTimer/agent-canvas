import {
  SESSION_RUNTIME_MODES,
  SESSION_RUNTIME_MODES_CAPABILITY_ID,
  PROVIDER_PROFILES_CAPABILITY,
  type HostCapability,
} from "@agent-canvas/shared";
import { dbPath } from "../config";
import { terminalBackendKind } from "../terminal/backends";
import { commandPath, commandVersion, commandPathAsync, commandVersionAsync } from "./commands";
import { createCapabilityCache } from "./capabilities-cache";

const commandSpecs = [
  ["claude", ["--version"]],
  ["codex", ["--version"]],
  ["rmux", ["-V"]],
  ["wt", null],
  ["penv", ["--version"]],
  ["overmind", null],
  ["opencode", null],
] as const;
type CommandProbe = { path: string; version?: string };
type Probes = Record<string, CommandProbe>;
const cache = createCapabilityCache({
  ttlMs: 60_000,
  probeSync: probeCapabilities,
  probeAsync: probeCapabilitiesAsync,
});

/** The first boot call probes synchronously. Expired live requests return stale values immediately. */
export function detectCapabilities(): HostCapability[] {
  return cache.get();
}
export function refreshCapabilities() {
  return cache.refresh();
}

function probeCapabilities(): HostCapability[] {
  const probes: Probes = {};
  for (const [command, args] of commandSpecs) {
    const path = commandPath(command);
    probes[command] = {
      path,
      ...(path && args ? { version: commandVersion(command, [...args]) } : {}),
    };
  }
  return buildCapabilities(probes);
}

async function probeCapabilitiesAsync(): Promise<HostCapability[]> {
  const probes: Probes = {};
  let next = 0;
  // Three bounded children at most; a slow CLI cannot stall the daemon event loop or fan out indefinitely.
  await Promise.all(
    Array.from({ length: 3 }, async () => {
      for (;;) {
        const spec = commandSpecs[next++];
        if (!spec) return;
        const [command, args] = spec,
          path = await commandPathAsync(command);
        probes[command] = {
          path,
          ...(path && args
            ? { version: await commandVersionAsync(command, [...args], { path }) }
            : {}),
        };
      }
    }),
  );
  return buildCapabilities(probes);
}

function buildCapabilities(probes: Probes): HostCapability[] {
  const claudeAvailable = !!probes.claude?.path,
    codexAvailable = !!probes.codex?.path,
    rmuxAvailable = !!probes.rmux?.path,
    wtAvailable = !!probes.wt?.path,
    penvAvailable = !!probes.penv?.path,
    overmindAvailable = !!probes.overmind?.path;
  return [
    {
      id: PROVIDER_PROFILES_CAPABILITY,
      label: "Owning-host provider profiles and Claude status",
      available: true,
      values: ["1"],
      detail: "Host-local profile management and bounded Claude account/usage observations",
    },
    {
      id: "provider.codex-runtime.v1",
      label: "Codex setup and runtime updates",
      available: process.platform === "darwin" || process.platform === "linux",
      values: ["1"],
      detail: "Host-local Codex runtime selection, setup and safe updates",
    },
    {
      id: "coding.runtime-events.v2",
      label: "Canonical runtime events",
      available: true,
      values: ["2"],
      detail: "Committed runtime facts, derived activity and bounded text batches",
    },
    {
      id: "provider.claude-subscriptions.v1",
      label: "Claude subscription accounts",
      available: claudeAvailable && (process.platform === "darwin" || process.platform === "linux"),
      values: ["1"],
      detail: "Native subscription login, usage windows and host-local account switching",
    },
    {
      id: "coding.conversation-relocation.v1",
      label: "Durable conversation relocation",
      available: true,
      values: ["1"],
      detail: "Bounded history, receipts and private attachment transfer",
    },
    {
      id: "coding.conversation.v1",
      label: "Structured conversation contract",
      available: true,
      values: ["1"],
      detail: "Durable identified conversation, rich inputs and replay",
    },
    {
      id: "deployment.browser-execution.v1",
      label: "Prepared browser session execution",
      available: process.env.AGENT_CANVAS_MANAGED_SESSIONS_ONLY === "1",
      values: ["1"],
      detail: "Controller-authorized native-login profiles and isolated worktrees",
    },
    {
      id: "coding.review.v1",
      label: "Coding review contract",
      available: true,
      values: ["1"],
      detail: "Revision-bound review and host-neutral source control",
    },
    {
      id: "provider.setup.v1",
      label: "Provider setup contract",
      available: true,
      values: ["1"],
      detail: "Host-local runtime installation and authentication",
    },
    {
      id: SESSION_RUNTIME_MODES_CAPABILITY_ID,
      label: "Typed session runtime modes",
      available: true,
      detail: SESSION_RUNTIME_MODES.join(", "),
      values: [...SESSION_RUNTIME_MODES],
    },
    {
      id: "runtime.claude-code",
      label: "Claude Code",
      available: claudeAvailable,
      detail: claudeAvailable ? probes.claude?.version : "Not found on PATH",
    },
    {
      id: "runtime.claude-code.pty",
      label: "Claude Code terminal adapter",
      available: claudeAvailable,
      detail: `Interactive terminal orchestration through ${terminalBackendKind} and Ghostty, no print mode`,
    },
    {
      id: "terminal.rmux",
      label: "RMUX terminal backend",
      available: rmuxAvailable,
      detail: rmuxAvailable ? probes.rmux?.version : "Not found on PATH",
    },
    {
      id: "worktree.wt",
      label: "wt worktree provisioner",
      available: wtAvailable,
      detail: wtAvailable ? probes.wt?.path : "Not found on PATH",
    },
    {
      id: "preview.penv",
      label: "penv preview environments",
      available: penvAvailable,
      detail: penvAvailable ? probes.penv?.version : "Not found on PATH",
    },
    {
      // Read-only: the daemon asks overmind for process status and never
      // starts, stops, or restarts anything. Without it, service liveness
      // falls back to TCP port probes, which cannot see portless workers.
      id: "preview.supervisor.overmind",
      label: "Overmind process supervisor",
      available: overmindAvailable,
      detail: overmindAvailable ? probes.overmind?.path : "Not found on PATH",
    },
    {
      id: "runtime.codex-cli",
      label: "Codex CLI",
      available: codexAvailable,
      detail: codexAvailable ? probes.codex?.version : "Not found on PATH",
    },
    ...([["opencode", "OpenCode SDK", "opencode"]] as const).map(([kind, label, command]) => {
      const path = probes[command]?.path;
      return {
        id: `runtime.${kind}`,
        label,
        available: !!path,
        detail: path ?? "Not found on PATH",
      };
    }),
    {
      id: "shell",
      label: "Shell",
      available: true,
      detail: process.env.SHELL ?? "unknown",
    },
    {
      id: "bun",
      label: "Bun",
      available: true,
      detail: `Bun v${Bun.version}`,
    },
    {
      id: "storage.sqlite-files",
      label: "SQLite plus files",
      available: true,
      detail: dbPath,
    },
  ];
}
