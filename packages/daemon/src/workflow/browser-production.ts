import type { BrowserArtifactWriter, BrowserActionContextPort } from "./browser-actions";
import { createBrowserActionRegistration } from "./browser-actions";
import {
  createPlaywrightBrowserCapturePort,
  type PlaywrightBrowserCaptureOptions,
} from "./browser-capture-adapter";
import {
  createTrackedBrowserTargetRegistry,
  type TrackedBrowserTargetDefinition,
  type TrackedBrowserTargetRegistry,
} from "./tracked-browser-targets";
import type { WorkflowActionRegistration } from "./scheduler";

export type BrowserProductionConfiguration = {
  gitExecutablePath: string;
  /** Stable across daemon restarts because the port participates in target identity. */
  targetServerPort: number;
  runtime: PlaywrightBrowserCaptureOptions;
  targets: readonly TrackedBrowserTargetDefinition[];
};

export type BrowserProductionComponents = {
  registration: WorkflowActionRegistration;
  targetRegistry: TrackedBrowserTargetRegistry;
  close(): Promise<void>;
};

type BrowserProductionEnvironment = Readonly<Record<string, string | undefined>>;

function requiredEnvironmentValue(environment: BrowserProductionEnvironment, name: string): string {
  const value = environment[name]?.trim();
  if (!value) throw new Error(`Browser capture configuration requires ${name}.`);
  return value;
}

function parseTargetDefinitions(value: string): TrackedBrowserTargetDefinition[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch {
    throw new Error("AGENT_CANVAS_WORKFLOW_BROWSER_TARGETS_JSON must be valid JSON.");
  }
  if (!Array.isArray(parsed) || parsed.length === 0 || parsed.length > 64) {
    throw new Error("AGENT_CANVAS_WORKFLOW_BROWSER_TARGETS_JSON must contain 1 to 64 targets.");
  }
  return parsed.map((candidate, index) => {
    if (
      typeof candidate !== "object" ||
      candidate === null ||
      Array.isArray(candidate) ||
      Object.keys(candidate).sort().join(",") !== "contextId,targetId,trackedHtmlPath"
    ) {
      throw new Error(`Browser target ${index} must have the exact trusted target shape.`);
    }
    const target = candidate as Record<string, unknown>;
    if (
      typeof target.targetId !== "string" ||
      typeof target.contextId !== "string" ||
      typeof target.trackedHtmlPath !== "string"
    ) {
      throw new Error(`Browser target ${index} must contain string identity and path fields.`);
    }
    return {
      targetId: target.targetId,
      contextId: target.contextId,
      trackedHtmlPath: target.trackedHtmlPath,
    };
  });
}

/** Converts the daemon's trusted environment into one all-or-nothing browser configuration. */
export function browserProductionConfigurationFromEnvironment(input: {
  environment: BrowserProductionEnvironment;
  gitExecutablePath: string;
}): BrowserProductionConfiguration | undefined {
  const targetsJson = input.environment.AGENT_CANVAS_WORKFLOW_BROWSER_TARGETS_JSON?.trim();
  if (!targetsJson) return undefined;
  const portText = requiredEnvironmentValue(
    input.environment,
    "AGENT_CANVAS_WORKFLOW_BROWSER_TARGET_PORT",
  );
  if (!/^[1-9][0-9]{0,4}$/u.test(portText)) {
    throw new Error(
      "AGENT_CANVAS_WORKFLOW_BROWSER_TARGET_PORT must be an integer from 1 to 65535.",
    );
  }
  const targetServerPort = Number(portText);
  if (targetServerPort > 65_535) {
    throw new Error(
      "AGENT_CANVAS_WORKFLOW_BROWSER_TARGET_PORT must be an integer from 1 to 65535.",
    );
  }
  const chromeExecutablePath = requiredEnvironmentValue(
    input.environment,
    "AGENT_CANVAS_CHROME_EXECUTABLE",
  );
  const chromeTrustedRoot = requiredEnvironmentValue(
    input.environment,
    "AGENT_CANVAS_CHROME_TRUSTED_ROOT",
  );
  const ffmpegExecutablePath = input.environment.AGENT_CANVAS_FFMPEG_EXECUTABLE?.trim();
  const ffmpegTrustedRoot = input.environment.AGENT_CANVAS_FFMPEG_TRUSTED_ROOT?.trim();
  if (Boolean(ffmpegExecutablePath) !== Boolean(ffmpegTrustedRoot)) {
    throw new Error(
      "Browser capture FFmpeg executable and trusted root must be configured together.",
    );
  }
  return {
    gitExecutablePath: input.gitExecutablePath,
    targetServerPort,
    runtime: {
      chromeExecutablePath,
      ...(ffmpegExecutablePath ? { ffmpegExecutablePath } : {}),
      trustedExecutableRoots: [
        chromeTrustedRoot,
        ...(ffmpegTrustedRoot ? [ffmpegTrustedRoot] : []),
      ],
    },
    targets: parseTargetDefinitions(targetsJson),
  };
}

/**
 * Composes the production browser action only when the daemon has an explicit,
 * complete trusted configuration. An absent configuration keeps capture
 * unregistered; an incomplete configuration throws instead of silently
 * weakening target or executable provenance.
 */
export function createBrowserProductionComponents(input: {
  contexts: BrowserActionContextPort;
  artifacts: BrowserArtifactWriter;
  configuration?: BrowserProductionConfiguration;
}): BrowserProductionComponents | undefined {
  const configuration = input.configuration;
  if (!configuration) return undefined;
  if (!configuration.gitExecutablePath.trim()) {
    throw new Error("Browser capture production configuration requires a trusted Git executable.");
  }
  if (!configuration.targets.length) {
    throw new Error(
      "Browser capture production configuration requires at least one tracked target.",
    );
  }
  if (
    !configuration.runtime.chromeExecutablePath.trim() ||
    !configuration.runtime.trustedExecutableRoots.length
  ) {
    throw new Error(
      "Browser capture production configuration requires trusted Chrome runtime paths.",
    );
  }
  const targetRegistry = createTrackedBrowserTargetRegistry({
    contexts: input.contexts,
    gitExecutablePath: configuration.gitExecutablePath,
    listenPort: configuration.targetServerPort,
    definitions: configuration.targets,
  });
  try {
    const registration = createBrowserActionRegistration({
      contexts: input.contexts,
      targets: targetRegistry.targets,
      capture: createPlaywrightBrowserCapturePort(configuration.runtime),
      artifacts: input.artifacts,
    });
    return {
      registration,
      targetRegistry,
      close: targetRegistry.close,
    };
  } catch (error) {
    void targetRegistry.close();
    throw error;
  }
}
