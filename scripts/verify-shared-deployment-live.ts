/** Real daemon/gateway acceptance with seeded historical records. No provider execution is asserted. */
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync } from "node:fs";
import { resolve, join } from "node:path";
import { randomUUID } from "node:crypto";
import { Database } from "bun:sqlite";
import { initializeDaemonDatabase } from "../packages/daemon/src/db/schema";
import { insertSession, insertUsage } from "../packages/daemon/src/sessions/store";
import type { DeploymentSnapshot, SessionRecord } from "@agent-canvas/shared";

const root = resolve(import.meta.dir, "..");
mkdirSync(join(root, ".tmp"), { recursive: true });
const trial = mkdtempSync(join(root, ".tmp/shared-deployment-"));
const processes: ReturnType<typeof Bun.spawn>[] = [];
const checks: string[] = [];
const firstPort = Number(process.env.AGENT_CANVAS_DEPLOYMENT_TEST_PORT ?? 44387);
const fixtures = ["controller", "member", "second-device"].map((name, index) => {
  const data = join(trial, name),
    hostId = `deployment-${name}-${randomUUID()}`,
    sessionId = randomUUID();
  mkdirSync(data, { recursive: true });
  const db = new Database(join(data, "agent-canvas.sqlite"));
  initializeDaemonDatabase(db);
  const timestamp = new Date().toISOString();
  insertSession(db, {
    id: sessionId,
    hostId,
    contextId: "historical-context",
    runtimeAdapter: "codex-cli",
    status: "finished",
    title: `Private ${name}`,
    prompt: `Private ${name} history`,
    createdAt: timestamp,
    updatedAt: timestamp,
  });
  insertUsage(db, {
    id: randomUUID(),
    sessionId,
    hostId,
    runtimeAdapter: "codex-cli",
    source: "codex-cli-json",
    scope: "turn",
    inputTokens: 10,
    cachedInputTokens: 0,
    cacheCreationInputTokens: 0,
    cacheReadInputTokens: 0,
    cacheWriteInputTokens: 0,
    outputTokens: 2,
    reasoningOutputTokens: 0,
    totalTokens: 12,
    model: "historical-model",
    timestamp,
  });
  db.close();
  return {
    data,
    hostId,
    sessionId,
    port: firstPort + index,
    origin: `http://127.0.0.1:${firstPort + index}`,
  };
});
const [controller, member, second] = fixtures as [
  (typeof fixtures)[number],
  (typeof fixtures)[number],
  (typeof fixtures)[number],
];
async function request<T = unknown>(
  host: typeof controller,
  path: string,
  body?: unknown,
  method = body === undefined ? "GET" : "POST",
  status = 200,
): Promise<T> {
  const response = await fetch(host.origin + path, {
    method,
    ...(body === undefined
      ? {}
      : { headers: { "content-type": "application/json" }, body: JSON.stringify(body) }),
    signal: AbortSignal.timeout(30_000),
  });
  const result = await response.json();
  assert.equal(response.status, status, `${path}: ${JSON.stringify(result)}`);
  return result as T;
}
async function waitReady(host: typeof controller) {
  for (let attempt = 0; attempt < 120; attempt++) {
    try {
      if ((await fetch(host.origin + "/health", { signal: AbortSignal.timeout(1000) })).ok) return;
    } catch {
      /* startup */
    }
    await Bun.sleep(250);
  }
  throw new Error(`Daemon did not start: ${host.hostId}`);
}
try {
  for (const host of fixtures) {
    const log = Bun.file(join(host.data, "daemon.log"));
    const child = Bun.spawn(
      [process.execPath, "--no-env-file", join(root, "packages/daemon/src/index.ts")],
      {
        cwd: root,
        env: {
          ...process.env,
          AGENT_CANVAS_DAEMON_PORT: String(host.port),
          AGENT_CANVAS_HOST_ID: host.hostId,
          AGENT_CANVAS_DATA_DIR: host.data,
          AGENT_CANVAS_SECRET_STATE_DIR: join(host.data, "empty-secret-state"),
          AGENT_CANVAS_ALLOWED_ROOTS: root,
        },
        stdout: log,
        stderr: log,
      },
    );
    processes.push(child);
  }
  await Promise.all(fixtures.map(waitReady));
  const primary = await request<DeploymentSnapshot>(controller, "/api/deployment/initialize", {
    name: "Deployment acceptance",
    memberName: "Admin",
  });
  const invite = await request<{ invitation: string; member: { id: string } }>(
    controller,
    "/api/deployment/invitations",
    { name: "Member" },
  );
  const joined = await request<DeploymentSnapshot>(member, "/api/deployment/join", {
    invitation: invite.invitation,
  });
  assert.equal(joined.configuration?.controllerHostId, controller.hostId);
  const orchestration = await fetch(member.origin + "/mcp/agent-canvas", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: "Bearer synthetic-test-capability-with-length32",
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
  });
  assert.equal(orchestration.status, 403);
  assert((await orchestration.text()).includes("requires member ownership"));
  checks.push("Unscoped Agent Canvas orchestration MCP cannot bypass deployment ownership.");
  checks.push("A member joins using one invitation; its gateway discovers the controller.");
  await request(
    controller,
    "/api/deployment/invitations",
    { memberId: invite.member.id },
    "POST",
    403,
  );
  checks.push("An administrator cannot link a device to another member's identity.");
  const linked = await request<{ invitation: string }>(member, "/api/deployment/invitations", {
    memberId: invite.member.id,
  });
  const secondJoined = await request<DeploymentSnapshot>(second, "/api/deployment/join", {
    invitation: linked.invitation,
  });
  assert.equal(secondJoined.member?.id, joined.member?.id);
  checks.push("Two independent devices retain one member identity.");
  const adminSessions = await request<SessionRecord[]>(controller, "/api/sessions");
  const bootstrap = await request(controller, "/api/bootstrap");
  assert(!JSON.stringify(bootstrap).includes(member.sessionId));
  assert(!JSON.stringify(bootstrap).includes("Private member history"));
  const providers = await request<{ instances: { hostId: string; config: unknown }[] }>(
    controller,
    "/api/provider-instances?scope=all",
  );
  assert(Array.isArray(providers.instances));
  assert(!providers.instances.some((instance) => instance.hostId === member.hostId));
  assert(providers.instances.every((instance) => JSON.stringify(instance.config) === "{}"));
  checks.push(
    "The provider-list envelope renders safely with only permitted hosts and redacted configuration.",
  );
  assert(adminSessions.some((session) => session.id === controller.sessionId));
  assert(!adminSessions.some((session) => session.id === member.sessionId));
  const ownSessions = await request<SessionRecord[]>(member, "/api/sessions");
  assert(ownSessions.some((session) => session.id === member.sessionId));
  assert(ownSessions.some((session) => session.id === second.sessionId));
  assert(!ownSessions.some((session) => session.id === controller.sessionId));
  await request(
    controller,
    `/api/sessions/${member.sessionId}/runtime-events`,
    undefined,
    "GET",
    403,
  );
  checks.push("Private historical sessions stay private, including from an administrator.");
  await request(
    member,
    `/api/deployment/sharing/session/${member.sessionId}`,
    { grants: [{ memberId: primary.member!.id, access: "read" }] },
    "PUT",
  );
  await request(controller, `/api/sessions/${member.sessionId}/runtime-events`);
  await request(controller, `/api/sessions/${member.sessionId}/stop`, {}, "POST", 403);
  await request(controller, `/api/deployment/sharing/host/${member.hostId}`, undefined, "GET", 403);
  checks.push("Read sharing permits history but does not grant continuation or compute use.");
  await request(
    member,
    `/api/deployment/sharing/session/${member.sessionId}`,
    { grants: [{ memberId: primary.member!.id, access: "full" }] },
    "PUT",
  );
  await request(controller, `/api/sessions/${member.sessionId}/stop`, {});
  await request(
    controller,
    `/api/sessions/${member.sessionId}`,
    { title: "Forbidden rename" },
    "PATCH",
    403,
  );
  await request(
    controller,
    `/api/deployment/sharing/session/${member.sessionId}`,
    { grants: [] },
    "PUT",
    403,
  );
  checks.push(
    "Full sharing controls the existing host while ownership and compute remain private.",
  );
  await request(
    controller,
    `/api/sessions/${member.sessionId}/forks`,
    { prompt: "Must not allocate compute" },
    "POST",
    403,
  );
  checks.push("Full session access cannot allocate a fork on an unshared host.");
  const summary = await request<{ totals: { totalTokens: number } }>(
    controller,
    "/api/usage/summary",
  );
  assert.equal(summary.totals.totalTokens, 24);
  const stream = await fetch(controller.origin + "/api/events/stream");
  const reader = stream.body!.getReader();
  const first = await reader.read();
  assert(first.value);
  await request(
    member,
    `/api/deployment/sharing/session/${member.sessionId}`,
    { grants: [] },
    "PUT",
  );
  let streamed = new TextDecoder().decode(first.value),
    ended = false;
  for (let index = 0; index < 20; index++) {
    const chunk = await reader.read();
    if (chunk.done) {
      ended = true;
      break;
    }
    streamed += new TextDecoder().decode(chunk.value);
  }
  assert(ended);
  assert(streamed.includes("deployment_access_changed"));
  await request(
    controller,
    `/api/sessions/${member.sessionId}/runtime-events`,
    undefined,
    "GET",
    403,
  );
  assert.equal(
    (await request<{ totals: { totalTokens: number } }>(controller, "/api/usage/summary")).totals
      .totalTokens,
    12,
  );
  checks.push("Revocation closes the SSE feed, removes direct reads, and scopes usage totals.");
  const page = await request<{ sessions: SessionRecord[] }>(
    controller,
    "/api/sessions/page?limit=1",
  );
  assert.deepEqual(
    page.sessions.map((session) => session.id),
    [controller.sessionId],
  );
  checks.push("Pagination applies ownership before selecting results.");
  const lostController = await fetch(member.origin + "/api/events/stream", {
    signal: AbortSignal.timeout(10000),
  });
  const lostReader = lostController.body!.getReader();
  await lostReader.read();
  processes[0]!.kill("SIGKILL");
  await processes[0]!.exited;
  try {
    while (!(await lostReader.read()).done) {
      /* Drain buffered deltas. */
    }
  } catch {
    /* Controller loss closes the stream. */
  }
  await Bun.sleep(100);
  assert((await fetch(member.origin + "/health", { signal: AbortSignal.timeout(1000) })).ok);
  checks.push("A gateway survives losing its controller during an open relayed event stream.");
  const evidence = {
    date: new Date().toISOString(),
    result: "passed",
    path: "Three actual daemon processes, real signed pairing and gateway requests",
    providerAcceptance:
      "Not asserted: sessions are seeded historical fixtures; fresh Sign in with ChatGPT and Herald execution remain separate acceptance requirements.",
    checks,
  };
  const output = resolve(
    root,
    process.env.AGENT_CANVAS_DEPLOYMENT_EVIDENCE ??
      "docs/acceptance/shared-deployment-2026-10-04.json",
  );
  await Bun.write(output, JSON.stringify(evidence, null, 2) + "\n");
  console.log(JSON.stringify(evidence, null, 2));
} finally {
  for (const child of processes) child.kill("SIGTERM");
  await Promise.all(processes.map((child) => child.exited));
  console.log(`Isolated logs: ${trial}`);
}
