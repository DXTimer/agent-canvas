import { afterEach, expect, test } from "bun:test";
import { createServer, type Server } from "node:http";
import { Database } from "bun:sqlite";
import { migrateAutomations } from "../db/automations-migration";
import { createAutomationStore } from "./store";
import { createAutomationService, type AutomationExecution } from "./service";
import { handleAutomationHttpRoute } from "./http-routes";
import { runAutomationsCli } from "./cli";

const servers: Server[] = [];
const databases: Database[] = [];
afterEach(async () => {
  for (const server of servers.splice(0)) {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
  databases.splice(0).forEach((db) => db.close());
});
test("UI empty-body actions and CLI authoring share the daemon contract", async () => {
  const db = new Database(":memory:");
  databases.push(db);
  migrateAutomations(db);
  const execution: AutomationExecution = {
    validateTarget: async (target) => target,
    workspace: async () => process.cwd(),
    heartbeatReady: async () => false,
    launch: async () => {
      throw new Error("Contract test must not launch a provider.");
    },
    getLaunch: () => {
      throw new Error("No launch");
    },
    cancelLaunch: async () => {},
    submit: async () => {},
    cancelSubmission: async () => {},
    reconcile: async () => undefined,
  };
  const service = createAutomationService({
    store: createAutomationStore(db),
    hostId: "owner",
    execution,
  });
  const server = createServer((request, response) => {
    void handleAutomationHttpRoute({
      request,
      response,
      url: new URL(request.url!, "http://localhost"),
      options: {
        service,
        hostId: "owner",
        assertWritable: () => {},
        hosts: () => ["owner"],
        relay: async () => {
          throw new Error("Unexpected remote");
        },
      },
    }).catch((error: { status?: number; message: string }) => {
      response.statusCode = error.status ?? 500;
      response.end(JSON.stringify({ error: error.message }));
    });
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("No address");
  const daemon = `http://127.0.0.1:${address.port}`;
  let output = "";
  const input = {
    name: "Contract",
    prompt: "Check",
    target: { kind: "heartbeat", sessionId: "session" },
    schedule: { kind: "interval", everyMs: 60_000 },
    enabled: false,
  };
  expect(
    await runAutomationsCli(
      ["automations", "create", "--daemon", daemon, "--json", JSON.stringify(input)],
      {
        stdout: (value) => {
          output = value;
        },
      },
    ),
  ).toBe(0);
  const automation = JSON.parse(output).automation;
  for (const operation of ["run", "resume", "pause", "complete"]) {
    const response = await fetch(`${daemon}/api/automations/${automation.id}/${operation}`, {
      method: "POST",
    });
    expect(response.status).toBe(200);
    await response.json();
  }
  expect(service.get(automation.id).status).toBe("completed");
  const denied = await fetch(`${daemon}/api/automations`, {
    headers: { authorization: "Bearer agent-test-credential" },
  });
  expect(denied.status).toBe(403);
  let error = "";
  expect(
    await runAutomationsCli(["automations", "list", "--daemon", "https://example.test"], {
      stderr: (value) => {
        error = value;
      },
    }),
  ).toBe(1);
  expect(error).toContain("loopback");
});
