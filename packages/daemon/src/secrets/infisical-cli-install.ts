import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { chmod, lstat, mkdtemp, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import { privateDirectory, withPrivateLock } from "./private-state";

export const BENCHMARKED_INFISICAL_CLI_VERSION = "0.43.132";
const digests: Record<string, string> = {
  "darwin-arm64": "2f7cea2d789ba5dc6a94d7655bde0245998caeef53bb5725630b82411bf98818",
  "darwin-x64": "b1ca573839316bc9f9f4a8afeb8eb55eb7eda814d19d8c7319d3378ba0130a10",
  "linux-arm64": "0dc149b0673ef92693796203ba3b34ae2adda74c4912f589325431515dbcc5a6",
  "linux-x64": "4c141a0b3ad82467497b68c5ed63137a3a62a9cfc46705aa14bd34826f3c98f6",
};
const exec = promisify(execFile);
export function installedInfisicalPath(directory: string) {
  return join(directory, "tools", `infisical-${BENCHMARKED_INFISICAL_CLI_VERSION}`);
}

/** Explicit host setup only. Pinned official release and SHA-256, no install shell. */
export async function installInfisicalCli(directory: string) {
  const toolsDirectory = join(directory, "tools");
  await privateDirectory(toolsDirectory);
  const destination = installedInfisicalPath(directory);
  return withPrivateLock(directory, "native-cli-install", async () => {
    const info = await lstat(destination).catch((error) => {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      return undefined;
    });
    if (info) {
      if (
        !info.isFile() ||
        info.isSymbolicLink() ||
        (process.getuid && info.uid !== process.getuid())
      )
        throw new Error("Managed Infisical binary must be a locally owned regular file.");
      const version = (
        await exec(destination, ["--version"], {
          env: { PATH: process.env.PATH, INFISICAL_DISABLE_UPDATE_CHECK: "true" },
        })
      ).stdout;
      if (!version.includes(BENCHMARKED_INFISICAL_CLI_VERSION))
        throw new Error("Managed Infisical binary version does not match its pinned path.");
      return {
        executable: destination,
        version: BENCHMARKED_INFISICAL_CLI_VERSION,
        installed: false,
      };
    }
    const digest = digests[`${process.platform}-${process.arch}`];
    if (!digest) throw new Error("Infisical host setup supports macOS/Linux on arm64/x64.");
    const archive = `cli_${BENCHMARKED_INFISICAL_CLI_VERSION}_${process.platform}_${process.arch === "x64" ? "amd64" : "arm64"}.tar.gz`;
    const response = await fetch(
      `https://github.com/Infisical/cli/releases/download/v${BENCHMARKED_INFISICAL_CLI_VERSION}/${archive}`,
      { signal: AbortSignal.timeout(60_000) },
    );
    if (!response.ok) throw new Error(`Infisical CLI download failed (HTTP ${response.status}).`);
    const bytes = Buffer.from(await response.arrayBuffer());
    if (createHash("sha256").update(bytes).digest("hex") !== digest)
      throw new Error("Infisical CLI archive failed its pinned checksum verification.");
    const temporary = await mkdtemp(join(toolsDirectory, "install-"));
    try {
      const archivePath = join(temporary, archive);
      await writeFile(archivePath, bytes, { mode: 0o600, flag: "wx" });
      await exec("tar", ["-xzf", archivePath, "-C", temporary, "infisical"], {
        env: { PATH: process.env.PATH },
      });
      const executable = join(temporary, "infisical");
      const extracted = await lstat(executable);
      if (!extracted.isFile() || extracted.isSymbolicLink())
        throw new Error("Infisical archive did not contain a regular executable.");
      await chmod(executable, 0o700);
      // Ensure the executable actually runs before publishing it for consumers.
      const version = (
        await exec(executable, ["--version"], {
          env: { PATH: process.env.PATH, INFISICAL_DISABLE_UPDATE_CHECK: "true" },
        })
      ).stdout;
      if (!version.includes(BENCHMARKED_INFISICAL_CLI_VERSION))
        throw new Error("Downloaded Infisical CLI has an unexpected version.");
      await rename(executable, destination);
    } finally {
      await rm(temporary, { recursive: true, force: true });
    }
    return { executable: destination, version: BENCHMARKED_INFISICAL_CLI_VERSION, installed: true };
  });
}
