import { describe, expect, test } from "bun:test";
import {
  browserProductionConfigurationFromEnvironment,
  createBrowserProductionComponents,
} from "./browser-production";

const contexts = {
  resolve: async ({
    contextId,
    contextRevisionId,
  }: {
    contextId: string;
    contextRevisionId?: string;
  }) => ({
    hostId: "local",
    contextId,
    contextRevisionId: contextRevisionId as string,
    rootPath: "/workspace",
  }),
};

const artifacts = {
  persist: async () => ({ uri: "file:///durable/artifact" }),
};

describe("browser production composition", () => {
  test("parses one complete stable daemon environment and rejects partial trust", () => {
    expect(
      browserProductionConfigurationFromEnvironment({
        environment: {},
        gitExecutablePath: "/usr/bin/git",
      }),
    ).toBeUndefined();
    expect(
      browserProductionConfigurationFromEnvironment({
        environment: {
          AGENT_CANVAS_WORKFLOW_BROWSER_TARGETS_JSON: JSON.stringify([
            { targetId: "page", contextId: "context-1", trackedHtmlPath: "page.html" },
          ]),
          AGENT_CANVAS_WORKFLOW_BROWSER_TARGET_PORT: "41231",
          AGENT_CANVAS_CHROME_EXECUTABLE: "/trusted/chrome",
          AGENT_CANVAS_CHROME_TRUSTED_ROOT: "/trusted",
        },
        gitExecutablePath: "/usr/bin/git",
      }),
    ).toEqual({
      gitExecutablePath: "/usr/bin/git",
      targetServerPort: 41231,
      runtime: {
        chromeExecutablePath: "/trusted/chrome",
        trustedExecutableRoots: ["/trusted"],
      },
      targets: [{ targetId: "page", contextId: "context-1", trackedHtmlPath: "page.html" }],
    });
    expect(() =>
      browserProductionConfigurationFromEnvironment({
        environment: {
          AGENT_CANVAS_WORKFLOW_BROWSER_TARGETS_JSON: "[]",
        },
        gitExecutablePath: "/usr/bin/git",
      }),
    ).toThrow("TARGET_PORT");
    expect(() =>
      browserProductionConfigurationFromEnvironment({
        environment: {
          AGENT_CANVAS_WORKFLOW_BROWSER_TARGETS_JSON: JSON.stringify([
            {
              targetId: "page",
              contextId: "context-1",
              trackedHtmlPath: "page.html",
              url: "http://untrusted.invalid",
            },
          ]),
          AGENT_CANVAS_WORKFLOW_BROWSER_TARGET_PORT: "41231",
          AGENT_CANVAS_CHROME_EXECUTABLE: "/trusted/chrome",
          AGENT_CANVAS_CHROME_TRUSTED_ROOT: "/trusted",
        },
        gitExecutablePath: "/usr/bin/git",
      }),
    ).toThrow("exact trusted target shape");
  });

  test("keeps browser.capture unregistered when trusted configuration is absent", () => {
    expect(createBrowserProductionComponents({ contexts, artifacts })).toBeUndefined();
  });

  test("rejects incomplete trusted target and runtime configuration", () => {
    expect(() =>
      createBrowserProductionComponents({
        contexts,
        artifacts,
        configuration: {
          gitExecutablePath: "",
          targetServerPort: 4100,
          runtime: { chromeExecutablePath: "", trustedExecutableRoots: [] },
          targets: [],
        },
      }),
    ).toThrow("trusted Git executable");
    expect(() =>
      createBrowserProductionComponents({
        contexts,
        artifacts,
        configuration: {
          gitExecutablePath: "/usr/bin/git",
          targetServerPort: 4100,
          runtime: { chromeExecutablePath: "", trustedExecutableRoots: [] },
          targets: [],
        },
      }),
    ).toThrow("at least one tracked target");
    expect(() =>
      createBrowserProductionComponents({
        contexts,
        artifacts,
        configuration: {
          gitExecutablePath: "/usr/bin/git",
          targetServerPort: 4100,
          runtime: { chromeExecutablePath: "", trustedExecutableRoots: [] },
          targets: [{ targetId: "page", contextId: "context-1", trackedHtmlPath: "page.html" }],
        },
      }),
    ).toThrow("trusted Chrome runtime paths");
    expect(() =>
      createBrowserProductionComponents({
        contexts,
        artifacts,
        configuration: {
          gitExecutablePath: "/usr/bin/git",
          targetServerPort: 0,
          runtime: {
            chromeExecutablePath: "/trusted/chrome",
            trustedExecutableRoots: ["/trusted"],
          },
          targets: [{ targetId: "page", contextId: "context-1", trackedHtmlPath: "page.html" }],
        },
      }),
    ).toThrow("listenPort");
  });
});
