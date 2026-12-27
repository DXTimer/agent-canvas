import type { ProviderInstanceRecord } from "@agent-canvas/shared";
import { commandPath } from "../../../system/commands";
import {
  CODEX_RUNTIME_AUTH_ENV_KEYS,
  projectRuntimeEnvironment,
} from "../../agent-runtime-environment";
import { prepareCodexHome, providerEnvironment } from "./codex-home-layout";
import { codexAppServerArgs } from "./codex-launch-args";
import type { CodexRelocationHarness } from "./codex-session-checkpoint-relocator";

/** Resolve host-local profile authority exactly as the live Codex runtime does. */
export function codexRelocationHarnessForInstance(
  instance: ProviderInstanceRecord,
  cwd: string,
  ambient: NodeJS.ProcessEnv = process.env,
): CodexRelocationHarness {
  const config = instance.config;
  const binaryPath =
    typeof config.command === "string"
      ? config.command
      : typeof config.binPath === "string"
        ? config.binPath
        : commandPath("codex");
  if (!binaryPath) throw new Error("Codex CLI is unavailable for the selected provider instance.");
  const layout = prepareCodexHome(config, ambient);
  const codexHome = layout.effectiveHomePath;
  return {
    binaryPath,
    codexHome,
    cwd,
    appServerArgs: codexAppServerArgs(config),
    environment: projectRuntimeEnvironment({
      cwd,
      ambient,
      explicitOverrides: {
        ...providerEnvironment(config),
        CODEX_HOME: codexHome,
        CODEX_SQLITE_HOME: layout.sqliteHomePath,
      },
      allowedAmbientSecretKeys: CODEX_RUNTIME_AUTH_ENV_KEYS,
    }),
  };
}
