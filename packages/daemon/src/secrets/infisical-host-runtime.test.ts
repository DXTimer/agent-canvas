import { afterEach, expect, spyOn, test } from "bun:test";
import { createHash } from "node:crypto";
import { chmod, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { InfisicalHostRuntime } from "./infisical-host-runtime";
import { readPrivateJson, writePrivateJson } from "./private-state";

const roots: string[] = [];
let fetchSpy: ReturnType<typeof spyOn<typeof globalThis, "fetch">> | undefined;
let proxySpy: ReturnType<typeof spyOn<InfisicalHostRuntime, "ensureProxy">> | undefined;
const responseFetch = (response: () => Response) =>
  Object.assign(async () => response(), { preconnect: globalThis.fetch.preconnect });
afterEach(async () => {
  fetchSpy?.mockRestore();
  fetchSpy = undefined;
  proxySpy?.mockRestore();
  proxySpy = undefined;
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

async function fixture(remainingMs = 30_000, cli?: string) {
  const root = await mkdtemp(join(tmpdir(), "ac-auth-outage-test-"));
  roots.push(root);
  const runtime = new InfisicalHostRuntime(root, cli);
  const config = {
    siteUrl: "https://provider.invalid",
    clientId: "synthetic-id",
    clientSecret: "synthetic-secret",
  };
  await runtime.configure("default", config);
  const token = {
    accessToken: "synthetic-existing-token",
    expiresAt: Date.now() + remainingMs,
    fingerprint: createHash("sha256").update(JSON.stringify(config)).digest("hex"),
  };
  const path = join(root, "default.token.json");
  await writePrivateJson(path, token);
  return { runtime, token, path };
}

for (const status of [429, 500, 502, 503, 504]) {
  test(`retains a still-valid token during HTTP ${status} renewal outage`, async () => {
    const { runtime, token, path } = await fixture();
    fetchSpy = spyOn(globalThis, "fetch").mockImplementation(
      responseFetch(() => new Response(null, { status })),
    );
    expect(await runtime.accessToken()).toBe(token.accessToken);
    expect(await readPrivateJson<typeof token>(path)).toEqual(token);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });
}

test("retains a still-valid token during network renewal failure", async () => {
  const { runtime, token } = await fixture();
  fetchSpy = spyOn(globalThis, "fetch").mockRejectedValue(new TypeError("network unavailable"));
  expect(await runtime.accessToken()).toBe(token.accessToken);
});

for (const status of [400, 401, 403, 404]) {
  test(`never treats HTTP ${status} authentication denial as an outage`, async () => {
    const { runtime } = await fixture();
    fetchSpy = spyOn(globalThis, "fetch").mockImplementation(
      responseFetch(() => new Response(null, { status })),
    );
    await expect(runtime.accessToken()).rejects.toThrow(`HTTP ${status}`);
  });
}

test("expired authentication fails closed during an outage", async () => {
  const { runtime } = await fixture(-1);
  fetchSpy = spyOn(globalThis, "fetch").mockRejectedValue(new TypeError("network unavailable"));
  await expect(runtime.accessToken()).rejects.toThrow("no usable host token remains");
});

test("forced refresh cannot report success using an old token", async () => {
  const { runtime } = await fixture();
  fetchSpy = spyOn(globalThis, "fetch").mockImplementation(
    responseFetch(() => new Response(null, { status: 503 })),
  );
  await expect(runtime.accessToken("default", false, true)).rejects.toThrow("HTTP 503");
});

test("successful renewal replaces the near-expiry token", async () => {
  const { runtime, path } = await fixture();
  fetchSpy = spyOn(globalThis, "fetch").mockImplementation(
    responseFetch(() => Response.json({ accessToken: "synthetic-renewed-token", expiresIn: 3600 })),
  );
  expect(await runtime.accessToken()).toBe("synthetic-renewed-token");
  expect((await readPrivateJson<{ accessToken: string }>(path))?.accessToken).toBe(
    "synthetic-renewed-token",
  );
});

// Contract coverage: real Infisical acceptance is recorded separately.
const scope = {
  connection: "default",
  projectId: "synthetic-project",
  environment: "dev",
  path: "/",
};
const secretsResponse = () =>
  Response.json({ secrets: [{ secretKey: "APP_KEY", secretValue: "synthetic-value" }] });

test("key discovery requests hidden values and returns only validated names and locations", async () => {
  const { runtime } = await fixture(120_000, "/nonexistent/infisical");
  fetchSpy = spyOn(globalThis, "fetch").mockImplementation(
    responseFetch(() =>
      Response.json({
        secrets: [
          {
            secretKey: "LINEAR_API_KEY",
            secretPath: "/tools",
            secretValue: "must-not-leak",
            secretComment: "private-comment",
          },
          { secretKey: "APP_KEY", secretValue: "must-not-leak-either" },
        ],
      }),
    ),
  );
  const references = await runtime.listReferences(scope);
  expect(references).toEqual([
    { ...scope, key: "APP_KEY" },
    { ...scope, path: "/tools", key: "LINEAR_API_KEY" },
  ]);
  const url = new URL(String(fetchSpy.mock.calls[0]![0]));
  expect(url.searchParams.get("viewSecretValue")).toBe("false");
  expect(url.searchParams.get("recursive")).toBe("true");
  expect(url.searchParams.get("includeImports")).toBe("false");
  expect(JSON.stringify(references)).not.toContain("must-not-leak");
  expect(JSON.stringify(references)).not.toContain("private-comment");
});

test("key discovery rejects invalid provider paths and does not turn access denial into an empty catalog", async () => {
  const { runtime } = await fixture(120_000, "/nonexistent/infisical");
  fetchSpy = spyOn(globalThis, "fetch").mockImplementation(
    responseFetch(() =>
      Response.json({ secrets: [{ secretKey: "KEY", secretPath: "/../other" }] }),
    ),
  );
  await expect(runtime.listReferences(scope)).rejects.toThrow("Invalid Infisical secret reference");
  fetchSpy.mockImplementation(responseFetch(() => new Response(null, { status: 403 })));
  await expect(runtime.listReferences(scope)).rejects.toThrow("HTTP 403");
});

test("missing CLI falls back to the API using the stored machine token", async () => {
  const { runtime, token } = await fixture(120_000, "/nonexistent/infisical");
  fetchSpy = spyOn(globalThis, "fetch").mockImplementation(responseFetch(secretsResponse));
  expect(await runtime.list(scope)).toEqual([
    { secretKey: "APP_KEY", secretValue: "synthetic-value" },
  ]);
  expect(fetchSpy).toHaveBeenCalledTimes(1);
  const [url, options] = fetchSpy.mock.calls[0];
  expect(String(url)).toStartWith("https://provider.invalid/api/v4/secrets?");
  expect(new Headers(options?.headers).get("authorization")).toBe(`Bearer ${token.accessToken}`);
  expect((await runtime.status()).lastFreshReadAt).toBeDefined();
});

test("API fallback authenticates with configured machine credentials when the CLI is unavailable", async () => {
  const { runtime } = await fixture(-1, "/nonexistent/infisical");
  fetchSpy = spyOn(globalThis, "fetch").mockImplementation(
    Object.assign(
      async (url: Parameters<typeof fetch>[0]) =>
        String(url).endsWith("/auth/universal-auth/login")
          ? Response.json({ accessToken: "configured-machine-token", expiresIn: 3600 })
          : secretsResponse(),
      { preconnect: globalThis.fetch.preconnect },
    ),
  );
  await runtime.list(scope);
  expect(fetchSpy).toHaveBeenCalledTimes(2);
  expect(JSON.parse(String(fetchSpy.mock.calls[0][1]?.body))).toEqual({
    clientId: "synthetic-id",
    clientSecret: "synthetic-secret",
  });
  expect(new Headers(fetchSpy.mock.calls[1][1]?.headers).get("authorization")).toBe(
    "Bearer configured-machine-token",
  );
});

test("a proxy that dies after readiness falls back to the API with the same token", async () => {
  const { runtime, token } = await fixture(120_000);
  proxySpy = spyOn(runtime, "ensureProxy").mockResolvedValue("http://127.0.0.1:12345");
  await writePrivateJson(join(runtime.directory, "default.health.json"), {
    lastError: "Previous proxy outage",
  });
  fetchSpy = spyOn(globalThis, "fetch")
    .mockRejectedValueOnce(new TypeError("proxy disconnected"))
    .mockImplementation(responseFetch(secretsResponse));
  await runtime.list(scope);
  expect(fetchSpy).toHaveBeenCalledTimes(2);
  expect(String(fetchSpy.mock.calls[0][0])).toStartWith("http://127.0.0.1:12345/api/");
  expect(String(fetchSpy.mock.calls[1][0])).toStartWith("https://provider.invalid/api/");
  for (const [, options] of fetchSpy.mock.calls)
    expect(new Headers(options?.headers).get("authorization")).toBe(`Bearer ${token.accessToken}`);
  expect((await runtime.status()).lastError).toBeUndefined();
});

for (const status of [429, 502, 503]) {
  test(`HTTP ${status} from the proxy retries reads directly against the API`, async () => {
    const { runtime } = await fixture(120_000);
    proxySpy = spyOn(runtime, "ensureProxy").mockResolvedValue("http://127.0.0.1:12345");
    fetchSpy = spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(new Response(null, { status }))
      .mockImplementation(responseFetch(secretsResponse));
    await runtime.list(scope);
    expect(fetchSpy).toHaveBeenCalledTimes(2);
    expect(String(fetchSpy.mock.calls[1][0])).toStartWith("https://provider.invalid/api/");
  });
}

test("a warm native cache still serves reads without a cloud request", async () => {
  const { runtime } = await fixture(120_000);
  proxySpy = spyOn(runtime, "ensureProxy").mockResolvedValue("http://127.0.0.1:12345");
  fetchSpy = spyOn(globalThis, "fetch").mockImplementation(responseFetch(secretsResponse));
  await runtime.list(scope);
  expect(fetchSpy).toHaveBeenCalledTimes(1);
  expect(String(fetchSpy.mock.calls[0][0])).toStartWith("http://127.0.0.1:12345/api/");
});

for (const status of [400, 403, 404]) {
  test(`HTTP ${status} is not bypassed through cloud fallback`, async () => {
    const { runtime } = await fixture(120_000);
    proxySpy = spyOn(runtime, "ensureProxy").mockResolvedValue("http://127.0.0.1:12345");
    fetchSpy = spyOn(globalThis, "fetch").mockImplementation(
      responseFetch(() => new Response(null, { status })),
    );
    await expect(runtime.list(scope)).rejects.toThrow(`HTTP ${status}`);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });
}

test("proxy authentication denial renews only the configured machine token once", async () => {
  const { runtime } = await fixture(120_000);
  proxySpy = spyOn(runtime, "ensureProxy").mockResolvedValue("http://127.0.0.1:12345");
  fetchSpy = spyOn(globalThis, "fetch")
    .mockResolvedValueOnce(new Response(null, { status: 401 }))
    .mockResolvedValueOnce(
      Response.json({ accessToken: "synthetic-renewed-token", expiresIn: 3600 }),
    )
    .mockResolvedValueOnce(new Response(null, { status: 401 }));
  await expect(runtime.list(scope)).rejects.toThrow("HTTP 401");
  expect(fetchSpy).toHaveBeenCalledTimes(3);
  expect(String(fetchSpy.mock.calls[1][0])).toBe(
    "https://provider.invalid/api/v1/auth/universal-auth/login",
  );
  expect(JSON.parse(String(fetchSpy.mock.calls[1][1]?.body))).toEqual({
    clientId: "synthetic-id",
    clientSecret: "synthetic-secret",
  });
  expect(String(fetchSpy.mock.calls[2][0])).toStartWith("http://127.0.0.1:12345/api/");
  expect(new Headers(fetchSpy.mock.calls[2][1]?.headers).get("authorization")).toBe(
    "Bearer synthetic-renewed-token",
  );
});

test("fresh reads bypass the CLI entirely", async () => {
  const { runtime } = await fixture(120_000);
  proxySpy = spyOn(runtime, "ensureProxy");
  fetchSpy = spyOn(globalThis, "fetch").mockImplementation(responseFetch(secretsResponse));
  await runtime.list(scope, true);
  expect(proxySpy).not.toHaveBeenCalled();
  expect(String(fetchSpy.mock.calls[0][0])).toStartWith("https://provider.invalid/api/");
});

test("proxy state permission errors fail closed instead of being treated as CLI unavailability", async () => {
  const { runtime } = await fixture(120_000);
  const path = join(runtime.directory, "default.proxy.json");
  await writePrivateJson(path, {
    pid: process.pid,
    port: 12345,
    siteUrl: "https://provider.invalid",
  });
  await chmod(path, 0o644);
  fetchSpy = spyOn(globalThis, "fetch").mockImplementation(responseFetch(secretsResponse));
  await expect(runtime.list(scope)).rejects.toThrow("owner-only");
  expect(fetchSpy).not.toHaveBeenCalled();
});

test("an interrupted mutation is never replayed directly against the API", async () => {
  const { runtime } = await fixture(120_000);
  proxySpy = spyOn(runtime, "ensureProxy").mockResolvedValue("http://127.0.0.1:12345");
  fetchSpy = spyOn(globalThis, "fetch").mockRejectedValue(new TypeError("proxy disconnected"));
  await expect(runtime.write({ ...scope, key: "APP_KEY" }, "synthetic-new-value")).rejects.toThrow(
    "Infisical API unavailable",
  );
  expect(fetchSpy).toHaveBeenCalledTimes(1);
});

test("refresh clears cache state without requiring the CLI to restart", async () => {
  const { runtime } = await fixture(120_000, "/nonexistent/infisical");
  proxySpy = spyOn(runtime, "ensureProxy");
  fetchSpy = spyOn(globalThis, "fetch").mockImplementation(
    responseFetch(() => Response.json({ accessToken: "synthetic-renewed-token", expiresIn: 3600 })),
  );
  expect(await runtime.refresh()).toMatchObject({ cache: "cleared", proxy: "stopped" });
  expect(proxySpy).not.toHaveBeenCalled();
});

test("API and cold cache unavailability report an actionable redacted error", async () => {
  const { runtime } = await fixture(120_000, "/nonexistent/infisical");
  fetchSpy = spyOn(globalThis, "fetch").mockRejectedValue(new TypeError("sensitive-provider-data"));
  await expect(runtime.list(scope)).rejects.toThrow(
    "Infisical API unavailable. No usable cached response remains",
  );
  expect(fetchSpy).toHaveBeenCalledTimes(1);
  expect((await runtime.status()).lastError).toBe("Infisical connection unavailable.");
});
