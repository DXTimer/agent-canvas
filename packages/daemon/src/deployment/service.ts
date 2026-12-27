import { createHash, randomUUID } from "node:crypto";
import { chmodSync, lstatSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { Duplex } from "node:stream";
import { WebSocketServer } from "ws";
import { bridgeRemoteTerminal } from "../terminal/remote-terminal-bridge";
import type {
  DeploymentSnapshot,
  HostRecord,
  SessionRecord,
  StartSessionRequest,
  SharingGrant,
} from "@agent-canvas/shared";
import { isLoopbackRequest } from "../auth/signed-mutations";
import {
  confidentialFleetAddress,
  assertConfidentialFleetRequest,
} from "../secrets/fleet-secret-transport";
import {
  httpError,
  readBoundedRawBody,
  readJson,
  replaceRequestJson,
  sendHtml,
  sendJson,
  setResponsePolicy,
  writeSse,
  REQUEST_BODY_LIMIT_BYTES,
} from "../http";
import { deploymentActor, type DeploymentActor } from "./actor";
import { CHATGPT_CALLBACK_PATH } from "./chatgpt-oauth";
import { ChatGptAccountsService } from "./chatgpt-accounts";
import { deploymentResponseFilter } from "./privacy";
import { DeploymentStore } from "./store";
import { browserPrincipal } from "./browser-principal";
import { BrowserStore } from "./browser-store";
import { DeploymentExecutionProfiles, type DeploymentExecutionBinding } from "./execution-profiles";

export type ChatGptRuntimeAuthorization = {
  homePath: string;
  accessToken: string;
  expiresAt: number;
  connectionId: string;
};
type Options = {
  store: DeploymentStore;
  accounts: ChatGptAccountsService;
  port: number;
  dataDir: string;
  hosts: () => HostRecord[];
  sessions: () => SessionRecord[];
  fleetSessions: () => Promise<SessionRecord[]>;
  stopSession: (id: string) => Promise<unknown>;
  sessionLaunch: (id: string) => import("@agent-canvas/shared").SessionLaunchOperation | undefined;
  providerInstance: (
    id: string,
  ) => import("@agent-canvas/shared").ProviderInstanceRecord | undefined;
  createPairingToken: (ttlMs?: number) => { token: string; expiresAt: string };
  identity: () => { publicKey: string; host: HostRecord };
  pair: (address: string, token: string) => Promise<HostRecord>;
  signedHeaders: (targetUrl: string, init?: RequestInit) => Headers;
  projectDeployments?: () => Promise<import("@agent-canvas/shared").ProjectDeploymentRecord[]>;
};
/** Opt-in controller gateway. Standalone installations retain their existing behavior. */
export class DeploymentService {
  readonly browserStore: BrowserStore;
  readonly executionProfiles: DeploymentExecutionProfiles;
  readonly streams = new Set<ServerResponse>();
  private runtimeAuth = new Map<string, ChatGptRuntimeAuthorization>();
  private closures = new Set<() => void>();
  private terminalGateway = new WebSocketServer({ noServer: true });
  constructor(readonly options: Options) {
    this.browserStore = new BrowserStore(options.store);
    this.executionProfiles = new DeploymentExecutionProfiles(options.store);
  }
  get store() {
    return this.options.store;
  }
  get controller() {
    return this.store.configuration()?.controllerHostId === this.store.hostId;
  }
  visibleSessionScope() {
    if (!this.store.configuration() || !this.controller) return undefined;
    const actor = deploymentActor.getStore();
    return actor ? this.store.visibleSessionIds(actor.memberId) : [];
  }
  private device(request: IncomingMessage) {
    return String(request.headers["x-agent-canvas-host-id"] ?? "") || this.store.hostId;
  }
  actor(request: IncomingMessage): DeploymentActor {
    const browser = browserPrincipal(request);
    if (browser) return browser;
    const deviceId = this.device(request),
      config = this.store.configuration();
    if (!config) throw httpError(409, "This installation has no deployment.");
    if (!this.controller && deviceId === config.controllerHostId) {
      const memberId = String(request.headers["x-agent-canvas-member-id"] ?? "");
      if (!memberId) throw httpError(403, "A member is required for this action.");
      return { deviceId, memberId };
    }
    const memberId = this.store.memberForDevice(deviceId);
    if (!memberId) throw httpError(403, "This device has not joined the deployment.");
    const supplied = String(request.headers["x-agent-canvas-member-id"] ?? "");
    if (supplied && supplied !== memberId)
      throw httpError(403, "A device cannot impersonate another deployment member.");
    return { deviceId, memberId };
  }
  private remoteController() {
    const id = this.store.configuration()?.controllerHostId;
    const host = this.options.hosts().find((host) => host.id === id);
    if (!host) throw httpError(503, "The deployment controller is unavailable.");
    return host;
  }
  private async remoteJson<T>(
    host: HostRecord,
    path: string,
    body?: unknown,
    method = body === undefined ? "GET" : "POST",
  ): Promise<T> {
    const base = await confidentialFleetAddress(host.address);
    const target = `${base}${path}`;
    const init = {
      method,
      ...(body === undefined
        ? {}
        : { body: JSON.stringify(body), headers: { "content-type": "application/json" } }),
    };
    const response = await fetch(target, {
      ...init,
      headers: this.options.signedHeaders(target, init),
      redirect: "error",
      signal: AbortSignal.timeout(60_000),
    });
    if (!response.ok) {
      const failure = (await response.json().catch(() => ({}))) as { error?: string };
      throw httpError(
        response.status,
        failure.error ?? "The deployment controller could not complete this request.",
      );
    }
    return (await response.json()) as T;
  }
  private async adopt(snapshot: DeploymentSnapshot) {
    if (!snapshot.configuration || !snapshot.member)
      throw httpError(502, "Controller returned no deployment membership.");
    for (const member of snapshot.members) this.store.putMember(member);
    this.store.saveConfiguration(snapshot.configuration);
    this.store.bindDevice(this.store.hostId, snapshot.member.id);
    this.store.claim("host", this.store.hostId, snapshot.member.id);
    const sessions = this.options
      .sessions()
      .filter(
        (session) =>
          session.hostId === this.store.hostId &&
          (!session.placement || session.placement.ownerHostId === this.store.hostId),
      );
    if (sessions.length)
      await this.remoteJson(this.remoteController(), "/api/deployment/legacy-sessions", {
        sessionIds: sessions.map((session) => session.id),
      });
    for (const session of sessions) this.store.claim("session", session.id, snapshot.member.id);
  }
  invalidateAccess() {
    for (const stream of this.streams) {
      writeSse(stream, { kind: "deployment_access_changed" });
      stream.end();
    }
    this.streams.clear();
    for (const close of this.closures) close();
    this.closures.clear();
  }
  watchAccess(close: () => void) {
    this.closures.add(close);
    return () => this.closures.delete(close);
  }
  async terminalUpgrade(
    request: IncomingMessage,
    socket: Duplex,
    head: Buffer,
    url: URL,
    next: () => void,
  ) {
    const config = this.store.configuration();
    if (!config) {
      next();
      return;
    }
    const match = url.pathname.match(/^\/ws\/(?:hosts\/[^/]+\/)?sessions\/([^/]+)\/terminal$/);
    if (!match) throw httpError(403, "Unsupported deployment terminal route.");
    const sessionId = decodeURIComponent(match[1]!);
    if (!this.controller) {
      if (this.device(request) === config.controllerHostId) {
        await deploymentActor.run(this.actor(request), next);
        return;
      }
      if (!isLoopbackRequest(request) || request.headers["x-agent-canvas-host-id"])
        throw httpError(403, "Use the controller for worker terminals.");
      const controller = this.remoteController();
      const address = await confidentialFleetAddress(controller.address);
      this.terminalGateway.handleUpgrade(request, socket, head, (client) =>
        bridgeRemoteTerminal({
          client,
          targetHostId: controller.id,
          sessionId,
          targetPath: url.pathname,
          findHost: () => ({ ...controller, address }),
          assertWritable: () => {},
          assertTerminal: () => {},
          signedRequestHeaders: this.options.signedHeaders,
        }),
      );
      return;
    }
    const actor = this.actor(request);
    this.store.assert("session", sessionId, actor.memberId, "full");
    const hostId =
      this.store.hostForSession(sessionId) ??
      this.options.sessions().find((item) => item.id === sessionId)?.hostId;
    if (!hostId) throw httpError(404, "Session execution host is unavailable.");
    url.pathname = `/ws/hosts/${encodeURIComponent(hostId)}/sessions/${encodeURIComponent(sessionId)}/terminal`;
    request.url = `${url.pathname}${url.search}`;
    await deploymentActor.run(actor, next);
  }
  async serve(
    request: IncomingMessage,
    response: ServerResponse,
    url: URL,
    next: () => Promise<void>,
  ) {
    const path = url.pathname,
      method = request.method ?? "GET";
    const browser = browserPrincipal(request);
    if (browser) {
      if (!this.controller || !this.browserStore.enabled(browser.memberId))
        throw httpError(403, "Browser access is unavailable.");
      await deploymentActor.run(browser, async () => {
        if (await this.routes(request, response, url, browser)) return;
        await this.authorize(request, url, browser);
        const profiles = this.executionProfiles
          .list(browser.memberId)
          .filter((profile) => profile.enabled);
        const allowedProjects = new Set(profiles.flatMap((profile) => profile.projectIds));
        const allowedContexts = new Set(
          ((await this.options.projectDeployments?.()) ?? [])
            .filter(
              (item) =>
                !item.ownerSessionId &&
                profiles.some(
                  (profile) =>
                    profile.hostId === item.hostId && profile.projectIds.includes(item.projectId),
                ),
            )
            .map((item) => item.contextId),
        );
        const domain = /^\/api\/(hosts|contexts|provider-instances|attention|session-launches)$/
          .exec(path)?.[1]
          ?.replace("provider-instances", "providerInstances")
          .replace("session-launches", "sessionLaunches");
        const filter = deploymentResponseFilter(
          this.store,
          browser.memberId,
          domain,
          allowedProjects,
          allowedContexts,
        );
        setResponsePolicy(response, (body, stream) => {
          const result = filter(body, stream);
          if (
            !stream &&
            ["/api/bootstrap", "/api/snapshot"].includes(path) &&
            result &&
            typeof result === "object"
          )
            return {
              ...result,
              browserAccess: {
                mode: "browser",
                executionProfiles: profiles,
                capabilities: {
                  sessions: true,
                  account: true,
                  newSession: profiles.length > 0,
                  machineEnrollment: false,
                  canvas: false,
                  workflows: false,
                  automations: false,
                  library: false,
                  credentials: false,
                  relocation: false,
                },
              },
            };
          return result;
        });
        if (path === "/api/events/stream") {
          this.streams.add(response);
          response.once("close", () => this.streams.delete(response));
        }
        await next();
      });
      return;
    }
    if (
      path === "/health" ||
      path === "/api/identity" ||
      path === "/api/pairing/complete" ||
      (!path.startsWith("/api/") && !path.startsWith("/mcp/"))
    ) {
      await next();
      return;
    }
    const local = isLoopbackRequest(request) && !request.headers["x-agent-canvas-host-id"];
    if (path === "/api/deployment" && !this.store.configuration()) {
      sendJson(response, this.store.snapshot());
      return;
    }
    if (path === "/api/deployment/initialize" && method === "POST" && !this.store.configuration()) {
      const body = await readJson<{
        name: string;
        memberName: string;
        controllerHostId?: string;
        controllerAddress?: string;
      }>(request, 8192);
      if (body.controllerHostId && body.controllerHostId !== this.store.hostId) {
        if (!local) throw httpError(403, "Choose a controller from the local app.");
        const host = this.options.hosts().find((host) => host.id === body.controllerHostId);
        if (!host?.pairing?.pairedAt) throw httpError(409, "Pair with the controller host first.");
        const snapshot = await this.remoteJson<DeploymentSnapshot>(host, path, {
          name: body.name,
          memberName: body.memberName,
          controllerAddress: host.address,
        });
        await this.adopt(snapshot);
        sendJson(response, snapshot);
        return;
      }
      const address = new URL(body.controllerAddress ?? this.options.identity().host.address);
      if (
        !["https:", "http:"].includes(address.protocol) ||
        address.username ||
        address.password ||
        address.pathname !== "/" ||
        address.search ||
        address.hash
      )
        throw httpError(400, "The controller address must be a daemon origin.");
      const snapshot = this.store.initialize(body.name, body.memberName, address.origin);
      const deviceId = this.device(request);
      this.store.bindDevice(deviceId, snapshot.member!.id);
      if (deviceId !== this.store.hostId) this.store.claim("host", deviceId, snapshot.member!.id);
      // Only clearly local legacy sessions are attributed on opt-in.
      for (const session of this.options.sessions())
        if (
          session.hostId === this.store.hostId &&
          (!session.placement || session.placement.ownerHostId === this.store.hostId)
        ) {
          const job = `legacy:${this.store.hostId}:${session.id}`;
          this.store.createJob(job, this.store.hostId, snapshot.member!.id);
          this.store.bindJob(job, this.store.hostId, session.id);
        }
      sendJson(response, snapshot);
      return;
    }
    if (path === "/api/deployment/join" && method === "POST") {
      if (!local || this.store.configuration())
        throw httpError(409, "Join from an installation that is not already in a deployment.");
      const { invitation } = await readJson<{ invitation: string }>(request, 8192);
      let payload: { address: string; token: string; hostId: string; publicKey: string };
      try {
        payload = JSON.parse(Buffer.from(invitation, "base64url").toString());
      } catch {
        throw httpError(400, "Invalid deployment invitation.");
      }
      const base = await confidentialFleetAddress(payload.address);
      // Pin the controller identity before the one-time pairing completes.
      const identityResponse = await fetch(`${base}/api/identity`, {
        redirect: "error",
        signal: AbortSignal.timeout(10_000),
      });
      const identity = (await identityResponse.json()) as { publicKey: string; host: HostRecord };
      if (identity.publicKey !== payload.publicKey || identity.host.id !== payload.hostId)
        throw httpError(403, "The invitation controller identity does not match.");
      const host = await this.options.pair(base, payload.token);
      const snapshot = await this.remoteJson<DeploymentSnapshot>(host, "/api/deployment/accept", {
        token: payload.token,
      });
      await this.adopt(snapshot);
      sendJson(response, snapshot);
      return;
    }
    const config = this.store.configuration();
    if (!config) {
      await next();
      return;
    }
    // Global orchestration has no member ownership yet, just like its UI routes.
    if (["/mcp/agent-canvas", "/mcp/workflow-authoring", "/mcp/workflow-extraction"].includes(path))
      throw httpError(
        403,
        "Agent Canvas orchestration MCP requires member ownership before use in a shared deployment.",
      );
    // Session-bound local integration MCP endpoints authenticate their own capability.
    // They execute on the worker that minted it; forwarding would lose that
    // binding. Their handlers retain exact-loopback and operation checks.
    if (
      local &&
      /^Bearer [A-Za-z0-9_-]{20,256}$/.test(String(request.headers.authorization ?? "")) &&
      (/^\/mcp\/integrations\/[^/]+$/.test(path) || path === "/mcp/maestro")
    ) {
      await next();
      return;
    }
    if (path === "/api/chatgpt/runtime-revoke" && method === "POST") {
      if (this.controller || this.device(request) !== config.controllerHostId)
        throw httpError(403, "Only the controller can revoke worker credentials.");
      const { connectionId } = await readJson<{ connectionId: string }>(request, 8192);
      await this.stopAccountRuntimes(connectionId);
      sendJson(response, { ok: true });
      return;
    }
    if (path === "/api/deployment/accept" && method === "POST" && this.controller) {
      await assertConfidentialFleetRequest(request);
      const body = await readJson<{ token: string }>(request, 8192);
      sendJson(response, this.store.accept(body.token, this.device(request)));
      this.invalidateAccess();
      return;
    }
    if (path === CHATGPT_CALLBACK_PATH && method === "GET") {
      if (!local || request.headers.host !== `127.0.0.1:${this.options.port}`)
        throw httpError(403, "Sign-in must return to the local Agent Canvas app.");
      const callback = {
        state: url.searchParams.get("state") ?? "",
        code: url.searchParams.get("code") ?? undefined,
        clientId: url.searchParams.get("client_id") ?? undefined,
        error: url.searchParams.get("error") ?? undefined,
      };
      if (this.controller) await this.options.accounts.finish(this.store.hostId, callback);
      else await this.remoteJson(this.remoteController(), "/api/chatgpt/oauth/complete", callback);
      sendHtml(
        response,
        "<!doctype html><title>ChatGPT connected</title><h1>ChatGPT connected</h1><p>Return to Agent Canvas to start a session.</p>",
      );
      return;
    }
    // Workers expose their execution RPCs only to the authenticated controller.
    // A local app and other paired devices always enter through the controller.
    if (!this.controller) {
      if (this.device(request) === config.controllerHostId) {
        if (path === "/api/deployment/execution-preflight" && method === "POST") {
          const binding = await readJson<DeploymentExecutionBinding>(request, 8192);
          if (
            process.env.AGENT_CANVAS_MANAGED_SESSIONS_ONLY !== "1" ||
            binding.profile?.hostId !== this.store.hostId ||
            binding.profile.authentication !== "host-login" ||
            binding.profile.runtimeMode !== "auto-accept-edits"
          )
            throw httpError(
              409,
              "Update and configure the isolated pilot worker before enabling browser execution.",
            );
          const instance = this.options.providerInstance(binding.profile.providerInstanceId);
          if (
            !instance?.enabled ||
            instance.transport !==
              (binding.profile.runtimeAdapter === "codex-cli" ? "codex-app-server" : "claude-sdk")
          )
            throw httpError(
              409,
              "The configured native-login provider is unavailable on the Mini.",
            );
          if (
            !((await this.options.projectDeployments?.()) ?? []).some(
              (item) =>
                !item.ownerSessionId &&
                item.hostId === this.store.hostId &&
                item.projectId === binding.projectId &&
                item.contextId === binding.contextId,
            )
          )
            throw httpError(409, "The prepared project is unavailable on the pilot worker.");
          sendJson(response, { protocol: 1, managedSessionsOnly: true });
          return;
        }
        if (method === "POST" && ["/api/sessions", "/api/session-launches"].includes(path)) {
          const body = await readJson<Record<string, unknown>>(request);
          const launch = (
            path === "/api/session-launches" ? body.request : body
          ) as StartSessionRequest;
          if (!launch?.deploymentJobId)
            throw httpError(403, "A worker launch needs controller authorization.");
          const binding = await this.remoteJson<DeploymentExecutionBinding | null>(
            this.remoteController(),
            `/api/deployment/execution-bindings/${encodeURIComponent(launch.deploymentJobId)}`,
          );
          if (binding) {
            if (
              process.env.AGENT_CANVAS_MANAGED_SESSIONS_ONLY !== "1" ||
              binding.profile.hostId !== this.store.hostId ||
              launch.hostId !== this.store.hostId ||
              launch.contextId !== binding.contextId ||
              launch.projectId !== binding.projectId ||
              launch.providerInstanceId !== binding.profile.providerInstanceId ||
              launch.runtimeAdapter !== binding.profile.runtimeAdapter ||
              launch.deploymentExecutionProfileId !== binding.profile.id ||
              launch.chatGptConnectionId ||
              launch.launchOptions?.runtimeMode !== binding.profile.runtimeMode ||
              launch.worktree?.create !== true ||
              launch.launchOptions?.bypassPermissions ||
              launch.launchOptions?.libraryOverlay
            )
              throw httpError(403, "Worker launch does not match its authorized execution policy.");
            const instance = this.options.providerInstance(binding.profile.providerInstanceId);
            if (
              !instance?.enabled ||
              instance.transport !==
                (binding.profile.runtimeAdapter === "codex-cli" ? "codex-app-server" : "claude-sdk")
            )
              throw httpError(
                409,
                "The configured native-login provider is unavailable on the Mini.",
              );
            this.executionProfiles.bind(launch.deploymentJobId, binding);
          } else if (launch.deploymentExecutionProfileId)
            throw httpError(403, "This execution policy was not authorized.");
        }
        const supplied = String(request.headers["x-agent-canvas-member-id"] ?? "");
        if (supplied)
          await deploymentActor.run(
            { memberId: supplied, deviceId: config.controllerHostId },
            next,
          );
        else await next();
        return;
      }
      if (!local) throw httpError(403, "Use the deployment controller for this worker.");
      if (/^\/api\/(human-control|secrets\/access|credential-backends)(?:\/|$)/.test(path)) {
        const snapshot = await this.remoteJson<DeploymentSnapshot>(
          this.remoteController(),
          "/api/deployment",
        );
        if (!snapshot.member?.administrator)
          throw httpError(
            403,
            "Only the deployment administrator can manage the credential store.",
          );
        await next();
        return;
      }
      await this.forward(request, response, url);
      return;
    }
    if (path === "/api/deployment/runtime-register" && method === "POST") {
      await assertConfidentialFleetRequest(request);
      const body = await readJson<{ jobId: string; sessionId: string }>(request, 8192);
      const sharing = this.store.bindJob(body.jobId, this.device(request), body.sessionId);
      sendJson(response, {
        sharing,
        member: this.store.member(sharing.ownerMemberId),
        connectionId: this.store.accountForSession(body.sessionId),
      });
      return;
    }
    if (path === "/api/chatgpt/session-token" && method === "POST") {
      await assertConfidentialFleetRequest(request);
      const { sessionId } = await readJson<{ sessionId: string }>(request, 8192);
      if (this.store.hostForSession(sessionId) !== this.device(request))
        throw httpError(403, "Only the executing worker can request this session credential.");
      const id = this.store.accountForSession(sessionId);
      if (!id) throw httpError(409, "No ChatGPT account is attached to this session.");
      const credentials = await this.options.accounts.access(id);
      sendJson(response, {
        accessToken: credentials.accessToken,
        expiresAt: credentials.expiresAt,
        connectionId: id,
      });
      return;
    }
    if (path === "/api/chatgpt/session-limit" && method === "POST") {
      const { sessionId } = await readJson<{ sessionId: string }>(request, 8192);
      if (this.store.hostForSession(sessionId) !== this.device(request))
        throw httpError(403, "Only the executing worker can report its session limit.");
      this.options.accounts.markUsageLimit(sessionId);
      sendJson(response, { ok: true });
      return;
    }
    const actor = this.actor(request);
    await deploymentActor.run(actor, async () => {
      if (await this.routes(request, response, url, actor)) return;
      await this.authorize(request, url, actor);
      const domain = /^\/api\/(hosts|contexts|provider-instances|attention|session-launches)$/
        .exec(path)?.[1]
        ?.replace("provider-instances", "providerInstances")
        .replace("session-launches", "sessionLaunches");
      setResponsePolicy(response, deploymentResponseFilter(this.store, actor.memberId, domain));
      if (path === "/api/events/stream") {
        // Signed member gateways need the fleet feed; system peers still request scope=local.
        request.headers["x-agent-canvas-host-id"] = undefined;
        this.streams.add(response);
        response.on("close", () => this.streams.delete(response));
      }
      await next();
    });
  }
  private async forward(request: IncomingMessage, response: ServerResponse, url: URL) {
    const controller = this.remoteController(),
      base = await confidentialFleetAddress(controller.address);
    const target = `${base}${url.pathname}${url.search}`;
    const body = ["GET", "HEAD"].includes(request.method ?? "GET")
      ? undefined
      : new Uint8Array(await readBoundedRawBody(request, REQUEST_BODY_LIMIT_BYTES));
    const init = {
      method: request.method,
      body,
      headers: {
        ...(body === undefined
          ? {}
          : { "content-type": String(request.headers["content-type"] ?? "application/json") }),
      },
    };
    const abort = new AbortController();
    response.on("close", () => abort.abort());
    const upstream = await fetch(target, {
      ...init,
      headers: this.options.signedHeaders(target, init),
      redirect: "error",
      signal: abort.signal,
    });
    response.writeHead(upstream.status, {
      "content-type": upstream.headers.get("content-type") ?? "application/json",
      "cache-control": "no-store",
      "access-control-allow-origin": "*",
    });
    if (upstream.body)
      for await (const bytes of upstream.body) {
        if (response.destroyed) break;
        if (!response.write(bytes))
          await new Promise<void>((resolve) => {
            response.once("drain", resolve);
            response.once("close", resolve);
          });
      }
    response.end();
  }
  private async routes(
    request: IncomingMessage,
    response: ServerResponse,
    url: URL,
    actor: DeploymentActor,
  ) {
    const path = url.pathname,
      method = request.method ?? "GET";
    if (path === "/api/deployment/security-backup" && method === "GET") {
      if (actor.source === "browser" || !this.store.member(actor.memberId).administrator)
        throw httpError(
          403,
          "Export deployment security state through the private administrator CLI.",
        );
      const tables = [
        "deployment_state",
        "deployment_members",
        "deployment_devices",
        "deployment_resources",
        "deployment_jobs",
        "deployment_browser_access",
        "deployment_browser_identities",
        "deployment_execution_profiles",
        "deployment_execution_bindings",
      ];
      sendJson(response, {
        version: 1,
        hostId: this.store.hostId,
        exportedAt: new Date().toISOString(),
        credentialReferences: {
          googleOAuth: {
            managedReference: process.env.AGENT_CANVAS_GOOGLE_OAUTH_CREDENTIAL_REF,
            privateFile: process.env.AGENT_CANVAS_GOOGLE_OAUTH_CREDENTIAL_FILE,
          },
          nativeProviders: this.executionProfiles.list(actor.memberId).map((profile) => ({
            hostId: profile.hostId,
            providerInstanceId: profile.providerInstanceId,
            authentication: profile.authentication,
          })),
        },
        tables: Object.fromEntries(
          tables.map((table) => [table, this.store.db.prepare(`SELECT * FROM ${table}`).all()]),
        ),
      });
      return true;
    }
    if (path === "/api/deployment/browser/members" && method === "GET") {
      if (!this.store.member(actor.memberId).administrator)
        throw httpError(403, "Only administrators can manage browser access.");
      sendJson(response, {
        members: this.store
          .members()
          .map((member) => ({ ...member, enabled: this.browserStore.enabled(member.id) })),
      });
      return true;
    }
    if (path === "/api/deployment/browser/invitations" && method === "POST") {
      const input = await readJson<{
        email: string;
        name?: string;
        self?: boolean;
        memberId?: string;
      }>(request, 4096);
      sendJson(
        response,
        this.browserStore.invite(
          actor.memberId,
          input.email,
          input.name,
          input.self === true,
          input.memberId,
        ),
      );
      return true;
    }
    const browserMember = path.match(/^\/api\/deployment\/browser\/members\/([^/]+)$/);
    if (browserMember && method === "DELETE") {
      this.browserStore.revoke(actor.memberId, decodeURIComponent(browserMember[1]!));
      this.invalidateAccess();
      sendJson(response, { ok: true });
      return true;
    }
    if (path === "/api/deployment/execution-profiles") {
      if (method === "GET")
        sendJson(response, { profiles: this.executionProfiles.list(actor.memberId) });
      else if (method === "PUT") {
        const input = await readJson<import("@agent-canvas/shared").DeploymentExecutionProfile>(
          request,
          8192,
        );
        const profile = this.executionProfiles.validate(actor.memberId, input);
        const host = this.options.hosts().find((item) => item.id === profile.hostId);
        if (
          !host?.capabilities.some(
            (item) => item.id === "deployment.browser-execution.v1" && item.available,
          )
        )
          throw httpError(
            409,
            "Update and join the pilot worker before enabling an execution profile.",
          );
        if (profile.enabled) {
          const deployments = ((await this.options.projectDeployments?.()) ?? []).filter(
            (item) => !item.ownerSessionId && item.hostId === profile.hostId,
          );
          for (const projectId of profile.projectIds) {
            const deployment = deployments.find((item) => item.projectId === projectId);
            if (!deployment)
              throw httpError(
                409,
                "Prepare every permitted project on the worker before enabling this profile.",
              );
            await this.verifyExecutionDestination({
              profile,
              projectId,
              contextId: deployment.contextId,
            });
          }
        }
        sendJson(response, this.executionProfiles.save(actor.memberId, profile));
        this.invalidateAccess();
      } else throw httpError(405, "Unsupported execution profile action.");
      return true;
    }
    const executionJob = path.match(/^\/api\/deployment\/execution-bindings\/([^/]+)$/);
    if (executionJob && method === "GET") {
      const jobId = decodeURIComponent(executionJob[1]!);
      const row = this.store.db
        .prepare("SELECT host_id, session_id FROM deployment_jobs WHERE id = ?")
        .get(jobId) as { host_id: string; session_id: string | null } | undefined;
      if (actor.source === "browser" || !row || row.host_id !== actor.deviceId)
        throw httpError(403, "Only the executing worker can read this launch policy.");
      const binding = this.executionProfiles.job(jobId);
      if (binding && !row.session_id) this.assertExecutionProfileStillEnabled(binding);
      sendJson(response, binding ?? null);
      return true;
    }
    if (path === "/api/deployment" && method === "GET") {
      sendJson(response, this.store.snapshot(actor.memberId));
      return true;
    }
    if (path === "/api/deployment/maestro-job" && method === "POST" && this.controller) {
      const body = await readJson<{ operationId: string; runtimeAdapter: string; hostId: string }>(
        request,
        8192,
      );
      if (!body.operationId || body.operationId.length > 200 || body.hostId !== actor.deviceId)
        throw httpError(403, "Maestro can authorize only its executing host.");
      sendJson(
        response,
        await this.maestroJob(actor.memberId, body.operationId, body.runtimeAdapter, body.hostId),
      );
      return true;
    }
    const catalog = path.match(/^\/api\/provider-instances\/([^/]+)\/conversation-catalog$/);
    if (catalog && method === "GET") {
      this.store.assert(
        "host",
        url.searchParams.get("hostId") ?? this.store.hostId,
        actor.memberId,
        "use",
      );
      if (actor.source === "browser") {
        await this.assertBrowserPreparedContext(
          actor.memberId,
          url,
          decodeURIComponent(catalog[1]!),
        );
        return false;
      }
      const instance = this.options.providerInstance(decodeURIComponent(catalog[1]!));
      if (instance?.kind === "codex-cli") {
        const profileId = url.searchParams.get("executionProfileId");
        if (profileId) {
          const profile = this.executionProfiles.get(profileId);
          if (
            !profile.enabled ||
            profile.providerInstanceId !== instance.id ||
            profile.hostId !== url.searchParams.get("hostId")
          )
            throw httpError(403, "This catalog is not bound to an enabled execution profile.");
          // The normal catalog handler routes to the worker's native app-server.
          return false;
        }
        const models = await this.options.accounts.models(actor.memberId);
        sendJson(response, {
          models,
          skills: [],
          commands: [],
          configOptions: [],
          currentModel: models[0]?.id,
          metadata: {
            setup: { installed: true, status: "ready", auth: { status: "authenticated" } },
            authentication: "chatgpt-plan",
          },
          capabilities: {
            structuredInput: true,
            attachments: true,
            modelSelection: true,
            planMode: true,
            compaction: true,
            steering: true,
            rewind: true,
            feedback: true,
          },
        });
        return true;
      }
    }
    if (path === "/api/deployment/legacy-sessions" && method === "POST") {
      if (actor.source === "browser")
        throw httpError(403, "Browser members cannot import machine histories.");
      const { sessionIds } = await readJson<{ sessionIds: string[] }>(request);
      if (
        !Array.isArray(sessionIds) ||
        sessionIds.length > 20_000 ||
        sessionIds.some((id) => typeof id !== "string" || id.length > 200)
      )
        throw httpError(400, "Invalid legacy session inventory.");
      // Fetch execution metadata from the paired worker; an arbitrary list of
      // ids cannot appropriate a session belonging to another execution host.
      const sessions = await this.options.fleetSessions();
      for (const id of sessionIds) {
        const session = sessions.find(
          (session) =>
            session.id === id &&
            session.hostId === actor.deviceId &&
            (!session.placement || session.placement.ownerHostId === actor.deviceId),
        );
        if (!session) continue;
        const job = `legacy:${actor.deviceId}:${id}`;
        if (!this.store.resource("session", id))
          this.store.createJob(job, actor.deviceId, actor.memberId);
        this.store.bindJob(job, actor.deviceId, id);
      }
      sendJson(response, { ok: true });
      return true;
    }
    if (path === "/api/sessions/page" && method === "GET") {
      const limit = Number(url.searchParams.get("limit") ?? 100);
      if (!Number.isInteger(limit) || limit < 1 || limit > 200)
        throw httpError(400, "Invalid session page size.");
      const requested = url.searchParams.get("sessionIds");
      let ids: Set<string> | undefined;
      if (requested) {
        try {
          const value: unknown = JSON.parse(requested);
          if (
            !Array.isArray(value) ||
            value.length > 6 ||
            value.some((id) => typeof id !== "string")
          )
            throw new Error();
          ids = new Set(value);
        } catch {
          throw httpError(400, "Invalid session identity lookup.");
        }
      }
      let cursor: { updatedAt: string; id: string } | undefined;
      const raw = url.searchParams.get("cursor");
      if (raw) {
        try {
          cursor = JSON.parse(Buffer.from(raw, "base64url").toString());
          if (!cursor || typeof cursor.id !== "string" || typeof cursor.updatedAt !== "string")
            throw new Error();
        } catch {
          throw httpError(400, "Invalid session page cursor.");
        }
      }
      const sessions = (await this.options.fleetSessions())
        .filter(
          (session) =>
            this.store.access("session", session.id, actor.memberId) !== "none" &&
            (!ids || ids.has(session.id)) &&
            (!url.searchParams.get("hostId") ||
              session.hostId === url.searchParams.get("hostId")) &&
            (!url.searchParams.get("status") || session.status === url.searchParams.get("status")),
        )
        .sort(
          (left, right) =>
            right.updatedAt.localeCompare(left.updatedAt) || right.id.localeCompare(left.id),
        )
        .filter(
          (session) =>
            !cursor ||
            session.updatedAt < cursor.updatedAt ||
            (session.updatedAt === cursor.updatedAt && session.id < cursor.id),
        );
      const selected = sessions.slice(0, limit),
        last = selected.at(-1);
      const visibleHosts = new Set(
        this.store.visibleSessionIds(actor.memberId).map((id) => this.store.hostForSession(id)),
      );
      const partial = this.options
        .hosts()
        .some((host) => visibleHosts.has(host.id) && host.status === "offline");
      const result = {
        sessions: selected,
        nextCursor:
          sessions.length > selected.length && last
            ? Buffer.from(JSON.stringify({ updatedAt: last.updatedAt, id: last.id })).toString(
                "base64url",
              )
            : undefined,
        partial,
        failures: [],
      };
      sendJson(response, deploymentResponseFilter(this.store, actor.memberId)(result, false));
      return true;
    }
    if (path === "/api/deployment/invitations" && method === "POST") {
      const input = await readJson<{ name?: string; memberId?: string }>(request, 8192);
      // Authorize before minting a machine pairing token.
      if (input.memberId && input.memberId !== actor.memberId)
        throw httpError(403, "Only a member can link another device to their own identity.");
      if (!this.store.member(actor.memberId).administrator && input.memberId !== actor.memberId)
        throw httpError(403, "Only administrators can invite new members.");
      const pairing = this.options.createPairingToken();
      const member = this.store.invite(actor.memberId, pairing.token, pairing.expiresAt, input);
      const identity = this.options.identity();
      const invitation = Buffer.from(
        JSON.stringify({
          address: this.store.configuration()!.controllerAddress,
          token: pairing.token,
          hostId: identity.host.id,
          publicKey: identity.publicKey,
        }),
      ).toString("base64url");
      sendJson(response, { invitation, expiresAt: pairing.expiresAt, member });
      return true;
    }
    const sharing = path.match(/^\/api\/deployment\/sharing\/(session|host)\/([^/]+)$/);
    if (sharing) {
      const kind = sharing[1] as "session" | "host",
        id = decodeURIComponent(sharing[2]!);
      if (method === "GET") {
        this.store.assert(kind, id, actor.memberId, "read");
        sendJson(response, {
          ...this.store.resource(kind, id),
          access: this.store.access(kind, id, actor.memberId),
        });
      } else if (method === "PUT") {
        const { grants } = await readJson<{ grants: SharingGrant[] }>(request, 16384);
        sendJson(response, this.store.share(kind, id, actor.memberId, grants));
        this.invalidateAccess();
      } else throw httpError(405, "Unsupported sharing action.");
      return true;
    }
    if (path === "/api/chatgpt/accounts" && method === "GET") {
      sendJson(response, {
        connections: this.options.accounts.list(actor.memberId),
        controllerName: this.store.configuration()!.name,
        rotateOnLimit: this.options.accounts.rotateOnLimit(actor.memberId),
      });
      return true;
    }
    if (path === "/api/chatgpt/rotation" && method === "PUT") {
      const { enabled } = await readJson<{ enabled: boolean }>(request, 8192);
      if (typeof enabled !== "boolean") throw httpError(400, "Rotation must be on or off.");
      this.options.accounts.setRotation(actor.memberId, enabled);
      sendJson(response, { ok: true });
      return true;
    }
    if (path === "/api/chatgpt/oauth/start" && method === "POST") {
      if (actor.source === "browser")
        throw httpError(403, "Use the existing local ChatGPT connection flow.");
      await assertConfidentialFleetRequest(request);
      const input = await readJson<{ redirectUri: string; connectionId?: string }>(request, 8192);
      sendJson(
        response,
        await this.options.accounts.begin(
          actor.memberId,
          actor.deviceId,
          input.redirectUri,
          input.connectionId,
        ),
      );
      return true;
    }
    if (path === "/api/chatgpt/oauth/complete" && method === "POST") {
      if (actor.source === "browser")
        throw httpError(403, "Use the existing local ChatGPT connection flow.");
      await assertConfidentialFleetRequest(request);
      sendJson(
        response,
        await this.options.accounts.finish(actor.deviceId, await readJson(request, 16384)),
      );
      return true;
    }
    if (path === "/api/chatgpt/models" && method === "GET") {
      sendJson(
        response,
        await this.options.accounts.models(
          actor.memberId,
          url.searchParams.get("connectionId") ?? undefined,
        ),
      );
      return true;
    }
    const account = path.match(/^\/api\/chatgpt\/accounts\/([^/]+)(\/(?:default|retry))?$/);
    if (account) {
      const id = decodeURIComponent(account[1]!);
      if (method === "DELETE" && !account[2]) {
        const result = await this.options.accounts.disconnect(actor.memberId, id, () =>
          this.stopAccountRuntimes(id),
        );
        sendJson(response, { ok: true, ...result });
        return true;
      } else if (method === "POST" && account[2] === "/retry")
        this.options.accounts.retryUsage(actor.memberId, id);
      else if (method === "POST" && account[2] === "/default")
        this.options.accounts.setDefault(actor.memberId, id);
      else throw httpError(405, "Unsupported account action.");
      sendJson(response, { ok: true });
      return true;
    }
    return false;
  }
  private async assertBrowserPreparedContext(
    memberId: string,
    url: URL,
    providerInstanceId?: string,
  ) {
    const profile = this.executionProfiles.get(url.searchParams.get("executionProfileId") ?? "");
    this.store.assert("host", profile.hostId, memberId, "use");
    if (
      !profile.enabled ||
      profile.hostId !== url.searchParams.get("hostId") ||
      (providerInstanceId && providerInstanceId !== profile.providerInstanceId)
    )
      throw httpError(403, "Select an enabled execution profile on its prepared host.");
    const contextId = url.searchParams.get("contextId");
    if (
      !contextId ||
      !((await this.options.projectDeployments?.()) ?? []).some(
        (item) =>
          !item.ownerSessionId &&
          item.hostId === profile.hostId &&
          item.contextId === contextId &&
          profile.projectIds.includes(item.projectId),
      )
    )
      throw httpError(403, "This workspace is not a prepared project for this execution profile.");
  }
  private async authorize(request: IncomingMessage, url: URL, actor: DeploymentActor) {
    const path = url.pathname,
      method = request.method ?? "GET",
      read = method === "GET" || method === "HEAD";
    const profileCatalog = path.match(/^\/api\/hosts\/([^/]+)\/provider-instances(?:\/[^/]+)?$/);
    const profileStatus = /^\/api\/provider-instances\/[^/]+\/claude-status$/.test(path);
    if (profileCatalog || profileStatus) {
      if (!this.store.member(actor.memberId).administrator)
        throw httpError(403, "Only administrators can inspect or manage host provider profiles.");
      const target = profileCatalog
        ? decodeURIComponent(profileCatalog[1]!)
        : url.searchParams.get("hostId");
      if (!target) throw httpError(400, "An explicit owning host is required.");
      this.store.assert("host", target, actor.memberId, read ? "read" : "owner");
      return;
    }
    if (/^\/api\/maestro(?:\/|$)/.test(path)) {
      this.store.assert("host", this.store.hostId, actor.memberId, "use");
      return;
    }
    const operation = path.match(/^\/api\/session-launches\/([^/]+)(?:\/(cancel|retry))?$/);
    if (operation) {
      const launch = this.options.sessionLaunch(decodeURIComponent(operation[1]!));
      const job =
        launch?.deploymentJobId &&
        (this.store.db
          .prepare("SELECT owner_member_id, host_id FROM deployment_jobs WHERE id = ?")
          .get(launch.deploymentJobId) as { owner_member_id: string; host_id: string } | undefined);
      if (!job || job.owner_member_id !== actor.memberId)
        throw httpError(403, "This launch belongs to another member.");
      if (!read) this.store.assert("host", job.host_id, actor.memberId, "use");
      if (!read && operation[2] === "retry" && launch?.deploymentJobId) {
        const binding = this.executionProfiles.job(launch.deploymentJobId);
        if (binding) {
          this.assertExecutionProfileStillEnabled(binding);
          await this.verifyExecutionDestination(binding);
        }
      }
      return;
    }
    const session = path.match(/^\/api\/sessions\/([^/]+)(?:\/|$)/);
    if (session && !["page", "search", "allocations"].includes(session[1]!)) {
      const id = decodeURIComponent(session[1]!);
      const ownerOnly =
        ((method === "DELETE" || method === "PATCH") && path === `/api/sessions/${session[1]}`) ||
        /\/workspace\/|\/library-overlay/.test(path);
      this.store.assert(
        "session",
        id,
        actor.memberId,
        ownerOnly ? "owner" : read ? "read" : "full",
      );
      if (actor.source === "browser" && !read && path.endsWith("/conversation/turns")) {
        // Authorization inspects the JSON before the conversation handler signs
        // and forwards it. Retain exact bytes so that inspection cannot consume
        // the only copy of a browser request's body.
        await readBoundedRawBody(request, REQUEST_BODY_LIMIT_BYTES);
        const body = await readJson<{ input?: { config?: Record<string, unknown> } }>(request);
        if (Object.keys(body.input?.config ?? {}).length)
          throw httpError(403, "Browser continuation cannot override runtime permission policy.");
      }
      if (!read && path.endsWith("/copy")) await this.authorizeCopy(request, actor.memberId);
      if (path.endsWith("/forks")) {
        const host =
          this.store.hostForSession(id) ??
          this.options.sessions().find((item) => item.id === id)?.hostId;
        if (!host) throw httpError(409, "The session execution host is unavailable.");
        const parent = (await this.options.fleetSessions()).find((session) => session.id === id);
        await this.prepareJobRequest(
          request,
          actor.memberId,
          host,
          parent?.runtimeAdapter === "codex-cli",
        );
      }
      return;
    }
    const draft = path.match(
      /^\/api\/conversation\/drafts\/([a-f0-9-]{36})\/(attachments|paths|pull-requests|context-preview)/i,
    );
    if (draft) {
      if (actor.source === "browser") await this.assertBrowserPreparedContext(actor.memberId, url);
      const host = url.searchParams.get("hostId") ?? this.store.hostId;
      this.store.assert("host", host, actor.memberId, "use");
      const owner = this.store.db
        .prepare("SELECT member_id, host_id FROM deployment_drafts WHERE id = ?")
        .get(draft[1]) as { member_id: string; host_id: string } | undefined;
      if (owner && (owner.member_id !== actor.memberId || owner.host_id !== host))
        throw httpError(403, "This draft belongs to another member or execution host.");
      if (!owner && read && draft[2] === "attachments")
        throw httpError(403, "This draft has not been authorized for your member.");
      if (!owner)
        this.store.db
          .prepare("INSERT INTO deployment_drafts VALUES (?, ?, ?)")
          .run(draft[1], actor.memberId, host);
      if (path.endsWith("/copy")) await this.authorizeCopy(request, actor.memberId);
      return;
    }
    if (read && /^\/api\/provider-instances\/[^/]+\/conversation-catalog$/.test(path)) {
      this.store.assert(
        "host",
        url.searchParams.get("hostId") ?? this.store.hostId,
        actor.memberId,
        "use",
      );
      return;
    }
    const sessionId = url.searchParams.get("sessionId");
    if (sessionId) this.store.assert("session", sessionId, actor.memberId, read ? "read" : "full");
    if (!read && (path === "/api/sessions" || path === "/api/session-launches")) {
      await this.prepareJobRequest(request, actor.memberId);
      return;
    }
    if (
      read &&
      [
        "/api/bootstrap",
        "/api/snapshot",
        "/api/hosts",
        "/api/contexts",
        "/api/projects",
        "/api/sessions",
        "/api/sessions/page",
        "/api/sessions/search",
        "/api/events",
        "/api/events/stream",
        "/api/usage",
        "/api/usage/page",
        "/api/usage/summary",
        "/api/provider-instances",
        "/api/session-launches",
        "/api/attention",
      ].includes(path)
    )
      return;
    // A member can inspect session-specific conversation/artifact routes only
    // when those routes explicitly carry the session identity.
    const admin = this.store.member(actor.memberId).administrator;
    if (
      admin &&
      actor.source !== "browser" &&
      /^\/api\/(hosts|host|pairing|provider-instances|projects)(?:\/|$)/.test(path)
    )
      return;
    if (
      admin &&
      /^\/api\/(credential-backends|human-control|secrets\/access|codex-runtime)(?:\/|$)/.test(path)
    )
      return;
    throw httpError(403, "This action is not available in the shared deployment.");
  }
  private async authorizeCopy(request: IncomingMessage, memberId: string) {
    const { sourceScope } = await readJson<{ sourceScope: string }>(request);
    if (typeof sourceScope !== "string") throw httpError(400, "Invalid attachment source.");
    if (sourceScope.startsWith("draft:")) {
      const row = this.store.db
        .prepare("SELECT member_id FROM deployment_drafts WHERE id = ?")
        .get(sourceScope.slice(6)) as { member_id: string } | undefined;
      if (row?.member_id !== memberId)
        throw httpError(403, "The source draft belongs to another member.");
    } else this.store.assert("session", sourceScope, memberId, "read");
  }
  private async prepareJobRequest(
    request: IncomingMessage,
    memberId: string,
    hostId?: string,
    fork = false,
  ) {
    const body = await readJson<Record<string, unknown>>(request);
    const launch = request.url?.startsWith("/api/session-launches")
      ? (body.request as Record<string, unknown>)
      : body;
    if (!launch || typeof launch !== "object") throw httpError(400, "Invalid session launch.");
    const actor = deploymentActor.getStore();
    let execution: DeploymentExecutionBinding | undefined;
    if (actor?.source === "browser" || launch.deploymentExecutionProfileId) {
      if (!this.options.projectDeployments)
        throw httpError(503, "Prepared project inventory is unavailable.");
      execution = this.executionProfiles.prepare(
        memberId,
        launch as unknown as StartSessionRequest,
        this.options.hosts(),
        await this.options.projectDeployments(),
      );
      await this.verifyExecutionDestination(execution);
    }
    const target =
      hostId ?? (typeof launch.hostId === "string" ? launch.hostId : this.store.hostId);
    this.store.assert("host", target, memberId, "use");
    let jobId = randomUUID() as string;
    if (launch !== body && typeof body.idempotencyKey === "string") {
      const prefix = `${memberId}:`;
      body.idempotencyKey = String(body.idempotencyKey).startsWith(prefix)
        ? body.idempotencyKey
        : prefix + body.idempotencyKey;
      jobId = createHash("sha256").update(String(body.idempotencyKey)).digest("hex");
    }
    const existing = this.store.db
      .prepare("SELECT owner_member_id, host_id, connection_id FROM deployment_jobs WHERE id = ?")
      .get(jobId) as
      | { owner_member_id: string; host_id: string; connection_id: string | null }
      | undefined;
    if (existing && (existing.owner_member_id !== memberId || existing.host_id !== target))
      throw httpError(409, "The launch identity already belongs to another destination.");
    let accountId: string | undefined;
    const codex = fork ? true : launch.runtimeAdapter === "codex-cli";
    if (codex && !execution)
      accountId =
        existing?.connection_id ??
        this.options.accounts.select(
          memberId,
          typeof launch.chatGptConnectionId === "string" ? launch.chatGptConnectionId : undefined,
        );
    this.store.db.exec("BEGIN IMMEDIATE");
    try {
      if (!existing) this.store.createJob(jobId, target, memberId, accountId);
      if (execution) this.executionProfiles.bind(jobId, execution);
      this.store.db.exec("COMMIT");
    } catch (error) {
      this.store.db.exec("ROLLBACK");
      throw error;
    }
    launch.deploymentJobId = jobId;
    if (accountId) launch.chatGptConnectionId = accountId;
    replaceRequestJson(request, body);
  }
  private assertExecutionProfileStillEnabled(binding: DeploymentExecutionBinding) {
    const current = this.executionProfiles.get(binding.profile.id);
    if (
      !current.enabled ||
      current.hostId !== binding.profile.hostId ||
      current.providerInstanceId !== binding.profile.providerInstanceId ||
      !current.projectIds.includes(binding.projectId)
    )
      throw httpError(
        403,
        "This launch's execution profile was disabled or changed. Start a new session with an enabled profile.",
      );
  }
  private async verifyExecutionDestination(binding: DeploymentExecutionBinding) {
    const host = this.options.hosts().find((item) => item.id === binding.profile.hostId);
    if (!host) throw httpError(409, "The pilot worker is unavailable.");
    let result: { protocol: number; managedSessionsOnly: boolean };
    try {
      result = await this.remoteJson(host, "/api/deployment/execution-preflight", binding);
    } catch (error) {
      if (error && typeof error === "object" && "status" in error && error.status !== 404)
        throw error;
      throw httpError(409, "Update the pilot worker before starting browser sessions.");
    }
    if (result.protocol !== 1 || result.managedSessionsOnly !== true)
      throw httpError(
        409,
        "The worker does not support isolated browser execution. Update it before starting sessions.",
      );
  }
  private async maestroJob(
    ownerId: string,
    operationId: string,
    runtimeAdapter: string,
    hostId: string,
  ) {
    this.store.assert("host", hostId, ownerId, "use");
    const jobId = createHash("sha256").update(`maestro:${ownerId}:${operationId}`).digest("hex");
    const existing = this.store.db
      .prepare("SELECT owner_member_id, host_id, connection_id FROM deployment_jobs WHERE id = ?")
      .get(jobId) as
      | { owner_member_id: string; host_id: string; connection_id: string | null }
      | undefined;
    if (existing && (existing.owner_member_id !== ownerId || existing.host_id !== hostId))
      throw httpError(409, "Maestro job ownership changed.");
    const connectionId =
      existing?.connection_id ??
      (runtimeAdapter === "codex-cli" ? this.options.accounts.select(ownerId) : undefined);
    if (!existing) this.store.createJob(jobId, hostId, ownerId, connectionId);
    return {
      deploymentJobId: jobId,
      ...(connectionId ? { chatGptConnectionId: connectionId } : {}),
    };
  }
  async prepareMaestroLaunch(
    ownerId: string,
    operationId: string,
    request: StartSessionRequest,
  ): Promise<StartSessionRequest> {
    if (!this.store.configuration()) return request;
    const job = this.controller
      ? await this.maestroJob(ownerId, operationId, request.runtimeAdapter, this.store.hostId)
      : await deploymentActor.run({ memberId: ownerId, deviceId: this.store.hostId }, () =>
          this.remoteJson<{ deploymentJobId: string; chatGptConnectionId?: string }>(
            this.remoteController(),
            "/api/deployment/maestro-job",
            { operationId, runtimeAdapter: request.runtimeAdapter, hostId: this.store.hostId },
          ),
        );
    return { ...request, ...job };
  }
  async prepareSession(
    session: SessionRecord,
    request: Pick<StartSessionRequest, "deploymentJobId">,
  ) {
    if (!this.store.configuration()) return;
    if (!request.deploymentJobId)
      throw httpError(403, "A deployment launch must be authorized by its controller.");
    const result = this.controller
      ? {
          sharing: this.store.bindJob(request.deploymentJobId, this.store.hostId, session.id),
          member: undefined,
          connectionId: this.store.accountForSession(session.id),
        }
      : await this.remoteJson<{
          sharing: { ownerMemberId: string };
          member: import("@agent-canvas/shared").DeploymentMember;
          connectionId?: string;
        }>(this.remoteController(), "/api/deployment/runtime-register", {
          jobId: request.deploymentJobId,
          sessionId: session.id,
        });
    if (result.member) this.store.putMember(result.member);
    this.store.claim("session", session.id, result.sharing.ownerMemberId);
    if (result.connectionId) this.store.attachAccount(session.id, result.connectionId);
    this.executionProfiles.attach(request.deploymentJobId, session.id);
  }
  async runtimeAuthorization(
    session: SessionRecord,
  ): Promise<ChatGptRuntimeAuthorization | undefined> {
    if (!this.store.configuration()) return undefined;
    const execution = this.executionProfiles.session(session.id);
    if (execution) {
      if (
        execution.profile.authentication !== "host-login" ||
        execution.profile.hostId !== this.store.hostId ||
        execution.profile.runtimeAdapter !== session.runtimeAdapter ||
        this.store.accountForSession(session.id)
      )
        throw httpError(
          409,
          "The saved session authentication policy changed. Repair its host-login binding on the Mini.",
        );
      return undefined;
    }
    if (!this.store.accountForSession(session.id)) return undefined;
    const cached = this.runtimeAuth.get(session.id);
    if (cached && cached.expiresAt > Date.now() + 60_000) return cached;
    let lease: Omit<ChatGptRuntimeAuthorization, "homePath">;
    if (this.controller) {
      const id = this.store.accountForSession(session.id);
      if (!id) throw httpError(409, "No ChatGPT account is attached to this session.");
      const credentials = await this.options.accounts.access(id);
      lease = {
        accessToken: credentials.accessToken,
        expiresAt: credentials.expiresAt,
        connectionId: id,
      };
    } else
      lease = await this.remoteJson(this.remoteController(), "/api/chatgpt/session-token", {
        sessionId: session.id,
      });
    if (!/^[a-zA-Z0-9_-]{1,200}$/.test(session.id))
      throw httpError(400, "Invalid session runtime identity.");
    const homePath = join(this.options.dataDir, "chatgpt-runtime", session.id);
    mkdirSync(homePath, { recursive: true, mode: 0o700 });
    if (lstatSync(homePath).isSymbolicLink())
      throw httpError(409, "Private session storage cannot be a symlink.");
    chmodSync(homePath, 0o700);
    const auth = { ...lease, homePath };
    this.runtimeAuth.set(session.id, auth);
    return auth;
  }
  async runtimeModels(session: SessionRecord) {
    const lease = await this.runtimeAuthorization(session);
    if (!lease) return undefined;
    if (this.controller) return this.options.accounts.modelsForConnection(lease.connectionId);
    const response = await fetch("https://api.openai.com/v1/models", {
      headers: { authorization: `Bearer ${lease.accessToken}` },
      redirect: "error",
      signal: AbortSignal.timeout(30_000),
    });
    if (!response.ok) throw httpError(503, "ChatGPT plan models are temporarily unavailable.");
    const body = (await response.json()) as {
      models: { slug: string; display_name: string; visibility: string }[];
    };
    return body.models
      .filter((model) => model.visibility === "list")
      .map((model) => ({ id: model.slug, name: model.display_name }));
  }
  async reportUsageLimit(sessionId: string) {
    if (!this.store.accountForSession(sessionId)) return;
    if (this.controller) this.options.accounts.markUsageLimit(sessionId);
    else
      await this.remoteJson(this.remoteController(), "/api/chatgpt/session-limit", { sessionId });
  }
  private async stopAccountRuntimes(connectionId: string) {
    for (const [id, auth] of this.runtimeAuth)
      if (auth.connectionId === connectionId) this.runtimeAuth.delete(id);
    const local = this.options
      .sessions()
      .filter((session) => this.store.accountForSession(session.id) === connectionId);
    const stops = local.map((session) => this.options.stopSession(session.id));
    if (this.controller) {
      const hosts = new Set(
        (
          this.store.db
            .prepare("SELECT host_id FROM deployment_jobs WHERE connection_id = ?")
            .all(connectionId) as { host_id: string }[]
        ).map((job) => job.host_id),
      );
      stops.push(
        ...this.options
          .hosts()
          .filter((host) => host.id !== this.store.hostId && hosts.has(host.id))
          .map(async (host) => {
            await this.remoteJson(host, "/api/chatgpt/runtime-revoke", { connectionId });
          }),
      );
    }
    const results = await Promise.allSettled(stops);
    if (results.some((result) => result.status === "rejected"))
      throw httpError(503, "Some workers could not be reached to stop this account.");
  }
}
