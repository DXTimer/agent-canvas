import { describe, expect, test } from "bun:test";
import {
  createHostCredentialBroker,
  parseHostCredentialChildResult,
  resolveHostCredentialReferenceWithTimeout,
  validateHostCredentialProbe,
} from "./credential-broker";

describe("host credential broker contract", () => {
  test("returns only an opaque host-bound reference and clears the write buffer", () => {
    const stored = new Map<string, string>();
    let writeBuffer: Uint8Array | undefined;
    const broker = createHostCredentialBroker({
      hostId: "host-1",
      platform: "darwin",
      compiledIdentity: true,
      native: {
        put(_service, account, secret) {
          writeBuffer = secret;
          stored.set(text(account), text(secret));
        },
        get(_service, account) {
          return stored.get(text(account))!;
        },
        delete(_service, account) {
          stored.delete(text(account));
        },
      },
    });

    const ref = broker.allocateRef();
    broker.put(ref, { token: "provider-secret" });
    expect(ref).toMatch(/^keychain:v1:host-1:[0-9a-f-]{36}$/);
    expect(ref).not.toContain("provider-secret");
    expect(writeBuffer?.every((byte) => byte === 0)).toBe(true);
    expect(broker.read(ref)).toEqual({ token: "provider-secret" });
    broker.delete(ref);
    expect(() => broker.read(ref)).toThrow();
  });

  test("fails closed outside the compiled identity and rejects foreign references", () => {
    const unavailable = createHostCredentialBroker({
      hostId: "host-1",
      platform: "darwin",
      compiledIdentity: false,
    });
    expect(unavailable.status()).toMatchObject({
      available: false,
      hostBound: true,
      portable: false,
    });
    expect(() => unavailable.put(unavailable.allocateRef(), { token: "provider-secret" })).toThrow(
      "compiled",
    );

    const available = createHostCredentialBroker({
      hostId: "host-1",
      platform: "darwin",
      compiledIdentity: true,
      native: {
        put() {},
        get() {
          return "{}";
        },
        delete() {},
      },
    });
    expect(() => available.read("keychain:v1:host-2:00000000-0000-0000-0000-000000000000")).toThrow(
      "another broker or host",
    );
  });

  test("uses Linux Secret Service with stdin-only writes and host-bound opaque references", () => {
    const stored = new Map<string, Buffer>();
    let writeBuffer: Uint8Array | undefined;
    let helperEnvironment: NodeJS.ProcessEnv | undefined;
    const calls: string[][] = [];
    const broker = createHostCredentialBroker({
      hostId: "worker-1",
      platform: "linux",
      compiledIdentity: true,
      secretToolPath: "/usr/bin/secret-tool",
      runSecretTool(_path, args, input, env) {
        calls.push([...args]);
        helperEnvironment = env;
        const service = args[args.indexOf("service") + 1];
        const account = args[args.indexOf("account") + 1];
        const key = `${service}:${account}`;
        if (args[0] === "store") {
          writeBuffer = input;
          stored.set(key, Buffer.from(input!));
          return result();
        }
        if (args[0] === "lookup") {
          const value = stored.get(key);
          return value ? result(Buffer.concat([value, Buffer.from("\n")])) : result(undefined, 1);
        }
        stored.delete(key);
        return result();
      },
    });

    expect(broker.status()).toEqual({
      backend: "linux_secret_service",
      available: true,
      hostBound: true,
      portable: false,
      reason: undefined,
    });
    const ref = broker.allocateRef();
    expect(ref).toMatch(/^secret-service:v1:worker-1:[0-9a-f-]{36}$/);
    broker.put(ref, { token: "linux-provider-secret" });
    expect(writeBuffer?.every((byte) => byte === 0)).toBe(true);
    expect(calls[0]).not.toContain("linux-provider-secret");
    expect(helperEnvironment?.AGENT_CANVAS_V2_POSTGRES_PASSWORD).toBeUndefined();
    expect(helperEnvironment?.PATH).toBeUndefined();
    expect(broker.read(ref)).toEqual({ token: "linux-provider-secret" });
    broker.delete(ref);
    expect(() => broker.read(ref)).toThrow("Host credential broker failed");
  });

  test("reports a missing Linux Secret Service client without falling back to files", () => {
    const broker = createHostCredentialBroker({
      hostId: "worker-1",
      platform: "linux",
      compiledIdentity: true,
      secretToolPath: "relative-secret-tool",
    });

    expect(broker.status()).toMatchObject({
      backend: "linux_secret_service",
      available: false,
      hostBound: true,
      portable: false,
    });
    expect(broker.status().reason).toContain("secret-tool");
  });

  test("rejects unsafe host ids before constructing broker attributes", () => {
    expect(() =>
      createHostCredentialBroker({
        hostId: "worker/../../foreign",
        platform: "linux",
        compiledIdentity: true,
        native: { put() {}, get: () => "{}", delete() {} },
      }),
    ).toThrow("host id");
  });

  test("bounds isolated resolution and fails closed for invalid or timed-out children", () => {
    const valid = parseHostCredentialChildResult({
      status: 0,
      stdout: JSON.stringify({ secret: "lifecycle-secret" }),
    });
    expect(valid).toEqual({ fields: { secret: "lifecycle-secret" } });

    const invalid = parseHostCredentialChildResult({ status: 0, stdout: "not-json" });
    expect(invalid.reason).toContain("no usable credential");

    const timedOut = parseHostCredentialChildResult({
      status: null,
      error: Object.assign(new Error("timed out"), { code: "ETIMEDOUT" }),
    });
    expect(timedOut.reason).toContain("timed out");
  });

  test("denies development and host-mismatched credential probes without reading", () => {
    const ref = "keychain:v1:host-1:00000000-0000-4000-8000-000000000000";
    let invoked = false;
    const development = resolveHostCredentialReferenceWithTimeout({
      hostId: "host-1",
      secretRef: ref,
      runChild: () => {
        invoked = true;
        return { status: 0, stdout: JSON.stringify({ secret: "must-not-read" }) };
      },
    });
    expect(development.fields).toBeUndefined();
    expect(development.reason).toContain("compiled Agent Canvas daemon identity");
    expect(invoked).toBe(false);

    const unavailable = createHostCredentialBroker({
      hostId: "host-1",
      compiledIdentity: false,
      native: { put() {}, get: () => JSON.stringify({ secret: "must-not-read" }), delete() {} },
    });
    expect(() => validateHostCredentialProbe(unavailable, ref)).toThrow("compiled Agent Canvas");

    const compiled = createHostCredentialBroker({
      hostId: "host-1",
      compiledIdentity: true,
      native: { put() {}, get: () => JSON.stringify({ secret: "must-not-read" }), delete() {} },
    });
    expect(() => validateHostCredentialProbe(compiled, ref.replace("host-1", "host-2"))).toThrow(
      "another broker or host",
    );
  });
});

function result(stdout?: Uint8Array, status = 0) {
  return {
    status,
    stdout: stdout ?? Buffer.alloc(0),
    stderr: Buffer.alloc(0),
  };
}

function text(value: Uint8Array) {
  const end = value.indexOf(0);
  return Buffer.from(value.subarray(0, end < 0 ? value.length : end)).toString("utf8");
}
