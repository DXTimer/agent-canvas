import { randomUUID } from "node:crypto";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, realpathSync, statSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { dlopen, ptr } from "bun:ffi";
import { commandPath } from "../system/commands";

export type SecretFields = Record<string, string>;

export type CredentialBackendKind =
  | "macos_keychain"
  | "linux_secret_service"
  | "infisical"
  | "encrypted_vault";

export type CredentialBackendProfile = {
  id: string;
  kind: CredentialBackendKind;
  location: "device" | "remote" | "daemon";
  hostBinding: "required" | "permitted" | "none";
  onlineRequired: boolean;
  bootstrap:
    | "device_store"
    | "workload_identity"
    | "device_secret"
    | "human_session"
    | "hardware_key"
    | "operator_supplied";
  capabilities: Array<"put" | "read" | "delete" | "version" | "lease" | "rotate">;
};

export type CredentialBrokerStatus = {
  backend: CredentialBackendKind;
  available: boolean;
  hostBound: boolean;
  portable: boolean;
  reason?: string;
  defaultProfileId?: string;
  profiles?: Array<
    CredentialBackendProfile & {
      available: boolean;
      reason?: string;
    }
  >;
};

export type HostCredentialBroker = {
  status(): CredentialBrokerStatus;
  allocateRef(profileId?: string): string;
  put(secretRef: string, fields: SecretFields): void;
  read(secretRef: string): SecretFields;
  delete(secretRef: string): void;
  profile?(): CredentialBackendProfile;
  profiles?(): CredentialBackendProfile[];
  ownsRef?(secretRef: string): boolean;
  profileIdForRef?(secretRef: string): string;
};

type NativeOperations = {
  put(service: Uint8Array, account: Uint8Array, secret: Uint8Array): void;
  get(service: Uint8Array, account: Uint8Array): string;
  delete(service: Uint8Array, account: Uint8Array): void;
};

type BrokerOptions = {
  hostId: string;
  libraryPath?: string;
  secretToolPath?: string;
  requireCompiledIdentity?: boolean;
  native?: NativeOperations;
  compiledIdentity?: boolean;
  platform?: NodeJS.Platform;
  runSecretTool?: SecretToolRunner;
};

type SecretToolResult = {
  status: number | null;
  stdout: Uint8Array;
  stderr: Uint8Array;
  error?: Error;
};

type SecretToolRunner = (
  path: string,
  args: string[],
  input?: Uint8Array,
  env?: NodeJS.ProcessEnv,
) => SecretToolResult;

export type HostCredentialChildResult = {
  status: number | null;
  stdout?: string | Uint8Array | null;
  error?: (Error & { code?: string }) | undefined;
  signal?: string | null;
};

type CredentialChildRunner = (
  executable: string,
  args: string[],
  options: {
    cwd: string;
    env: NodeJS.ProcessEnv;
    stdio: ["ignore", "pipe", "pipe"];
    encoding: "utf8";
    timeout: number;
    killSignal: "SIGKILL";
    maxBuffer: number;
  },
) => HostCredentialChildResult;

const MAX_SECRET_BYTES = 256 * 1024;
const HOST_CREDENTIAL_RESOLUTION_ARG = "--resolve-host-credential";
// The resolver child must finish its own bounded lookup and reap its helper
// before the parent resolver timeout is allowed to terminate it.
const HOST_CREDENTIAL_LOOKUP_TIMEOUT_MS = 750;
const HOST_CREDENTIAL_RESOLUTION_TIMEOUT_MS = 1_500;
const HOST_CREDENTIAL_RESOLUTION_CLEANUP_GRACE_MS = 250;

export type HostCredentialResolution = {
  fields?: SecretFields;
  reason?: string;
};

export function resolveHostCredentialReferenceWithTimeout(input: {
  hostId: string;
  secretRef: string;
  timeoutMs?: number;
  runChild?: CredentialChildRunner;
}): HostCredentialResolution {
  if (!isCompiledDaemonIdentity())
    return {
      reason: "Persistent credentials require the compiled Agent Canvas daemon identity.",
    };
  const timeoutMs = Math.max(
    HOST_CREDENTIAL_LOOKUP_TIMEOUT_MS + HOST_CREDENTIAL_RESOLUTION_CLEANUP_GRACE_MS,
    Math.min(input.timeoutMs ?? HOST_CREDENTIAL_RESOLUTION_TIMEOUT_MS, 10_000),
  );
  const args = isCompiledDaemonIdentity()
    ? [HOST_CREDENTIAL_RESOLUTION_ARG, input.hostId, input.secretRef]
    : [process.argv[1] ?? "", HOST_CREDENTIAL_RESOLUTION_ARG, input.hostId, input.secretRef];
  const runChild =
    input.runChild ??
    ((executable, childArgs, options) => spawnSync(executable, childArgs, options));
  try {
    const result = runChild(process.execPath, args, {
      cwd: process.cwd(),
      env: { ...process.env },
      stdio: ["ignore", "pipe", "pipe"],
      encoding: "utf8",
      timeout: timeoutMs,
      killSignal: "SIGKILL",
      maxBuffer: MAX_SECRET_BYTES + 4_096,
    });
    return parseHostCredentialChildResult(result);
  } catch {
    return { reason: "Host credential broker returned no usable credential." };
  }
}

/**
 * Resolve a host credential without blocking the daemon event loop. The
 * compiled child performs the native lookup and its own bounded helper-group
 * cleanup before the parent timeout is allowed to kill it.
 */
export async function resolveHostCredentialReferenceWithTimeoutAsync(input: {
  hostId: string;
  secretRef: string;
  timeoutMs?: number;
}): Promise<HostCredentialResolution> {
  if (!isCompiledDaemonIdentity())
    return {
      reason: "Persistent credentials require the compiled Agent Canvas daemon identity.",
    };
  const timeoutMs = Math.max(
    HOST_CREDENTIAL_LOOKUP_TIMEOUT_MS + HOST_CREDENTIAL_RESOLUTION_CLEANUP_GRACE_MS,
    Math.min(input.timeoutMs ?? HOST_CREDENTIAL_RESOLUTION_TIMEOUT_MS, 10_000),
  );
  const child = spawn(
    process.execPath,
    [HOST_CREDENTIAL_RESOLUTION_ARG, input.hostId, input.secretRef],
    {
      cwd: process.cwd(),
      env: { ...process.env },
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  const stdout: Buffer[] = [];
  let outputBytes = 0;
  let outputTooLarge = false;
  let timedOut = false;
  let settled = false;
  const terminate = () => {
    if (!settled) child.kill("SIGKILL");
  };
  const collect = (chunk: Buffer) => {
    outputBytes += chunk.byteLength;
    if (outputBytes > MAX_SECRET_BYTES + 4_096) {
      outputTooLarge = true;
      terminate();
      return;
    }
    stdout.push(Buffer.from(chunk));
  };
  child.stdout?.on("data", collect);
  child.stderr?.resume();
  const timer = setTimeout(() => {
    timedOut = true;
    terminate();
  }, timeoutMs);
  try {
    const result = await new Promise<HostCredentialChildResult>((resolve, reject) => {
      child.once("error", reject);
      child.once("close", (status, signal) => {
        settled = true;
        resolve({ status, signal, stdout: Buffer.concat(stdout) });
      });
    });
    if (timedOut) return { reason: "Host credential broker lookup timed out." };
    if (outputTooLarge) return { reason: "Host credential broker returned no usable credential." };
    return parseHostCredentialChildResult(result);
  } catch {
    return { reason: "Host credential broker returned no usable credential." };
  } finally {
    clearTimeout(timer);
    if (!settled) terminate();
  }
}

export function parseHostCredentialChildResult(
  result: HostCredentialChildResult,
): HostCredentialResolution {
  const childError = result.error as (Error & { code?: string }) | undefined;
  if (childError?.code === "ETIMEDOUT" || result.signal === "SIGKILL")
    return { reason: "Host credential broker lookup timed out." };
  if (childError || result.status !== 0)
    return { reason: "Host credential broker lookup is unavailable." };
  try {
    const parsed = JSON.parse(
      typeof result.stdout === "string"
        ? result.stdout
        : Buffer.from(result.stdout ?? new Uint8Array()).toString("utf8"),
    ) as unknown;
    validateSecretFields(parsed);
    return { fields: parsed };
  } catch {
    return { reason: "Host credential broker returned no usable credential." };
  }
}

/** Handle the isolated compiled-daemon credential probe before normal startup. */
export async function runHostCredentialResolutionChild(): Promise<boolean> {
  const argumentIndex = process.argv.indexOf(HOST_CREDENTIAL_RESOLUTION_ARG);
  if (argumentIndex < 0) return false;
  const hostId = process.argv[argumentIndex + 1];
  const secretRef = process.argv[argumentIndex + 2];
  try {
    if (!hostId || !secretRef) throw new Error("Credential probe arguments are incomplete.");
    const broker = createHostCredentialBroker({ hostId });
    validateHostCredentialProbe(broker, secretRef);
    const fields =
      process.platform === "darwin"
        ? await readMacKeychainReference(hostId, secretRef)
        : broker.read(secretRef);
    process.stdout.write(JSON.stringify(fields));
    process.exit(0);
  } catch {
    process.exit(1);
  }
}

export function validateHostCredentialProbe(broker: HostCredentialBroker, secretRef: string): void {
  if (!broker.status().available)
    throw new Error("Persistent credentials require the compiled Agent Canvas daemon identity.");
  if (!broker.ownsRef?.(secretRef))
    throw new Error("Credential reference belongs to another broker or host.");
}

async function readMacKeychainReference(hostId: string, secretRef: string): Promise<SecretFields> {
  const prefix = `keychain:v1:${hostId}:`;
  if (!secretRef.startsWith(prefix))
    throw new Error("Credential reference belongs to another host.");
  const account = secretRef.slice(prefix.length);
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(account))
    throw new Error("Credential reference is malformed.");
  const service = `com.simplyq.agent-canvas.integrations.${hostId}`;
  const result = await runMacSecurityCommand(
    ["find-generic-password", "-s", service, "-a", account, "-w"],
    HOST_CREDENTIAL_LOOKUP_TIMEOUT_MS,
  );
  if (result.status !== 0) throw new Error("Keychain lookup failed.");
  const fields = JSON.parse(result.stdout) as unknown;
  validateSecretFields(fields);
  return fields;
}

async function runMacSecurityCommand(args: string[], timeoutMs: number) {
  const child = spawn("/usr/bin/security", args, {
    shell: false,
    detached: true,
    stdio: ["ignore", "pipe", "pipe"],
  });
  const stdout: Buffer[] = [];
  const stderr: Buffer[] = [];
  let outputBytes = 0;
  let timedOut = false;
  let outputTooLarge = false;
  let settled = false;
  let groupTerminated = false;

  const signalGroup = (signal: NodeJS.Signals) => {
    if (!child.pid) return;
    try {
      process.kill(-child.pid, signal);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== "ESRCH" && code !== "EPERM") throw error;
    }
  };
  const terminate = () => {
    if (!groupTerminated) {
      groupTerminated = true;
      signalGroup("SIGKILL");
    }
    if (!settled) child.kill("SIGKILL");
  };
  const collect = (target: Buffer[], chunk: Buffer) => {
    outputBytes += chunk.byteLength;
    if (outputBytes > MAX_SECRET_BYTES + 4_096) {
      outputTooLarge = true;
      terminate();
      return;
    }
    target.push(Buffer.from(chunk));
  };
  child.stdout?.on("data", (chunk: Buffer) => collect(stdout, chunk));
  child.stderr?.on("data", (chunk: Buffer) => collect(stderr, chunk));
  const timer = setTimeout(() => {
    timedOut = true;
    terminate();
  }, timeoutMs);
  try {
    const result = await new Promise<{ status: number | null; signal: NodeJS.Signals | null }>(
      (resolve, reject) => {
        child.once("error", reject);
        child.once("close", (status, signal) => {
          // Kill any helper that survived the leader. This runs while the
          // detached group still belongs to this child, before final cleanup
          // can observe a reused process-group id.
          terminate();
          settled = true;
          resolve({ status, signal });
        });
      },
    );
    if (timedOut) throw new Error("Keychain lookup timed out.");
    if (outputTooLarge) throw new Error("Keychain lookup returned an oversized result.");
    return {
      ...result,
      stdout: Buffer.concat(stdout).toString("utf8"),
      stderr: Buffer.concat(stderr).toString("utf8"),
    };
  } finally {
    clearTimeout(timer);
    // A successful security leader can still leave helpers behind. Reap the
    // complete owned process group before this isolated child exits.
    terminate();
  }
}

export function createHostCredentialBroker(options: BrokerOptions): HostCredentialBroker {
  if (!/^[a-zA-Z0-9._-]{1,128}$/.test(options.hostId)) {
    throw new Error("Credential broker host id is invalid.");
  }
  const platform = options.platform ?? process.platform;
  const backend = platform === "linux" ? "linux_secret_service" : "macos_keychain";
  const service = `com.simplyq.agent-canvas.integrations.${options.hostId}`;
  const refPrefix = `${backend === "macos_keychain" ? "keychain" : "secret-service"}:v1:${options.hostId}:`;
  const compiledIdentity = options.compiledIdentity ?? isCompiledDaemonIdentity();
  const requireCompiledIdentity = options.requireCompiledIdentity ?? true;
  let native: NativeOperations | undefined = options.native;
  let unavailableReason: string | undefined;

  if (platform !== "darwin" && platform !== "linux" && !native) {
    unavailableReason = `No supported host credential broker is available on ${platform}.`;
  } else if (requireCompiledIdentity && !compiledIdentity) {
    unavailableReason =
      "Persistent credentials require the compiled Agent Canvas daemon identity; the development runtime is denied.";
  } else if (!native) {
    try {
      native =
        platform === "darwin"
          ? loadMacKeychain(options.libraryPath)
          : loadLinuxSecretService(options.secretToolPath, options.runSecretTool);
    } catch (error) {
      unavailableReason = error instanceof Error ? error.message : String(error);
    }
  }

  const requireNative = () => {
    if (requireCompiledIdentity && !compiledIdentity)
      throw new Error(
        unavailableReason ??
          "Persistent credentials require the compiled Agent Canvas daemon identity.",
      );
    if (!native) throw new Error(unavailableReason ?? "Host credential broker is unavailable.");
    return native;
  };

  const accountFromRef = (secretRef: string) => {
    if (!secretRef.startsWith(refPrefix)) {
      throw new Error("Credential reference belongs to another broker or host.");
    }
    const account = secretRef.slice(refPrefix.length);
    if (
      !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(account)
    ) {
      throw new Error("Credential reference is malformed.");
    }
    return account;
  };

  return {
    status: () => ({
      backend,
      available: Boolean(native) && !(requireCompiledIdentity && !compiledIdentity),
      hostBound: true,
      portable: false,
      reason: unavailableReason,
    }),
    profile: () => ({
      id: "device-default",
      kind: backend,
      location: "device",
      hostBinding: "required",
      onlineRequired: false,
      bootstrap: "device_store",
      capabilities: ["put", "read", "delete"],
    }),
    profiles: () => [
      {
        id: "device-default",
        kind: backend,
        location: "device",
        hostBinding: "required",
        onlineRequired: false,
        bootstrap: "device_store",
        capabilities: ["put", "read", "delete"],
      },
    ],
    ownsRef: (secretRef) => secretRef.startsWith(refPrefix),
    profileIdForRef(secretRef) {
      accountFromRef(secretRef);
      return "device-default";
    },
    allocateRef() {
      return `${refPrefix}${randomUUID()}`;
    },
    put(secretRef, fields) {
      validateSecretFields(fields);
      const json = JSON.stringify(fields);
      const secret = Buffer.from(json, "utf8");
      if (secret.byteLength > MAX_SECRET_BYTES) throw new Error("Credential payload is too large.");
      const account = accountFromRef(secretRef);
      try {
        requireNative().put(cString(service), cString(account), secret);
      } finally {
        secret.fill(0);
      }
    },
    read(secretRef) {
      const account = accountFromRef(secretRef);
      const json = requireNative().get(cString(service), cString(account));
      const parsed = JSON.parse(json) as unknown;
      validateSecretFields(parsed);
      return parsed;
    },
    delete(secretRef) {
      requireNative().delete(cString(service), cString(accountFromRef(secretRef)));
    },
  };
}

function loadLinuxSecretService(
  configuredPath?: string,
  injectedRunner?: SecretToolRunner,
): NativeOperations {
  const run = injectedRunner ?? defaultSecretToolRunner;
  const candidate = configuredPath || commandPath("secret-tool");
  if (!candidate || !candidate.startsWith("/") || (!injectedRunner && !existsSync(candidate))) {
    throw new Error(
      "Linux Secret Service requires the secret-tool executable from libsecret-tools.",
    );
  }
  const executable = injectedRunner ? candidate : trustedSecretToolPath(candidate);
  const invoke = (args: string[], input?: Uint8Array) => {
    const result = run(executable, args, input, secretToolEnvironment());
    if (result.error || result.status !== 0) {
      const detail = decodeBoundedToolError(result.stderr);
      const message =
        detail || result.error?.message || `secret-tool status ${String(result.status)}`;
      result.stdout.fill(0);
      result.stderr.fill(0);
      throw new Error(`Host credential broker failed: ${message}`);
    }
    if (result.stdout.byteLength > MAX_SECRET_BYTES + 2) {
      result.stdout.fill(0);
      result.stderr.fill(0);
      throw new Error("Host credential broker returned an oversized credential payload.");
    }
    const output = Buffer.from(result.stdout);
    result.stdout.fill(0);
    result.stderr.fill(0);
    return output;
  };
  return {
    put(service, account, secret) {
      const output = invoke(
        [
          "store",
          "--label",
          "Agent Canvas integration credential",
          "service",
          decodeCString(service),
          "account",
          decodeCString(account),
        ],
        secret,
      );
      output.fill(0);
    },
    get(service, account) {
      const output = invoke([
        "lookup",
        "service",
        decodeCString(service),
        "account",
        decodeCString(account),
      ]);
      try {
        return output.toString("utf8").replace(/\r?\n$/, "");
      } finally {
        output.fill(0);
      }
    },
    delete(service, account) {
      const output = invoke([
        "clear",
        "service",
        decodeCString(service),
        "account",
        decodeCString(account),
      ]);
      output.fill(0);
    },
  };
}

function defaultSecretToolRunner(
  path: string,
  args: string[],
  input?: Uint8Array,
  env?: NodeJS.ProcessEnv,
): SecretToolResult {
  const result = spawnSync(path, args, {
    input,
    env,
    stdio: ["pipe", "pipe", "pipe"],
    maxBuffer: MAX_SECRET_BYTES + 4_096,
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

function secretToolEnvironment(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const key of [
    "DBUS_SESSION_BUS_ADDRESS",
    "DISPLAY",
    "HOME",
    "LANG",
    "LC_ALL",
    "WAYLAND_DISPLAY",
    "XDG_RUNTIME_DIR",
  ]) {
    if (process.env[key] !== undefined) env[key] = process.env[key];
  }
  return env;
}

function trustedSecretToolPath(path: string) {
  const realPath = realpathSync(path);
  const stat = statSync(realPath);
  if (!stat.isFile() || stat.uid !== 0 || (stat.mode & 0o022) !== 0) {
    throw new Error(
      "Linux Secret Service requires a root-owned secret-tool executable that is not group/world writable.",
    );
  }
  return realPath;
}

function decodeBoundedToolError(value: Uint8Array) {
  return Buffer.from(value.subarray(0, 1_024)).toString("utf8").trim();
}

function isCompiledDaemonIdentity() {
  // Bun's standalone module loader gives bundled code an intrinsic /$bunfs
  // origin. Ordinary Bun importing this TS module gets a workspace file URL;
  // mutable Bun.embeddedFiles and copied executable bytes cannot change the
  // module's own import origin.
  return import.meta.url.startsWith("file:///$bunfs/");
}

function defaultLibraryPath() {
  if (isCompiledDaemonIdentity()) {
    return resolve(dirname(process.execPath), "libagent_canvas_keychain.dylib");
  }
  return resolve(process.cwd(), "dist/libagent_canvas_keychain.dylib");
}

function loadMacKeychain(libraryPath = defaultLibraryPath()): NativeOperations {
  if (!existsSync(libraryPath)) {
    throw new Error(`macOS Keychain broker library is unavailable beside the daemon.`);
  }
  const library = dlopen(libraryPath, {
    ac_keychain_put: {
      args: ["ptr", "ptr", "ptr", "u64", "ptr", "u64"],
      returns: "i32",
    },
    ac_keychain_get: {
      args: ["ptr", "ptr", "ptr", "u64", "ptr", "u64"],
      returns: "i32",
    },
    ac_keychain_delete: {
      args: ["ptr", "ptr", "ptr", "u64"],
      returns: "i32",
    },
  });
  const error = Buffer.alloc(1024);
  const invoke = (work: () => number) => {
    error.fill(0);
    const status = work();
    if (status !== 0) {
      const message = decodeCString(error) || `Keychain status ${status}`;
      throw new Error(`Host credential broker failed: ${message}`);
    }
  };
  return {
    put(service, account, secret) {
      invoke(() =>
        library.symbols.ac_keychain_put(
          ptr(service),
          ptr(account),
          ptr(secret),
          secret.byteLength,
          ptr(error),
          error.byteLength,
        ),
      );
    },
    get(service, account) {
      const output = Buffer.alloc(MAX_SECRET_BYTES + 1);
      try {
        invoke(() =>
          library.symbols.ac_keychain_get(
            ptr(service),
            ptr(account),
            ptr(output),
            output.byteLength,
            ptr(error),
            error.byteLength,
          ),
        );
        return decodeCString(output);
      } finally {
        output.fill(0);
      }
    },
    delete(service, account) {
      invoke(() =>
        library.symbols.ac_keychain_delete(
          ptr(service),
          ptr(account),
          ptr(error),
          error.byteLength,
        ),
      );
    },
  };
}

function cString(value: string) {
  return Buffer.from(`${value}\0`, "utf8");
}

function decodeCString(buffer: Uint8Array) {
  const end = buffer.indexOf(0);
  return Buffer.from(buffer.subarray(0, end < 0 ? buffer.length : end)).toString("utf8");
}

export function validateSecretFields(value: unknown): asserts value is SecretFields {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("Credential payload must be an object.");
  }
  const entries = Object.entries(value);
  if (entries.length === 0) throw new Error("Credential payload is empty.");
  for (const [field, secret] of entries) {
    if (!/^[a-zA-Z0-9_.-]{1,128}$/.test(field) || typeof secret !== "string" || !secret) {
      throw new Error("Credential payload contains an invalid field.");
    }
  }
}
