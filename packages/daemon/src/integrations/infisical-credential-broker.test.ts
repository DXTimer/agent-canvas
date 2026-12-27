import { describe, expect, test } from "bun:test";
import type { HostCredentialBroker, SecretFields } from "./credential-broker";
import {
  createInfisicalCredentialBroker,
  createInfisicalUniversalAuthTokenProvider,
  type InfisicalAccessTokenProvider,
  type InfisicalHttpRunner,
} from "./infisical-credential-broker";

const config = {
  profileId: "team-vault",
  apiUrl: "https://app.infisical.com/api",
  projectId: "project-1",
  environment: "prod",
  secretPath: "/agent-canvas",
};

describe("Infisical credential broker", () => {
  test("uses exact-name APIs with opaque refs and stdin-only tokens and provider payloads", () => {
    const stored = new Map<string, string>();
    const calls: Array<{
      args: string[];
      input?: Uint8Array;
      config: string;
      env: NodeJS.ProcessEnv;
      stdout: Uint8Array;
      stderr: Uint8Array;
    }> = [];
    const tokenProvider = memoryTokenProvider("short-lived-machine-token");
    const runCurl: InfisicalHttpRunner = (_path, args, input, env) => {
      const text = Buffer.from(input).toString("utf8");
      const method = configLine(text, "request");
      const url = new URL(configLine(text, "url"));
      const key = url.pathname.match(/AGENT_CANVAS_[A-F0-9]+$/)?.[0];
      const data = configOptionalJson(text, "data");
      let status = 200;
      let body = "";
      if (method === "PATCH") {
        if (!key || !stored.has(key)) status = 404;
        else stored.set(key, String(data?.secretValue));
      } else if (method === "POST") {
        stored.set(key!, String(data?.secretValue));
        status = 201;
      } else if (method === "GET") {
        const value = stored.get(key!);
        if (!value) status = 404;
        else body = JSON.stringify({ secret: { secretKey: key, secretValue: value, version: 1 } });
      } else if (method === "DELETE") {
        status = stored.delete(key!) ? 204 : 404;
      }
      const stdout = Buffer.from(`${body}\n${status}`);
      const stderr = Buffer.alloc(0);
      calls.push({ args: [...args], input, config: text, env: { ...env }, stdout, stderr });
      return { status: 0, stdout, stderr };
    };
    const broker = createInfisicalCredentialBroker({
      ...config,
      accessTokenProvider: tokenProvider,
      runCurl,
    });

    broker.verifyAccess();
    const ref = broker.allocateRef();
    expect(ref).toMatch(/^infisical:v1:team-vault:[0-9a-f-]+$/);
    broker.put(ref, { token: "provider-secret", account: "provider-account" });
    expect(broker.read(ref)).toEqual({ token: "provider-secret", account: "provider-account" });
    broker.delete(ref);
    expect(stored.size).toBe(0);

    expect(calls.map((call) => configLine(call.config, "request"))).toEqual([
      "PATCH",
      "POST",
      "GET",
      "DELETE",
      "PATCH",
      "POST",
      "GET",
      "DELETE",
    ]);
    expect(
      calls.every((call) =>
        new URL(configLine(call.config, "url")).pathname.match(
          /^\/api\/v4\/secrets\/AGENT_CANVAS_[A-F0-9]+$/,
        ),
      ),
    ).toBe(true);
    expect(configJson(calls[1].config, "data")).toMatchObject({
      workspaceId: config.projectId,
      environment: config.environment,
      secretPath: config.secretPath,
    });
    const verificationFields = JSON.parse(
      Buffer.from(String(configJson(calls[1].config, "data").secretValue), "base64url").toString(
        "utf8",
      ),
    );
    expect(verificationFields).toEqual({ verification: expect.any(String) });
    const getUrl = new URL(configLine(calls[6].config, "url"));
    expect(getUrl.pathname).toMatch(/^\/api\/v4\/secrets\/AGENT_CANVAS_[A-F0-9]+$/);
    expect(getUrl.searchParams.get("includeImports")).toBe("false");
    expect(getUrl.searchParams.get("expandSecretReferences")).toBe("false");
    const observedProcessSurface = JSON.stringify(calls.map(({ args, env }) => ({ args, env })));
    expect(observedProcessSurface).not.toContain("provider-secret");
    expect(observedProcessSurface).not.toContain("provider-account");
    expect(observedProcessSurface).not.toContain("short-lived-machine-token");
    expect(calls.every((call) => JSON.stringify(call.args) === '["-q","--config","-"]')).toBe(true);
    expect(calls.every((call) => call.env.INFISICAL_TOKEN === undefined)).toBe(true);
    expect(calls.every((call) => call.env.AGENT_CANVAS_PROVIDER_CANARY === undefined)).toBe(true);
    expect(calls.every((call) => call.env.PATH === undefined && call.env.HOME === undefined)).toBe(
      true,
    );
    expect(calls.every((call) => call.input?.every((byte) => byte === 0) ?? true)).toBe(true);
    expect(calls.every((call) => call.stdout.every((byte) => byte === 0))).toBe(true);
    expect(calls.every((call) => call.stderr.every((byte) => byte === 0))).toBe(true);
    expect(broker.profile?.()).toMatchObject({
      id: "team-vault",
      kind: "infisical",
      location: "remote",
      hostBinding: "required",
      onlineRequired: true,
      bootstrap: "device_secret",
    });
  });

  test("fails closed and redacts HTTP response bodies while invalidating rejected tokens", () => {
    const tokenProvider = memoryTokenProvider("machine-token-canary");
    const stdout = Buffer.from("provider-secret-canary\n401");
    const stderr = Buffer.from("machine-token-canary");
    const broker = createInfisicalCredentialBroker({
      ...config,
      accessTokenProvider: tokenProvider,
      runCurl: () => ({ status: 0, stdout, stderr }),
    });
    const ref = broker.allocateRef();

    expect(() => broker.put(ref, { token: "provider-secret-canary" })).toThrow(
      "Infisical credential backend operation failed.",
    );
    expect(tokenProvider.invalidations).toBe(1);
    expect(stdout.every((byte) => byte === 0)).toBe(true);
    expect(stderr.every((byte) => byte === 0)).toBe(true);
    expect(() => broker.read("infisical:v1:another-profile:bad")).toThrow(
      "another Infisical profile",
    );

    const malformedOutput = Buffer.from("provider-secret-without-status");
    const malformed = createInfisicalCredentialBroker({
      ...config,
      accessTokenProvider: memoryTokenProvider("token"),
      runCurl: () => ({ status: 0, stdout: malformedOutput, stderr: Buffer.alloc(0) }),
    });
    expect(() => malformed.read(malformed.allocateRef())).toThrow("no HTTP status");
    expect(malformedOutput.every((byte) => byte === 0)).toBe(true);
  });

  test("rejects unsafe and malformed profile configuration", () => {
    const tokenProvider = memoryTokenProvider("token");
    expect(() =>
      createInfisicalCredentialBroker({
        ...config,
        profileId: "device-default",
        accessTokenProvider: tokenProvider,
        runCurl: () => success(),
      }),
    ).toThrow("profile id");
    expect(() =>
      createInfisicalCredentialBroker({
        ...config,
        apiUrl: "http://example.com/api",
        accessTokenProvider: tokenProvider,
        runCurl: () => success(),
      }),
    ).toThrow("HTTPS");
    expect(() =>
      createInfisicalCredentialBroker({
        ...config,
        apiUrl: "https://user:secret@example.com/api",
        accessTokenProvider: tokenProvider,
        runCurl: () => success(),
      }),
    ).toThrow("HTTPS");
    expect(() =>
      createInfisicalCredentialBroker({
        ...config,
        secretPath: "/../escape",
        accessTokenProvider: tokenProvider,
        runCurl: () => success(),
      }),
    ).toThrow("secret path");
  });
});

describe("Infisical Universal Auth token provider", () => {
  test("keeps bootstrap fields in curl stdin, caches short-lived tokens, and refreshes before expiry", () => {
    let timestamp = 1_000_000;
    let logins = 0;
    const inputs: Uint8Array[] = [];
    const calls: Array<{ args: string[]; config: string; env: NodeJS.ProcessEnv }> = [];
    const bootstrap = bootstrapBroker({
      clientId: "machine-client-id",
      clientSecret: "machine-client-secret",
    });
    const provider = createInfisicalUniversalAuthTokenProvider({
      apiUrl: config.apiUrl,
      bootstrapBroker: bootstrap,
      bootstrapSecretRef: "device:bootstrap-1",
      curlPath: "/usr/bin/curl",
      now: () => timestamp,
      runCurl: (_path, args, input, env) => {
        logins += 1;
        const text = Buffer.from(input).toString("utf8");
        inputs.push(input);
        calls.push({ args: [...args], config: text, env: { ...env } });
        return {
          status: 0,
          stdout: Buffer.from(
            `${JSON.stringify({
              accessToken: `access-token-${logins}`,
              expiresIn: 120,
              accessTokenMaxTTL: 300,
              tokenType: "Bearer",
            })}\n200`,
          ),
          stderr: Buffer.alloc(0),
        };
      },
    });

    expect(provider.getAccessToken()).toBe("access-token-1");
    expect(provider.getAccessToken()).toBe("access-token-1");
    expect(logins).toBe(1);
    timestamp += 61_000;
    expect(provider.getAccessToken()).toBe("access-token-2");
    expect(logins).toBe(2);

    const processSurface = JSON.stringify(calls.map(({ args, env }) => ({ args, env })));
    expect(processSurface).not.toContain("machine-client-id");
    expect(processSurface).not.toContain("machine-client-secret");
    expect(calls.every((call) => JSON.stringify(call.args) === '["-q","--config","-"]')).toBe(true);
    expect(calls.every((call) => call.env.PATH === undefined && call.env.HOME === undefined)).toBe(
      true,
    );
    expect(
      calls.every((call) => configJson(call.config, "data").clientId === "machine-client-id"),
    ).toBe(true);
    expect(inputs.every((input) => input.every((byte) => byte === 0))).toBe(true);
    expect(bootstrap.readCount).toBe(2);
  });

  test("rejects foreign bootstrap refs and redacts failed authentication output", () => {
    const bootstrap = bootstrapBroker({ clientId: "id", clientSecret: "secret" });
    const foreign = createInfisicalUniversalAuthTokenProvider({
      apiUrl: config.apiUrl,
      bootstrapBroker: bootstrap,
      bootstrapSecretRef: "foreign:bootstrap",
      runCurl: () => success(),
    });
    expect(foreign.status()).toMatchObject({ available: false });
    expect(() => foreign.getAccessToken()).toThrow("does not belong");

    const stdout = Buffer.from("machine-client-secret\n401");
    const stderr = Buffer.from("access-token-secret");
    const failed = createInfisicalUniversalAuthTokenProvider({
      apiUrl: config.apiUrl,
      bootstrapBroker: bootstrap,
      bootstrapSecretRef: "device:bootstrap-1",
      runCurl: () => ({ status: 0, stdout, stderr }),
    });
    expect(() => failed.getAccessToken()).toThrow("invalid response");
    expect(stdout.every((byte) => byte === 0)).toBe(true);
    expect(stderr.every((byte) => byte === 0)).toBe(true);

    const unavailableBootstrap = bootstrapBroker({ clientId: "id", clientSecret: "secret" });
    unavailableBootstrap.status = () => ({
      backend: "macos_keychain",
      available: false,
      hostBound: true,
      portable: false,
      reason: "device broker offline",
    });
    const unavailable = createInfisicalUniversalAuthTokenProvider({
      apiUrl: config.apiUrl,
      bootstrapBroker: unavailableBootstrap,
      bootstrapSecretRef: "device:bootstrap-1",
      runCurl: () => success(),
    });
    expect(unavailable.status()).toMatchObject({
      available: false,
      reason: "device broker offline",
    });
  });
});

function configLine(text: string, name: string) {
  const line = text.split("\n").find((candidate) => candidate.startsWith(`${name} = `));
  if (!line) throw new Error(`Missing curl config field ${name}.`);
  return JSON.parse(line.slice(name.length + 3)) as string;
}

function configJson(text: string, name: string) {
  return JSON.parse(configLine(text, name)) as Record<string, unknown>;
}

function configOptionalJson(text: string, name: string) {
  return text.includes(`${name} = `) ? configJson(text, name) : undefined;
}

function memoryTokenProvider(token: string): InfisicalAccessTokenProvider & {
  invalidations: number;
} {
  return {
    invalidations: 0,
    status: () => ({ available: true }),
    getAccessToken: () => token,
    invalidate() {
      this.invalidations += 1;
    },
  };
}

function bootstrapBroker(fields: SecretFields): HostCredentialBroker & { readCount: number } {
  return {
    readCount: 0,
    status: () => ({
      backend: "macos_keychain",
      available: true,
      hostBound: true,
      portable: false,
    }),
    ownsRef: (ref) => ref.startsWith("device:"),
    allocateRef: () => "device:new",
    put() {},
    read() {
      this.readCount += 1;
      return { ...fields };
    },
    delete() {},
  };
}

function success() {
  return { status: 0, stdout: Buffer.from("\n200"), stderr: Buffer.alloc(0) };
}
