import { createHash, randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import {
  chmodSync,
  constants as fsConstants,
  copyFileSync,
  createReadStream,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative, sep } from "node:path";
import type {
  WorkflowContainerRepositoryVerificationProfile,
  WorkflowResolvedContainerVerificationSnapshot,
} from "@agent-canvas/shared";

const MANAGED_LABEL = "com.agent-canvas.workflow-verification=1";
const OUTPUT_TAIL_BYTES = 16 * 1_024;
const DEPENDENCY_MANIFEST_SCRIPT = String.raw`
import { createHash } from "node:crypto";
import { lstat, readFile, readdir, readlink } from "node:fs/promises";
import { join, relative } from "node:path";
const root = "/workspace/node_modules";
const hash = createHash("sha256");
async function packageRoot(path) {
  const rel = relative(root, path);
  const stat = await lstat(path);
  if (stat.isSymbolicLink()) {
    hash.update("l\\0" + rel + "\\0" + await readlink(path) + "\\0");
    return;
  }
  if (!stat.isDirectory()) throw new Error("unsupported package entry: " + rel);
  const manifest = join(path, "package.json");
  hash.update("p\\0" + rel + "\\0" + await readFile(manifest));
  const nested = join(path, "node_modules");
  try { if ((await lstat(nested)).isDirectory()) await modules(nested); } catch (error) {
    if (error?.code !== "ENOENT") throw error;
  }
}
async function modules(directory) {
  for (const name of (await readdir(directory)).sort()) {
    const path = join(directory, name);
    if (name === ".bin") {
      for (const bin of (await readdir(path)).sort()) {
        const target = join(path, bin);
        hash.update("b\\0" + relative(root, target) + "\\0" + await readlink(target) + "\\0");
      }
    } else if (name.startsWith(".")) {
      continue;
    } else if (name.startsWith("@")) {
      for (const scoped of (await readdir(path)).sort()) await packageRoot(join(path, scoped));
    } else {
      await packageRoot(path);
    }
  }
}
await modules(root);
console.log(hash.digest("hex"));
`;
const ISOLATION_PROBE_SCRIPT = String.raw`
import { writeFile } from "node:fs/promises";
import { connect, createServer } from "node:net";
let sourceWriteDenied = false;
try { await writeFile("/workspace/forbidden-write", "no"); } catch { sourceWriteDenied = true; }
if (!sourceWriteDenied) throw new Error("source write unexpectedly succeeded");
await writeFile("/tmp/allowed-write", "yes");
const server = createServer((socket) => socket.end("ok"));
await new Promise((resolve, reject) => { server.once("error", reject); server.listen(0, "127.0.0.1", resolve); });
const address = server.address();
if (!address || typeof address === "string") throw new Error("loopback listener unavailable");
await new Promise((resolve, reject) => {
  const socket = connect(address.port, "127.0.0.1");
  socket.once("connect", () => { socket.destroy(); resolve(); });
  socket.once("error", reject);
});
server.close();
let outboundDenied = false;
await new Promise((resolve) => {
  const socket = connect(53, "1.1.1.1");
  const timer = setTimeout(() => { outboundDenied = true; socket.destroy(); resolve(); }, 500);
  socket.once("connect", () => { clearTimeout(timer); socket.destroy(); resolve(); });
  socket.once("error", () => { clearTimeout(timer); outboundDenied = true; resolve(); });
});
if (!outboundDenied) throw new Error("outbound network unexpectedly succeeded");
const descendant = Bun.spawn(["/bin/sleep", "60"], { stdin: "ignore", stdout: "ignore", stderr: "ignore" });
descendant.unref();
console.log("isolation-ok");
`;
const TIMEOUT_PROBE_SCRIPT = String.raw`
Bun.spawn(["/bin/sleep", "60"], { stdin: "ignore", stdout: "ignore", stderr: "ignore" });
await Bun.sleep(60_000);
`;

function sanitizeTail(value: string) {
  return value
    .replace(/\x1B\[[0-?]*[ -/]*[@-~]/gu, "")
    .replace(
      /\b(authorization|password|passwd|secret|token|api[_-]?key)\b\s*[:=]\s*([^\s,;]+)/giu,
      "$1=[REDACTED]",
    )
    .replace(/\b(Bearer\s+)[A-Za-z0-9._~+/-]+=*/giu, "$1[REDACTED]")
    .replace(
      /\b(gh[opsu]_[A-Za-z0-9_]+|github_pat_[A-Za-z0-9_]+|sk-[A-Za-z0-9_-]+)\b/gu,
      "[REDACTED]",
    )
    .slice(-OUTPUT_TAIL_BYTES);
}

export type DockerVerificationHost = {
  engineExecutablePath: string;
  engineSocketPath: string;
};

export type DockerVerificationOutput = {
  bytes: number;
  digest: string;
  truncated: boolean;
  tail: string;
};

export type DockerVerificationProcessResult = {
  code: number | null;
  signal: NodeJS.Signals | null;
  timedOut: boolean;
  outputLimitExceeded: boolean;
  stdout: DockerVerificationOutput;
  stderr: DockerVerificationOutput;
};

export type DockerVerificationExecution = {
  process: DockerVerificationProcessResult;
  dependencySnapshotSha256: string;
  testSummary: { platform: "linux-arm64"; passed: number; failed: number; skipped: number };
};

type DockerInspectRecord = {
  HostConfig?: {
    NetworkMode?: string;
    ReadonlyRootfs?: boolean;
    PidsLimit?: number;
    Memory?: number;
    NanoCpus?: number;
    CapDrop?: string[];
    SecurityOpt?: string[];
    Tmpfs?: Record<string, string>;
  };
  Config?: {
    User?: string;
    Entrypoint?: string[];
    Cmd?: string[];
    Labels?: Record<string, string>;
  };
  Mounts?: Array<{ Type?: string; Source?: string; Destination?: string; RW?: boolean }>;
};

class Capture {
  readonly hash = createHash("sha256");
  readonly chunks: Buffer[] = [];
  bytes = 0;
  retainedBytes = 0;
  exceeded = false;

  constructor(
    readonly limit: number,
    readonly onExceeded: () => void,
  ) {}

  push(chunk: Buffer) {
    this.hash.update(chunk);
    this.bytes += chunk.length;
    if (this.bytes > this.limit && !this.exceeded) {
      this.exceeded = true;
      this.onExceeded();
    }
    this.chunks.push(chunk);
    this.retainedBytes += chunk.length;
    while (this.retainedBytes > OUTPUT_TAIL_BYTES && this.chunks.length) {
      const first = this.chunks[0]!;
      const overflow = this.retainedBytes - OUTPUT_TAIL_BYTES;
      if (first.length <= overflow) {
        this.chunks.shift();
        this.retainedBytes -= first.length;
      } else {
        this.chunks[0] = first.subarray(overflow);
        this.retainedBytes -= overflow;
      }
    }
  }

  result(): DockerVerificationOutput {
    return {
      bytes: this.bytes,
      digest: this.hash.digest("hex"),
      truncated: this.bytes > this.retainedBytes,
      tail: sanitizeTail(Buffer.concat(this.chunks).toString("utf8")),
    };
  }
}

async function digestFile(path: string) {
  const hash = createHash("sha256");
  await new Promise<void>((resolve, reject) => {
    const stream = createReadStream(path);
    stream.on("data", (chunk) => hash.update(chunk));
    stream.on("error", reject);
    stream.on("end", resolve);
  });
  return hash.digest("hex");
}

async function runProcess(input: {
  executablePath: string;
  argv: readonly string[];
  cwd?: string;
  env: NodeJS.ProcessEnv;
  timeoutMs: number;
  maxStdoutBytes: number;
  maxStderrBytes: number;
  onTerminate?: () => Promise<void> | void;
}): Promise<DockerVerificationProcessResult> {
  let child: ReturnType<typeof spawn> | undefined;
  let timedOut = false;
  let outputLimitExceeded = false;
  let termination: Promise<void> | undefined;
  const terminate = () => {
    if (!termination) {
      termination = Promise.resolve(input.onTerminate?.()).then(() => undefined);
      if (child?.pid) {
        try {
          process.kill(-child.pid, "SIGKILL");
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
        }
      }
    }
  };
  const exceeded = () => {
    outputLimitExceeded = true;
    terminate();
  };
  const stdout = new Capture(input.maxStdoutBytes, exceeded);
  const stderr = new Capture(input.maxStderrBytes, exceeded);
  const completed = await new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(
    (resolve, reject) => {
      child = spawn(input.executablePath, [...input.argv], {
        cwd: input.cwd,
        env: input.env,
        detached: true,
        shell: false,
        stdio: ["ignore", "pipe", "pipe"],
      });
      child.stdout?.on("data", (chunk: Buffer) => stdout.push(chunk));
      child.stderr?.on("data", (chunk: Buffer) => stderr.push(chunk));
      child.once("error", reject);
      child.once("close", (code, signal) => resolve({ code, signal }));
      const timer = setTimeout(() => {
        timedOut = true;
        terminate();
      }, input.timeoutMs);
      timer.unref?.();
      child.once("close", () => clearTimeout(timer));
    },
  );
  await termination;
  return {
    ...completed,
    timedOut,
    outputLimitExceeded,
    stdout: stdout.result(),
    stderr: stderr.result(),
  };
}

function successful(result: DockerVerificationProcessResult, label: string) {
  if (result.code !== 0 || result.signal || result.timedOut || result.outputLimitExceeded) {
    throw new Error(`${label} failed: ${result.stderr.tail || result.stdout.tail}`);
  }
  return result.stdout.tail.trim();
}

function assertInside(root: string, path: string) {
  const child = relative(root, path);
  if (!child || child === ".." || child.startsWith(`..${sep}`) || isAbsolute(child)) {
    throw new Error("Task staging path escaped its owned root.");
  }
}

function copyTrackedManifests(source: string, destination: string) {
  const visit = (directory: string) => {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      if (entry.name === "node_modules") continue;
      const path = join(directory, entry.name);
      if (entry.isDirectory()) {
        visit(path);
      } else if (entry.isFile() && entry.name === "package.json") {
        const target = join(destination, relative(source, path));
        mkdirSync(dirname(target), { recursive: true });
        copyFileSync(path, target, fsConstants.COPYFILE_EXCL);
      }
    }
  };
  visit(source);
  const lockfile = join(source, "bun.lock");
  if (!lstatSync(lockfile).isFile()) throw new Error("Pinned source has no regular bun.lock file.");
  copyFileSync(lockfile, join(destination, "bun.lock"), fsConstants.COPYFILE_EXCL);
  mkdirSync(join(destination, "node_modules"));
}

function digestTrackedManifests(root: string) {
  const paths: string[] = [];
  const visit = (directory: string) => {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      if (entry.name === "node_modules") continue;
      const path = join(directory, entry.name);
      if (entry.isDirectory()) visit(path);
      else if (entry.isFile() && entry.name === "package.json") paths.push(path);
    }
  };
  visit(root);
  const hash = createHash("sha256");
  for (const path of paths.sort()) {
    hash.update(`f\0${relative(root, path)}\0`).update(readFileSync(path));
  }
  return hash.digest("hex");
}

type SourceSnapshot = {
  stagingDirectory: string;
  sourcePath: string;
  manifestPath: string;
  dependenciesPath: string;
  sourceCommitSha: string;
  sourceTreeSha: string;
  sourceArchiveSha256: string;
  lockfileSha256: string;
  manifestsSha256: string;
};

export function assertContainerDependencyAuthority(
  profile: WorkflowContainerRepositoryVerificationProfile,
  source: Pick<SourceSnapshot, "lockfileSha256" | "manifestsSha256">,
) {
  if (
    source.lockfileSha256 !== profile.sandbox.dependencyPreparation.lockfileSha256 ||
    source.manifestsSha256 !== profile.sandbox.dependencyPreparation.manifestsSha256
  ) {
    throw new Error("Source dependency manifests do not match the installed container profile.");
  }
}

async function snapshotSource(input: { rootPath: string; expectedHeadSha: string }) {
  const rootPath = realpathSync(input.rootPath);
  const stagingDirectory = realpathSync(
    mkdtempSync(join(tmpdir(), "agent-canvas-container-source-")),
  );
  const gitHome = join(stagingDirectory, "git-home");
  const sourcePath = join(stagingDirectory, "source");
  const manifestPath = join(stagingDirectory, "manifests");
  const dependenciesPath = join(stagingDirectory, "dependencies");
  const archivePath = join(stagingDirectory, "source.tar");
  mkdirSync(gitHome);
  mkdirSync(sourcePath);
  mkdirSync(manifestPath);
  mkdirSync(dependenciesPath);
  const git = async (argv: readonly string[]) =>
    await runProcess({
      executablePath: "/usr/bin/git",
      argv: ["-C", rootPath, ...argv],
      env: {
        PATH: "/usr/bin:/bin",
        HOME: gitHome,
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_CONFIG_GLOBAL: "/dev/null",
        GIT_TERMINAL_PROMPT: "0",
        GIT_OPTIONAL_LOCKS: "0",
      },
      timeoutMs: 30_000,
      maxStdoutBytes: 2 * 1_024 * 1_024,
      maxStderrBytes: 64 * 1_024,
    });
  try {
    const sourceCommitSha = successful(await git(["rev-parse", "HEAD"]), "git HEAD");
    if (sourceCommitSha !== input.expectedHeadSha) {
      throw new Error("Container source HEAD does not match the trusted action context.");
    }
    if (
      successful(await git(["status", "--porcelain=v1", "--untracked-files=all"]), "git status")
    ) {
      throw new Error("Container verification requires an exact clean source tree.");
    }
    const sourceTreeSha = successful(
      await git(["rev-parse", `${sourceCommitSha}^{tree}`]),
      "git tree",
    );
    successful(
      await git(["archive", "--format=tar", `--output=${archivePath}`, sourceCommitSha]),
      "git archive",
    );
    const extracted = await runProcess({
      executablePath: "/usr/bin/tar",
      argv: ["-xf", archivePath, "-C", sourcePath],
      env: { PATH: "/usr/bin:/bin" },
      timeoutMs: 60_000,
      maxStdoutBytes: 64 * 1_024,
      maxStderrBytes: 64 * 1_024,
    });
    successful(extracted, "source archive extraction");
    if (existsSync(join(sourcePath, ".git")) || existsSync(join(sourcePath, "node_modules"))) {
      throw new Error("Container source archive contains forbidden host metadata or dependencies.");
    }
    mkdirSync(join(sourcePath, "node_modules"));
    copyTrackedManifests(sourcePath, manifestPath);
    const lockfilePath = realpathSync(join(sourcePath, "bun.lock"));
    assertInside(sourcePath, lockfilePath);
    return {
      stagingDirectory,
      sourcePath,
      manifestPath,
      dependenciesPath,
      sourceCommitSha,
      sourceTreeSha,
      sourceArchiveSha256: await digestFile(archivePath),
      lockfileSha256: await digestFile(lockfilePath),
      manifestsSha256: digestTrackedManifests(sourcePath),
    } satisfies SourceSnapshot;
  } catch (error) {
    rmSync(stagingDirectory, { recursive: true, force: true });
    throw error;
  }
}

function imageReference(profile: WorkflowContainerRepositoryVerificationProfile) {
  return `${profile.toolchain.imageReference}@${profile.toolchain.imageDigest}`;
}

function containerName(phase: string, identity: string) {
  return `agent-canvas-wv-${phase}-${createHash("sha256").update(identity).digest("hex").slice(0, 20)}`;
}

function dockerIsolationArgs(
  profile: WorkflowContainerRepositoryVerificationProfile,
  name: string,
  network: "bridge" | "none",
) {
  return [
    "--name",
    name,
    "--label",
    MANAGED_LABEL,
    "--label",
    `com.agent-canvas.workflow-verification.phase=${name.includes("prep") ? "prep" : "verify"}`,
    "--network",
    network,
    "--user",
    profile.sandbox.user,
    "--read-only",
    "--cap-drop",
    "ALL",
    "--security-opt",
    "no-new-privileges",
    "--pids-limit",
    String(profile.sandbox.pidsLimit),
    "--memory",
    String(profile.sandbox.memoryBytes),
    "--cpus",
    String(profile.sandbox.nanoCpus / 1_000_000_000),
    "--tmpfs",
    "/tmp:rw,nosuid,nodev,size=2147483648",
    "--tmpfs",
    "/home/bun:rw,nosuid,nodev,size=67108864",
  ];
}

export function parseBunTestSummary(
  output: string,
  process: Pick<
    DockerVerificationProcessResult,
    "code" | "signal" | "timedOut" | "outputLimitExceeded"
  >,
) {
  const count = (kind: "pass" | "skip" | "fail") => {
    const matches = [...output.matchAll(new RegExp(`^\\s*(\\d+) ${kind}\\s*$`, "gmu"))];
    const value = matches.at(-1)?.[1];
    return value === undefined ? undefined : Number(value);
  };
  const completedSuccessfully =
    process.code === 0 && !process.signal && !process.timedOut && !process.outputLimitExceeded;
  const passed = count("pass");
  const failed = count("fail") ?? (completedSuccessfully ? 0 : undefined);
  const skipped = count("skip") ?? 0;
  const summary = {
    platform: "linux-arm64" as const,
    passed,
    failed,
    skipped,
  };
  if (
    passed === undefined ||
    failed === undefined ||
    Object.values(summary).some(
      (value) => typeof value === "number" && (!Number.isInteger(value) || value < 0),
    )
  ) {
    throw new Error("Pinned Bun test output did not contain a complete test summary.");
  }
  return { ...summary, passed, failed };
}

export function createDockerVerificationAdapter(host: DockerVerificationHost | undefined) {
  const active = new Set<string>();

  const withEngine = async <T>(
    profile: WorkflowContainerRepositoryVerificationProfile,
    work: (engine: { path: string; env: NodeJS.ProcessEnv; home: string }) => Promise<T>,
  ) => {
    if (!host) throw new Error("Container verification host configuration is unavailable.");
    if (!isAbsolute(host.engineExecutablePath) || !isAbsolute(host.engineSocketPath)) {
      throw new Error("Container verification requires absolute engine and socket paths.");
    }
    const socketPath = host.engineSocketPath;
    if (!lstatSync(socketPath).isSocket())
      throw new Error("Configured Docker endpoint is not a Unix socket.");
    const sourcePath = realpathSync(host.engineExecutablePath);
    const stagingDirectory = mkdtempSync(join(tmpdir(), "agent-canvas-verified-docker-"));
    const home = join(stagingDirectory, "home");
    const path = join(stagingDirectory, "docker");
    mkdirSync(home);
    try {
      copyFileSync(sourcePath, path, fsConstants.COPYFILE_EXCL);
      chmodSync(path, 0o555);
      if ((await digestFile(path)) !== profile.sandbox.engine.clientSha256) {
        throw new Error("Docker client does not match the installed profile digest.");
      }
      return await work({
        path,
        home,
        env: {
          PATH: "/usr/bin:/bin",
          HOME: home,
          DOCKER_HOST: `unix://${socketPath}`,
          DOCKER_CONFIG: home,
        },
      });
    } finally {
      rmSync(stagingDirectory, { recursive: true, force: true });
    }
  };

  const docker = async (
    engine: { path: string; env: NodeJS.ProcessEnv },
    argv: readonly string[],
    timeoutMs = 30_000,
    onTerminate?: () => Promise<void>,
  ) =>
    await runProcess({
      executablePath: engine.path,
      argv,
      env: engine.env,
      timeoutMs,
      maxStdoutBytes: 8 * 1_024 * 1_024,
      maxStderrBytes: 8 * 1_024 * 1_024,
      onTerminate,
    });

  const remove = async (engine: { path: string; env: NodeJS.ProcessEnv }, name: string) => {
    await docker(engine, ["rm", "--force", name]).catch(() => undefined);
    active.delete(name);
  };

  const inspectEngine = async (
    profile: WorkflowContainerRepositoryVerificationProfile,
    engine: { path: string; env: NodeJS.ProcessEnv },
  ) => {
    const version = successful(
      await docker(engine, [
        "version",
        "--format",
        "{{.Client.Version}}|{{.Server.Version}}|{{.Server.Os}}|{{.Server.Arch}}",
      ]),
      "Docker version probe",
    ).split("|");
    const expected = profile.sandbox.engine;
    if (
      version[0] !== expected.clientVersion ||
      version[1] !== expected.serverVersion ||
      version[2] !== expected.serverOs ||
      version[3] !== expected.serverArch
    ) {
      throw new Error("Docker client/server identity does not match the installed profile.");
    }
    const security = successful(
      await docker(engine, ["info", "--format", "{{json .SecurityOptions}}"]),
      "Docker security probe",
    );
    if (!security.includes("name=seccomp") || !security.includes("name=cgroupns")) {
      throw new Error("Docker engine lacks required seccomp or cgroup namespace enforcement.");
    }
    const image = successful(
      await docker(engine, [
        "image",
        "inspect",
        imageReference(profile),
        "--format",
        "{{.Os}}|{{.Architecture}}|{{json .RepoDigests}}",
      ]),
      "Pinned image inspection",
    );
    const [os, arch, repoDigests = ""] = image.split("|", 3);
    if (
      os !== "linux" ||
      arch !== "arm64" ||
      !repoDigests.includes(profile.toolchain.imageDigest)
    ) {
      throw new Error("Installed OCI image does not match the pinned Linux arm64 digest.");
    }
    return {
      engineClientVersion: version[0]!,
      engineServerVersion: version[1]!,
      engineServerOs: "linux" as const,
      engineServerArch: "arm64" as const,
      imageDigest: profile.toolchain.imageDigest,
    };
  };

  const runManaged = async (input: {
    profile: WorkflowContainerRepositoryVerificationProfile;
    engine: { path: string; env: NodeJS.ProcessEnv };
    name: string;
    network: "bridge" | "none";
    mounts: readonly string[];
    entrypoint: string;
    command: readonly string[];
    timeoutMs: number;
  }) => {
    await remove(input.engine, input.name);
    const create = await docker(input.engine, [
      "create",
      ...dockerIsolationArgs(input.profile, input.name, input.network),
      ...input.mounts.flatMap((mount) => ["--mount", mount]),
      "--workdir",
      "/workspace",
      "--entrypoint",
      input.entrypoint,
      imageReference(input.profile),
      ...input.command,
    ]);
    successful(create, "Docker container creation");
    active.add(input.name);
    const inspected = JSON.parse(
      successful(
        await docker(input.engine, ["inspect", input.name]),
        "Docker isolation inspection",
      ),
    ) as DockerInspectRecord[];
    const container = inspected[0];
    const hostConfig = container?.HostConfig;
    const config = container?.Config;
    const mounts = container?.Mounts;
    const expectedMounts = input.mounts.map((mount) => {
      const fields = Object.fromEntries(
        mount.split(",").map((field) => {
          const [key, ...value] = field.split("=");
          return [key!, value.join("=") || "true"];
        }),
      );
      return {
        source: realpathSync(fields.src!),
        destination: fields.dst!,
        readOnly: fields.readonly === "true",
      };
    });
    if (
      !hostConfig ||
      !config ||
      hostConfig.NetworkMode !== input.network ||
      hostConfig.ReadonlyRootfs !== true ||
      hostConfig.PidsLimit !== input.profile.sandbox.pidsLimit ||
      hostConfig.Memory !== input.profile.sandbox.memoryBytes ||
      hostConfig.NanoCpus !== input.profile.sandbox.nanoCpus ||
      !hostConfig.CapDrop?.includes("ALL") ||
      !hostConfig.SecurityOpt?.includes("no-new-privileges") ||
      !hostConfig.Tmpfs?.["/tmp"] ||
      !hostConfig.Tmpfs?.["/home/bun"] ||
      config.User !== input.profile.sandbox.user ||
      JSON.stringify(config.Entrypoint) !== JSON.stringify([input.entrypoint]) ||
      JSON.stringify(config.Cmd) !== JSON.stringify(input.command) ||
      config.Labels?.["com.agent-canvas.workflow-verification"] !== "1" ||
      !Array.isArray(mounts) ||
      mounts.length !== input.mounts.length ||
      expectedMounts.some((expected) =>
        mounts.every(
          (mount) =>
            mount.Type !== "bind" ||
            realpathSync(mount.Source!) !== expected.source ||
            mount.Destination !== expected.destination ||
            mount.RW === expected.readOnly,
        ),
      )
    ) {
      await remove(input.engine, input.name);
      throw new Error("Docker did not apply the exact installed isolation policy.");
    }
    return await docker(
      input.engine,
      ["start", "--attach", input.name],
      input.timeoutMs,
      async () => await remove(input.engine, input.name),
    );
  };

  const prepareDependencies = async (input: {
    profile: WorkflowContainerRepositoryVerificationProfile;
    engine: { path: string; env: NodeJS.ProcessEnv };
    source: SourceSnapshot;
    identity: string;
  }) => {
    const name = containerName("prep", input.identity);
    const manifestName = containerName("deps", input.identity);
    try {
      const result = await runManaged({
        profile: input.profile,
        engine: input.engine,
        name,
        network: "bridge",
        mounts: [
          `type=bind,src=${input.source.manifestPath},dst=/workspace,readonly`,
          `type=bind,src=${input.source.dependenciesPath},dst=/workspace/node_modules`,
        ],
        entrypoint: "/usr/bin/timeout",
        command: [
          "--signal=TERM",
          "--kill-after=2s",
          `${Math.ceil(input.profile.timeoutMs / 1_000)}s`,
          "/usr/local/bin/bun",
          ...input.profile.sandbox.dependencyPreparation.argv,
        ],
        timeoutMs: input.profile.timeoutMs + 5_000,
      });
      successful(result, "Frozen dependency preparation");
      await remove(input.engine, name);
      const manifest = await runManaged({
        profile: input.profile,
        engine: input.engine,
        name: manifestName,
        network: "none",
        mounts: [
          `type=bind,src=${input.source.manifestPath},dst=/workspace,readonly`,
          `type=bind,src=${input.source.dependenciesPath},dst=/workspace/node_modules,readonly`,
        ],
        entrypoint: "/usr/bin/timeout",
        command: [
          "--signal=TERM",
          "--kill-after=2s",
          `${Math.ceil(input.profile.timeoutMs / 1_000)}s`,
          "/usr/local/bin/bun",
          "-e",
          DEPENDENCY_MANIFEST_SCRIPT,
        ],
        timeoutMs: input.profile.timeoutMs + 5_000,
      });
      const digest = successful(manifest, "Installed dependency manifest");
      if (!/^[a-f0-9]{64}$/u.test(digest)) {
        throw new Error("Installed dependency manifest returned an invalid digest.");
      }
      return digest;
    } finally {
      await remove(input.engine, name);
      await remove(input.engine, manifestName);
    }
  };

  const resolve = async (input: {
    profile: WorkflowContainerRepositoryVerificationProfile;
    rootPath: string;
    headSha: string;
  }) =>
    await withEngine(input.profile, async (engine) => {
      const engineEvidence = await inspectEngine(input.profile, engine);
      const probeName = containerName("probe", randomUUID());
      try {
        const probe = await runManaged({
          profile: input.profile,
          engine,
          name: probeName,
          network: "none",
          mounts: [],
          entrypoint: "/usr/local/bin/bun",
          command: ["--version"],
          timeoutMs: 30_000,
        });
        if (successful(probe, "Container Bun version probe") !== input.profile.commandVersion) {
          throw new Error("OCI image Bun version does not match the installed profile.");
        }
      } finally {
        await remove(engine, probeName);
      }
      const source = await snapshotSource({
        rootPath: input.rootPath,
        expectedHeadSha: input.headSha,
      });
      try {
        assertContainerDependencyAuthority(input.profile, source);
        const dependencySnapshotSha256 = await prepareDependencies({
          profile: input.profile,
          engine,
          source,
          identity: `${input.headSha}:resolve`,
        });
        return {
          executablePath: realpathSync(host!.engineExecutablePath),
          executableDigest: input.profile.sandbox.engine.clientSha256,
          observedCommandVersion: input.profile.commandVersion,
          container: {
            ...engineEvidence,
            sourceCommitSha: source.sourceCommitSha,
            sourceTreeSha: source.sourceTreeSha,
            sourceArchiveSha256: source.sourceArchiveSha256,
            lockfileSha256: source.lockfileSha256,
            manifestsSha256: source.manifestsSha256,
            dependencySnapshotSha256,
          },
        };
      } finally {
        rmSync(source.stagingDirectory, { recursive: true, force: true });
      }
    });

  const execute = async (input: {
    profile: WorkflowContainerRepositoryVerificationProfile;
    resolved: WorkflowResolvedContainerVerificationSnapshot;
    rootPath: string;
    headSha: string;
    runId: string;
    attemptFence: string;
  }): Promise<DockerVerificationExecution> =>
    await withEngine(input.profile, async (engine) => {
      const engineEvidence = await inspectEngine(input.profile, engine);
      if (
        engineEvidence.engineClientVersion !== input.resolved.engineClientVersion ||
        engineEvidence.engineServerVersion !== input.resolved.engineServerVersion ||
        engineEvidence.imageDigest !== input.resolved.imageDigest
      ) {
        throw new Error("Container engine or image changed after run creation.");
      }
      const source = await snapshotSource({
        rootPath: input.rootPath,
        expectedHeadSha: input.headSha,
      });
      const expectedSource = {
        sourceCommitSha: input.resolved.sourceCommitSha,
        sourceTreeSha: input.resolved.sourceTreeSha,
        sourceArchiveSha256: input.resolved.sourceArchiveSha256,
        lockfileSha256: input.resolved.lockfileSha256,
        manifestsSha256: input.resolved.manifestsSha256,
      };
      if (
        JSON.stringify(expectedSource) !==
        JSON.stringify({
          sourceCommitSha: source.sourceCommitSha,
          sourceTreeSha: source.sourceTreeSha,
          sourceArchiveSha256: source.sourceArchiveSha256,
          lockfileSha256: source.lockfileSha256,
          manifestsSha256: source.manifestsSha256,
        })
      ) {
        rmSync(source.stagingDirectory, { recursive: true, force: true });
        throw new Error("Container source or lockfile changed after run creation.");
      }
      try {
        assertContainerDependencyAuthority(input.profile, source);
      } catch (error) {
        rmSync(source.stagingDirectory, { recursive: true, force: true });
        throw error;
      }
      const identity = `${input.runId}:${input.attemptFence}`;
      const name = containerName("verify", identity);
      try {
        const dependencySnapshotSha256 = await prepareDependencies({
          profile: input.profile,
          engine,
          source,
          identity,
        });
        if (dependencySnapshotSha256 !== input.resolved.dependencySnapshotSha256) {
          throw new Error("Frozen Linux dependency snapshot changed after run creation.");
        }
        const process = await runManaged({
          profile: input.profile,
          engine,
          name,
          network: "none",
          mounts: [
            `type=bind,src=${source.sourcePath},dst=/workspace,readonly`,
            `type=bind,src=${source.dependenciesPath},dst=/workspace/node_modules,readonly`,
          ],
          entrypoint: "/usr/bin/timeout",
          command: [
            "--signal=TERM",
            "--kill-after=2s",
            `${Math.ceil(input.profile.timeoutMs / 1_000)}s`,
            "/usr/local/bin/bun",
            ...input.profile.argv,
          ],
          timeoutMs: input.profile.timeoutMs + 5_000,
        });
        return {
          process,
          dependencySnapshotSha256,
          testSummary: parseBunTestSummary(
            `${process.stdout.tail}\n${process.stderr.tail}`,
            process,
          ),
        };
      } finally {
        await remove(engine, name);
        rmSync(source.stagingDirectory, { recursive: true, force: true });
      }
    });

  const cancel = async (
    profile: WorkflowContainerRepositoryVerificationProfile,
    identity: string,
  ) => {
    if (!host) return;
    await withEngine(profile, async (engine) => {
      await remove(engine, containerName("prep", identity));
      await remove(engine, containerName("deps", identity));
      await remove(engine, containerName("verify", identity));
    });
  };

  const recover = async (profile: WorkflowContainerRepositoryVerificationProfile) => {
    if (!host) return;
    await withEngine(profile, async (engine) => {
      const ids = successful(
        await docker(engine, ["ps", "--all", "--quiet", "--filter", `label=${MANAGED_LABEL}`]),
        "Docker verification recovery",
      )
        .split("\n")
        .filter(Boolean);
      for (const id of ids) await remove(engine, id);
    });
  };

  const probeIsolation = async (input: {
    profile: WorkflowContainerRepositoryVerificationProfile;
    rootPath: string;
    headSha: string;
  }) =>
    await withEngine(input.profile, async (engine) => {
      await inspectEngine(input.profile, engine);
      const source = await snapshotSource({
        rootPath: input.rootPath,
        expectedHeadSha: input.headSha,
      });
      const successName = containerName("probe-success", randomUUID());
      const timeoutName = containerName("probe-timeout", randomUUID());
      const cancellationIdentity = randomUUID();
      const cancellationName = containerName("deps", cancellationIdentity);
      try {
        const success = await runManaged({
          profile: input.profile,
          engine,
          name: successName,
          network: "none",
          mounts: [`type=bind,src=${source.sourcePath},dst=/workspace,readonly`],
          entrypoint: "/usr/local/bin/bun",
          command: ["-e", ISOLATION_PROBE_SCRIPT],
          timeoutMs: 5_000,
        });
        if (successful(success, "Docker isolation probe") !== "isolation-ok") {
          throw new Error("Docker isolation probe returned unexpected evidence.");
        }
        await remove(engine, successName);
        const timeout = await runManaged({
          profile: input.profile,
          engine,
          name: timeoutName,
          network: "none",
          mounts: [`type=bind,src=${source.sourcePath},dst=/workspace,readonly`],
          entrypoint: "/usr/local/bin/bun",
          command: ["-e", TIMEOUT_PROBE_SCRIPT],
          timeoutMs: 500,
        });
        if (!timeout.timedOut) throw new Error("Docker timeout probe was not terminated.");
        await remove(engine, timeoutName);
        for (const name of [successName, timeoutName]) {
          const inspection = await docker(engine, ["inspect", name]);
          if (inspection.code === 0)
            throw new Error("Task-owned probe container survived cleanup.");
        }
        const cancellationProcess = runManaged({
          profile: input.profile,
          engine,
          name: cancellationName,
          network: "none",
          mounts: [`type=bind,src=${source.sourcePath},dst=/workspace,readonly`],
          entrypoint: "/usr/local/bin/bun",
          command: ["-e", TIMEOUT_PROBE_SCRIPT],
          timeoutMs: 60_000,
        });
        for (let attempt = 0; attempt < 100 && !active.has(cancellationName); attempt += 1) {
          await new Promise((resolve) => setTimeout(resolve, 20));
        }
        if (!active.has(cancellationName)) {
          throw new Error("Docker cancellation probe did not become active.");
        }
        await cancel(input.profile, cancellationIdentity);
        const cancellation = await cancellationProcess;
        const inspection = await docker(engine, ["inspect", cancellationName]);
        if (inspection.code === 0 || active.has(cancellationName)) {
          throw new Error("Cancelled dependency-attestation container survived cleanup.");
        }
        return { success, timeout, cancellation };
      } finally {
        await remove(engine, successName);
        await remove(engine, timeoutName);
        await remove(engine, cancellationName);
        rmSync(source.stagingDirectory, { recursive: true, force: true });
      }
    });

  return { resolve, execute, cancel, recover, probeIsolation, active };
}
