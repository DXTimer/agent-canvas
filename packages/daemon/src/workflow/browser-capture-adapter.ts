import { createHash } from "node:crypto";
import { spawn } from "node:child_process";
import {
  accessSync,
  chmodSync,
  constants as fsConstants,
  cpSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  rmSync,
  statSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, extname, join, relative, sep } from "node:path";
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";
import type { BrowserContext, Page } from "playwright-core";
import { canonicalWorkflowJson } from "@agent-canvas/shared";
import {
  BROWSER_CAPTURE_ADAPTER_ID,
  BROWSER_CAPTURE_ADAPTER_VERSION,
  type BrowserCaptureArtifactReceiptV1,
  type BrowserCaptureImplementationV1,
  type BrowserCaptureRequestV1,
  type BrowserCaptureTargetV1,
  type BrowserEvidenceReceiptV1,
} from "./browser-action-contracts";

const DEFAULT_TIMEOUT_MS = 20_000;
const DEFAULT_MAX_PAGE_CONTENT_BYTES = 2 * 1_024 * 1_024;
const DEFAULT_MAX_SCREENSHOT_BYTES = 5 * 1_024 * 1_024;
const DEFAULT_MAX_VIDEO_SOURCE_BYTES = 40 * 1_024 * 1_024;
const DEFAULT_MAX_VIDEO_BYTES = 8 * 1_024 * 1_024;
const DEFAULT_VIDEO_DURATION_MS = 1_500;
const DEFAULT_VIDEO_FRAMES_PER_SECOND = 4;
const MAX_DENIED_ORIGINS = 20;
const MAX_MARKER_LENGTH = 4_096;
const MAX_SELECTOR_LENGTH = 1_024;
const MAX_TITLE_LENGTH = 2_048;

export type BrowserCaptureBounds = {
  timeoutMs: number;
  maxPageContentBytes: number;
  maxScreenshotBytes: number;
  maxVideoSourceBytes: number;
  maxVideoBytes: number;
  videoDurationMs: number;
  videoFramesPerSecond: number;
};

export type BrowserCaptureBinary = {
  name: string;
  mediaType: "image/png" | "video/mp4";
  bytes: Buffer;
  digest: string;
  width: number;
  height: number;
};

export type BrowserCaptureResult = {
  receipt: BrowserEvidenceReceiptV1;
  screenshot: BrowserCaptureBinary;
  video?: BrowserCaptureBinary;
};

export type BrowserCapturePort = {
  preflight(): Promise<void>;
  resolve(target: BrowserCaptureTargetV1): Promise<BrowserCaptureImplementationV1>;
  capture(input: {
    request: BrowserCaptureRequestV1;
    context: { contextId: string; contextRevisionId: string };
    implementation: BrowserCaptureImplementationV1;
  }): Promise<BrowserCaptureResult>;
};

export type PlaywrightBrowserCaptureOptions = {
  chromeExecutablePath: string;
  ffmpegExecutablePath?: string;
  trustedExecutableRoots: readonly string[];
  bounds?: Partial<BrowserCaptureBounds>;
  viewport?: { width: number; height: number };
  now?: () => Date;
};

type CommandReceipt = { stdout: string; stderr: string };

function sha256(value: Buffer | string) {
  return createHash("sha256").update(value).digest("hex");
}

function executableDigest(path: string) {
  return sha256(readFileSync(path));
}

function assertExecutable(path: string, label: string) {
  accessSync(path, fsConstants.R_OK | fsConstants.X_OK);
  const stat = statSync(path);
  if (!stat.isFile()) throw new Error(`${label} is not a regular executable file.`);
  if ((stat.mode & 0o022) !== 0) {
    throw new Error(`${label} must not be group- or world-writable.`);
  }
}

function assertWithinRoots(path: string, roots: readonly string[], label: string) {
  if (!roots.some((root) => path === root || path.startsWith(`${root}${sep}`))) {
    throw new Error(`${label} is outside the daemon-configured trusted executable roots.`);
  }
}

function directoryDigest(
  root: string,
  limits = { maxFiles: 10_000, maxBytes: 128 * 1_024 * 1_024 },
) {
  const hash = createHash("sha256");
  let files = 0;
  let bytes = 0;
  const visit = (directory: string) => {
    for (const name of readdirSync(directory).sort()) {
      const path = join(directory, name);
      const stat = lstatSync(path);
      const entry = relative(root, path);
      if (stat.isDirectory()) {
        hash.update(`directory\0${entry}\0`);
        visit(path);
        continue;
      }
      if (stat.isSymbolicLink()) {
        hash.update(`symlink\0${entry}\0${readlinkSync(path)}\0`);
        continue;
      }
      if (!stat.isFile()) throw new Error("Playwright package contains an unsupported entry.");
      files += 1;
      bytes += stat.size;
      if (files > limits.maxFiles || bytes > limits.maxBytes) {
        throw new Error("Staged browser runtime exceeds its installed digest bounds.");
      }
      hash.update(`file\0${entry}\0${stat.size}\0`);
      hash.update(readFileSync(path));
    }
  };
  visit(root);
  return hash.digest("hex");
}

function boundedInteger(value: number, label: string, minimum: number, maximum: number) {
  if (!Number.isInteger(value) || value < minimum || value > maximum) {
    throw new Error(`${label} must be an integer between ${minimum} and ${maximum}.`);
  }
  return value;
}

function captureBounds(overrides: Partial<BrowserCaptureBounds> = {}): BrowserCaptureBounds {
  const bounds = {
    timeoutMs: boundedInteger(
      overrides.timeoutMs ?? DEFAULT_TIMEOUT_MS,
      "timeoutMs",
      1_000,
      60_000,
    ),
    maxPageContentBytes: boundedInteger(
      overrides.maxPageContentBytes ?? DEFAULT_MAX_PAGE_CONTENT_BYTES,
      "maxPageContentBytes",
      1_024,
      8 * 1_024 * 1_024,
    ),
    maxScreenshotBytes: boundedInteger(
      overrides.maxScreenshotBytes ?? DEFAULT_MAX_SCREENSHOT_BYTES,
      "maxScreenshotBytes",
      1_024,
      16 * 1_024 * 1_024,
    ),
    maxVideoSourceBytes: boundedInteger(
      overrides.maxVideoSourceBytes ?? DEFAULT_MAX_VIDEO_SOURCE_BYTES,
      "maxVideoSourceBytes",
      1_024,
      80 * 1_024 * 1_024,
    ),
    maxVideoBytes: boundedInteger(
      overrides.maxVideoBytes ?? DEFAULT_MAX_VIDEO_BYTES,
      "maxVideoBytes",
      1_024,
      32 * 1_024 * 1_024,
    ),
    videoDurationMs: boundedInteger(
      overrides.videoDurationMs ?? DEFAULT_VIDEO_DURATION_MS,
      "videoDurationMs",
      500,
      5_000,
    ),
    videoFramesPerSecond: boundedInteger(
      overrides.videoFramesPerSecond ?? DEFAULT_VIDEO_FRAMES_PER_SECOND,
      "videoFramesPerSecond",
      1,
      10,
    ),
  };
  const frameCount = Math.ceil((bounds.videoDurationMs / 1_000) * bounds.videoFramesPerSecond);
  if (frameCount > 20) throw new Error("Browser video capture may not exceed 20 source frames.");
  return bounds;
}

function loopbackUrl(value: string, label: string) {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error(`${label} is not a valid URL.`);
  }
  if (
    !["http:", "https:"].includes(url.protocol) ||
    !["127.0.0.1", "[::1]"].includes(url.hostname) ||
    url.username ||
    url.password ||
    url.search ||
    url.hash
  ) {
    throw new Error(
      `${label} must be a credential-free HTTP(S) URL on literal 127.0.0.1 or [::1] without query or fragment.`,
    );
  }
  return url;
}

function networkRequestPolicy(input: {
  value: string;
  method: string;
  targetUrl: string;
  navigationRequest: boolean;
  mainDocumentAllowed: boolean;
}) {
  const { value, method, targetUrl, navigationRequest, mainDocumentAllowed } = input;
  const url = new URL(value);
  if (["about:", "blob:", "data:"].includes(url.protocol)) return { allowed: true } as const;
  const target = new URL(targetUrl);
  if (url.origin !== target.origin || url.username || url.password) {
    return { allowed: false, reason: "cross_origin" } as const;
  }
  if (!["GET", "HEAD"].includes(method.toUpperCase())) {
    return { allowed: false, reason: "unsafe_method" } as const;
  }
  if (url.href !== target.href || !navigationRequest || mainDocumentAllowed) {
    return { allowed: false, reason: "subresource" } as const;
  }
  return { allowed: true, reason: "main_document" } as const;
}

function credentialFreeOrigin(value: string) {
  try {
    const url = new URL(value);
    return url.origin === "null" ? url.protocol : url.origin;
  } catch {
    return "invalid-url";
  }
}

export function assertBrowserCaptureRequest(input: BrowserCaptureRequestV1) {
  if (!input.targetId.trim() || input.targetId.length > 512 || /[\r\n]/u.test(input.targetId)) {
    throw new Error("Browser capture targetId is empty or exceeds its limit.");
  }
  return { ...input, targetId: input.targetId.trim() };
}

export function assertBrowserCaptureTarget(target: BrowserCaptureTargetV1) {
  const url = loopbackUrl(target.url, "Browser capture target URL");
  if (
    !target.bindingId.trim() ||
    target.bindingId.length > 512 ||
    !target.contextId.trim() ||
    !target.contextRevisionId.trim() ||
    !target.marker.selector.trim() ||
    target.marker.selector.length > MAX_SELECTOR_LENGTH ||
    !target.marker.expectedText.trim() ||
    target.marker.expectedText.length > MAX_MARKER_LENGTH ||
    !/^[a-f0-9]{64}$/u.test(target.sourceDigest)
  ) {
    throw new Error("Trusted browser target identity, marker, or source digest is invalid.");
  }
  return { ...target, url: url.href };
}

function playwrightCoreSource() {
  const require = createRequire(import.meta.url);
  const packagePath = require.resolve("playwright-core/package.json");
  const manifest = JSON.parse(readFileSync(packagePath, "utf8")) as { version?: unknown };
  if (typeof manifest.version !== "string" || !manifest.version.trim()) {
    throw new Error("Installed playwright-core version is unavailable.");
  }
  return {
    version: manifest.version,
    root: dirname(packagePath),
  };
}

function applicationBundle(path: string) {
  let current = dirname(path);
  for (;;) {
    if (extname(current) === ".app") return current;
    const parent = dirname(current);
    if (parent === current) return undefined;
    current = parent;
  }
}

function makeReadOnlyTree(root: string) {
  const visit = (path: string) => {
    const stat = lstatSync(path);
    if (stat.isSymbolicLink()) return;
    if (stat.isDirectory()) {
      for (const name of readdirSync(path)) visit(join(path, name));
      chmodSync(path, 0o500);
      return;
    }
    if (!stat.isFile()) throw new Error("Staged browser runtime contains an unsupported entry.");
    chmodSync(path, stat.mode & 0o111 ? 0o500 : 0o400);
  };
  visit(root);
}

function removeStagedRuntime(root: string) {
  const makeWritable = (path: string) => {
    const stat = lstatSync(path);
    if (stat.isSymbolicLink()) return;
    if (stat.isDirectory()) {
      chmodSync(path, 0o700);
      for (const name of readdirSync(path)) makeWritable(join(path, name));
      return;
    }
    if (stat.isFile()) chmodSync(path, stat.mode & 0o111 ? 0o700 : 0o600);
  };
  try {
    makeWritable(root);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

type StagedBrowserRuntime = {
  root: string;
  playwright: {
    version: string;
    digest: string;
    root: string;
    chromium: (typeof import("playwright-core"))["chromium"];
  };
  engine: {
    executablePath: string;
    executableDigest: string;
    runtimeRoot: string;
    runtimeDigest: string;
  };
  encoder?: {
    executablePath: string;
    executableDigest: string;
    runtimeRoot: string;
    runtimeDigest: string;
  };
};

function pngDimensions(bytes: Buffer) {
  const signature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  if (bytes.length < 24 || !bytes.subarray(0, 8).equals(signature)) {
    throw new Error("Browser screenshot is not a valid PNG payload.");
  }
  return { width: bytes.readUInt32BE(16), height: bytes.readUInt32BE(20) };
}

function commandEnvironment(ephemeralHome: string, tempRoot: string) {
  return {
    HOME: ephemeralHome,
    TMPDIR: tempRoot,
    PATH: "/usr/bin:/bin:/usr/sbin:/sbin:/opt/homebrew/bin",
    LANG: "en_US.UTF-8",
    LC_ALL: "en_US.UTF-8",
  };
}

async function runCommand(
  executable: string,
  args: readonly string[],
  options: {
    cwd: string;
    env: Record<string, string>;
    timeoutMs: number;
    maxOutputBytes?: number;
  },
): Promise<CommandReceipt> {
  const maxOutputBytes = options.maxOutputBytes ?? 64 * 1_024;
  return await new Promise((resolve, reject) => {
    const child = spawn(executable, [...args], {
      cwd: options.cwd,
      env: options.env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    let outputBytes = 0;
    let finished = false;
    const fail = (error: Error) => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      child.kill("SIGKILL");
      reject(error);
    };
    const append = (target: Buffer[], chunk: Buffer) => {
      outputBytes += chunk.length;
      if (outputBytes > maxOutputBytes) {
        fail(new Error(`${basename(executable)} output exceeded ${maxOutputBytes} bytes.`));
        return;
      }
      target.push(chunk);
    };
    child.stdout.on("data", (chunk: Buffer) => append(stdout, chunk));
    child.stderr.on("data", (chunk: Buffer) => append(stderr, chunk));
    child.once("error", fail);
    child.once("exit", (code, signal) => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      const receipt = {
        stdout: Buffer.concat(stdout).toString("utf8"),
        stderr: Buffer.concat(stderr).toString("utf8"),
      };
      if (code !== 0) {
        reject(
          new Error(
            `${basename(executable)} exited ${code ?? signal ?? "without a status"}: ${receipt.stderr.trim()}`,
          ),
        );
        return;
      }
      resolve(receipt);
    });
    const timer = setTimeout(
      () => fail(new Error(`${basename(executable)} exceeded its execution timeout.`)),
      options.timeoutMs,
    );
    timer.unref();
  });
}

async function probeExecutable(
  executablePath: string,
  args: readonly string[],
  version: (receipt: CommandReceipt) => string,
) {
  const tempRoot = mkdtempSync(join(tmpdir(), "agent-canvas-browser-probe-"));
  const ephemeralHome = join(tempRoot, "home");
  mkdirSync(ephemeralHome, { recursive: true, mode: 0o700 });
  try {
    const before = executableDigest(executablePath);
    const receipt = await runCommand(executablePath, args, {
      cwd: tempRoot,
      env: commandEnvironment(ephemeralHome, tempRoot),
      timeoutMs: 5_000,
    });
    const after = executableDigest(executablePath);
    if (before !== after) throw new Error(`${basename(executablePath)} changed during probing.`);
    return { version: version(receipt), executableDigest: after };
  } finally {
    rmSync(tempRoot, { recursive: true, force: true });
  }
}

function firstLine(receipt: CommandReceipt) {
  const line = receipt.stdout.split(/\r?\n/u)[0]?.trim();
  if (!line) throw new Error("Executable did not report a version.");
  return line;
}

function chromeVersion(receipt: CommandReceipt) {
  const match = firstLine(receipt).match(/(\d+(?:\.\d+){2,3})/u);
  if (!match?.[1]) throw new Error("Chrome did not report a parseable version.");
  return match[1];
}

async function recordVideo(input: {
  page: Page;
  tempRoot: string;
  ephemeralHome: string;
  encoder: NonNullable<BrowserCaptureImplementationV1["encoder"]>;
  encoderExecutablePath: string;
  bounds: BrowserCaptureBounds;
  width: number;
  height: number;
  deadlineEpochMs: number;
}) {
  const framesDirectory = join(input.tempRoot, "video-frames");
  mkdirSync(framesDirectory, { recursive: true, mode: 0o700 });
  const frameCount = Math.ceil(
    (input.bounds.videoDurationMs / 1_000) * input.bounds.videoFramesPerSecond,
  );
  const frameIntervalMs = Math.max(
    1,
    Math.floor(input.bounds.videoDurationMs / Math.max(1, frameCount)),
  );
  let sourceBytes = 0;
  for (let frame = 0; frame < frameCount; frame += 1) {
    if (Date.now() >= input.deadlineEpochMs) {
      throw new Error("Browser video capture exceeded the installed action timeout.");
    }
    const frameBytes = Buffer.from(
      await input.page.screenshot({
        path: join(framesDirectory, `frame-${String(frame).padStart(4, "0")}.png`),
        type: "png",
        fullPage: false,
        animations: "allow",
      }),
    );
    sourceBytes += frameBytes.length;
    if (
      frameBytes.length > input.bounds.maxScreenshotBytes ||
      sourceBytes > input.bounds.maxVideoSourceBytes
    ) {
      throw new Error("Browser video source frames exceed their installed byte limit.");
    }
    if (frame + 1 < frameCount) await input.page.waitForTimeout(frameIntervalMs);
  }
  const videoPath = join(input.tempRoot, "browser-evidence.mp4");
  const env = commandEnvironment(input.ephemeralHome, input.tempRoot);
  if (executableDigest(input.encoderExecutablePath) !== input.encoder.executableDigest) {
    throw new Error("FFmpeg executable no longer matches the resolved implementation pin.");
  }
  const version = await runCommand(input.encoderExecutablePath, ["-version"], {
    cwd: input.tempRoot,
    env,
    timeoutMs: Math.min(5_000, Math.max(1, input.deadlineEpochMs - Date.now())),
  });
  await runCommand(
    input.encoderExecutablePath,
    [
      "-nostdin",
      "-hide_banner",
      "-loglevel",
      "error",
      "-y",
      "-framerate",
      String(input.bounds.videoFramesPerSecond),
      "-i",
      join(framesDirectory, "frame-%04d.png"),
      "-frames:v",
      String(frameCount),
      "-an",
      "-c:v",
      "libx264",
      "-pix_fmt",
      "yuv420p",
      "-movflags",
      "+faststart",
      "-fs",
      String(input.bounds.maxVideoBytes),
      videoPath,
    ],
    {
      cwd: input.tempRoot,
      env,
      timeoutMs: Math.max(1, input.deadlineEpochMs - Date.now()),
    },
  );
  const bytes = readFileSync(videoPath);
  if (!bytes.length || bytes.length > input.bounds.maxVideoBytes) {
    throw new Error("Browser video is empty or exceeds its installed byte limit.");
  }
  const observedVersion = firstLine(version);
  if (
    observedVersion !== input.encoder.version ||
    executableDigest(input.encoderExecutablePath) !== input.encoder.executableDigest
  ) {
    throw new Error("FFmpeg identity changed during browser video encoding.");
  }
  return {
    binary: {
      name: "browser-evidence-v1.mp4",
      mediaType: "video/mp4" as const,
      bytes,
      digest: sha256(bytes),
      width: input.width,
      height: input.height,
    },
    encoderVersion: observedVersion,
    encoderExecutableDigest: input.encoder.executableDigest,
  };
}

function artifactReceipt(binary: BrowserCaptureBinary): BrowserCaptureArtifactReceiptV1 {
  return {
    name: binary.name,
    mediaType: binary.mediaType,
    bytes: binary.bytes.length,
    digest: binary.digest,
    width: binary.width,
    height: binary.height,
  };
}

export function createPlaywrightBrowserCapturePort(
  options: PlaywrightBrowserCaptureOptions,
): BrowserCapturePort {
  const chromeExecutablePath = realpathSync(options.chromeExecutablePath);
  const ffmpegExecutablePath = options.ffmpegExecutablePath
    ? realpathSync(options.ffmpegExecutablePath)
    : undefined;
  const trustedExecutableRoots = options.trustedExecutableRoots.map((root) => realpathSync(root));
  if (!trustedExecutableRoots.length) {
    throw new Error("At least one daemon-configured trusted executable root is required.");
  }
  const processRoot = realpathSync(process.cwd());
  const temporaryRoot = realpathSync(tmpdir());
  for (const root of trustedExecutableRoots) {
    if (
      root === processRoot ||
      root.startsWith(`${processRoot}${sep}`) ||
      root === temporaryRoot ||
      root.startsWith(`${temporaryRoot}${sep}`) ||
      (statSync(root).mode & 0o022) !== 0
    ) {
      throw new Error(
        "Trusted executable roots must be host-provisioned, non-writable, and outside the workspace and temporary directory.",
      );
    }
  }
  const bounds = captureBounds(options.bounds);
  const viewport = {
    width: boundedInteger(options.viewport?.width ?? 1_280, "viewport.width", 320, 3_840),
    height: boundedInteger(options.viewport?.height ?? 720, "viewport.height", 240, 2_160),
  };
  const now = options.now ?? (() => new Date());

  let stagedRuntimePromise: Promise<StagedBrowserRuntime> | undefined;
  let stagedRuntimeUsers = 0;

  const stageRuntime = async (): Promise<StagedBrowserRuntime> => {
    const root = mkdtempSync(join(tmpdir(), "agent-canvas-browser-runtime-"));
    try {
      const playwrightSource = playwrightCoreSource();
      const playwrightRoot = join(root, "playwright-core");
      cpSync(playwrightSource.root, playwrightRoot, {
        recursive: true,
        dereference: false,
        preserveTimestamps: true,
      });
      const sourceBundle = applicationBundle(chromeExecutablePath);
      const engineRoot = join(root, sourceBundle ? basename(sourceBundle) : "chromium-runtime");
      if (sourceBundle) {
        cpSync(sourceBundle, engineRoot, {
          recursive: true,
          dereference: false,
          preserveTimestamps: true,
        });
      } else {
        mkdirSync(engineRoot, { mode: 0o700 });
        cpSync(chromeExecutablePath, join(engineRoot, basename(chromeExecutablePath)), {
          preserveTimestamps: true,
        });
      }
      const engineExecutablePath = sourceBundle
        ? join(engineRoot, relative(sourceBundle, chromeExecutablePath))
        : join(engineRoot, basename(chromeExecutablePath));
      const encoderRoot = ffmpegExecutablePath ? join(root, "ffmpeg-runtime") : undefined;
      const encoderExecutablePath =
        ffmpegExecutablePath && encoderRoot
          ? join(encoderRoot, basename(ffmpegExecutablePath))
          : undefined;
      if (ffmpegExecutablePath && encoderRoot && encoderExecutablePath) {
        mkdirSync(encoderRoot, { mode: 0o700 });
        cpSync(ffmpegExecutablePath, encoderExecutablePath, { preserveTimestamps: true });
      }
      makeReadOnlyTree(playwrightRoot);
      makeReadOnlyTree(engineRoot);
      if (encoderRoot) makeReadOnlyTree(encoderRoot);
      chmodSync(root, 0o500);
      const packageDigest = directoryDigest(playwrightRoot);
      const engineRuntimeDigest = directoryDigest(engineRoot, {
        maxFiles: 50_000,
        maxBytes: 1_024 * 1_024 * 1_024,
      });
      const encoderRuntimeDigest = encoderRoot ? directoryDigest(encoderRoot) : undefined;
      const loaded = await import(pathToFileURL(join(playwrightRoot, "index.mjs")).href);
      if (!loaded.chromium) throw new Error("Staged playwright-core did not export Chromium.");
      return {
        root,
        playwright: {
          version: playwrightSource.version,
          digest: packageDigest,
          root: playwrightRoot,
          chromium: loaded.chromium,
        },
        engine: {
          executablePath: engineExecutablePath,
          executableDigest: executableDigest(engineExecutablePath),
          runtimeRoot: engineRoot,
          runtimeDigest: engineRuntimeDigest,
        },
        ...(encoderRoot && encoderExecutablePath && encoderRuntimeDigest
          ? {
              encoder: {
                executablePath: encoderExecutablePath,
                executableDigest: executableDigest(encoderExecutablePath),
                runtimeRoot: encoderRoot,
                runtimeDigest: encoderRuntimeDigest,
              },
            }
          : {}),
      };
    } catch (error) {
      removeStagedRuntime(root);
      throw error;
    }
  };

  const acquireRuntime = async () => {
    stagedRuntimePromise ??= stageRuntime();
    const runtime = await stagedRuntimePromise;
    stagedRuntimeUsers += 1;
    return runtime;
  };

  const releaseRuntime = (runtime: StagedBrowserRuntime) => {
    if (stagedRuntimeUsers < 1) {
      throw new Error("Staged browser runtime was released more than once.");
    }
    stagedRuntimeUsers -= 1;
    if (stagedRuntimeUsers === 0) {
      stagedRuntimePromise = undefined;
      removeStagedRuntime(runtime.root);
    }
  };

  const preflight = async () => {
    assertWithinRoots(chromeExecutablePath, trustedExecutableRoots, "Chrome executable");
    assertExecutable(chromeExecutablePath, "Chrome executable");
    if (ffmpegExecutablePath) {
      assertWithinRoots(ffmpegExecutablePath, trustedExecutableRoots, "FFmpeg executable");
      assertExecutable(ffmpegExecutablePath, "FFmpeg executable");
    }
    playwrightCoreSource();
  };

  const resolveImplementation: BrowserCapturePort["resolve"] = async (rawTarget) => {
    await preflight();
    const target = assertBrowserCaptureTarget(rawTarget);
    const runtime = await acquireRuntime();
    try {
      const engine = await probeExecutable(
        runtime.engine.executablePath,
        ["--version"],
        chromeVersion,
      );
      const encoder = runtime.encoder
        ? await probeExecutable(runtime.encoder.executablePath, ["-version"], firstLine)
        : undefined;
      const targetWithDigest = { ...target, digest: sha256(canonicalWorkflowJson(target)) };
      const pin: Omit<BrowserCaptureImplementationV1, "digest"> = {
        version: 1 as const,
        adapter: {
          id: BROWSER_CAPTURE_ADAPTER_ID,
          version: BROWSER_CAPTURE_ADAPTER_VERSION,
          library: "playwright-core" as const,
          libraryVersion: runtime.playwright.version,
          packageDigest: runtime.playwright.digest,
          executionIsolation: "daemon_private_read_only_stage" as const,
          replacementProtected: true as const,
          protectionScope: "untrusted_workflow_and_browser_process" as const,
        },
        engine: {
          name: "chromium" as const,
          browserVersion: engine.version,
          executablePath: chromeExecutablePath,
          executableDigest: engine.executableDigest,
          runtimeDigest: runtime.engine.runtimeDigest,
          trustBoundary: "daemon_private_staged_copy" as const,
          replacementProtected: true as const,
          protectionScope: "untrusted_workflow_and_browser_process" as const,
        },
        ...(encoder && ffmpegExecutablePath && runtime.encoder
          ? {
              encoder: {
                name: "ffmpeg" as const,
                version: encoder.version,
                executablePath: ffmpegExecutablePath,
                executableDigest: encoder.executableDigest,
                runtimeDigest: runtime.encoder.runtimeDigest,
                trustBoundary:
                  "daemon_private_staged_executable_with_trusted_host_dynamic_libraries" as const,
                replacementProtected: false as const,
                protectionScope: "staged_executable_only" as const,
              },
            }
          : {}),
        target: targetWithDigest,
      };
      return { ...pin, digest: sha256(canonicalWorkflowJson(pin)) };
    } finally {
      releaseRuntime(runtime);
    }
  };

  const capture: BrowserCapturePort["capture"] = async ({
    request: rawRequest,
    context,
    implementation,
  }) => {
    const runtime = await acquireRuntime();
    try {
      const request = assertBrowserCaptureRequest(rawRequest);
      if (!context.contextId.trim() || !context.contextRevisionId.trim()) {
        throw new Error("Browser evidence requires an exact context revision.");
      }
      const { digest: _targetDigest, ...target } = implementation.target;
      if (
        request.targetId !== target.bindingId ||
        context.contextId !== target.contextId ||
        context.contextRevisionId !== target.contextRevisionId
      ) {
        throw new Error("Browser request, target binding, and context revision do not match.");
      }
      const currentImplementation = await resolveImplementation(target);
      if (canonicalWorkflowJson(currentImplementation) !== canonicalWorkflowJson(implementation)) {
        throw new Error("Browser implementation or target no longer matches its resolved pin.");
      }
      if (request.captureVideo && !implementation.encoder) {
        throw new Error(
          "Browser video was requested but no trusted FFmpeg executable is installed.",
        );
      }
      const tempRoot = mkdtempSync(join(tmpdir(), "agent-canvas-browser-evidence-"));
      const profileDirectory = join(tempRoot, "profile");
      const ephemeralHome = join(tempRoot, "home");
      mkdirSync(profileDirectory, { recursive: true, mode: 0o700 });
      mkdirSync(ephemeralHome, { recursive: true, mode: 0o700 });
      const startedAt = now();
      const deniedOrigins = new Set<string>();
      let deniedRequestCount = 0;
      let deniedUnsafeMethodCount = 0;
      let deniedCrossOriginCount = 0;
      let deniedWebSocketCount = 0;
      let deniedSubresourceCount = 0;
      let mainDocumentAllowed = false;
      let browserContext: BrowserContext | undefined;
      let captureResult:
        | (Omit<BrowserCaptureResult, "receipt"> & {
            receipt: Omit<BrowserEvidenceReceiptV1, "cleanup" | "timing"> & {
              timing: Omit<BrowserEvidenceReceiptV1["timing"], "completedAt" | "durationMs">;
            };
          })
        | undefined;
      let timeout: ReturnType<typeof setTimeout> | undefined;
      const deadlineEpochMs = Date.now() + bounds.timeoutMs;
      try {
        browserContext = await runtime.playwright.chromium.launchPersistentContext(
          profileDirectory,
          {
            executablePath: runtime.engine.executablePath,
            headless: true,
            chromiumSandbox: true,
            serviceWorkers: "block",
            viewport,
            acceptDownloads: false,
            timeout: bounds.timeoutMs,
            env: commandEnvironment(ephemeralHome, tempRoot),
            args: [
              "--disable-background-networking",
              "--disable-breakpad",
              "--disable-client-side-phishing-detection",
              "--disable-component-update",
              "--disable-default-apps",
              "--disable-domain-reliability",
              "--disable-features=OptimizationHints,MediaRouter",
              "--disable-sync",
              "--metrics-recording-only",
              "--no-first-run",
              "--no-default-browser-check",
            ],
          },
        );
        const remainingMs = () => Math.max(1, deadlineEpochMs - Date.now());
        timeout = setTimeout(
          () => void browserContext?.close().catch(() => undefined),
          remainingMs(),
        );
        timeout.unref();
        await browserContext.route("**/*", async (route) => {
          const url = route.request().url();
          const policy = networkRequestPolicy({
            value: url,
            method: route.request().method(),
            targetUrl: target.url,
            navigationRequest: route.request().isNavigationRequest(),
            mainDocumentAllowed,
          });
          if (policy.allowed) {
            if (policy.reason === "main_document") mainDocumentAllowed = true;
            await route.continue();
            return;
          }
          deniedRequestCount += 1;
          if (policy.reason === "unsafe_method") deniedUnsafeMethodCount += 1;
          else if (policy.reason === "cross_origin") deniedCrossOriginCount += 1;
          else deniedSubresourceCount += 1;
          if (policy.reason === "cross_origin" && deniedOrigins.size < MAX_DENIED_ORIGINS) {
            deniedOrigins.add(credentialFreeOrigin(url));
          }
          await route.abort("blockedbyclient");
        });
        await browserContext.routeWebSocket(/.*/u, async (route) => {
          const url = route.url();
          deniedRequestCount += 1;
          deniedWebSocketCount += 1;
          if (new URL(url).origin !== new URL(target.url).origin) {
            deniedCrossOriginCount += 1;
            if (deniedOrigins.size < MAX_DENIED_ORIGINS) {
              deniedOrigins.add(credentialFreeOrigin(url));
            }
          }
          await route.close({ code: 1008, reason: "WebSockets are denied for read-only capture." });
        });
        const page = browserContext.pages()[0] ?? (await browserContext.newPage());
        const response = await page.goto(target.url, {
          waitUntil: "domcontentloaded",
          timeout: remainingMs(),
        });
        if (!response || response.status() < 200 || response.status() >= 300) {
          throw new Error("Browser target did not return a successful main-document response.");
        }
        const finalUrl = loopbackUrl(page.url(), "Browser final URL").href;
        if (finalUrl !== target.url)
          throw new Error("Browser target redirected away from its pin.");
        const sourceBytes = Buffer.from(await response.body());
        if (sourceBytes.length > bounds.maxPageContentBytes) {
          throw new Error("Browser source document exceeds its installed byte limit.");
        }
        if (sha256(sourceBytes) !== target.sourceDigest) {
          throw new Error("Browser source document bytes do not match the trusted target pin.");
        }
        const marker = page.locator(target.marker.selector).first();
        await marker.waitFor({ state: "visible", timeout: remainingMs() });
        const observedMarker = await marker.innerText({ timeout: remainingMs() });
        if (!observedMarker.includes(target.marker.expectedText)) {
          throw new Error("Visible browser marker does not contain the expected text.");
        }
        const title = await page.title();
        if (title.length > MAX_TITLE_LENGTH)
          throw new Error("Browser page title exceeds its limit.");
        const screenshotBytes = Buffer.from(
          await page.screenshot({ type: "png", fullPage: false, animations: "allow" }),
        );
        if (!screenshotBytes.length || screenshotBytes.length > bounds.maxScreenshotBytes) {
          throw new Error("Browser screenshot is empty or exceeds its installed byte limit.");
        }
        const dimensions = pngDimensions(screenshotBytes);
        const screenshot: BrowserCaptureBinary = {
          name: "browser-evidence-v1.png",
          mediaType: "image/png",
          bytes: screenshotBytes,
          digest: sha256(screenshotBytes),
          ...dimensions,
        };
        const capturedAt = now();
        const content = await page.content();
        if (Buffer.byteLength(content) > bounds.maxPageContentBytes) {
          throw new Error("Browser page content exceeds its installed byte limit.");
        }
        const video = request.captureVideo
          ? await recordVideo({
              page,
              tempRoot,
              ephemeralHome,
              encoder: implementation.encoder as NonNullable<
                BrowserCaptureImplementationV1["encoder"]
              >,
              encoderExecutablePath: runtime.encoder?.executablePath ?? "",
              bounds,
              ...dimensions,
              deadlineEpochMs,
            })
          : undefined;
        const browserVersion = browserContext.browser()?.version();
        if (browserVersion !== implementation.engine.browserVersion) {
          throw new Error(
            "Launched Chrome version does not match the resolved implementation pin.",
          );
        }
        if (
          executableDigest(runtime.engine.executablePath) !== implementation.engine.executableDigest
        ) {
          throw new Error("Chrome executable changed during browser evidence capture.");
        }
        captureResult = {
          screenshot,
          ...(video ? { video: video.binary } : {}),
          receipt: {
            version: 1,
            implementationDigest: implementation.digest,
            adapter: implementation.adapter,
            engine: implementation.engine,
            target: {
              bindingId: target.bindingId,
              url: target.url,
              finalUrl,
              targetDigest: implementation.target.digest,
              sourceDigest: target.sourceDigest,
              policy: "loopback_only",
            },
            page: {
              title,
              markerSelector: target.marker.selector,
              expectedMarkerDigest: sha256(target.marker.expectedText),
              observedMarkerDigest: sha256(observedMarker),
              contentDigest: sha256(content),
            },
            network: {
              scope: "browser_context_http_and_websocket",
              documentPolicy: "single_self_contained_main_document",
              externalNetworkAllowed: false,
              processNetworkSandboxed: false,
              browserBackgroundControls: "best_effort_chromium_flags",
              serviceWorkersBlocked: true,
              deniedRequestCount,
              deniedUnsafeMethodCount,
              deniedCrossOriginCount,
              deniedWebSocketCount,
              deniedSubresourceCount,
              deniedOrigins: [...deniedOrigins].sort(),
            },
            timing: { startedAt: startedAt.toISOString(), capturedAt: capturedAt.toISOString() },
            bounds,
            screenshot: artifactReceipt(screenshot),
            ...(video
              ? {
                  video: {
                    ...artifactReceipt(video.binary),
                    durationMs: bounds.videoDurationMs,
                    framesPerSecond: bounds.videoFramesPerSecond,
                    encoderVersion: video.encoderVersion,
                    encoderExecutableDigest: video.encoderExecutableDigest,
                    encoderRuntimeDigest: implementation.encoder?.runtimeDigest as string,
                    encoderTrustBoundary:
                      "daemon_private_staged_executable_with_trusted_host_dynamic_libraries",
                    encoderReplacementProtected: false,
                  },
                }
              : {}),
            applicability: {
              kind: "context_revision",
              contextId: context.contextId,
              revisionId: context.contextRevisionId,
            },
          },
        };
      } finally {
        if (timeout) clearTimeout(timeout);
        await browserContext?.close().catch(() => undefined);
        rmSync(tempRoot, { recursive: true, force: true });
      }
      if (!captureResult) throw new Error("Browser evidence capture did not produce a result.");
      const completedAt = now();
      if (directoryDigest(runtime.playwright.root) !== implementation.adapter.packageDigest) {
        throw new Error("Staged Playwright implementation changed during browser capture.");
      }
      if (
        directoryDigest(runtime.engine.runtimeRoot, {
          maxFiles: 50_000,
          maxBytes: 1_024 * 1_024 * 1_024,
        }) !== implementation.engine.runtimeDigest
      ) {
        throw new Error("Staged Chrome runtime changed during browser capture.");
      }
      if (
        implementation.encoder &&
        (!runtime.encoder ||
          directoryDigest(runtime.encoder.runtimeRoot) !== implementation.encoder.runtimeDigest)
      ) {
        throw new Error("Staged FFmpeg runtime changed during browser capture.");
      }
      const verifiedImplementation = await resolveImplementation(target);
      if (canonicalWorkflowJson(verifiedImplementation) !== canonicalWorkflowJson(implementation)) {
        throw new Error("Browser implementation or target changed after capture.");
      }
      const result: BrowserCaptureResult = {
        ...captureResult,
        receipt: {
          ...captureResult.receipt,
          timing: {
            ...captureResult.receipt.timing,
            completedAt: completedAt.toISOString(),
            durationMs: Math.max(0, completedAt.getTime() - startedAt.getTime()),
          },
          cleanup: { freshProfile: true, ephemeralHome: true, completed: true },
        },
      };
      return result;
    } finally {
      releaseRuntime(runtime);
    }
  };

  return { preflight, resolve: resolveImplementation, capture };
}
