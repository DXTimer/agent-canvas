import { randomUUID } from "node:crypto";
import { spawnSync } from "node:child_process";
import { existsSync, realpathSync, statSync } from "node:fs";
import type {
  CredentialBackendProfile,
  HostCredentialBroker,
  SecretFields,
} from "./credential-broker";
import { validateSecretFields } from "./credential-broker";

const MAX_SECRET_BYTES = 256 * 1024;
const MAX_HTTP_BYTES = 512 * 1024;
const TOKEN_REFRESH_SKEW_MS = 60_000;

type ToolResult = {
  status: number | null;
  stdout: Uint8Array;
  stderr: Uint8Array;
  error?: Error;
};

export type InfisicalHttpRunner = (
  path: string,
  args: string[],
  input: Uint8Array,
  env: NodeJS.ProcessEnv,
) => ToolResult;

export type InfisicalAccessTokenProvider = {
  status(): { available: boolean; reason?: string };
  getAccessToken(): string;
  invalidate(): void;
};

export type InfisicalProfileConfig = {
  profileId: string;
  apiUrl: string;
  projectId: string;
  environment: string;
  secretPath: string;
};

export type InfisicalCredentialBrokerOptions = InfisicalProfileConfig & {
  accessTokenProvider: InfisicalAccessTokenProvider;
  curlPath?: string;
  runCurl?: InfisicalHttpRunner;
};

export type InfisicalCredentialBroker = HostCredentialBroker & {
  verifyAccess(): void;
};

export function createInfisicalCredentialBroker(
  options: InfisicalCredentialBrokerOptions,
): InfisicalCredentialBroker {
  const config = validateInfisicalProfileConfig(options);
  let curlPath: string | undefined;
  let unavailableReason: string | undefined;
  try {
    curlPath = options.runCurl
      ? (options.curlPath ?? "/usr/bin/curl")
      : trustedSystemExecutable(options.curlPath ?? "/usr/bin/curl", "curl");
  } catch (error) {
    unavailableReason = safeError(error, "Infisical HTTP client is unavailable.");
  }
  const prefix = `infisical:v1:${config.profileId}:`;
  const profile: CredentialBackendProfile = {
    id: config.profileId,
    kind: "infisical",
    location: "remote",
    hostBinding: "required",
    onlineRequired: true,
    bootstrap: "device_secret",
    capabilities: ["put", "read", "delete", "rotate"],
  };
  const run = options.runCurl ?? defaultHttpRunner;

  const status = () => {
    const tokenStatus = options.accessTokenProvider.status();
    const reason = unavailableReason ?? (!tokenStatus.available ? tokenStatus.reason : undefined);
    return {
      backend: "infisical" as const,
      available: Boolean(curlPath) && tokenStatus.available,
      hostBound: true as const,
      portable: false as const,
      ...(reason ? { reason } : {}),
    };
  };

  const requireAvailable = () => {
    const current = status();
    if (!current.available) {
      throw new Error(current.reason ?? "Infisical credential backend is unavailable.");
    }
    return curlPath!;
  };

  const secretKeyFromRef = (secretRef: string) => {
    if (!secretRef.startsWith(prefix)) {
      throw new Error("Credential reference belongs to another Infisical profile.");
    }
    const id = secretRef.slice(prefix.length);
    if (!uuidPattern.test(id)) throw new Error("Infisical credential reference is malformed.");
    return `AGENT_CANVAS_${id.replaceAll("-", "").toUpperCase()}`;
  };

  const request = (
    method: "GET" | "POST" | "PATCH" | "DELETE",
    endpoint: URL,
    body?: Record<string, unknown>,
  ) => {
    const executable = requireAvailable();
    let accessToken: string;
    try {
      accessToken = options.accessTokenProvider.getAccessToken();
    } catch {
      throw new Error("Infisical machine access token is unavailable.");
    }
    if (!accessToken || accessToken.length > 16_384 || /[\r\n"]/u.test(accessToken)) {
      throw new Error("Infisical machine access token is unavailable.");
    }
    const configInput = Buffer.from(curlConfig({ method, endpoint, accessToken, body }), "utf8");
    let result: ToolResult;
    try {
      result = run(executable, ["-q", "--config", "-"], configInput, isolatedNetworkEnvironment());
    } catch {
      options.accessTokenProvider.invalidate();
      throw new Error("Infisical credential backend operation failed.");
    } finally {
      configInput.fill(0);
    }
    if (result.stdout.byteLength > MAX_HTTP_BYTES || result.stderr.byteLength > 16_384) {
      result.stdout.fill(0);
      result.stderr.fill(0);
      throw new Error("Infisical credential backend returned an oversized response.");
    }
    if (result.error || result.status !== 0) {
      result.stdout.fill(0);
      result.stderr.fill(0);
      options.accessTokenProvider.invalidate();
      throw new Error("Infisical credential backend operation failed.");
    }
    const output = Buffer.from(result.stdout);
    result.stdout.fill(0);
    result.stderr.fill(0);
    let response: ReturnType<typeof splitHttpResponse>;
    try {
      response = splitHttpResponse(output);
    } finally {
      output.fill(0);
    }
    if (response.status === 401 || response.status === 403) {
      response.body.fill(0);
      options.accessTokenProvider.invalidate();
    }
    return response;
  };

  const secretEndpoint = (key: string) => {
    const endpoint = new URL(config.apiUrl);
    endpoint.pathname = `${endpoint.pathname}/v4/secrets/${key}`;
    return endpoint;
  };

  const writeBody = (encoded: string) => ({
    workspaceId: config.projectId,
    environment: config.environment,
    secretPath: config.secretPath,
    type: "shared",
    secretValue: encoded,
  });

  const put = (secretRef: string, fields: SecretFields) => {
    validateSecretFields(fields);
    const json = Buffer.from(JSON.stringify(fields), "utf8");
    if (json.byteLength > MAX_SECRET_BYTES) {
      json.fill(0);
      throw new Error("Credential payload is too large.");
    }
    const key = secretKeyFromRef(secretRef);
    const encoded = json.toString("base64url");
    json.fill(0);
    const endpoint = secretEndpoint(key);
    let response = request("PATCH", endpoint, writeBody(encoded));
    if (response.status === 404) {
      response.body.fill(0);
      response = request("POST", endpoint, writeBody(encoded));
    }
    response.body.fill(0);
    if (![200, 201].includes(response.status)) {
      throw new Error("Infisical credential backend operation failed.");
    }
  };

  const read = (secretRef: string) => {
    const key = secretKeyFromRef(secretRef);
    const endpoint = secretEndpoint(key);
    endpoint.searchParams.set("projectId", config.projectId);
    endpoint.searchParams.set("environment", config.environment);
    endpoint.searchParams.set("secretPath", config.secretPath);
    endpoint.searchParams.set("type", "shared");
    endpoint.searchParams.set("expandSecretReferences", "false");
    endpoint.searchParams.set("includeImports", "false");
    const response = request("GET", endpoint);
    try {
      if (response.status !== 200) {
        throw new Error("Infisical credential backend operation failed.");
      }
      return decodeInfisicalFields(response.body, key);
    } finally {
      response.body.fill(0);
    }
  };

  const deleteSecret = (secretRef: string) => {
    const key = secretKeyFromRef(secretRef);
    const response = request("DELETE", secretEndpoint(key), {
      workspaceId: config.projectId,
      environment: config.environment,
      secretPath: config.secretPath,
      type: "shared",
    });
    response.body.fill(0);
    if (![200, 204, 404].includes(response.status)) {
      throw new Error("Infisical credential backend operation failed.");
    }
  };

  return {
    verifyAccess() {
      const verificationRef = `${prefix}${randomUUID()}`;
      const verificationValue = randomUUID();
      let created = false;
      try {
        put(verificationRef, { verification: verificationValue });
        created = true;
        const fields = read(verificationRef);
        if (Object.keys(fields).length !== 1 || fields.verification !== verificationValue) {
          throw new Error("Infisical credential backend access verification failed.");
        }
      } finally {
        if (created) deleteSecret(verificationRef);
      }
    },
    status,
    profile: () => ({ ...profile, capabilities: [...profile.capabilities] }),
    profiles: () => [{ ...profile, capabilities: [...profile.capabilities] }],
    ownsRef: (secretRef) => secretRef.startsWith(prefix),
    profileIdForRef(secretRef) {
      secretKeyFromRef(secretRef);
      return config.profileId;
    },
    allocateRef() {
      requireAvailable();
      return `${prefix}${randomUUID()}`;
    },
    put,
    read,
    delete: deleteSecret,
  };
}

export type InfisicalUniversalAuthOptions = {
  apiUrl: string;
  bootstrapBroker: HostCredentialBroker;
  bootstrapSecretRef: string;
  curlPath?: string;
  now?: () => number;
  runCurl?: InfisicalHttpRunner;
};

export function createInfisicalUniversalAuthTokenProvider(
  options: InfisicalUniversalAuthOptions,
): InfisicalAccessTokenProvider {
  const apiUrl = validateApiUrl(options.apiUrl);
  const endpoint = new URL(apiUrl);
  endpoint.pathname = `${endpoint.pathname}/v1/auth/universal-auth/login`;
  const run = options.runCurl ?? defaultHttpRunner;
  const now = options.now ?? Date.now;
  let curlPath: string | undefined;
  let unavailableReason: string | undefined;
  let accessToken = "";
  let expiresAt = 0;
  try {
    const bootstrapStatus = options.bootstrapBroker.status();
    if (!bootstrapStatus.available) {
      throw new Error(
        bootstrapStatus.reason ?? "Universal Auth device bootstrap broker is unavailable.",
      );
    }
    if (!options.bootstrapBroker.ownsRef?.(options.bootstrapSecretRef)) {
      throw new Error("Universal Auth bootstrap reference does not belong to the device broker.");
    }
    curlPath = options.runCurl
      ? (options.curlPath ?? "/usr/bin/curl")
      : trustedSystemExecutable(options.curlPath ?? "/usr/bin/curl", "curl");
  } catch (error) {
    unavailableReason = safeError(error, "Infisical Universal Auth is unavailable.");
  }

  const invalidate = () => {
    accessToken = "";
    expiresAt = 0;
  };

  return {
    status: () => ({
      available: Boolean(curlPath) && !unavailableReason,
      ...(unavailableReason ? { reason: unavailableReason } : {}),
    }),
    invalidate,
    getAccessToken() {
      if (!curlPath || unavailableReason) {
        throw new Error(unavailableReason ?? "Infisical Universal Auth is unavailable.");
      }
      if (accessToken && expiresAt - now() > TOKEN_REFRESH_SKEW_MS) return accessToken;
      invalidate();
      let bootstrap: SecretFields;
      try {
        bootstrap = options.bootstrapBroker.read(options.bootstrapSecretRef);
      } catch {
        throw new Error("Infisical Universal Auth bootstrap credential is unavailable.");
      }
      const clientId = bootstrap.clientId;
      const clientSecret = bootstrap.clientSecret;
      bootstrap.clientId = "";
      bootstrap.clientSecret = "";
      if (!clientId || !clientSecret || clientId.length > 512 || clientSecret.length > 16_384) {
        throw new Error("Infisical Universal Auth bootstrap credential is invalid.");
      }
      const configInput = Buffer.from(
        curlConfig({
          method: "POST",
          endpoint,
          body: { clientId, clientSecret },
        }),
        "utf8",
      );
      let result: ToolResult;
      try {
        result = run(curlPath, ["-q", "--config", "-"], configInput, isolatedNetworkEnvironment());
      } catch {
        throw new Error("Infisical Universal Auth login failed.");
      } finally {
        configInput.fill(0);
      }
      if (
        result.error ||
        result.status !== 0 ||
        result.stdout.byteLength > 64 * 1024 ||
        result.stderr.byteLength > 16 * 1024
      ) {
        result.stdout.fill(0);
        result.stderr.fill(0);
        throw new Error("Infisical Universal Auth login failed.");
      }
      const output = Buffer.from(result.stdout);
      result.stdout.fill(0);
      result.stderr.fill(0);
      let response: ReturnType<typeof splitHttpResponse>;
      try {
        response = splitHttpResponse(output);
      } finally {
        output.fill(0);
      }
      try {
        if (response.status !== 200) throw new Error("login rejected");
        const parsed = JSON.parse(response.body.toString("utf8")) as Record<string, unknown>;
        if (
          typeof parsed.accessToken !== "string" ||
          !parsed.accessToken ||
          parsed.accessToken.length > 16_384 ||
          typeof parsed.expiresIn !== "number" ||
          !Number.isFinite(parsed.expiresIn) ||
          parsed.expiresIn <= 60 ||
          parsed.expiresIn > 31 * 24 * 60 * 60 ||
          (parsed.tokenType !== undefined && parsed.tokenType !== "Bearer")
        ) {
          throw new Error("invalid response");
        }
        accessToken = parsed.accessToken;
        expiresAt = now() + parsed.expiresIn * 1_000;
        return accessToken;
      } catch {
        invalidate();
        throw new Error("Infisical Universal Auth returned an invalid response.");
      } finally {
        response.body.fill(0);
      }
    },
  };
}

export function validateInfisicalProfileConfig(options: InfisicalProfileConfig) {
  if (!profilePattern.test(options.profileId) || options.profileId === "device-default") {
    throw new Error("Infisical credential profile id is invalid.");
  }
  if (!resourcePattern.test(options.projectId)) {
    throw new Error("Infisical project id is invalid.");
  }
  if (!slugPattern.test(options.environment)) {
    throw new Error("Infisical environment is invalid.");
  }
  if (!secretPathPattern.test(options.secretPath) || options.secretPath.includes("..")) {
    throw new Error("Infisical secret path is invalid.");
  }
  return {
    profileId: options.profileId,
    apiUrl: validateApiUrl(options.apiUrl),
    projectId: options.projectId,
    environment: options.environment,
    secretPath: options.secretPath,
  };
}

function decodeInfisicalFields(output: Uint8Array, key: string): SecretFields {
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(output).toString("utf8"));
  } catch {
    throw new Error("Infisical credential backend returned invalid JSON.");
  }
  const secret = parsed && typeof parsed === "object" && (parsed as { secret?: unknown }).secret;
  if (!secret || typeof secret !== "object") {
    throw new Error("Infisical credential backend did not return the exact secret.");
  }
  const record = secret as Record<string, unknown>;
  if (record.secretKey !== key || typeof record.secretValue !== "string") {
    throw new Error("Infisical credential backend did not return the exact secret.");
  }
  const decoded = Buffer.from(record.secretValue, "base64url");
  if (decoded.byteLength > MAX_SECRET_BYTES) {
    decoded.fill(0);
    throw new Error("Infisical credential backend returned an oversized credential.");
  }
  try {
    const fields = JSON.parse(decoded.toString("utf8")) as unknown;
    validateSecretFields(fields);
    return fields;
  } catch {
    throw new Error("Infisical credential backend returned an invalid credential payload.");
  } finally {
    decoded.fill(0);
  }
}

function curlConfig(options: {
  method: string;
  endpoint: URL;
  accessToken?: string;
  body?: Record<string, unknown>;
}) {
  const lines = [
    "silent",
    "show-error",
    "max-time = 30",
    `request = ${curlQuoted(options.method)}`,
    `url = ${curlQuoted(options.endpoint.toString())}`,
    'header = "Accept: application/json"',
    'header = "Content-Type: application/json"',
    'write-out = "\\n%{http_code}"',
  ];
  if (options.accessToken) {
    lines.push(`header = ${curlQuoted(`Authorization: Bearer ${options.accessToken}`)}`);
  }
  if (options.body) {
    lines.push(`data = ${curlQuoted(JSON.stringify(options.body))}`);
  }
  return `${lines.join("\n")}\n`;
}

function curlQuoted(value: string) {
  if (/[\r\n\0]/u.test(value)) throw new Error("Infisical HTTP input is invalid.");
  return `"${value.replaceAll("\\", "\\\\").replaceAll('"', '\\"')}"`;
}

function splitHttpResponse(output: Uint8Array) {
  const separator = output.lastIndexOf(10);
  if (separator < 0) throw new Error("Infisical credential backend returned no HTTP status.");
  const statusText = Buffer.from(output.subarray(separator + 1)).toString("utf8");
  if (!/^\d{3}$/.test(statusText)) {
    throw new Error("Infisical credential backend returned an invalid HTTP status.");
  }
  return {
    status: Number(statusText),
    body: Buffer.from(output.subarray(0, separator)),
  };
}

function validateApiUrl(value: string) {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error("Infisical API URL is invalid.");
  }
  const loopback = new Set(["localhost", "127.0.0.1", "[::1]"]).has(url.hostname);
  if (
    (url.protocol !== "https:" && !(loopback && url.protocol === "http:")) ||
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    url.pathname !== "/api"
  ) {
    throw new Error("Infisical API URL must be an HTTPS /api origin (HTTP is loopback-only).");
  }
  return url.toString().replace(/\/$/, "");
}

function trustedSystemExecutable(path: string, label: string) {
  if (!path.startsWith("/") || !existsSync(path)) throw new Error(`${label} is unavailable.`);
  const resolved = realpathSync(path);
  const stat = statSync(resolved);
  if (!stat.isFile() || stat.uid !== 0 || (stat.mode & 0o022) !== 0) {
    throw new Error(`${label} must be a root-owned executable that is not group/world writable.`);
  }
  return resolved;
}

function defaultHttpRunner(
  path: string,
  args: string[],
  input: Uint8Array,
  env: NodeJS.ProcessEnv,
): ToolResult {
  const result = spawnSync(path, args, {
    input,
    env,
    stdio: ["pipe", "pipe", "pipe"],
    maxBuffer: MAX_HTTP_BYTES,
    timeout: 30_000,
    windowsHide: true,
  });
  return {
    status: result.status,
    stdout: result.stdout ?? Buffer.alloc(0),
    stderr: result.stderr ?? Buffer.alloc(0),
    ...(result.error ? { error: result.error } : {}),
  };
}

function isolatedNetworkEnvironment(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const key of [
    "HTTPS_PROXY",
    "HTTP_PROXY",
    "NO_PROXY",
    "LANG",
    "LC_ALL",
    "SSL_CERT_DIR",
    "SSL_CERT_FILE",
  ]) {
    if (process.env[key] !== undefined) env[key] = process.env[key];
  }
  return env;
}

function safeError(error: unknown, fallback: string) {
  return error instanceof Error && error.message ? error.message : fallback;
}

const profilePattern = /^[a-zA-Z0-9._-]{1,64}$/;
const resourcePattern = /^[a-zA-Z0-9._-]{1,128}$/;
const slugPattern = /^[a-zA-Z0-9._-]{1,64}$/;
const secretPathPattern = /^\/(?:[a-zA-Z0-9._-]+\/?)*$/;
const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
