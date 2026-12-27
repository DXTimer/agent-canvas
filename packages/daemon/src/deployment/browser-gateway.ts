import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { createHash, timingSafeEqual } from "node:crypto";
import { OAuth2Client } from "google-auth-library";
import type { BrowserSessionSnapshot } from "@agent-canvas/shared";
import { httpError, readJson, sendJson } from "../http";
import { serveControlAsset } from "../control-assets";
import { deploymentActor } from "./actor";
import { setBrowserPrincipal } from "./browser-principal";
import {
  BrowserStore,
  browserRandom,
  type BrowserSession,
  type GoogleIdentity,
} from "./browser-store";

const SESSION_COOKIE = "__Host-agent-canvas-session";
const ATTEMPT_COOKIE = "__Host-agent-canvas-oauth";
export type GoogleBrowserOAuth = {
  authorizationUrl(input: { state: string; nonce: string; verifier: string }): string;
  identity(code: string, verifier: string, nonce: string): Promise<GoogleIdentity>;
};
export function googleBrowserOAuth(
  origin: string,
  clientId: string,
  clientSecret: string,
): GoogleBrowserOAuth {
  const client = new OAuth2Client({
    clientId,
    clientSecret,
    redirectUri: `${origin}/auth/google/callback`,
  });
  return {
    authorizationUrl: ({ state, nonce, verifier }) =>
      client.generateAuthUrl({
        scope: ["openid", "email", "profile"],
        state,
        nonce,
        code_challenge_method: "S256" as import("google-auth-library").CodeChallengeMethod,
        code_challenge: createHash("sha256").update(verifier).digest("base64url"),
        prompt: "select_account",
      }),
    async identity(code, codeVerifier, nonce) {
      const { tokens } = await client.getToken({ code, codeVerifier });
      if (!tokens.id_token) throw httpError(403, "Google returned no identity token.");
      const ticket = await client.verifyIdToken({ idToken: tokens.id_token, audience: clientId });
      const claims = ticket.getPayload() as
        | (import("google-auth-library").TokenPayload & { nonce?: string })
        | undefined;
      if (
        !claims ||
        !["accounts.google.com", "https://accounts.google.com"].includes(claims.iss) ||
        claims.nonce !== nonce ||
        !claims.sub ||
        !claims.email ||
        claims.email_verified !== true
      )
        throw httpError(403, "Google identity validation failed.");
      return {
        issuer: "https://accounts.google.com",
        subject: claims.sub,
        email: claims.email,
        verified: true,
      };
    },
  };
}
function cookie(request: IncomingMessage, name: string) {
  const values = String(request.headers.cookie ?? "")
    .split(";")
    .map((value) => value.trim())
    .filter((value) => value.startsWith(`${name}=`));
  return values.length === 1 ? values[0]!.slice(name.length + 1) : undefined;
}
function sessionCookie(name: string, value: string, seconds: number) {
  return `${name}=${value}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=${seconds}`;
}
function equal(left: string, right: string) {
  const a = Buffer.from(left),
    b = Buffer.from(right);
  return a.length === b.length && timingSafeEqual(a, b);
}
function browserApiAllowed(path: string, method: string) {
  if (
    [
      "/api/deployment",
      "/api/bootstrap",
      "/api/snapshot",
      "/api/hosts",
      "/api/contexts",
      "/api/projects",
      "/api/provider-instances",
      "/api/attention",
      "/api/sessions",
      "/api/session-launches",
      "/api/events",
      "/api/events/stream",
      "/api/usage",
      "/api/usage/page",
      "/api/usage/summary",
    ].includes(path)
  )
    return (
      ["GET", "HEAD"].includes(method) ||
      (["/api/sessions", "/api/session-launches"].includes(path) && method === "POST")
    );
  if (
    /^\/api\/deployment\/(browser\/|execution-profiles(?:\/|$)|sharing\/(?:session|host)\/)/.test(
      path,
    )
  )
    return true;
  // The deployment service separately requires administrator/host ownership.
  if (/^\/api\/hosts\/[^/]+\/provider-instances(?:\/[^/]+)?$/.test(path))
    return ["GET", "POST", "PATCH", "DELETE"].includes(method);
  if (/^\/api\/provider-instances\/[^/]+\/claude-status$/.test(path))
    return method === "GET" || method === "POST";
  if (/^\/api\/provider-instances\/[^/]+\/conversation-catalog$/.test(path)) return true;
  if (/^\/api\/session-launches\/[^/]+(?:\/(?:cancel|retry))?$/.test(path)) return true;
  if (
    /^\/api\/conversation\/drafts\/[a-f0-9-]{36}\/(?:attachments|paths|pull-requests|context-preview)(?:\/|$)/i.test(
      path,
    )
  )
    return true;
  if (["/api/sessions/page", "/api/sessions/search"].includes(path)) return method === "GET";
  return /^\/api\/sessions\/[^/]+(?:\/(?:conversation(?:\/.*)?|review|pull-requests|diff|terminal-log|runtime-events|follow-ups|stop|resume|terminal-input|provider-requests|approvals|user-input|disposition))?$/.test(
    path,
  );
}

export function createBrowserGateway(options: {
  origin: string;
  store: BrowserStore;
  daemon: Server;
  oauth: GoogleBrowserOAuth;
  controlDirectory?: string;
  ready: () => boolean;
}) {
  const origin = new URL(options.origin);
  if (
    origin.protocol !== "https:" ||
    origin.username ||
    origin.password ||
    origin.search ||
    origin.hash ||
    origin.pathname !== "/"
  )
    throw new Error("Browser access requires an explicit HTTPS origin.");
  const watched = new Set<() => void>();
  const watch = (session: BrowserSession, close: () => void) => {
    const unsubscribe = options.store.watch((memberId, sessionId) => {
      if (memberId === session.member_id || sessionId === session.digest) close();
    });
    const timer = setInterval(() => {
      const row = options.store.db
        .prepare(
          "SELECT digest FROM deployment_browser_sessions WHERE digest = ? AND expires_at > ?",
        )
        .get(session.digest, options.store.now());
      if (!row || !options.store.enabled(session.member_id)) close();
    }, 1000);
    timer.unref();
    const clean = () => {
      clearInterval(timer);
      unsubscribe();
      watched.delete(clean);
    };
    watched.add(clean);
    return clean;
  };
  const authenticate = (request: IncomingMessage, mutation: boolean) => {
    if (String(request.headers.host ?? "") !== origin.host)
      throw httpError(403, "Browser host is not allowed.");
    if (
      Object.keys(request.headers).some((key) =>
        /^x-agent-canvas-(host-id|member-id|timestamp|nonce|signature)$/.test(key),
      )
    )
      throw httpError(403, "Daemon identity headers are not accepted by the browser gateway.");
    if (request.headers.origin && request.headers.origin !== origin.origin)
      throw httpError(403, "Browser origin is not allowed.");
    const session = options.store.session(cookie(request, SESSION_COOKIE));
    if (!session) throw httpError(401, "Sign in to Agent Canvas.");
    if (
      mutation &&
      (request.headers.origin !== origin.origin ||
        !equal(String(request.headers["x-agent-canvas-csrf"] ?? ""), session.csrf))
    )
      throw httpError(403, "This browser action needs a valid origin and CSRF token.");
    setBrowserPrincipal(request, {
      source: "browser",
      memberId: session.member_id,
      browserSessionId: session.digest,
    });
    return session;
  };
  const server = createServer(async (request, response) => {
    response.setHeader("cache-control", "no-store");
    response.setHeader("referrer-policy", "no-referrer");
    response.setHeader("x-content-type-options", "nosniff");
    response.setHeader(
      "content-security-policy",
      "frame-ancestors 'none'; base-uri 'self'; object-src 'none'",
    );
    const url = new URL(request.url ?? "/", origin);
    try {
      if (request.headers.host !== origin.host)
        throw httpError(403, "Browser host is not allowed.");
      if (url.pathname === "/health" && request.method === "GET") {
        sendJson(response, { ok: true, ready: options.ready() });
        return;
      }
      if (!options.ready()) throw httpError(503, "The pilot controller is not ready.");
      if (url.pathname === "/auth/session" && request.method === "GET") {
        if (request.headers.origin && request.headers.origin !== origin.origin)
          throw httpError(403, "Browser origin is not allowed.");
        const session = options.store.session(cookie(request, SESSION_COOKIE));
        const result: BrowserSessionSnapshot = {
          browser: true,
          authenticated: !!session,
          ...(session
            ? {
                member: options.store.deployment.member(session.member_id),
                csrfToken: session.csrf,
                expiresAt: new Date(session.expires_at).toISOString(),
              }
            : {}),
        };
        sendJson(response, result);
        return;
      }
      if (url.pathname === "/auth/google/start" && request.method === "POST") {
        if (request.headers.origin !== origin.origin)
          throw httpError(403, "Start sign-in from Agent Canvas.");
        const { invitation } = await readJson<{ invitation?: string }>(request, 4096);
        if (invitation && !/^[A-Za-z0-9_-]{43}$/.test(invitation))
          throw httpError(400, "Invalid browser invitation.");
        const browserToken = browserRandom(),
          verifier = browserRandom(),
          nonce = browserRandom();
        const state = options.store.attempt(browserToken, { verifier, nonce, invitation });
        response.setHeader("set-cookie", sessionCookie(ATTEMPT_COOKIE, browserToken, 600));
        sendJson(response, {
          authorizationUrl: options.oauth.authorizationUrl({ state, verifier, nonce }),
        });
        return;
      }
      if (url.pathname === "/auth/google/callback" && request.method === "GET") {
        response.setHeader("set-cookie", sessionCookie(ATTEMPT_COOKIE, "", 0));
        const attempt = options.store.consumeAttempt(
          url.searchParams.get("state") ?? "",
          cookie(request, ATTEMPT_COOKIE) ?? "",
        );
        if (url.searchParams.has("error") || !url.searchParams.get("code"))
          throw httpError(400, "Google sign-in was cancelled. Try again.");
        let identity: GoogleIdentity;
        try {
          identity = await options.oauth.identity(
            url.searchParams.get("code")!,
            attempt.verifier,
            attempt.nonce,
          );
        } catch {
          throw httpError(403, "Google identity could not be verified. Start sign-in again.");
        }
        const memberId = options.store.enroll(identity, attempt.invitation);
        const { token } = options.store.createSession(memberId);
        response.setHeader("set-cookie", [
          sessionCookie(ATTEMPT_COOKIE, "", 0),
          sessionCookie(SESSION_COOKIE, token, 8 * 3600),
        ]);
        response.writeHead(303, { location: "/" });
        response.end();
        return;
      }
      if (url.pathname === "/auth/logout" && request.method === "POST") {
        const session = authenticate(request, true);
        options.store.endSession(session.digest);
        response.setHeader("set-cookie", sessionCookie(SESSION_COOKIE, "", 0));
        sendJson(response, { ok: true });
        return;
      }
      if (url.pathname.startsWith("/api/")) {
        const session = authenticate(request, !["GET", "HEAD"].includes(request.method ?? "GET"));
        if (!browserApiAllowed(url.pathname, request.method ?? "GET"))
          throw httpError(403, "This action is not available in the browser pilot.");
        const clean = watch(session, () => {
          if (String(response.getHeader("content-type") ?? "").startsWith("text/event-stream"))
            response.write(`data: ${JSON.stringify({ kind: "deployment_access_changed" })}\n\n`);
          response.end();
        });
        response.once("close", clean);
        deploymentActor.run(
          { source: "browser", memberId: session.member_id, browserSessionId: session.digest },
          () => options.daemon.emit("request", request, response),
        );
        return;
      }
      if (await serveControlAsset(request, response, options.controlDirectory)) return;
      sendJson(response, { error: "Not found." }, 404);
    } catch (error) {
      console.warn(
        JSON.stringify({
          event: "browser_authentication_or_gateway_failure",
          method: request.method,
          status:
            error && typeof error === "object" && "status" in error ? Number(error.status) : 500,
        }),
      );
      fail(response, error);
    }
  });
  server.on("upgrade", (request, socket, head) => {
    try {
      if (
        request.headers.origin !== origin.origin ||
        !/^\/ws\/(?:hosts\/[^/]+\/)?sessions\/[^/]+\/terminal(?:\?|$)/.test(request.url ?? "")
      )
        throw httpError(403, "Unsupported browser terminal.");
      const session = authenticate(request, false);
      const clean = watch(session, () => socket.destroy());
      socket.once("close", clean);
      deploymentActor.run(
        { source: "browser", memberId: session.member_id, browserSessionId: session.digest },
        () => options.daemon.emit("upgrade", request, socket, head),
      );
    } catch {
      console.warn(JSON.stringify({ event: "browser_websocket_denied" }));
      socket.write("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n");
      socket.destroy();
    }
  });
  server.once("close", () => {
    for (const clean of watched) clean();
  });
  return server;
}
function fail(response: ServerResponse, error: unknown) {
  const status =
    error && typeof error === "object" && "status" in error ? Number(error.status) : 500;
  sendJson(
    response,
    {
      error:
        status < 500 && error instanceof Error
          ? error.message
          : "Browser request could not complete.",
    },
    status,
  );
}
