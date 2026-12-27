// HTTP authorization contract coverage, using inert history and a preflight test double.
// This file does not establish Google or provider/harness acceptance.
import { afterEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { createServer, type Server } from "node:http";
import { randomUUID } from "node:crypto";
import type {
  HostRecord,
  ProjectDeploymentRecord,
  SessionLaunchOperation,
  SessionRecord,
} from "@agent-canvas/shared";
import { DeploymentStore } from "./store";
import { DeploymentService } from "./service";
import { createBrowserGateway } from "./browser-gateway";
import { readBoundedRawBody, readJson, REQUEST_BODY_LIMIT_BYTES, sendJson } from "../http";

const servers: Server[] = [];
afterEach(async () => {
  for (const server of servers.splice(0)) {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
async function listen(server: Server) {
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw Error("No address");
  return `http://127.0.0.1:${address.port}`;
}
async function fixture() {
  let protocol = 1;
  const worker = createServer((_request, response) =>
    sendJson(response, { protocol, managedSessionsOnly: true }),
  );
  const address = await listen(worker);
  const store = new DeploymentStore(new Database(":memory:"), "controller");
  const admin = store.initialize("Pilot", "Admin", "http://127.0.0.1:44487").member!;
  store.claim("host", "mini", admin.id);
  const operations = new Map<string, SessionLaunchOperation>();
  const sessions = ["alice", "bob"].map((id) => ({
    id: `${id}-session`,
    hostId: "mini",
    contextId: `${id}-context`,
    runtimeAdapter: "codex-cli",
    title: `${id} private`,
    prompt: `${id} private prompt`,
    status: "finished",
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  })) as SessionRecord[];
  const deployments = [
    {
      id: "prepared-deployment",
      projectId: "prepared",
      hostId: "mini",
      contextId: "prepared-context",
    },
    {
      id: "private-worktree",
      projectId: "prepared",
      hostId: "mini",
      contextId: "bob-context",
      ownerSessionId: "bob-session",
      path: "/private-worktree-path",
    },
  ] as ProjectDeploymentRecord[];
  const service = new DeploymentService({
    store,
    port: 44487,
    dataDir: "/unused-contract-storage",
    accounts: undefined as never,
    hosts: () =>
      [
        {
          id: "mini",
          address,
          capabilities: [{ id: "deployment.browser-execution.v1", available: true }],
        },
      ] as HostRecord[],
    sessions: () => sessions,
    fleetSessions: async () => sessions,
    stopSession: async () => ({}),
    sessionLaunch: (id) => operations.get(id),
    providerInstance: () => undefined,
    createPairingToken: () => {
      throw Error("Browser cannot pair");
    },
    identity: () => {
      throw Error("Browser cannot pair");
    },
    pair: async () => {
      throw Error("Browser cannot pair");
    },
    signedHeaders: (_target, init) => new Headers(init?.headers),
    projectDeployments: async () => deployments,
  });
  const members = ["alice", "bob"].map((name) => {
    const invite = service.browserStore.invite(admin.id, `${name}@example.com`);
    const id = service.browserStore.enroll(
      {
        issuer: "https://accounts.google.com",
        subject: name,
        email: `${name}@example.com`,
        verified: true,
      },
      invite.invitation,
    );
    store.claim("session", `${name}-session`, id);
    const auth = service.browserStore.createSession(id);
    return {
      id,
      headers: {
        host: "canvas.example.com",
        cookie: `__Host-agent-canvas-session=${auth.token}`,
        origin: "https://canvas.example.com",
        "x-agent-canvas-csrf": auth.session.csrf,
        "content-type": "application/json",
      },
    };
  });
  store.share(
    "host",
    "mini",
    admin.id,
    members.map((member) => ({ memberId: member.id, access: "use" as const })),
  );
  service.executionProfiles.save(admin.id, {
    id: "codex",
    label: "Codex",
    hostId: "mini",
    providerInstanceId: "codex-app-server",
    runtimeAdapter: "codex-cli",
    projectIds: ["prepared"],
    authentication: "host-login",
    runtimeMode: "auto-accept-edits",
    enabled: true,
  });
  const daemon = createServer((request, response) => {
    const url = new URL(request.url!, "http://127.0.0.1");
    void service
      .serve(request, response, url, async () => {
        if (url.pathname === "/api/session-launches" && request.method === "POST") {
          const body = await readJson<{
            idempotencyKey: string;
            request: { deploymentJobId: string };
          }>(request);
          let operation = [...operations.values()].find(
            (item) => item.idempotencyKey === body.idempotencyKey,
          );
          if (!operation) {
            operation = {
              id: randomUUID(),
              idempotencyKey: body.idempotencyKey,
              deploymentJobId: body.request.deploymentJobId,
              hostId: "mini",
              repositoryKey: "prepared",
              reservedSessionId: randomUUID(),
              phase: "queued",
              message: "Inert contract fixture",
              attempt: 0,
              createdAt: new Date().toISOString(),
              updatedAt: new Date().toISOString(),
            };
            operations.set(operation.id, operation);
          }
          sendJson(response, { operation });
        } else if (url.pathname === "/api/bootstrap")
          sendJson(response, {
            sessions,
            contexts: [
              { id: "prepared-context", hostId: "mini" },
              { id: "bob-context", hostId: "mini", ownerSessionId: "bob-session" },
            ],
            projects: [{ id: "prepared" }, { id: "private-project" }],
            deployments,
            sessionLaunches: [...operations.values()],
            events: sessions.map((session) => ({ sessionId: session.id, body: session.prompt })),
            usage: sessions.map((session) => ({ sessionId: session.id, totalTokens: 123 })),
          });
        else if (url.pathname.endsWith("/conversation/turns"))
          sendJson(response, {
            forwardedBody: (await readBoundedRawBody(request, REQUEST_BODY_LIMIT_BYTES)).toString(
              "utf8",
            ),
          });
        else sendJson(response, { ok: true });
      })
      .catch((error) => sendJson(response, { error: error.message }, error.status ?? 500));
  });
  const gateway = createBrowserGateway({
    daemon,
    origin: "https://canvas.example.com",
    ready: () => true,
    store: service.browserStore,
    oauth: {
      authorizationUrl: () => "https://accounts.google.com",
      identity: async () => {
        throw Error("Not real OAuth");
      },
    },
  });
  const base = await listen(gateway);
  async function request(
    member: (typeof members)[number],
    path: string,
    body?: unknown,
    method = body === undefined ? "GET" : "POST",
  ) {
    return fetch(base + path, {
      method,
      headers: member.headers,
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  }
  return {
    service,
    admin,
    members,
    adminBrowser: (() => {
      const invite = service.browserStore.invite(admin.id, "admin@example.com", undefined, true);
      service.browserStore.enroll(
        {
          issuer: "https://accounts.google.com",
          subject: "admin",
          email: "admin@example.com",
          verified: true,
        },
        invite.invitation,
      );
      const auth = service.browserStore.createSession(admin.id);
      return {
        id: admin.id,
        headers: {
          ...members[0]!.headers,
          cookie: `__Host-agent-canvas-session=${auth.token}`,
          "x-agent-canvas-csrf": auth.session.csrf,
        },
      };
    })(),
    request,
    setProtocol: (value: number) => {
      protocol = value;
    },
  };
}
test("two browser identities have separate private history, usage, launch identities and drafts", async () => {
  const f = await fixture();
  const alice = f.members[0]!,
    bob = f.members[1]!;
  const body = {
    idempotencyKey: "same-client-key",
    request: {
      deploymentExecutionProfileId: "codex",
      projectId: "prepared",
      runtimeAdapter: "codex-cli",
      prompt: "Inert launch",
    },
  };
  const a = await (await f.request(alice, "/api/session-launches", body)).json();
  const b = await (await f.request(bob, "/api/session-launches", body)).json();
  expect(a.operation.id).not.toBe(b.operation.id);
  expect((await (await f.request(alice, "/api/session-launches", body)).json()).operation.id).toBe(
    a.operation.id,
  );
  expect((await f.request(bob, `/api/session-launches/${a.operation.id}`)).status).toBe(403);
  const bootstrap = await (await f.request(alice, "/api/bootstrap")).json();
  expect(JSON.stringify(bootstrap)).not.toContain("bob-session");
  expect(JSON.stringify(bootstrap)).not.toContain(b.operation.id);
  expect(JSON.stringify(bootstrap)).not.toContain("private-project");
  expect(JSON.stringify(bootstrap)).not.toContain("private-worktree-path");
  expect(bootstrap.contexts.map((item: { id: string }) => item.id)).toEqual(["prepared-context"]);
  const draftId = randomUUID();
  const path = `/api/conversation/drafts/${draftId}/paths?hostId=mini&executionProfileId=codex&contextId=prepared-context`;
  expect((await f.request(alice, path)).status).toBe(200);
  expect((await f.request(bob, path)).status).toBe(403);
  expect((await f.request(alice, path.replace("prepared-context", "bob-context"))).status).toBe(
    403,
  );
});
test("read sharing forbids continuation, full sharing allows it, and revocation takes effect on the next request", async () => {
  const f = await fixture();
  const alice = f.members[0]!,
    bob = f.members[1]!;
  f.service.store.share("session", "alice-session", alice.id, [
    { memberId: bob.id, access: "read" },
  ]);
  expect((await f.request(bob, "/api/sessions/alice-session/conversation/history")).status).toBe(
    200,
  );
  expect((await f.request(bob, "/api/sessions/alice-session/stop", {})).status).toBe(403);
  f.service.store.share("session", "alice-session", alice.id, [
    { memberId: bob.id, access: "full" },
  ]);
  expect((await f.request(bob, "/api/sessions/alice-session/stop", {})).status).toBe(200);
  expect(
    (
      await f.request(bob, "/api/sessions/alice-session/conversation/turns", {
        input: { text: "Inert", config: { sandbox: "danger-full-access" } },
      })
    ).status,
  ).toBe(403);
  f.service.store.share("session", "alice-session", alice.id, []);
  expect((await f.request(bob, "/api/sessions/alice-session/conversation/history")).status).toBe(
    403,
  );
  expect((await f.request(alice, "/api/hosts/mini", {}, "PATCH")).status).toBe(403);
});
test("browser continuation policy inspection preserves the body for signed worker forwarding", async () => {
  const f = await fixture();
  const body = {
    id: randomUUID(),
    input: { text: "Exact UTF-8 bytes: ✓", model: "test-model" },
    delivery: "queue",
  };
  const response = await f.request(
    f.members[0]!,
    "/api/sessions/alice-session/conversation/turns",
    body,
  );
  expect(response.status).toBe(200);
  expect((await response.json()).forwardedBody).toBe(JSON.stringify(body));
});

test("an incompatible live worker response rejects a launch before creating a job", async () => {
  const f = await fixture();
  f.setProtocol(0);
  const result = await f.request(f.members[0]!, "/api/session-launches", {
    idempotencyKey: "unsupported",
    request: {
      deploymentExecutionProfileId: "codex",
      projectId: "prepared",
      runtimeAdapter: "codex-cli",
      prompt: "Never execute",
    },
  });
  expect(result.status).toBe(409);
  expect(f.service.store.db.prepare("SELECT COUNT(*) AS count FROM deployment_jobs").get()).toEqual(
    { count: 0 },
  );
});

test("browser host profile controls require an administrator and explicit owning host", async () => {
  const f = await fixture();
  for (const member of f.members) {
    expect((await f.request(member, "/api/hosts/mini/provider-instances?scope=all")).status).toBe(
      403,
    );
    expect(
      (await f.request(member, "/api/hosts/mini/provider-instances", { id: "work" })).status,
    ).toBe(403);
    expect(
      (await f.request(member, "/api/provider-instances/work/claude-status?hostId=mini")).status,
    ).toBe(403);
    expect(
      (await f.request(member, "/api/provider-instances/work/claude-status?hostId=mini", {}))
        .status,
    ).toBe(403);
  }
  expect(
    (await f.request(f.adminBrowser, "/api/hosts/mini/provider-instances?scope=all")).status,
  ).toBe(200);
  expect(
    (await f.request(f.adminBrowser, "/api/provider-instances/work/claude-status?hostId=mini"))
      .status,
  ).toBe(200);
  expect(
    (await f.request(f.adminBrowser, "/api/provider-instances/work/claude-status?hostId=mini", {}))
      .status,
  ).toBe(200);
  expect(
    (await f.request(f.adminBrowser, "/api/provider-instances/work/claude-status", {})).status,
  ).toBe(400);
  expect(
    (await f.request(f.adminBrowser, "/api/hosts/foreign/provider-instances", {})).status,
  ).toBe(403);
});
