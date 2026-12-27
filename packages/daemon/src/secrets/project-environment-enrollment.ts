import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { loadProjectEnvironments } from "./project-environments";

const exec = promisify(execFile);
export const ENVIRONMENT_PROVIDER_KEY = "agentCanvas.environmentProvider";

// Deliberately clone-local: never infer enrollment from a committed specification,
// an installed CLI, another host, or the user's global Git configuration.
export async function projectEnvironmentEnrollment(cwd: string) {
  try {
    const { stdout } = await exec(
      "git",
      ["config", "--local", "--no-includes", "--get-all", ENVIRONMENT_PROVIDER_KEY],
      { cwd, timeout: 5000, maxBuffer: 4096 },
    );
    if (stdout !== "infisical\n")
      throw new Error(`Invalid clone-local ${ENVIRONMENT_PROVIDER_KEY}; expected infisical.`);
    return { provider: "infisical" as const, scope: "local-clone" as const };
  } catch (error) {
    const failure = error as { code?: string | number; stderr?: string };
    if (failure.code === 1 || (failure.code === 128 && failure.stderr?.includes("--local")))
      return { provider: null, scope: "local-clone" as const };
    throw error;
  }
}

export async function enableProjectEnvironments(root: string) {
  await loadProjectEnvironments(root);
  await projectEnvironmentEnrollment(root); // Don't overwrite unknown local policy.
  try {
    await exec(
      "git",
      ["config", "--local", "--replace-all", ENVIRONMENT_PROVIDER_KEY, "infisical"],
      { cwd: root, timeout: 5000, maxBuffer: 4096 },
    );
  } catch {
    throw new Error("Cannot enable managed environments: select a writable local Git clone.");
  }
  return {
    ...(await projectEnvironmentEnrollment(root)),
    instructions:
      "Private skill enabled for new Agent Canvas sessions in this clone and its worktrees. No repository instructions changed; no access granted or values rendered.",
  };
}
