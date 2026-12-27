import { createPublicKey, verify } from "node:crypto";
import { createWriteStream } from "node:fs";
import { chmod, mkdir, mkdtemp, rename, rm, writeFile, readFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { CodexRuntimeManifest, SignedCodexRuntimeManifest } from "@agent-canvas/shared";
import { probeCodex, runFile, sha256File } from "./probe";
import { discoverCommandPathAsync } from "../system/commands";

export const CODEX_RUNTIME_REPOSITORY = "DXTimer/agent-canvas-releases";
export const CODEX_RUNTIME_BRANCH = "gh-pages";
export const CODEX_RUNTIME_FEED =
  "https://dxtimer.github.io/agent-canvas-releases/codex-runtime.json";
export const CODEX_RUNTIME_PUBLIC_KEY =
  "MCowBQYDK2VwAyEAj0d0v30LEr4rcT2GIdK+ZsF16qbl3spEvooW/L7UFJY=";
export class CodexReleaseAccessError extends Error {}
export function codexTarget(platform = process.platform, arch = process.arch) {
  if (!["darwin", "linux"].includes(platform) || !["arm64", "x64"].includes(arch))
    throw new Error("Managed Codex requires macOS or Linux on arm64 or x64.");
  return `${arch === "arm64" ? "aarch64" : "x86_64"}-${platform === "darwin" ? "apple-darwin" : "unknown-linux-musl"}`;
}
export function verifyCodexManifest(
  envelope: SignedCodexRuntimeManifest,
  publicKey = CODEX_RUNTIME_PUBLIC_KEY,
): CodexRuntimeManifest {
  if (
    typeof envelope?.payload !== "string" ||
    typeof envelope?.signature !== "string" ||
    envelope.payload.length > 131072
  )
    throw new Error("Invalid Codex recommendation manifest.");
  const payload = Buffer.from(envelope.payload, "base64");
  const signature = Buffer.from(envelope.signature, "base64");
  if (
    signature.length !== 64 ||
    !verify(
      null,
      payload,
      createPublicKey({ key: Buffer.from(publicKey, "base64"), format: "der", type: "spki" }),
      signature,
    )
  )
    throw new Error("Codex recommendation signature did not verify.");
  const manifest = JSON.parse(payload.toString("utf8")) as CodexRuntimeManifest;
  if (
    manifest.schema !== 1 ||
    manifest.adapter !== 1 ||
    !Array.isArray(manifest.releases) ||
    manifest.releases.length > 100 ||
    !Number.isFinite(Date.parse(manifest.publishedAt))
  )
    throw new Error("Unsupported Codex recommendation manifest.");
  for (const release of manifest.releases) {
    if (
      !/^\d+\.\d+\.\d+$/.test(release.version) ||
      !/^(aarch64|x86_64)-(apple-darwin|unknown-linux-musl)$/.test(release.target) ||
      !/^[a-f0-9]{64}$/.test(release.sha256) ||
      !/^[a-f0-9]{64}$/.test(release.executableSha256) ||
      !/^[a-f0-9]{64}$/.test(release.acceptanceSha256) ||
      release.executable !== "bin/codex" ||
      release.url !==
        `https://github.com/openai/codex/releases/download/rust-v${release.version}/codex-package-${release.target}.tar.gz`
    )
      throw new Error("Invalid Codex recommendation artifact.");
  }
  return manifest;
}
export async function readCodexManifest(signal?: AbortSignal) {
  let response: Response | undefined;
  try {
    response = await fetch(CODEX_RUNTIME_FEED, {
      signal: signal
        ? AbortSignal.any([signal, AbortSignal.timeout(15000)])
        : AbortSignal.timeout(15000),
    });
  } catch {
    signal?.throwIfAborted();
  }
  if (!response?.ok) {
    await response?.body?.cancel();
    // Private release repositories use the host's existing GitHub or SSH access.
    // Credentials stay on that host; every recommendation still needs its signature.
    return verifyCodexManifest(await readRepositoryManifest(signal));
  }
  const reader = response.body!.getReader();
  let size = 0;
  const chunks: Uint8Array[] = [];
  try {
    for (;;) {
      const value = await reader.read();
      if (value.done) break;
      size += value.value.length;
      if (size > 160000) throw new Error("Codex recommendation exceeds the size limit.");
      chunks.push(value.value);
    }
  } finally {
    await reader.cancel();
  }
  return verifyCodexManifest(JSON.parse(Buffer.concat(chunks).toString("utf8")));
}
async function readRepositoryManifest(signal?: AbortSignal) {
  const gh = await discoverCommandPathAsync("gh");
  if (gh) {
    try {
      const { stdout } = await runFile(
        gh,
        [
          "api",
          `repos/${CODEX_RUNTIME_REPOSITORY}/contents/codex-runtime.json?ref=${CODEX_RUNTIME_BRANCH}`,
          "-H",
          "Accept: application/vnd.github.raw+json",
        ],
        { timeout: 15000, maxBuffer: 160000, signal },
      );
      return JSON.parse(stdout);
    } catch {
      signal?.throwIfAborted();
    }
  }
  const git = await discoverCommandPathAsync("git");
  if (git) {
    const directory = await mkdtemp(join(tmpdir(), "canvas-codex-feed-"));
    try {
      await runFile(
        git,
        [
          "-c",
          "core.sshCommand=ssh -o BatchMode=yes -o ConnectTimeout=10",
          "clone",
          "--quiet",
          "--depth=1",
          "--single-branch",
          "--branch",
          CODEX_RUNTIME_BRANCH,
          `git@github.com:${CODEX_RUNTIME_REPOSITORY}.git`,
          directory,
        ],
        {
          timeout: 25000,
          maxBuffer: 160000,
          signal,
          env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
        },
      );
      const bytes = await readFile(join(directory, "codex-runtime.json"));
      if (bytes.length > 160000) throw new Error("Recommendation exceeds its size limit.");
      return JSON.parse(bytes.toString("utf8"));
    } catch {
      signal?.throwIfAborted();
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  }
  throw new CodexReleaseAccessError(
    "Could not check Codex releases. This host needs access to the Agent Canvas release repository through GitHub CLI or SSH. Restore its repository access and connection, then Retry.",
  );
}
export async function installCodexRelease(
  directory: string,
  release: CodexRuntimeManifest["releases"][number],
  signal: AbortSignal,
  stage: (message: string) => void,
  dependencies: {
    download?: (url: string, init: RequestInit) => Promise<Response>;
    probe?: typeof probeCodex;
  } = {},
) {
  const probe = dependencies.probe ?? probeCodex;
  await mkdir(join(directory, "releases"), { recursive: true, mode: 0o700 });
  const destination = join(directory, "releases", `${release.version}-${release.target}`);
  // Never replace an immutable directory that another process may be using.
  try {
    const receipt = JSON.parse(await readFile(join(destination, "runtime.json"), "utf8"));
    if (receipt.archiveSha256 !== release.sha256)
      throw new Error("Installed Codex receipt differs from the promoted release.");
    const runtime = await probe(join(destination, release.executable), "managed");
    if (
      !runtime.usable ||
      runtime.version !== release.version ||
      runtime.fingerprint !== release.executableSha256
    )
      throw new Error("Installed Codex version failed validation.");
    return runtime;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  const staging = await mkdtemp(join(directory, ".staging-"));
  try {
    stage("Downloading Codex");
    const response = await (dependencies.download ?? fetch)(release.url, {
      signal: AbortSignal.any([signal, AbortSignal.timeout(10 * 60000)]),
    });
    if (!response.ok || !response.body) throw new Error("Codex download failed. Retry the setup.");
    let bytes = 0;
    const reader = response.body.getReader();
    const abort = () => {
      void reader.cancel().catch(() => {});
    };
    signal.addEventListener("abort", abort, { once: true });
    async function* chunks() {
      try {
        for (;;) {
          signal.throwIfAborted();
          const chunk = await reader.read();
          if (chunk.done) break;
          bytes += chunk.value.length;
          if (bytes > 512 * 1024 * 1024) throw new Error("Codex download exceeds the size limit.");
          yield chunk.value;
        }
      } finally {
        signal.removeEventListener("abort", abort);
        await reader.cancel().catch(() => {});
        reader.releaseLock();
      }
    }
    const archive = join(staging, "package.tar.gz");
    await pipeline(Readable.from(chunks()), createWriteStream(archive, { mode: 0o600 }), {
      signal,
    });
    if ((await sha256File(archive)) !== release.sha256)
      throw new Error("Codex download integrity check failed.");
    stage("Validating Codex");
    signal.throwIfAborted();
    const listing = await runFile("tar", ["-tzf", archive], {
      timeout: 30000,
      maxBuffer: 1024 * 1024,
      signal,
    });
    if (
      listing.stdout
        .split("\n")
        .some((path) => path.startsWith("/") || path.split("/").includes(".."))
    )
      throw new Error("Codex archive contains an unsafe path.");
    const entries = await runFile("tar", ["-tvzf", archive], {
      timeout: 30000,
      maxBuffer: 1024 * 1024,
      signal,
    });
    if (
      entries.stdout
        .split("\n")
        .filter(Boolean)
        .some((entry) => !entry.startsWith("-") && !entry.startsWith("d"))
    )
      throw new Error("Codex archive contains a link or special file.");
    const extracted = join(staging, "release");
    await mkdir(extracted);
    await runFile("tar", ["-xzf", archive, "-C", extracted], {
      timeout: 60000,
      maxBuffer: 65536,
      signal,
    });
    await chmod(join(extracted, release.executable), 0o700);
    const runtime = await probe(join(extracted, release.executable), "managed");
    if (
      !runtime.usable ||
      runtime.version !== release.version ||
      runtime.fingerprint !== release.executableSha256
    )
      throw new Error("Downloaded Codex failed its compatibility check.");
    signal.throwIfAborted();
    await writeFile(
      join(extracted, "runtime.json"),
      JSON.stringify({
        executable: release.executable,
        archiveSha256: release.sha256,
        version: release.version,
      }),
      { mode: 0o600 },
    );
    await rename(extracted, destination);
    return await probe(join(destination, release.executable), "managed");
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
}
