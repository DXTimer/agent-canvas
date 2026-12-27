import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import type { IncomingMessage, ServerResponse } from "node:http";
import { initializeDaemonDatabase } from "../db/schema";
import { createIntegrationCatalog } from "./catalog";
import {
  installationPlanDigest,
  ManagedCliInstallationExecutionError,
  validateInstalledManagedCli,
} from "./managed-cli-installation";
import { createManagedCliInstallations } from "./managed-cli-installations";
import { handleIntegrationHttpRoute } from "./http-routes";

const AT = "2026-07-18T12:00:00.000Z";

function harness(
  execute: Parameters<typeof createManagedCliInstallations>[0]["execute"],
  verifyApproval: Parameters<
    ReturnType<typeof createManagedCliInstallations>["setApprovalVerifier"]
  >[0] = async (_origin, requestId) => ({
    action: "install_software",
    authorizationRequestId: requestId,
    targetHostId: "host-1",
  }),
) {
  const db = new Database(":memory:");
  initializeDaemonDatabase(db);
  const proposal = {
    command: "psql",
    manager: "homebrew" as const,
    packageName: "postgresql@17",
    requestedVersion: "17",
    installerInventory: {
      command: "brew",
      executablePath: "/opt/homebrew/bin/brew",
      sha256: "b".repeat(64),
      version: "Homebrew 4.6.0",
    },
    installArgs: ["install", "postgresql@17"],
    rollbackArgs: ["uninstall", "postgresql@17"],
    executableCandidates: [
      "/opt/homebrew/opt/postgresql@17/bin/psql",
      "/usr/local/opt/postgresql@17/bin/psql",
    ],
    expectedVersionPattern: "^psql \\(PostgreSQL\\) 17(?:\\.[0-9]+){0,2}(?:\\s.*)?$",
  };
  const catalog = createIntegrationCatalog({
    db,
    hostId: "host-1",
    now: () => AT,
    assertLocalWritable: () => undefined,
    inspectManagedCli: () => {
      throw new Error("psql missing");
    },
    proposeManagedCliInstallation: () => ({
      ...proposal,
      planDigest: installationPlanDigest(proposal),
    }),
  });
  const plan = catalog.proposeSetup({
    objective: "Install a reviewed SQL client",
    definitionId: "postgresql",
    instanceLabel: "Reports DB",
    routeId: "psql-cli",
    capabilityProfileIds: ["read-query"],
    config: { host: "localhost", database: "reports" },
    requestSurface: "agent_mcp_api",
  });
  const writes: string[] = [];
  const installations = createManagedCliInstallations({
    db,
    hostId: "host-1",
    catalog,
    now: () => AT,
    assertLocalWritable: (action) => writes.push(action),
    execute,
  });
  installations.setApprovalVerifier(verifyApproval);
  return { db, catalog, plan, installations, writes };
}

describe("managed CLI installation lifecycle", () => {
  test("records an agent request and an explicit human denial without executing", () => {
    let executions = 0;
    const state = harness(async () => {
      executions += 1;
      throw new Error("must not run");
    });

    const requested = state.installations.request(state.plan.id);
    expect(state.installations.request(state.plan.id).id).toBe(requested.id);
    expect(state.installations.review(requested.id)).toMatchObject({
      request: {
        state: "awaiting_user",
        planDigest: state.plan.managedCliInstallation?.planDigest,
      },
      provider: "PostgreSQL",
      integrationLabel: "Reports DB",
      plan: { installArgs: ["install", "postgresql@17"] },
    });

    expect(state.installations.deny(requested.id)).toMatchObject({
      state: "denied",
      decidedAt: AT,
    });
    expect(executions).toBe(0);
    expect(state.writes).toEqual([
      "Request managed CLI installation",
      "Request managed CLI installation",
      "Deny managed CLI installation",
    ]);
  });

  test("persists only verified installed inventory and records later drift", async () => {
    const state = harness(async (plan) => {
      expect(plan.planDigest).toBe(state.plan.managedCliInstallation!.planDigest);
      return {
        command: "psql",
        executablePath: "/opt/homebrew/Cellar/postgresql@17/17.9/bin/psql",
        sha256: "c".repeat(64),
        version: "psql (PostgreSQL) 17.9",
      };
    });
    const requested = state.installations.request(state.plan.id);

    const installed = await state.installations.install("http://localhost:5173", requested.id, {
      challengeId: "challenge-1",
      presenceResponse: {},
      actionDigest: "a".repeat(64),
      payloadDigest: "b".repeat(64),
      payloadSalt: "c".repeat(64),
    });

    expect(installed).toMatchObject({
      state: "installed",
      installedInventory: {
        command: "psql",
        sha256: "c".repeat(64),
        version: "psql (PostgreSQL) 17.9",
      },
      decidedAt: AT,
      completedAt: AT,
    });
    expect(state.installations.recordVersionDriftForSetupPlan(state.plan.id)).toMatchObject({
      state: "version_drift",
      failureReason:
        "Installed CLI inventory changed; create and approve a new immutable setup plan.",
    });
  });

  test("fails closed and persists a redacted failure when execution cannot be verified", async () => {
    const state = harness(async () => {
      throw new Error("brew output containing local paths and credentials");
    });
    const requested = state.installations.request(state.plan.id);

    await expect(
      state.installations.install("http://localhost:5173", requested.id, {
        challengeId: "challenge-1",
        presenceResponse: {},
        actionDigest: "a".repeat(64),
        payloadDigest: "b".repeat(64),
        payloadSalt: "c".repeat(64),
      }),
    ).rejects.toThrow("Managed CLI installation failed");
    expect(state.installations.get(requested.id)).toMatchObject({
      state: "failed",
      failureReason:
        "Installation failed or could not be verified; no unreviewed output was persisted.",
    });
    expect(JSON.stringify(state.installations.get(requested.id))).not.toContain("credentials");
  });

  test("persists reviewed rollback outcomes without installer output", async () => {
    for (const rollbackState of ["succeeded", "failed", "not_attempted"] as const) {
      const state = harness(async () => {
        throw new ManagedCliInstallationExecutionError(rollbackState);
      });
      const requested = state.installations.request(state.plan.id);

      await expect(
        state.installations.install("http://localhost:5173", requested.id, {
          challengeId: "challenge-1",
          presenceResponse: {},
          actionDigest: "a".repeat(64),
          payloadDigest: "b".repeat(64),
          payloadSalt: "c".repeat(64),
        }),
      ).rejects.toThrow("Managed CLI installation failed");
      expect(state.installations.get(requested.id)).toMatchObject({
        state: "failed",
        failureReason: `Managed CLI installation failed; rollback ${rollbackState.replace("_", " ")}.`,
      });
    }
  });

  test("recovers an interrupted installation as a failed request on daemon startup", () => {
    const state = harness(async () => {
      throw new Error("must not execute");
    });
    const requested = state.installations.request(state.plan.id);
    state.db
      .prepare("UPDATE managed_cli_installation_requests SET state = 'installing' WHERE id = ?")
      .run(requested.id);

    createManagedCliInstallations({
      db: state.db,
      hostId: "host-1",
      catalog: state.catalog,
      now: () => AT,
      assertLocalWritable: () => undefined,
      execute: async () => {
        throw new Error("must not execute");
      },
    });

    expect(state.installations.get(requested.id)).toMatchObject({
      state: "failed",
      failureReason:
        "Daemon stopped during installation; inspect the host and re-propose before retrying.",
      completedAt: AT,
    });
  });

  test("rejects Cellar-looking executable paths outside reviewed Homebrew roots", () => {
    const plan = harness(async () => {
      throw new Error("must not execute");
    }).plan.managedCliInstallation!;

    expect(() =>
      validateInstalledManagedCli(
        {
          command: "psql",
          executablePath: "/tmp/Cellar/postgresql@17/17.9/bin/psql",
          sha256: "c".repeat(64),
          version: "psql (PostgreSQL) 17.9",
        },
        plan,
      ),
    ).toThrow("does not match the approved plan");
  });

  test("cannot enter the installer when the operation-level presence verifier rejects", async () => {
    let executions = 0;
    const state = harness(
      async () => {
        executions += 1;
        throw new Error("must not execute");
      },
      async () => {
        throw new Error("Touch ID assertion missing");
      },
    );
    const requested = state.installations.request(state.plan.id);

    await expect(
      state.installations.install("http://localhost:5173", requested.id, {
        challengeId: "forged",
        presenceResponse: {},
        actionDigest: "a".repeat(64),
        payloadDigest: "b".repeat(64),
        payloadSalt: "c".repeat(64),
      }),
    ).rejects.toThrow("Touch ID assertion missing");
    expect(executions).toBe(0);
    expect(state.installations.get(requested.id)?.state).toBe("awaiting_user");
  });

  test("agent HTTP surface can request and review but exposes no execution endpoint", async () => {
    const state = harness(async () => {
      throw new Error("must not execute");
    });
    const requestBody = JSON.stringify({ setupPlanId: state.plan.id });
    const request = {
      method: "POST",
      headers: {},
      socket: { remoteAddress: "127.0.0.1" },
      async *[Symbol.asyncIterator]() {
        yield Buffer.from(requestBody);
      },
    } as unknown as IncomingMessage;
    const captured = { status: 0, body: "" };
    const response = {
      writeHead(status: number) {
        captured.status = status;
        return response;
      },
      end(body = "") {
        captured.body = body;
      },
    } as unknown as ServerResponse;

    expect(
      await handleIntegrationHttpRoute({
        request,
        response,
        url: new URL("http://localhost:4127/api/integration-managed-cli-installations"),
        catalog: state.catalog,
        installations: state.installations,
        authorizations: {} as never,
        fulfillment: {} as never,
        routeVerification: {} as never,
      }),
    ).toBe(true);
    expect(captured.status).toBe(201);
    const installedRequest = JSON.parse(captured.body) as { id: string; state: string };
    expect(installedRequest.state).toBe("awaiting_user");
    expect(state.installations.get(installedRequest.id)?.state).toBe("awaiting_user");
  });
});
