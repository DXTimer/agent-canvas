import { execFile, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { unlink } from "node:fs/promises";
import { existsSync } from "node:fs";
import net from "node:net";
import { homedir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import type { InfisicalConnectionStatus, SecretReference, SecretScope } from "@agent-canvas/shared";
import { processAlive, readPrivateJson, withPrivateLock, writePrivateJson } from "./private-state";
import { BENCHMARKED_INFISICAL_CLI_VERSION, installedInfisicalPath } from "./infisical-cli-install";

const execFileAsync = promisify(execFile);
const REQUEST_TIMEOUT_MS = 15_000;
export const MIN_INFISICAL_CLI_VERSION = BENCHMARKED_INFISICAL_CLI_VERSION;

export type InfisicalHostConnection = {
  siteUrl: string;
  identityId?: string;
  clientId: string;
  clientSecret: string;
  platformProjectId?: string;
  platformEnvironment?: string;
  platformPath?: string;
  /** Free-plan production projects are separate; every read bypasses the native cache. */
  productionProjectIds?: string[];
};
type TokenState = { accessToken: string; expiresAt: number; fingerprint: string };
type ProxyState = { pid: number; port: number; siteUrl: string; executable: string };
type HealthState = { lastFreshReadAt?: string; lastError?: string };
type SecretRecord = { secretKey: string; secretValue: string; version?: number };

class InfisicalProxyUnavailableError extends Error {}

export class InfisicalError extends Error {
  constructor(
    public readonly status: number,
    public readonly operation: string,
  ) {
    super(`Infisical ${operation} failed (HTTP ${status}).`);
  }
}

export function secretStateDirectory() {
  return (
    process.env.AGENT_CANVAS_SECRET_STATE_DIR ??
    join(homedir(), ".config", "agent-canvas", "infisical")
  );
}

export function stripInfisicalCredentials(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return Object.fromEntries(
    Object.entries(env).filter(
      ([key]) =>
        !/^INFISICAL_(?:TOKEN|ACCESS_TOKEN|CLIENT_ID|CLIENT_SECRET|UNIVERSAL_AUTH_.*)$/.test(key),
    ),
  );
}

export function validateConnection(value: InfisicalHostConnection): InfisicalHostConnection {
  let url: URL;
  try {
    url = new URL(value.siteUrl);
  } catch {
    throw new Error("Invalid Infisical connection origin.");
  }
  if (
    url.protocol !== "https:" ||
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    !["", "/", "/api", "/api/"].includes(url.pathname)
  ) {
    throw new Error("Infisical connection must use an HTTPS origin without embedded credentials.");
  }
  if (
    typeof value.clientId !== "string" ||
    !value.clientId ||
    typeof value.clientSecret !== "string" ||
    !value.clientSecret
  )
    throw new Error("Infisical machine identity credentials are required.");
  if (
    value.productionProjectIds !== undefined &&
    (!Array.isArray(value.productionProjectIds) ||
      value.productionProjectIds.some(
        (id) => typeof id !== "string" || !/^[a-zA-Z0-9_-]+$/.test(id),
      ))
  )
    throw new Error("Invalid production project identifiers.");
  return { ...value, siteUrl: url.origin };
}

export function validateSecretReference(value: unknown): SecretReference {
  const fields = ["connection", "projectId", "environment", "path", "key"];
  if (
    !value ||
    typeof value !== "object" ||
    Array.isArray(value) ||
    Object.keys(value).some((field) => !fields.includes(field)) ||
    fields.some((field) => typeof (value as Record<string, unknown>)[field] !== "string")
  ) {
    throw new Error(
      "Invalid Infisical secret reference. References cannot contain values or extra fields.",
    );
  }
  const ref = value as SecretReference;
  if (
    !/^[a-zA-Z0-9._-]+$/.test(ref.connection) ||
    [".", ".."].includes(ref.connection) ||
    !/^[a-zA-Z0-9_-]+$/.test(ref.projectId) ||
    !/^[a-zA-Z0-9_-]+$/.test(ref.environment) ||
    !ref.path.startsWith("/") ||
    ref.path.split("/").includes("..") ||
    /[\r\n?#\0]/.test(ref.path) ||
    !ref.key ||
    /[\r\n/\0]/.test(ref.key) ||
    fields.some((field) => ref[field as keyof SecretReference].length > 1024)
  ) {
    throw new Error("Invalid Infisical secret reference.");
  }
  return ref;
}

export class InfisicalHostRuntime {
  constructor(
    readonly directory = secretStateDirectory(),
    readonly cli = process.env.AGENT_CANVAS_INFISICAL_CLI ??
      (existsSync(installedInfisicalPath(directory))
        ? installedInfisicalPath(directory)
        : "infisical"),
  ) {}

  private file(connection: string, kind: string) {
    if (!/^[a-zA-Z0-9._-]+$/.test(connection) || connection === "." || connection === "..")
      throw new Error("Invalid Infisical connection name.");
    return join(this.directory, `${connection}.${kind}.json`);
  }

  async connection(name = "default", operator = false) {
    const config = await readPrivateJson<InfisicalHostConnection>(
      this.file(name, operator ? "operator" : "identity"),
    );
    if (!config)
      throw new Error("Infisical setup required on this host. Run agent-canvas secrets setup.");
    return validateConnection(config);
  }

  async configure(name: string, config: InfisicalHostConnection, operator = false) {
    const validated = validateConnection(config);
    await withPrivateLock(this.directory, `${name}-setup`, async () => {
      await withPrivateLock(
        this.directory,
        `${name}-${operator ? "operator-" : ""}auth`,
        async () => {
          await writePrivateJson(this.file(name, operator ? "operator" : "identity"), validated);
          await unlink(this.file(name, operator ? "operator-token" : "token")).catch((error) => {
            if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
          });
        },
      );
    });
  }

  async disconnect(name = "default") {
    await withPrivateLock(this.directory, `${name}-setup`, async () => {
      await withPrivateLock(this.directory, `${name}-auth`, async () => {
        const config = await this.connection(name);
        const token = await readPrivateJson<TokenState>(this.file(name, "token"));
        if (token && token.expiresAt > Date.now()) {
          // Never authenticate while revoking: revoke exactly the token protected
          // by this lock, not an older token racing with another process's login.
          let response: Response;
          try {
            response = await fetch(`${config.siteUrl}/api/v1/auth/token/revoke`, {
              method: "POST",
              redirect: "error",
              signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
              headers: { "content-type": "application/json" },
              body: JSON.stringify({ accessToken: token.accessToken }),
            });
          } catch {
            throw new Error(
              "Infisical token revocation is unavailable; the host connection has not been removed.",
            );
          }
          await response.body?.cancel();
          if (!response.ok && response.status !== 401)
            throw new InfisicalError(response.status, "token revocation");
        }
        await withPrivateLock(this.directory, `${name}-proxy`, async () => {
          await this.stopProxy(name);
          for (const kind of ["identity", "token", "proxy", "health"]) {
            await unlink(this.file(name, kind)).catch((error) => {
              if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
            });
          }
        });
      });
    });
  }

  /** Called only under the connection's proxy lock; no per-lookup subprocess. */
  private async stopProxy(name: string) {
    const proxy = await readPrivateJson<ProxyState>(this.file(name, "proxy"));
    if (!proxy || !processAlive(proxy.pid)) return;
    let command: string;
    try {
      command = (
        await execFileAsync("ps", ["-p", String(proxy.pid), "-o", "command="], { timeout: 2000 })
      ).stdout.trim();
    } catch {
      if (!processAlive(proxy.pid)) return;
      throw new Error("Unable to verify ownership of the native proxy process.");
    }
    if (
      !command.includes(
        ` proxy start --domain=${proxy.siteUrl} --listen-address=127.0.0.1:${proxy.port} `,
      )
    ) {
      throw new Error(
        "The recorded proxy process no longer matches; refusing to stop an unrelated process.",
      );
    }
    try {
      process.kill(proxy.pid, "SIGTERM");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
    }
    for (let attempt = 0; attempt < 40 && (await this.portOpen(proxy.port)); attempt++) {
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    if (await this.portOpen(proxy.port))
      throw new Error("The native proxy did not stop; retry after checking its status.");
  }

  async refresh(name = "default") {
    await this.accessToken(name, false, true);
    await withPrivateLock(this.directory, `${name}-proxy`, async () => {
      await this.stopProxy(name);
      await unlink(this.file(name, "proxy")).catch((error) => {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      });
    });
    return {
      ...(await this.status(name)),
      cache: "cleared",
      nextResolution: "cloud-fetch-required",
    };
  }

  async accessToken(name = "default", operator = false, force = false): Promise<string> {
    let config = await this.connection(name, operator);
    let fingerprint = createHash("sha256").update(JSON.stringify(config)).digest("hex");
    const tokenPath = this.file(name, operator ? "operator-token" : "token");
    const usable = (state?: TokenState, skew = 60_000) =>
      state?.fingerprint === fingerprint && state.expiresAt > Date.now() + skew;
    const previous = await readPrivateJson<TokenState>(tokenPath);
    if (!force && usable(previous)) return previous!.accessToken;
    return withPrivateLock(
      this.directory,
      `${name}-${operator ? "operator-" : ""}auth`,
      async () => {
        // Setup/disconnect use the same lock. Re-read after acquiring it so an
        // in-flight refresh cannot resurrect a removed or replaced connection.
        config = await this.connection(name, operator);
        fingerprint = createHash("sha256").update(JSON.stringify(config)).digest("hex");
        const current = await readPrivateJson<TokenState>(tokenPath);
        if (usable(current) && (!force || current?.accessToken !== previous?.accessToken))
          return current!.accessToken;
        try {
          const response = await fetch(`${config.siteUrl}/api/v1/auth/universal-auth/login`, {
            method: "POST",
            redirect: "error",
            signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ clientId: config.clientId, clientSecret: config.clientSecret }),
          });
          if (!response.ok) {
            await response.body?.cancel();
            throw new InfisicalError(response.status, "authentication");
          }
          const token = (await response.json()) as { accessToken: string; expiresIn: number };
          if (!token.accessToken || !(token.expiresIn > 0))
            throw new Error("Invalid Infisical authentication response.");
          await writePrivateJson(tokenPath, {
            accessToken: token.accessToken,
            expiresAt: Date.now() + token.expiresIn * 1000,
            fingerprint,
          });
          return token.accessToken;
        } catch (error) {
          // Proactive renewal must not turn a transient provider outage into
          // downtime while the existing token is still valid. Explicit denials,
          // forced renewal and expired tokens must never use this allowance.
          const unavailable =
            !(error instanceof InfisicalError) || error.status === 429 || error.status >= 500;
          if (!force && unavailable && usable(current, 0)) return current!.accessToken;
          if (error instanceof InfisicalError) throw error;
          // Authentication parse failures may contain tokens; never retain their cause.
          // eslint-disable-next-line preserve-caught-error
          throw new Error("Infisical authentication is unavailable; no usable host token remains.");
        }
      },
    );
  }

  async status(name = "default"): Promise<InfisicalConnectionStatus> {
    const config = await readPrivateJson<InfisicalHostConnection>(this.file(name, "identity"));
    const token = await readPrivateJson<TokenState>(this.file(name, "token"));
    const proxy = await readPrivateJson<ProxyState>(this.file(name, "proxy"));
    const health = await readPrivateJson<HealthState>(this.file(name, "health"));
    return {
      connection: name,
      configured: Boolean(config),
      siteUrl: config?.siteUrl,
      identityId: config?.identityId,
      proxy:
        proxy && processAlive(proxy.pid) && (await this.portOpen(proxy.port))
          ? "running"
          : "stopped",
      authentication: !config
        ? "setup-required"
        : !token
          ? "not-authenticated"
          : token.expiresAt > Date.now()
            ? "authenticated"
            : "expired",
      secretRefreshIntervalSeconds: 60,
      tokenCheckIntervalSeconds: 60,
      tokenExpiresAt: token ? new Date(token.expiresAt).toISOString() : undefined,
      ...health,
    };
  }

  private portOpen(port: number): Promise<boolean> {
    return new Promise((resolve) => {
      const socket = net.connect({ port, host: "127.0.0.1" });
      const finish = (value: boolean) => {
        socket.destroy();
        resolve(value);
      };
      socket.setTimeout(300, () => finish(false));
      socket.once("connect", () => finish(true));
      socket.once("error", () => finish(false));
    });
  }

  async ensureProxy(name = "default", operator = false) {
    const config = await this.connection(name, operator);
    const stateFile = this.file(name, "proxy");
    const reusable = async (state?: ProxyState) =>
      state?.siteUrl === config.siteUrl &&
      processAlive(state.pid) &&
      (await this.portOpen(state.port));
    const existing = await readPrivateJson<ProxyState>(stateFile);
    if (await reusable(existing)) return `http://127.0.0.1:${existing!.port}`;
    return withPrivateLock(this.directory, `${name}-proxy`, async () => {
      await this.connection(name, operator);
      const current = await readPrivateJson<ProxyState>(stateFile);
      if (await reusable(current)) return `http://127.0.0.1:${current!.port}`;
      let version: string;
      try {
        version = (
          await execFileAsync(this.cli, ["--version"], {
            timeout: 5000,
            env: stripInfisicalCredentials(process.env),
          })
        ).stdout;
      } catch {
        throw new InfisicalProxyUnavailableError(
          `Infisical CLI ${MIN_INFISICAL_CLI_VERSION} or newer is required for the optional native cache.`,
        );
      }
      const parsed = version
        .match(/(\d+)\.(\d+)\.(\d+)/)
        ?.slice(1)
        .map(Number);
      const minimum = MIN_INFISICAL_CLI_VERSION.split(".").map(Number);
      if (
        !parsed ||
        parsed.reduce((n, v) => n * 10000 + v, 0) < minimum.reduce((n, v) => n * 10000 + v, 0)
      )
        throw new InfisicalProxyUnavailableError("Installed Infisical CLI is too old.");
      const reservation = net.createServer();
      await new Promise<void>((resolve, reject) => {
        reservation.once("error", reject);
        reservation.listen(0, "127.0.0.1", resolve);
      });
      const port = (reservation.address() as net.AddressInfo).port;
      await new Promise<void>((resolve) => reservation.close(() => resolve()));
      const proxy = spawn(
        this.cli,
        [
          "proxy",
          "start",
          `--domain=${config.siteUrl}`,
          `--listen-address=127.0.0.1:${port}`,
          "--tls-enabled=false",
          "--static-secrets-refresh-interval=60s",
          "--access-token-check-interval=60s",
          "--telemetry=false",
          "--silent",
        ],
        {
          detached: true,
          stdio: "ignore",
          cwd: this.directory,
          env: {
            ...stripInfisicalCredentials(process.env),
            INFISICAL_DISABLE_UPDATE_CHECK: "true",
          },
        },
      );
      let failed = false;
      proxy.once("error", () => {
        failed = true;
      });
      for (let i = 0; i < 100; i++) {
        if (failed || proxy.exitCode !== null) break;
        if (await this.portOpen(port)) {
          await writePrivateJson(stateFile, {
            pid: proxy.pid!,
            port,
            siteUrl: config.siteUrl,
            executable: this.cli,
          });
          proxy.unref();
          return `http://127.0.0.1:${port}`;
        }
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      proxy.kill("SIGTERM");
      throw new InfisicalProxyUnavailableError("Infisical native proxy failed to start.");
    });
  }

  async request<T>(
    name: string,
    method: string,
    endpoint: string,
    body?: unknown,
    options: { fresh?: boolean; operator?: boolean } = {},
  ): Promise<T> {
    if (!endpoint.startsWith("/api/") || endpoint.includes("#"))
      throw new Error("Invalid Infisical API endpoint.");
    const config = await this.connection(name, options.operator);
    const secretWrite = method !== "GET" && /^\/api\/v[34]\/secrets(?:[/?]|$)/.test(endpoint);
    let origin = config.siteUrl;
    if (secretWrite || !(options.fresh || options.operator)) {
      try {
        origin = await this.ensureProxy(name, options.operator);
      } catch (error) {
        // The CLI supplies only an optional cache. Authentication always comes
        // from our stored machine identity and the API, never the CLI login.
        // Invalid private state and other setup errors must still fail closed.
        if (!(error instanceof InfisicalProxyUnavailableError)) throw error;
      }
    }
    for (let attempt = 0; attempt < 2; attempt++) {
      const token = await this.accessToken(name, options.operator, attempt > 0);
      const send = () =>
        fetch(`${origin}${endpoint}`, {
          method,
          redirect: "error",
          signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
          headers: {
            authorization: `Bearer ${token}`,
            ...(body === undefined ? {} : { "content-type": "application/json" }),
          },
          ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        });
      let response: Response;
      try {
        try {
          response = await send();
        } catch (error) {
          // A proxy may die after its readiness check. Retry only reads: an
          // interrupted mutation may already have reached the provider.
          if (method !== "GET" || origin === config.siteUrl) throw error;
          origin = config.siteUrl;
          response = await send();
        }
        if (
          method === "GET" &&
          origin !== config.siteUrl &&
          (response.status === 429 || response.status >= 500)
        ) {
          await response.body?.cancel();
          origin = config.siteUrl;
          response = await send();
        }
      } catch {
        await writePrivateJson(this.file(name, "health"), {
          lastError: "Infisical connection unavailable.",
        });
        throw new Error(
          "Infisical API unavailable. No usable cached response remains; check the connection and host machine identity credentials.",
        );
      }
      if (response.status === 401 && attempt === 0) {
        await response.body?.cancel();
        continue;
      }
      if (!response.ok) {
        await response.body?.cancel();
        throw new InfisicalError(response.status, method);
      }
      if (method === "GET" && origin === config.siteUrl && !options.operator)
        await writePrivateJson(this.file(name, "health"), {
          lastFreshReadAt: new Date().toISOString(),
        });
      if (response.status === 204) return undefined as T;
      // Errors never include response bodies: providers may echo submitted secrets.
      try {
        return (await response.json()) as T;
      } catch {
        throw new Error("Infisical returned an invalid response.");
      }
    }
    throw new Error("Infisical authentication failed.");
  }

  /** Explicit key discovery. Ask the provider to withhold values and project only references. */
  async listReferences(scope: SecretScope): Promise<SecretReference[]> {
    const { key: _key, ...validated } = validateSecretReference({ ...scope, key: "validation" });
    const query = new URLSearchParams({
      projectId: validated.projectId,
      environment: validated.environment,
      secretPath: validated.path,
      viewSecretValue: "false",
      recursive: "true",
      includeImports: "false",
      expandSecretReferences: "false",
    });
    const result = await this.request<{
      secrets: Array<{ secretKey: string; secretPath?: string }>;
    }>(validated.connection, "GET", `/api/v4/secrets?${query}`, undefined, { fresh: true });
    if (!Array.isArray(result.secrets)) throw new Error("Invalid Infisical key catalog response.");
    const references = result.secrets.map((item) =>
      validateSecretReference({
        ...validated,
        path: item.secretPath ?? validated.path,
        key: item.secretKey,
      }),
    );
    return references.sort((a, b) => a.key.localeCompare(b.key) || a.path.localeCompare(b.path));
  }

  async list(scope: SecretScope, fresh = false): Promise<SecretRecord[]> {
    validateSecretReference({ ...scope, key: "validation" });
    const query = new URLSearchParams({
      projectId: scope.projectId,
      environment: scope.environment,
      secretPath: scope.path,
      includeImports: "false",
      expandSecretReferences: "false",
    });
    const production = (await this.connection(scope.connection)).productionProjectIds?.includes(
      scope.projectId,
    );
    const result = await this.request<{ secrets: SecretRecord[] }>(
      scope.connection,
      "GET",
      `/api/v4/secrets?${query}`,
      undefined,
      { fresh: fresh || production },
    );
    if (
      !Array.isArray(result.secrets) ||
      result.secrets.some(
        (item) => typeof item.secretKey !== "string" || typeof item.secretValue !== "string",
      )
    )
      throw new Error("Invalid Infisical secrets response.");
    return result.secrets;
  }

  async read(ref: SecretReference, fresh = false, operator = false): Promise<string> {
    validateSecretReference(ref);
    const query = new URLSearchParams({
      projectId: ref.projectId,
      environment: ref.environment,
      secretPath: ref.path,
      expandSecretReferences: "false",
      includeImports: "false",
    });
    const production = (
      await this.connection(ref.connection, operator)
    ).productionProjectIds?.includes(ref.projectId);
    const result = await this.request<{ secret: SecretRecord }>(
      ref.connection,
      "GET",
      `/api/v4/secrets/${encodeURIComponent(ref.key)}?${query}`,
      undefined,
      { fresh: fresh || production, operator },
    );
    if (typeof result.secret?.secretValue !== "string")
      throw new Error("Invalid Infisical secret response.");
    return result.secret.secretValue;
  }

  async write(ref: SecretReference, value: string, operator = false) {
    validateSecretReference(ref);
    const endpoint = `/api/v4/secrets/${encodeURIComponent(ref.key)}`;
    const body = {
      projectId: ref.projectId,
      environment: ref.environment,
      secretPath: ref.path,
      secretValue: value,
      type: "shared",
    };
    try {
      await this.request(ref.connection, "PATCH", endpoint, body, { operator });
    } catch (error) {
      if (!(error instanceof InfisicalError) || error.status !== 404) throw error;
      await this.request(ref.connection, "POST", endpoint, body, { operator });
    }
  }

  async delete(ref: SecretReference) {
    validateSecretReference(ref);
    await this.request(ref.connection, "DELETE", `/api/v4/secrets/${encodeURIComponent(ref.key)}`, {
      projectId: ref.projectId,
      environment: ref.environment,
      secretPath: ref.path,
      type: "shared",
    });
  }
}
