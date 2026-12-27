import { afterEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { createServer, type Server } from "node:http";
import { WebSocket, WebSocketServer } from "ws";
import { BrowserStore } from "./browser-store";
import { DeploymentStore } from "./store";
import { createBrowserGateway, type GoogleBrowserOAuth } from "./browser-gateway";
import { browserPrincipal } from "./browser-principal";

const servers: Server[] = [];
afterEach(async () => {
  for (const server of servers.splice(0)) {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
async function fixture() {
  const deployment = new DeploymentStore(new Database(":memory:"), "controller");
  const admin = deployment.initialize("Pilot", "Owner", "http://127.0.0.1:44390").member!;
  let now = Date.now();
  const store = new BrowserStore(deployment, () => now);
  const invite = store.invite(admin.id, "member@example.com");
  const memberId = store.enroll(
    {
      issuer: "https://accounts.google.com",
      subject: "member",
      email: "member@example.com",
      verified: true,
    },
    invite.invitation,
  );
  const { token, session } = store.createSession(memberId);
  let requests = 0;
  const daemon = createServer((request, response) => {
    requests++;
    response.setHeader("content-type", "application/json");
    if (request.url === "/api/events/stream") {
      response.setHeader("content-type", "text/event-stream");
      response.write("data: {}\n\n");
      return;
    }
    response.end(JSON.stringify(browserPrincipal(request)));
  });
  const sockets = new WebSocketServer({ noServer: true });
  daemon.on("upgrade", (request, socket, head) =>
    sockets.handleUpgrade(request, socket, head, (client) => {
      client.send(JSON.stringify(browserPrincipal(request)));
    }),
  );
  gatewayCleanup.push(() => sockets.close());
  // OAuth is a unit-test double only; real Google acceptance is separately required.
  const oauth: GoogleBrowserOAuth = {
    authorizationUrl: ({ state }) => `https://accounts.google.com/authorize?state=${state}`,
    identity: async () => ({
      issuer: "https://accounts.google.com",
      subject: "google-owner",
      email: "owner@example.com",
      verified: true,
    }),
  };
  const gateway = createBrowserGateway({
    origin: "https://canvas.example.com",
    daemon,
    store,
    oauth,
    ready: () => true,
  });
  servers.push(gateway);
  await new Promise<void>((resolve) => gateway.listen(0, "127.0.0.1", resolve));
  const address = gateway.address();
  if (!address || typeof address === "string") throw new Error("No address");
  const base = `http://127.0.0.1:${address.port}`;
  const headers = { host: "canvas.example.com", cookie: `__Host-agent-canvas-session=${token}` };
  return {
    base,
    headers,
    store,
    deployment,
    admin,
    memberId,
    session,
    requests: () => requests,
    expire: () => {
      now = session.expires_at;
    },
  };
}
test("public loopback gateway requires a browser session and rejects forged daemon headers before dispatch", async () => {
  const f = await fixture();
  const anonymous = await fetch(`${f.base}/api/deployment`, {
    headers: { host: "canvas.example.com" },
  });
  expect(anonymous.status).toBe(401);
  const forged = await fetch(`${f.base}/api/deployment`, {
    headers: { ...f.headers, "x-agent-canvas-member-id": f.admin.id },
  });
  expect(forged.status).toBe(403);
  expect(f.requests()).toBe(0);
  const authenticated = await fetch(`${f.base}/api/deployment`, { headers: f.headers });
  expect(await authenticated.json()).toEqual({
    source: "browser",
    memberId: f.memberId,
    browserSessionId: f.session.digest,
  });
  const privateRoute = await fetch(`${f.base}/api/pairing/token`, {
    method: "POST",
    headers: {
      ...f.headers,
      origin: "https://canvas.example.com",
      "x-agent-canvas-csrf": f.session.csrf,
    },
  });
  expect(privateRoute.status).toBe(403);
  expect(f.requests()).toBe(1);
});
const gatewayCleanup: (() => void)[] = [];
afterEach(() => {
  for (const close of gatewayCleanup.splice(0)) close();
});
test("session expiry rejects HTTP and closes an already-open terminal", async () => {
  const f = await fixture();
  const socket = new WebSocket(`${f.base.replace("http:", "ws:")}/ws/sessions/test/terminal`, {
    headers: { ...f.headers, origin: "https://canvas.example.com" },
  });
  await new Promise<void>((resolve, reject) => {
    socket.on("error", reject);
    socket.once("message", () => resolve());
  });
  const closed = new Promise<void>((resolve) => socket.once("close", () => resolve()));
  f.expire();
  expect((await fetch(`${f.base}/api/deployment`, { headers: f.headers })).status).toBe(401);
  await closed;
  expect(socket.readyState).toBe(WebSocket.CLOSED);
});
test("same-origin terminal upgrades carry the verified browser principal and close immediately on revocation", async () => {
  const f = await fixture();
  const socket = new WebSocket(`${f.base.replace("http:", "ws:")}/ws/sessions/test/terminal`, {
    headers: { ...f.headers, origin: "https://canvas.example.com" },
  });
  const principal = await new Promise<unknown>((resolve, reject) => {
    socket.on("error", reject);
    socket.once("message", (data) => resolve(JSON.parse(data.toString())));
  });
  expect(principal).toEqual({
    source: "browser",
    memberId: f.memberId,
    browserSessionId: f.session.digest,
  });
  const closed = new Promise<void>((resolve) => socket.once("close", () => resolve()));
  f.store.revoke(f.admin.id, f.memberId);
  await closed;
  expect(socket.readyState).toBe(WebSocket.CLOSED);
});
test("browser mutations require CSRF and exact origin; logout immediately closes an active feed", async () => {
  const f = await fixture();
  for (const headers of [
    f.headers,
    { ...f.headers, origin: "https://other.example.com", "x-agent-canvas-csrf": f.session.csrf },
  ]) {
    const result = await fetch(`${f.base}/api/sessions`, { method: "POST", headers });
    expect(result.status).toBe(403);
  }
  const stream = await fetch(`${f.base}/api/events/stream`, { headers: f.headers });
  const reader = stream.body!.getReader();
  await reader.read();
  const logout = await fetch(`${f.base}/auth/logout`, {
    method: "POST",
    headers: {
      ...f.headers,
      origin: "https://canvas.example.com",
      "x-agent-canvas-csrf": f.session.csrf,
    },
  });
  expect(logout.status).toBe(200);
  expect(new TextDecoder().decode((await reader.read()).value)).toContain(
    "deployment_access_changed",
  );
  expect((await reader.read()).done).toBe(true);
  expect((await fetch(`${f.base}/api/deployment`, { headers: f.headers })).status).toBe(401);
  expect(logout.headers.get("set-cookie")).toContain("HttpOnly; Secure; SameSite=Lax; Max-Age=0");
});
test("revocation closes a feed without waiting for polling and a foreign-origin WebSocket cannot upgrade", async () => {
  const f = await fixture();
  const stream = await fetch(`${f.base}/api/events/stream`, { headers: f.headers });
  const reader = stream.body!.getReader();
  await reader.read();
  const admitted = await new Promise<boolean>((resolve) => {
    const socket = new WebSocket(`${f.base.replace("http:", "ws:")}/ws/sessions/test/terminal`, {
      headers: { ...f.headers, origin: "https://other.example.com" },
    });
    socket.on("error", () => resolve(false));
    socket.once("open", () => {
      resolve(true);
      socket.close();
    });
  });
  expect(admitted).toBe(false);
  f.store.revoke(f.admin.id, f.memberId);
  expect(new TextDecoder().decode((await reader.read()).value)).toContain(
    "deployment_access_changed",
  );
  expect((await reader.read()).done).toBe(true);
});
test("Google callback consumes browser-bound state once and creates only the invited identity", async () => {
  const f = await fixture();
  const invitation = f.store.invite(f.admin.id, "owner@example.com", "Browser owner");
  const started = await fetch(`${f.base}/auth/google/start`, {
    method: "POST",
    headers: {
      host: "canvas.example.com",
      origin: "https://canvas.example.com",
      "content-type": "application/json",
    },
    body: JSON.stringify({ invitation: invitation.invitation }),
  });
  const { authorizationUrl } = await started.json();
  const state = new URL(authorizationUrl).searchParams.get("state");
  const cookie = started.headers.get("set-cookie")!.split(";")[0]!;
  const callback = `${f.base}/auth/google/callback?state=${state}&code=unit-test-only`;
  expect(
    (await fetch(callback, { headers: { host: "canvas.example.com" }, redirect: "manual" })).status,
  ).toBe(403);
  const finished = await fetch(callback, {
    headers: { host: "canvas.example.com", cookie },
    redirect: "manual",
  });
  expect(finished.status).toBe(303);
  expect(finished.headers.get("set-cookie")).toContain("Max-Age=28800");
  expect(
    (await fetch(callback, { headers: { host: "canvas.example.com", cookie }, redirect: "manual" }))
      .status,
  ).toBe(403);
  expect(f.deployment.memberForDevice("google-owner")).toBeUndefined();
});
