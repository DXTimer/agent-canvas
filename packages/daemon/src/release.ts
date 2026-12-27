import { createHash } from "node:crypto";
import {
  closeSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  readdirSync,
  readSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync, type ExecFileSyncOptionsWithBufferEncoding } from "node:child_process";
import type { DaemonReleaseMetadata } from "@agent-canvas/shared";
import { releaseDistDir, releaseManifestName, repoRoot } from "./config";
import { writeCompiledDaemonEntry } from "../../../scripts/claude-sdk-compiled-entry.mjs";

function now() {
  return new Date().toISOString();
}

function rootPackageVersion() {
  try {
    const pkg = JSON.parse(readFileSync(join(repoRoot, "package.json"), "utf8")) as {
      version?: string;
    };
    return pkg.version || "0.0.0";
  } catch {
    return "0.0.0";
  }
}

function currentGitSha() {
  try {
    return execFileSync("git", ["rev-parse", "HEAD"], {
      cwd: repoRoot,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
  } catch {
    return "unknown";
  }
}

function hashFile(path: string, root: string, hash = createHash("sha256")) {
  const stat = statSync(path);
  if (stat.isDirectory()) {
    for (const child of readdirSync(path).sort()) hashFile(join(path, child), root, hash);
  } else if (stat.isFile()) {
    hash.update(path.slice(root.length));
    hash.update(readFileSync(path));
  }
  return hash;
}

function sourceContentSha256(stagingDir: string) {
  return hashFile(stagingDir, stagingDir).digest("hex");
}

function sourceDiffHash(root: string, inputs: string[]) {
  // Binary assets can exceed execFileSync's output buffer. Keep the exact diff
  // bytes (and existing release IDs), but hash them in bounded chunks from disk.
  const directory = mkdtempSync(join(tmpdir(), "agent-canvas-release-diff-"));
  let file: number | undefined;
  try {
    file = openSync(join(directory, "diff"), "w+", 0o600);
    execFileSync(
      "git",
      ["diff", "--no-ext-diff", "--no-textconv", "--binary", "HEAD", "--", ...inputs],
      { cwd: root, stdio: ["ignore", file, "ignore"] },
    );
    const hash = createHash("sha256");
    const buffer = Buffer.alloc(64 * 1024);
    let position = 0;
    for (;;) {
      const count = readSync(file, buffer, 0, buffer.length, position);
      if (!count) break;
      hash.update(buffer.subarray(0, count));
      position += count;
    }
    return position ? hash : undefined;
  } finally {
    if (file !== undefined) closeSync(file);
    rmSync(directory, { recursive: true, force: true });
  }
}

export function sourceReleaseId(root: string, version: string, gitSha: string) {
  const base = `${version}-${gitSha.slice(0, 12) || "unknown"}`;
  // A development checkout can ship changes before they are committed. Giving
  // those builds HEAD's identity hides updates and overwrites rollback releases.
  const inputs = [
    "package.json",
    "bun.lock",
    "bun.lockb",
    "tsconfig.json",
    "packages",
    "scripts",
    "third_party",
  ];
  const options: ExecFileSyncOptionsWithBufferEncoding = {
    cwd: root,
    stdio: ["ignore", "pipe", "ignore"],
  };
  const diffHash = sourceDiffHash(root, inputs);
  const untracked = execFileSync(
    "git",
    ["ls-files", "--others", "--exclude-standard", "-z", "--", ...inputs],
    options,
  )
    .toString()
    .split("\0")
    .filter(Boolean)
    .sort();
  if (!diffHash && !untracked.length) return base;
  const hash = diffHash ?? createHash("sha256");
  for (const path of untracked) {
    const content = readFileSync(join(root, path));
    hash.update(`\0${path}\0${content.length}\0`).update(content);
  }
  return `${base}-dev-${hash.digest("hex").slice(0, 12)}`;
}

export function currentReleaseMetadata(createdAt = now(), sha256?: string): DaemonReleaseMetadata {
  try {
    const manifest = JSON.parse(readFileSync(join(repoRoot, releaseManifestName), "utf8")) as
      | DaemonReleaseMetadata
      | undefined;
    if (manifest?.id && manifest.version && manifest.gitSha && manifest.createdAt) return manifest;
  } catch {
    // Source checkout without an installed release manifest.
  }
  const version = rootPackageVersion();
  const gitSha = currentGitSha();
  return {
    id: gitSha === "unknown" ? `${version}-unknown` : sourceReleaseId(repoRoot, version, gitSha),
    version,
    gitSha,
    createdAt,
    ...(sha256 ? { sha256 } : {}),
  };
}

/**
 * The release figure the daemon reports about itself, held briefly.
 *
 * `currentReleaseMetadata` is not cheap: with no installed manifest it falls
 * back to spawning `git rev-parse`, measured at 5.2ms. It sat behind
 * `currentHost()`, which `listHosts()` called on every one of its forty-odd
 * call sites, and behind `/health`, which the fleet polls — a subprocess per
 * host-list read.
 *
 * Held rather than memoized for the process, because on an installed daemon
 * the answer is fixed but in a source checkout it legitimately tracks the
 * working tree: the control app derives "update available" by comparing a
 * remote's release id against the local host's, and the dev daemon does not
 * restart on edit, so a permanent cache would stop that signal appearing after
 * a commit until the daemon was restarted by hand.
 *
 * The TTL matches `detectCapabilities`, the other expensive probe behind the
 * same local host record, for the same reason and at the same cost: one probe
 * a minute instead of one per request.
 */
const RELEASE_TTL_MS = 60_000;
let releaseCache: { at: number; release: DaemonReleaseMetadata } | undefined;

export function reportedReleaseMetadata(): DaemonReleaseMetadata {
  if (releaseCache && Date.now() - releaseCache.at < RELEASE_TTL_MS) return releaseCache.release;
  const release = currentReleaseMetadata();
  releaseCache = { at: Date.now(), release };
  return release;
}

export function buildDaemonReleaseArtifact(target = "bun") {
  const base = currentReleaseMetadata();
  const stagingParent = mkdtempSync(join(tmpdir(), "agent-canvas-daemon-release-"));
  const stagingDir = join(stagingParent, "package");
  mkdirSync(stagingDir, { recursive: true });
  const binDir = join(stagingDir, "bin");
  mkdirSync(binDir, { recursive: true });
  mkdirSync(join(repoRoot, ".tmp"), { recursive: true });
  const compiledEntryDirectory = mkdtempSync(join(repoRoot, ".tmp", "fleet-daemon-entry-"));
  try {
    const compiledEntry = writeCompiledDaemonEntry({
      root: repoRoot,
      // Keep the generated import in the checkout so native npm packages resolve;
      // it is build input, never part of the shipped release directory.
      directory: compiledEntryDirectory,
      target,
    });
    execFileSync(
      "bun",
      [
        "build",
        "--compile",
        `--target=${target}`,
        "--root",
        join(repoRoot, "packages/daemon/src"),
        "--outfile",
        join(binDir, "agent-canvas-daemon"),
        compiledEntry,
        // The database worker, as its own entrypoint, because the bundler will
        // not find it from the `new Worker(new URL(...))` call site. Without this
        // the executable has no worker module and dies at boot; see the comment
        // in `db-client.ts`, which is the other half of this arrangement and
        // names the compiled `.js` this produces.
        "packages/daemon/src/db/worker/db-worker.ts",
      ],
      {
        cwd: repoRoot,
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
    execFileSync(
      "bun",
      [
        "build",
        "--compile",
        `--target=${target}`,
        "--outfile",
        join(binDir, "agent-canvas"),
        "packages/daemon/src/cli.ts",
      ],
      {
        cwd: repoRoot,
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
    execFileSync("node", [join(repoRoot, "scripts/build-skills-manager.mjs"), target, binDir], {
      cwd: repoRoot,
      stdio: ["ignore", "pipe", "pipe"],
    });
    const sha256 = sourceContentSha256(stagingDir);
    const release = { ...base, sha256 };
    writeFileSync(join(stagingDir, releaseManifestName), `${JSON.stringify(release, null, 2)}\n`);
    const artifactTarget = target.replace(/[^a-zA-Z0-9._-]/g, "-");
    const artifactPath = join(
      releaseDistDir,
      `agent-canvas-daemon-${release.id}-${artifactTarget}.tgz`,
    );
    mkdirSync(releaseDistDir, { recursive: true });
    rmSync(artifactPath, { force: true });
    execFileSync("tar", ["-czf", artifactPath, "-C", stagingDir, "."], {
      cwd: repoRoot,
      stdio: ["ignore", "pipe", "pipe"],
    });
    return { release, artifactPath };
  } finally {
    rmSync(compiledEntryDirectory, { recursive: true, force: true });
    rmSync(stagingParent, { recursive: true, force: true });
  }
}
