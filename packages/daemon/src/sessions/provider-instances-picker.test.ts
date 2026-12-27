import type { IncomingMessage, ServerResponse } from "node:http";
import { describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import type {
  HostRecord,
  ProviderInstanceRecord,
  SecretsSnapshotResponse,
  SnapshotResponse,
} from "@agent-canvas/shared";
import { initializeDaemonDatabase } from "../db/schema";
import { ensureProviderInstance, listProviderInstances } from "./store";
import { handleSessionHttpRoute } from "./http-routes";
import { createSnapshotActions } from "../snapshot/actions";

const HOST_ID = "host-local";
const AT = "2026-07-05T00:00:00.000Z";

function record(
  id: string,
  kind: ProviderInstanceRecord["kind"],
  transport: ProviderInstanceRecord["transport"],
  enabled = true,
): ProviderInstanceRecord {
  return {
    id,
    kind,
    hostId: HOST_ID,
    label: id,
    transport,
    config: {},
    enabled,
    createdAt: AT,
    updatedAt: AT,
  };
}

// Mirrors the daemon's real seed set: the two PTY defaults, the two
// structured-transport instances, plus one disabled instance to prove it is
// filtered out everywhere the client can see.
const SEED: ProviderInstanceRecord[] = [
  record("claude-code", "claude-code", "claude-pty"),
  record("codex-cli", "codex-cli", "codex-pty"),
  record("codex-app-server", "codex-cli", "codex-app-server"),
  record("claude-sdk", "claude-code", "claude-sdk"),
  record("codex-disabled", "codex-cli", "codex-app-server", false),
];

function seededDb() {
  const db = new Database(":memory:");
  initializeDaemonDatabase(db);
  for (const instance of SEED) ensureProviderInstance(db, instance);
  // Mirrors `listEnabledProviderInstances` in index.ts — the single source both
  // the endpoint and the snapshot draw from.
  const listEnabled = () => listProviderInstances(db).filter((instance) => instance.enabled);
  return { db, listEnabled };
}

describe("provider-instances picker exposure", () => {
  test("GET /api/provider-instances returns enabled instances only (disabled excluded)", async () => {
    const { listEnabled } = seededDb();
    const captured: { status: number; body: string } = { status: 0, body: "" };
    const response = {
      writeHead(status: number) {
        captured.status = status;
        return response;
      },
      end(body: string) {
        captured.body = body;
      },
    } as unknown as ServerResponse;

    const handled = await handleSessionHttpRoute({
      request: { method: "GET" } as IncomingMessage,
      response,
      url: new URL("http://local/api/provider-instances"),
      actions: {
        listProviderInstances: listEnabled,
      } as unknown as Parameters<typeof handleSessionHttpRoute>[0]["actions"],
    });

    expect(handled).toBe(true);
    expect(captured.status).toBe(200);
    const payload = JSON.parse(captured.body) as { instances: ProviderInstanceRecord[] };
    const ids = payload.instances.map((instance) => instance.id).sort();
    expect(ids).toEqual(["claude-code", "claude-sdk", "codex-app-server", "codex-cli"]);
    expect(ids).not.toContain("codex-disabled");
    // Both Codex transports are exposed — the whole point of the picker.
    const transports = payload.instances
      .filter((instance) => instance.kind === "codex-cli")
      .map((instance) => instance.transport)
      .sort();
    expect(transports).toEqual(["codex-app-server", "codex-pty"]);
  });

  test("SnapshotResponse carries the enabled provider instances on initial load", async () => {
    const { listEnabled } = seededDb();
    const localHost = { id: HOST_ID } as unknown as HostRecord;
    const noSecrets: SecretsSnapshotResponse = { sources: [], keys: [] };
    const { snapshot } = createSnapshotActions({
      localHostId: HOST_ID,
      fetchSnapshot: async () => ({}) as SnapshotResponse,
      persistHost: () => undefined,
      getTrustRecord: () => undefined,
      upsertHost: () => localHost,
      listHosts: () => [localHost],
      refreshContexts: () => [],
      refreshProjects: () => ({ projects: [], deployments: [] }),
      listSessions: () => [],
      listSnapshotEvents: () => [],
      listProviderInstances: listEnabled,
      localSecretsSnapshot: () => noSecrets,
      listAttention: () => [],
      listCanvases: () => [],
      listCanvasNodes: () => [],
      listCanvasLinks: () => [],
      listCanvasFrames: () => [],
    });

    const snap = await snapshot();
    const ids = (snap.providerInstances ?? []).map((instance) => instance.id).sort();
    expect(ids).toEqual(["claude-code", "claude-sdk", "codex-app-server", "codex-cli"]);
    expect(ids).not.toContain("codex-disabled");
  });
});
