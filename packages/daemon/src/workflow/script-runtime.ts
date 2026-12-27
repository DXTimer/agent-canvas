import { createHash, randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import {
  mkdir,
  mkdtemp,
  writeFile,
  readFile,
  lstat,
  realpath,
  rm,
  rename,
  symlink,
} from "node:fs/promises";
import { join, isAbsolute, delimiter, dirname } from "node:path";
import { constants as fsConstants } from "node:fs";
import { access } from "node:fs/promises";
import {
  workflowScriptEnvironmentSchema,
  workflowScriptReferenceSchema,
  workflowScriptCredentialSchema,
  type WorkflowScriptCredential,
  type WorkflowScriptEnvironment,
  type WorkflowScriptReference,
  type WorkflowAgentAuthority,
} from "@agent-canvas/shared";
import type { createContentStore } from "../external-data/content-store";
import {
  primitiveDigest,
  primitiveJson,
  WorkflowPrimitiveError,
  type WorkflowPrimitivesDatabase,
} from "./primitives-store";
import {
  createScriptPrimitiveBridge,
  WORKFLOW_PRIMITIVE_CLI,
  WORKFLOW_TYPESCRIPT_HELPER,
  WORKFLOW_PYTHON_HELPER,
} from "./script-primitive-bridge";
import { createScriptSecretRedactor } from "./script-secret-redaction";

type BlobStore = Pick<ReturnType<typeof createContentStore>, "putBytes" | "blobPath" | "verify">;
type Row = Record<string, unknown>;
export type WorkflowScriptResult = {
  status: "succeeded" | "failed" | "cancelled" | "unknown_completion";
  outputs?: Record<string, unknown>;
  exitCode: number | null;
  stdout: string;
  stderr: string;
  /** Complete streams are retained as immutable managed chunks; inline text is a preview. */
  logExecutionId?: string;
  timedOut: boolean;
  outputLimitExceeded: boolean;
  error?: string;
};
export type WorkflowScriptExecutionRequest = {
  id: string;
  runId?: string;
  stepId?: string;
  attemptFence: string;
  script: WorkflowScriptReference;
  environment: { id: string; version: number };
  inputs: Record<string, unknown>;
  authority?: WorkflowAgentAuthority;
  credentials?: WorkflowScriptCredential[];
  /** Set by the schedule worker, never by script input. */
  schedule?: { workflowId: string; id: string };
  /** Trusted check service only; every file is a verified immutable managed asset. */
  checkAssets?: Array<{ name: string; reference: WorkflowScriptReference }>;
};
const bytesDigest = (value: Uint8Array) =>
  `sha256:${createHash("sha256").update(value).digest("hex")}`;
const safeEnvironment = () => ({
  PATH: process.env.PATH ?? "/usr/bin:/bin",
  LANG: "C.UTF-8",
  TZ: "UTC",
});

async function executablePath(command: string) {
  const candidates = isAbsolute(command)
    ? [command]
    : (process.env.PATH ?? "/usr/bin:/bin").split(delimiter).map((path) => join(path, command));
  for (const candidate of candidates) {
    try {
      await access(candidate, fsConstants.X_OK);
      return candidate;
    } catch {
      /* Preserve argv0 for multicall executables such as Docker. */
    }
  }
  throw new WorkflowPrimitiveError("unknown", `Required executable ${command} is unavailable.`);
}

export function createWorkflowScriptRuntime({
  db,
  blobs,
  dataDir,
  now = () => new Date().toISOString(),
  primitiveOperation,
  assertAttemptActive,
  resolveCredential,
}: {
  db: WorkflowPrimitivesDatabase;
  blobs: BlobStore;
  dataDir: string;
  now?: () => string;
  primitiveOperation?: (
    execution: WorkflowScriptExecutionRequest,
    operation: string,
    request: Record<string, unknown>,
  ) => Promise<unknown>;
  /** Trusted composition rechecks ownership after preparation and immediately before spawn. */
  assertAttemptActive?: (execution: WorkflowScriptExecutionRequest) => void;
  resolveCredential?: (reference: WorkflowScriptCredential) => Promise<string>;
}) {
  const active = new Map<string, AbortController>();
  const preparing = new Map<string, Promise<string>>();
  const root = join(dataDir, "workflow-scripts");
  const processRun = async (input: {
    executable: string;
    argv: string[];
    cwd: string;
    env?: Record<string, string>;
    timeoutMs: number;
    maxOutputBytes: number;
    signal?: AbortSignal;
    stdin?: string;
    started?: (pid: number) => void;
    output?: (stream: "stdout" | "stderr", bytes: Uint8Array) => Promise<void>;
  }) => {
    const chunks: { stdout: Buffer[]; stderr: Buffer[] } = { stdout: [], stderr: [] };
    let bytes = 0;
    let timedOut = false;
    let outputLimitExceeded = false;
    let logTail = Promise.resolve();
    let logFailure: unknown;
    const previewBytes = { stdout: 0, stderr: 0 };
    const child = spawn(input.executable, input.argv, {
      cwd: input.cwd,
      env: { ...safeEnvironment(), ...input.env },
      detached: true,
      stdio: ["pipe", "pipe", "pipe"],
    });
    const stop = () => {
      if (!child.pid) return;
      try {
        process.kill(-child.pid, "SIGKILL");
      } catch {
        /* Process group has already exited. */
      }
    };
    const timer = setTimeout(() => {
      timedOut = true;
      stop();
    }, input.timeoutMs);
    input.signal?.addEventListener("abort", stop, { once: true });
    if (input.signal?.aborted) stop();
    const collect = (stream: "stdout" | "stderr", chunk: Buffer) => {
      const remaining = Math.max(0, input.maxOutputBytes - bytes);
      bytes += chunk.length;
      if (remaining) {
        const retained = chunk.subarray(0, remaining);
        const preview = input.output ? Math.max(0, 64 * 1024 - previewBytes[stream]) : remaining;
        if (preview) chunks[stream].push(retained.subarray(0, preview));
        previewBytes[stream] += Math.min(preview, retained.length);
        if (input.output)
          logTail = logTail
            .then(() => input.output!(stream, retained))
            .catch((error) => {
              logFailure = error;
              stop();
            });
      }
      if (bytes > input.maxOutputBytes) {
        outputLimitExceeded = true;
        stop();
      }
    };
    child.stdout.on("data", (chunk: Buffer) => collect("stdout", chunk));
    child.stderr.on("data", (chunk: Buffer) => collect("stderr", chunk));
    child.stdin.on("error", () => undefined);
    child.stdin.end(input.stdin ?? "");
    try {
      const code = await new Promise<number | null>((resolve, reject) => {
        child.once("error", reject);
        child.once("spawn", () => {
          try {
            if (child.pid) input.started?.(child.pid);
            if (input.signal?.aborted) stop();
          } catch (error) {
            stop();
            reject(error);
          }
        });
        child.once("close", resolve);
      });
      await logTail;
      if (logFailure) throw logFailure;
      return {
        code,
        stdout: Buffer.concat(chunks.stdout).toString("utf8"),
        stderr: Buffer.concat(chunks.stderr).toString("utf8"),
        timedOut,
        outputLimitExceeded,
      };
    } finally {
      clearTimeout(timer);
      input.signal?.removeEventListener("abort", stop);
      stop();
    }
  };
  const environment = (reference: { id: string; version: number }) => {
    const row = db
      .prepare("SELECT * FROM workflow_script_environments WHERE id=? AND version=?")
      .get(reference.id, reference.version) as Row | undefined;
    if (!row) throw new WorkflowPrimitiveError("unknown", "Script environment is unavailable.");
    const definition = workflowScriptEnvironmentSchema.parse(
      JSON.parse(String(row.definition_json)),
    );
    if (primitiveDigest(definition) !== row.digest)
      throw new WorkflowPrimitiveError("invalid", "Stored environment digest changed.");
    return { definition, digest: String(row.digest) };
  };
  const publishEnvironment = (raw: WorkflowScriptEnvironment) => {
    const definition = workflowScriptEnvironmentSchema.parse(raw);
    if (definition.dependencies.kind === "node" && !["bun", "node"].includes(definition.runtime))
      throw new WorkflowPrimitiveError(
        "invalid",
        "Node dependencies require a Node or Bun runtime.",
      );
    if (definition.dependencies.kind === "python" && definition.runtime !== "python3")
      throw new WorkflowPrimitiveError("invalid", "Python dependencies require a Python runtime.");
    const digest = primitiveDigest(definition);
    const prior = db
      .prepare("SELECT digest FROM workflow_script_environments WHERE id=? AND version=?")
      .get(definition.id, definition.version) as Row | undefined;
    if (prior && prior.digest !== digest)
      throw new WorkflowPrimitiveError("conflict", "Environment versions are immutable.");
    db.prepare("INSERT OR IGNORE INTO workflow_script_environments VALUES(?,?,?,?)").run(
      definition.id,
      definition.version,
      digest,
      primitiveJson(definition),
    );
    return { id: definition.id, version: definition.version, digest };
  };
  const publish = async (
    id: string,
    source: string,
    mediaType = "text/plain",
  ): Promise<WorkflowScriptReference> => {
    if (!id.trim() || id.length > 256 || Buffer.byteLength(source) > 8 * 1024 * 1024)
      throw new WorkflowPrimitiveError("invalid", "Invalid script identity or size.");
    const bytes = new TextEncoder().encode(source);
    const digest = bytesDigest(bytes);
    const blob = await blobs.putBytes(bytes, mediaType);
    db.prepare("INSERT OR IGNORE INTO workflow_script_assets VALUES(?,?,?,?,?)").run(
      id,
      digest,
      blob.sha256,
      mediaType,
      now(),
    );
    return { id, digest };
  };
  const readScript = async (raw: WorkflowScriptReference) => {
    const reference = workflowScriptReferenceSchema.parse(raw);
    const row = db
      .prepare("SELECT * FROM workflow_script_assets WHERE id=? AND digest=?")
      .get(reference.id, reference.digest) as Row | undefined;
    if (!row || !(await blobs.verify(String(row.blob_digest))))
      throw new WorkflowPrimitiveError("unknown", "Script content is missing or corrupt.");
    const source = await readFile(blobs.blobPath(String(row.blob_digest)));
    if (bytesDigest(source) !== reference.digest)
      throw new WorkflowPrimitiveError("invalid", "Script digest changed.");
    return source;
  };
  const containerPrefix = (
    profile: WorkflowScriptEnvironment,
    mounts: string[],
    name: string,
    network: "allow" | "deny",
  ) => {
    if (profile.execution.kind !== "container")
      throw new WorkflowPrimitiveError("invalid", "Expected container profile.");
    return [
      "run",
      "--rm",
      "--name",
      name,
      "--label",
      "com.agent-canvas.workflow-script=1",
      "--read-only",
      "--cap-drop",
      "ALL",
      "--security-opt",
      "no-new-privileges",
      "--pids-limit",
      "128",
      "--memory",
      "512m",
      "--cpus",
      "1",
      "--user",
      `${process.getuid?.() ?? 1000}:${process.getgid?.() ?? 1000}`,
      "--tmpfs",
      "/tmp:rw,nosuid,noexec,size=128m",
      "--network",
      network === "allow" ? "bridge" : "none",
      ...mounts.flatMap((mount) => ["-v", mount]),
      "-e",
      "HOME=/tmp",
      "-e",
      "TZ=UTC",
    ];
  };
  const prepare = async (reference: { id: string; version: number }) => {
    const resolved = environment(reference);
    const existing = preparing.get(resolved.digest);
    if (existing) return existing;
    const work = (async () => {
      const profile = resolved.definition;
      const base = join(root, "environments");
      const target = join(base, resolved.digest.slice(7));
      await mkdir(base, { recursive: true, mode: 0o700 });
      try {
        if ((await readFile(join(target, "ready"), "utf8")) === resolved.digest) return target;
      } catch {
        /* Not prepared. */
      }
      const staging = await mkdtemp(join(base, "prepare-"));
      try {
        let executable: string;
        if (profile.execution.kind === "host") {
          executable = await executablePath(profile.execution.executable);
          const version = await processRun({
            executable,
            argv: ["--version"],
            cwd: staging,
            timeoutMs: 10_000,
            maxOutputBytes: 64 * 1024,
          });
          if (
            version.code !== 0 ||
            !(version.stdout + version.stderr).includes(profile.execution.version)
          )
            throw new WorkflowPrimitiveError(
              "invalid",
              "Installed runtime does not match the declared version.",
            );
          if (profile.network === "deny" && process.platform !== "darwin")
            throw new WorkflowPrimitiveError(
              "invalid",
              "This host cannot enforce network denial; choose a container profile.",
            );
        } else {
          executable = await executablePath(profile.execution.engine);
          const pulled = await processRun({
            executable,
            argv: ["pull", profile.execution.image],
            cwd: staging,
            timeoutMs: 120_000,
            maxOutputBytes: 1024 * 1024,
          });
          if (pulled.code !== 0)
            throw new WorkflowPrimitiveError(
              "unknown",
              `Pinned container image is unavailable: ${pulled.stderr}`,
            );
        }
        const executePreparation = async (command: string, argv: string[]) => {
          const isContainer = profile.execution.kind === "container";
          const arguments_ = isContainer
            ? [
                ...containerPrefix(
                  profile,
                  [`${staging}:/environment`],
                  `workflow-prepare-${randomUUID()}`,
                  "allow",
                ),
                "-w",
                "/environment",
                "--entrypoint",
                command,
                profile.execution.kind === "container" ? profile.execution.image : "",
                ...argv,
              ]
            : argv;
          const result = await processRun({
            executable: isContainer ? executable : await executablePath(command),
            argv: arguments_,
            cwd: staging,
            env: {
              PATH: isContainer
                ? (process.env.PATH ?? "/usr/bin:/bin")
                : `${dirname(executable)}${delimiter}${process.env.PATH ?? "/usr/bin:/bin"}`,
              HOME: staging,
              npm_config_cache: join(staging, ".npm-cache"),
              PIP_DISABLE_PIP_VERSION_CHECK: "1",
            },
            timeoutMs: 120_000,
            maxOutputBytes: 1024 * 1024,
          });
          if (result.code !== 0)
            throw new WorkflowPrimitiveError(
              "invalid",
              `Dependency preparation ${result.timedOut ? "timed out" : "failed"}: ${result.stderr || result.stdout || "No diagnostic output. Verify the declared package-manager executable."}`,
            );
        };
        if (profile.dependencies.kind === "node") {
          JSON.parse(profile.dependencies.packageJson);
          await writeFile(join(staging, "package.json"), profile.dependencies.packageJson);
          await writeFile(
            join(
              staging,
              profile.dependencies.manager === "npm" ? "package-lock.json" : "bun.lock",
            ),
            profile.dependencies.lockfile,
          );
          await executePreparation(
            profile.dependencies.manager === "bun" && profile.runtime === "bun"
              ? profile.execution.executable
              : profile.dependencies.manager === "npm" &&
                  profile.execution.kind === "host" &&
                  profile.runtime === "node"
                ? join(dirname(executable), "npm")
                : profile.dependencies.manager,
            profile.dependencies.manager === "npm"
              ? ["ci", "--ignore-scripts", "--no-audit", "--no-fund"]
              : ["install", "--frozen-lockfile", "--ignore-scripts"],
          );
        } else if (profile.dependencies.kind === "python") {
          await writeFile(join(staging, "requirements.txt"), profile.dependencies.requirements);
          await executePreparation(profile.execution.executable, ["-m", "venv", "venv"]);
          await executePreparation(
            profile.execution.kind === "container"
              ? "/environment/venv/bin/python"
              : join(staging, "venv/bin/python"),
            [
              "-m",
              "pip",
              "install",
              "--require-hashes",
              "--only-binary=:all:",
              "--no-deps",
              "-r",
              "requirements.txt",
            ],
          );
        }
        await writeFile(join(staging, "ready"), resolved.digest);
        await writeFile(
          join(staging, "resolved.json"),
          primitiveJson({
            executable,
            environmentDigest: resolved.digest,
            ...(profile.execution.kind === "host"
              ? { executableDigest: bytesDigest(await readFile(executable)) }
              : {}),
          }),
        );
        try {
          await rename(staging, target);
        } catch (error) {
          if ((await readFile(join(target, "ready"), "utf8").catch(() => "")) !== resolved.digest)
            throw error;
        }
        return target;
      } finally {
        await rm(staging, { recursive: true, force: true });
      }
    })();
    preparing.set(resolved.digest, work);
    try {
      return await work;
    } finally {
      preparing.delete(resolved.digest);
    }
  };
  const execute = async (input: WorkflowScriptExecutionRequest): Promise<WorkflowScriptResult> => {
    if (!input.id.trim() || !input.attemptFence.trim())
      throw new WorkflowPrimitiveError("invalid", "Execution and fence identities are required.");
    primitiveJson(input.inputs);
    const resolved = environment(input.environment);
    if (
      input.checkAssets &&
      (resolved.definition.execution.kind !== "container" ||
        resolved.definition.network !== "deny" ||
        input.credentials?.length ||
        input.authority?.allowedPaths?.length)
    )
      throw new WorkflowPrimitiveError(
        "invalid",
        "Checks require an isolated container with no network, credentials, or workspace mounts.",
      );
    const source = await readScript(input.script);
    const prior = db
      .prepare("SELECT * FROM workflow_script_executions WHERE id=?")
      .get(input.id) as Row | undefined;
    const requestDigest = primitiveDigest(input);
    if (prior) {
      if (
        prior.request_digest !== requestDigest ||
        prior.attempt_fence !== input.attemptFence ||
        prior.script_digest !== input.script.digest ||
        prior.environment_digest !== resolved.digest
      )
        throw new WorkflowPrimitiveError(
          "conflict",
          "Execution identity already belongs to another script or attempt.",
        );
      if (prior.result_json) return JSON.parse(String(prior.result_json)) as WorkflowScriptResult;
      return {
        status: "unknown_completion",
        exitCode: null,
        stdout: "",
        stderr: "",
        timedOut: false,
        outputLimitExceeded: false,
        error: "Execution already started; reconcile before retrying.",
      };
    }
    const prepared = await prepare(input.environment);
    assertAttemptActive?.(input);
    // Another caller may have reserved the same execution while preparation awaited I/O.
    if (db.prepare("SELECT id FROM workflow_script_executions WHERE id=?").get(input.id))
      return execute(input);
    db.prepare(
      "INSERT INTO workflow_script_executions(id,run_id,step_id,attempt_fence,script_digest,environment_digest,request_digest,state,started_at) VALUES(?,?,?,?,?,?,?,'starting',?)",
    ).run(
      input.id,
      input.runId ?? null,
      input.stepId ?? null,
      input.attemptFence,
      input.script.digest,
      resolved.digest,
      requestDigest,
      now(),
    );
    const profile = resolved.definition;
    const controller = new AbortController();
    active.set(input.id, controller);
    const containerName = `workflow-script-${randomUUID()}`;
    let directory: string | undefined;
    let persisted: { executable: string; executableDigest?: string } | undefined;
    let bridge: Awaited<ReturnType<typeof createScriptPrimitiveBridge>> | undefined;
    const credentialEnvironment: Record<string, string> = {};
    let redact = createScriptSecretRedactor([]);
    const persistLog = async (stream: "stdout" | "stderr", bytes: Uint8Array) => {
      if (!bytes.byteLength) return;
      const blob = await blobs.putBytes(bytes, "text/plain");
      db.prepare(
        `INSERT INTO workflow_script_log_chunks(execution_id,stream,ordinal,blob_digest,size_bytes,created_at)
        SELECT ?,?,COALESCE(MAX(ordinal),0)+1,?,?,? FROM workflow_script_log_chunks WHERE execution_id=? AND stream=?`,
      ).run(input.id, stream, blob.sha256, bytes.byteLength, now(), input.id, stream);
    };
    try {
      for (const raw of input.credentials ?? []) {
        const reference = workflowScriptCredentialSchema.parse(raw);
        if (
          !reference.bindingId ||
          !resolveCredential ||
          input.authority?.mode !== "external_write" ||
          !input.authority.allowedIntegrationIds?.includes(reference.integrationId)
        )
          throw new WorkflowPrimitiveError(
            "invalid",
            "Script credentials require an explicit integration grant and external-write authority.",
          );
        if (Object.hasOwn(credentialEnvironment, reference.environmentVariable))
          throw new WorkflowPrimitiveError(
            "invalid",
            "Credential environment variable is duplicated.",
          );
        const value = await resolveCredential(reference);
        if (!value || value.includes("\0") || Buffer.byteLength(value) > 64 * 1024)
          throw new WorkflowPrimitiveError(
            "invalid",
            "Credential field is unavailable or exceeds its size limit.",
          );
        credentialEnvironment[reference.environmentVariable] = value;
      }
      redact = createScriptSecretRedactor(Object.values(credentialEnvironment));
      const executions = join(root, "executions");
      await mkdir(executions, { recursive: true, mode: 0o700 });
      directory = await mkdtemp(join(executions, "attempt-"));
      const inputDir = join(directory, "input");
      const outputDir = join(directory, "output");
      await mkdir(inputDir, { mode: 0o700 });
      await mkdir(outputDir, { mode: 0o700 });
      if (primitiveOperation) {
        await writeFile(join(inputDir, "workflow"), WORKFLOW_PRIMITIVE_CLI, { mode: 0o500 });
        await writeFile(join(inputDir, "workflow.mjs"), WORKFLOW_TYPESCRIPT_HELPER, {
          mode: 0o400,
        });
        await writeFile(join(inputDir, "workflow.py"), WORKFLOW_PYTHON_HELPER, { mode: 0o400 });
        bridge = await createScriptPrimitiveBridge({
          directory,
          signal: controller.signal,
          invoke: async (operation, request) => {
            const row = db
              .prepare("SELECT state,attempt_fence FROM workflow_script_executions WHERE id=?")
              .get(input.id) as Row | undefined;
            if (
              controller.signal.aborted ||
              row?.state !== "running" ||
              row.attempt_fence !== input.attemptFence
            )
              throw new WorkflowPrimitiveError(
                "lease_lost",
                "Script attempt is no longer running.",
              );
            return primitiveOperation(input, operation, request);
          },
        });
      }
      const extension = {
        bun: "ts",
        node: "mjs",
        python3: "py",
        bash: "sh",
        sh: "sh",
        executable: "txt",
      }[profile.runtime];
      const scriptPath = join(inputDir, `script.${extension}`);
      await writeFile(scriptPath, source, { mode: 0o400 });
      for (const asset of input.checkAssets ?? []) {
        if (
          !/^[a-zA-Z0-9_-][a-zA-Z0-9_.-]{0,127}$/.test(asset.name) ||
          [
            "script." + extension,
            "workflow",
            "workflow.py",
            "workflow.mjs",
            "node_modules",
          ].includes(asset.name)
        )
          throw new WorkflowPrimitiveError("invalid", "Invalid check asset filename.");
        await writeFile(join(inputDir, asset.name), await readScript(asset.reference), {
          mode: 0o400,
        });
      }
      if (profile.dependencies.kind === "node")
        await symlink(
          profile.execution.kind === "container"
            ? "/environment/node_modules"
            : join(prepared, "node_modules"),
          join(inputDir, "node_modules"),
        );
      const resultPath = join(outputDir, "result.json");
      persisted = JSON.parse(await readFile(join(prepared, "resolved.json"), "utf8")) as {
        executable: string;
        executableDigest?: string;
      };
      if (
        profile.execution.kind === "host" &&
        bytesDigest(await readFile(persisted.executable)) !== persisted.executableDigest
      )
        throw new WorkflowPrimitiveError("conflict", "Host runtime changed after preparation.");
      let executable = persisted.executable;
      let argv = [scriptPath];
      const env: Record<string, string> = {
        ...credentialEnvironment,
        HOME: outputDir,
        WORKFLOW_OUTPUT_PATH: resultPath,
        WORKFLOW_ATTEMPT_FENCE: input.attemptFence,
        NODE_PATH: join(prepared, "node_modules"),
        ...(bridge
          ? { WORKFLOW_RPC_DIR: bridge.directory, WORKFLOW_CLI_PATH: join(inputDir, "workflow") }
          : {}),
      };
      if (profile.dependencies.kind === "python") executable = join(prepared, "venv/bin/python");
      if (profile.execution.kind === "host" && (profile.network === "deny" || input.authority)) {
        if (process.platform !== "darwin")
          throw new WorkflowPrimitiveError(
            "invalid",
            "This host cannot enforce script authority. Select a container profile.",
          );
        const allowedPaths =
          input.authority?.mode === "read_only" ? [] : (input.authority?.allowedPaths ?? []);
        if (allowedPaths.some((path) => !isAbsolute(path) || path === "/"))
          throw new WorkflowPrimitiveError(
            "invalid",
            "Script authority requires specific absolute writable paths.",
          );
        const writablePaths = await Promise.all(
          [outputDir, ...(bridge ? [bridge.directory] : []), ...allowedPaths].map((path) =>
            realpath(path),
          ),
        );
        const restrictions = input.authority
          ? `(deny file-write*) (allow file-write* (literal "/dev/null") ${writablePaths.map((path) => `(subpath ${JSON.stringify(path)})`).join(" ")})`
          : "";
        argv = [
          "-p",
          `(version 1) (allow default) ${profile.network === "deny" ? "(deny network*)" : ""} ${restrictions}`,
          executable,
          ...argv,
        ];
        executable = "/usr/bin/sandbox-exec";
      } else if (profile.execution.kind === "container") {
        const authorityMounts = await Promise.all(
          (input.authority?.allowedPaths ?? []).map(async (path) => {
            if (!isAbsolute(path) || /[:,\n\r]/.test(path))
              throw new WorkflowPrimitiveError(
                "invalid",
                "Container authority requires an unambiguous absolute mount path.",
              );
            const source = await realpath(path);
            if (
              source === "/" ||
              ["/script", "/output", "/environment", "/workflow-rpc", "/proc", "/sys", "/dev"].some(
                (reserved) => path === reserved || path.startsWith(`${reserved}/`),
              )
            )
              throw new WorkflowPrimitiveError(
                "invalid",
                "Container authority cannot replace a reserved runtime path.",
              );
            return `${source}:${path}:${input.authority?.mode === "read_only" ? "ro" : "rw"}`;
          }),
        );
        executable = persisted.executable;
        argv = [
          ...containerPrefix(
            profile,
            [
              `${inputDir}:/script:ro`,
              `${outputDir}:/output`,
              `${prepared}:/environment:ro`,
              ...(bridge ? [`${bridge.directory}:/workflow-rpc`] : []),
              ...authorityMounts,
            ],
            containerName,
            profile.network,
          ),
          "-i",
          ...Object.keys(credentialEnvironment).flatMap((name) => ["-e", name]),
          "-w",
          "/script",
          "-e",
          "WORKFLOW_OUTPUT_PATH=/output/result.json",
          "-e",
          `WORKFLOW_ATTEMPT_FENCE=${input.attemptFence}`,
          "-e",
          "NODE_PATH=/environment/node_modules",
          ...(bridge
            ? ["-e", "WORKFLOW_RPC_DIR=/workflow-rpc", "-e", "WORKFLOW_CLI_PATH=/script/workflow"]
            : []),
          "--entrypoint",
          profile.dependencies.kind === "python"
            ? "/environment/venv/bin/python"
            : profile.execution.executable,
          profile.execution.image,
          `/script/script.${extension}`,
        ];
      }
      assertAttemptActive?.(input);
      if (controller.signal.aborted)
        throw new WorkflowPrimitiveError(
          "lease_lost",
          "Script was cancelled before process launch.",
        );
      const captured = await processRun({
        executable,
        argv,
        cwd: inputDir,
        env,
        timeoutMs: profile.timeoutMs,
        maxOutputBytes: profile.maxOutputBytes,
        signal: controller.signal,
        stdin: primitiveJson(input.inputs),
        output: async (stream, bytes) => {
          await persistLog(stream, redact(stream, bytes));
        },
        started: (pid) => {
          db.prepare(
            "UPDATE workflow_script_executions SET state='running',process_identity_json=? WHERE id=? AND attempt_fence=?",
          ).run(
            primitiveJson({
              pid,
              ...(profile.execution.kind === "container" ? { containerName } : {}),
              startedAt: now(),
              environment: {
                definitionDigest: resolved.digest,
                ...(persisted?.executableDigest
                  ? { executableDigest: persisted.executableDigest }
                  : {}),
                ...(profile.execution.kind === "container"
                  ? { image: profile.execution.image }
                  : {}),
              },
            }),
            input.id,
            input.attemptFence,
          );
        },
      });
      for (const stream of ["stdout", "stderr"] as const)
        await persistLog(stream, redact(stream, new Uint8Array(), true));
      let result: WorkflowScriptResult = {
        status: controller.signal.aborted
          ? "cancelled"
          : captured.code === 0 && !captured.timedOut && !captured.outputLimitExceeded
            ? "succeeded"
            : "failed",
        exitCode: captured.code,
        stdout: input.credentials?.length ? "See redacted execution logs." : captured.stdout,
        stderr: input.credentials?.length ? "See redacted execution logs." : captured.stderr,
        logExecutionId: input.id,
        timedOut: captured.timedOut,
        outputLimitExceeded: captured.outputLimitExceeded,
      };
      if (result.status === "succeeded") {
        try {
          const stat = await lstat(resultPath);
          if (
            !stat.isFile() ||
            stat.isSymbolicLink() ||
            stat.size > Math.min(profile.maxOutputBytes, 7 * 1024 * 1024) ||
            dirname(await realpath(resultPath)) !== (await realpath(outputDir))
          )
            throw new Error("Invalid result file.");
          const outputs: unknown = JSON.parse(await readFile(resultPath, "utf8"));
          if (!outputs || typeof outputs !== "object" || Array.isArray(outputs))
            throw new Error("Script output must be a JSON object.");
          primitiveJson(outputs);
          const serialized = JSON.stringify(outputs);
          if (
            Object.values(credentialEnvironment).some((value) =>
              serialized.includes(JSON.stringify(value).slice(1, -1)),
            )
          )
            throw new Error("Structured output contains an injected credential.");
          result = { ...result, outputs: outputs as Record<string, unknown> };
        } catch (error) {
          result = {
            ...result,
            status: "failed",
            error: input.credentials?.length
              ? "Invalid structured script output; credential values cannot be persisted."
              : `Invalid structured script output: ${String(error)}`,
          };
        }
      }
      db.prepare(
        "UPDATE workflow_script_executions SET state=?,result_json=?,completed_at=? WHERE id=? AND attempt_fence=?",
      ).run(result.status, primitiveJson(result), now(), input.id, input.attemptFence);
      return result;
    } catch (error) {
      const result: WorkflowScriptResult = {
        status: controller.signal.aborted ? "cancelled" : "unknown_completion",
        exitCode: null,
        stdout: "",
        stderr: "",
        logExecutionId: input.id,
        timedOut: false,
        outputLimitExceeded: false,
        error: input.credentials?.length
          ? "Credential resolution or script execution failed. Check the declared integration grant and environment."
          : String(error),
      };
      db.prepare(
        "UPDATE workflow_script_executions SET state=?,result_json=?,completed_at=? WHERE id=? AND attempt_fence=?",
      ).run(result.status, primitiveJson(result), now(), input.id, input.attemptFence);
      return result;
    } finally {
      bridge?.stop();
      active.delete(input.id);
      if (profile.execution.kind === "container" && persisted && directory) {
        await processRun({
          executable: persisted.executable,
          argv: ["rm", "-f", containerName],
          cwd: directory,
          timeoutMs: 10_000,
          maxOutputBytes: 64 * 1024,
        }).catch(() => undefined);
      }
      if (directory) await rm(directory, { recursive: true, force: true });
    }
  };
  return {
    publish,
    publishEnvironment,
    discoverRuntimes: async () =>
      Promise.all(
        ["bun", "node", "python3", "bash", "sh"].map(async (runtime) => {
          try {
            const executable = await executablePath(runtime);
            const result = await processRun({
              executable,
              argv: ["--version"],
              cwd: dataDir,
              timeoutMs: 5000,
              maxOutputBytes: 8192,
            });
            if (result.code !== 0) throw new Error("Runtime version could not be read.");
            return {
              runtime,
              executable,
              version: (result.stdout || result.stderr).trim().split("\n")[0],
              status: "available",
            };
          } catch (error) {
            return {
              runtime,
              status: "unavailable",
              diagnostic: error instanceof Error ? error.message : String(error),
            };
          }
        }),
      ),
    prepare,
    execute,
    readScript,
    cancel: (id: string, fence: string) => {
      const row = db
        .prepare("SELECT attempt_fence FROM workflow_script_executions WHERE id=?")
        .get(id) as Row | undefined;
      if (!row || row.attempt_fence !== fence)
        throw new WorkflowPrimitiveError("lease_lost", "Script execution fence changed.");
      db.prepare(
        "UPDATE workflow_script_executions SET state='cancel_requested' WHERE id=? AND state IN ('starting','running')",
      ).run(id);
      active.get(id)?.abort();
    },
    listEnvironments: () =>
      (
        db
          .prepare("SELECT definition_json FROM workflow_script_environments ORDER BY id,version")
          .all() as Row[]
      ).map((row) =>
        workflowScriptEnvironmentSchema.parse(JSON.parse(String(row.definition_json))),
      ),
    inspect: (id: string) =>
      db.prepare("SELECT * FROM workflow_script_executions WHERE id=?").get(id),
    listExecutions: (workflowId: string) =>
      db
        .prepare(
          `
      SELECT DISTINCT execution.* FROM workflow_script_executions execution
      LEFT JOIN workflow_execution_runs run ON run.id=execution.run_id
      LEFT JOIN workflow_primitive_handler_attempts handler ON EXISTS (SELECT 1 FROM json_each(handler.execution_ids_json) child WHERE child.value=execution.run_id)
      LEFT JOIN workflow_primitive_instances instance ON instance.run_id=handler.run_id
      LEFT JOIN workflow_primitive_schedule_attempts schedule ON schedule.fence=execution.attempt_fence
      WHERE run.workflow_id=? OR instance.workflow_id=? OR schedule.workflow_id=? ORDER BY execution.started_at,execution.id
    `,
        )
        .all(workflowId, workflowId, workflowId) as Row[],
    inspectEnvironment: async (reference: { id: string; version: number }) => {
      try {
        const resolved = environment(reference);
        const profile = resolved.definition;
        await executablePath(
          profile.execution.kind === "host"
            ? profile.execution.executable
            : profile.execution.engine,
        );
        const directory = join(root, "environments", resolved.digest.slice(7));
        const ready = await readFile(join(directory, "ready"), "utf8").catch(() => "");
        return {
          ...reference,
          profile,
          digest: resolved.digest,
          status: ready === resolved.digest ? ("ready" as const) : ("unprepared" as const),
        };
      } catch (error) {
        return {
          ...reference,
          status: "blocked" as const,
          diagnostic: error instanceof Error ? error.message : String(error),
        };
      }
    },
    listLogs: (id: string) =>
      db
        .prepare(
          "SELECT * FROM workflow_script_log_chunks WHERE execution_id=? ORDER BY stream,ordinal",
        )
        .all(id),
    readBlob: async (digest: string) => {
      if (!/^[a-f0-9]{64}$/.test(digest) || !(await blobs.verify(digest)))
        throw new WorkflowPrimitiveError("unknown", "Managed content is missing or corrupt.");
      return readFile(blobs.blobPath(digest));
    },
    recover: () =>
      db
        .prepare(
          "UPDATE workflow_script_executions SET state='unknown_completion' WHERE state IN ('starting','running','cancel_requested')",
        )
        .run(),
  };
}
export type WorkflowScriptRuntime = ReturnType<typeof createWorkflowScriptRuntime>;
