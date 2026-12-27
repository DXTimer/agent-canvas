import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DaemonReleaseMetadata } from "@agent-canvas/shared";
import { releaseDistDir, repoRoot } from "../config";

const appName = "Agent Canvas Host";

function buildNumber() {
  try {
    return execFileSync("git", ["rev-list", "--count", "HEAD"], {
      cwd: repoRoot,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
  } catch {
    return "1";
  }
}

function architectureForTarget(target: string) {
  if (target === "bun-darwin-arm64") return "arm64";
  if (target === "bun-darwin-x64") return "x86_64";
  return undefined;
}

export function buildMacOSHostArtifact(
  target: string,
  release: DaemonReleaseMetadata,
): string | undefined {
  const architecture = architectureForTarget(target);
  if (!architecture) return undefined;
  if (process.platform !== "darwin") {
    throw new Error("Deploying the macOS host app requires a macOS fleet controller.");
  }

  const projectDirectory = join(repoRoot, "macos", "AgentCanvasHost");
  const temporaryDirectory = mkdtempSync(join(tmpdir(), "agent-canvas-host-release-"));
  const derivedData = join(temporaryDirectory, "DerivedData");
  const appBundle = join(derivedData, "Build", "Products", "Release", `${appName}.app`);
  const artifactPath = join(releaseDistDir, `agent-canvas-host-${release.id}-${architecture}.zip`);

  mkdirSync(releaseDistDir, { recursive: true });
  rmSync(artifactPath, { force: true });

  try {
    execFileSync("xcodegen", ["generate"], {
      cwd: projectDirectory,
      stdio: ["ignore", "pipe", "pipe"],
    });
    execFileSync(
      "xcodebuild",
      [
        "build",
        "-project",
        "AgentCanvasHost.xcodeproj",
        "-scheme",
        "AgentCanvasHost",
        "-configuration",
        "Release",
        "-destination",
        "generic/platform=macOS",
        "-derivedDataPath",
        derivedData,
        `ARCHS=${architecture}`,
        "ONLY_ACTIVE_ARCH=YES",
        `MARKETING_VERSION=${release.version}`,
        `CURRENT_PROJECT_VERSION=${buildNumber()}`,
      ],
      {
        cwd: projectDirectory,
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
    if (!existsSync(appBundle)) {
      throw new Error(`macOS host app build did not produce ${appBundle}`);
    }
    execFileSync("codesign", ["--verify", "--deep", "--strict", appBundle], {
      cwd: projectDirectory,
      stdio: ["ignore", "pipe", "pipe"],
    });
    execFileSync(
      "ditto",
      ["-c", "-k", "--sequesterRsrc", "--keepParent", appBundle, artifactPath],
      {
        cwd: projectDirectory,
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
    return artifactPath;
  } finally {
    rmSync(temporaryDirectory, { recursive: true, force: true });
  }
}
