import { describe, expect, test } from "bun:test";
import {
  agentRuntimeEnvironment,
  CLAUDE_RUNTIME_AUTH_ENV_KEYS,
  claudeRuntimeAuthEnvKeys,
  CODEX_RUNTIME_AUTH_ENV_KEYS,
  programmaticClaudeEnvironment,
  projectRuntimeEnvironment,
} from "./agent-runtime-environment";

describe("agentRuntimeEnvironment", () => {
  test("never passes Infisical bootstrap or resolver credentials, even as explicit overrides", () => {
    const credentials = {
      INFISICAL_CLIENT_ID: "id",
      INFISICAL_CLIENT_SECRET: "secret",
      INFISICAL_TOKEN: "token",
      INFISICAL_ACCESS_TOKEN: "access",
      INFISICAL_UNIVERSAL_AUTH_CLIENT_ID: "id",
      INFISICAL_UNIVERSAL_AUTH_CLIENT_SECRET: "secret",
    };
    expect(
      agentRuntimeEnvironment(
        credentials,
        { ...credentials, PATH: "/bin" },
        Object.keys(credentials),
      ),
    ).toEqual({ PATH: "/bin" });
  });
  test("preserves execution settings but strips daemon and secret-bearing ambient values", () => {
    const env = agentRuntimeEnvironment(
      { HOME: "/private/session-home", TERM: "xterm-256color" },
      {
        PATH: "/usr/bin:/bin",
        HOME: "/Users/example",
        LANG: "en_US.UTF-8",
        HTTPS_PROXY: "http://127.0.0.1:8080",
        AGENT_CANVAS_V2_POSTGRES_PASSWORD: "postgres-canary",
        AGENT_CANVAS_DAEMON_SECRET: "daemon-canary",
        DATABASE_URL: "postgres://reader:database-canary@localhost/db",
        BETTER_STACK_TOKEN: "better-stack-canary",
        OPENAI_API_KEY: "openai-canary",
        ANTHROPIC_API_KEY: "anthropic-canary",
        AWS_SHARED_CREDENTIALS_FILE: "/private/aws-credentials",
        GOOGLE_APPLICATION_CREDENTIALS: "/private/google-credentials.json",
        CLAUDECODE: "1",
      },
    );

    expect(env).toEqual({
      PATH: "/usr/bin:/bin",
      HOME: "/private/session-home",
      LANG: "en_US.UTF-8",
      HTTPS_PROXY: "http://127.0.0.1:8080",
      TERM: "xterm-256color",
    });
  });

  test("retains explicitly configured adapter credentials", () => {
    const env = agentRuntimeEnvironment(
      { ADAPTER_API_TOKEN: "intentional-adapter-token" },
      { ADAPTER_API_TOKEN: "ambient-token", PATH: "/usr/bin" },
    );

    expect(env.ADAPTER_API_TOKEN).toBe("intentional-adapter-token");
    expect(env.PATH).toBe("/usr/bin");
  });

  test("passes through only the selected runtime provider's ambient authentication", () => {
    const ambient = {
      OPENAI_API_KEY: "openai-canary",
      ANTHROPIC_API_KEY: "anthropic-canary",
      CLAUDE_CODE_OAUTH_TOKEN: "claude-oauth-canary",
      BETTER_STACK_TOKEN: "connector-canary",
      PATH: "/usr/bin",
    };

    const codex = agentRuntimeEnvironment({}, ambient, ["OPENAI_API_KEY"]);
    expect(codex).toEqual({ OPENAI_API_KEY: "openai-canary", PATH: "/usr/bin" });

    const claude = agentRuntimeEnvironment({}, ambient, CLAUDE_RUNTIME_AUTH_ENV_KEYS);
    expect(claude).toEqual({
      ANTHROPIC_API_KEY: "anthropic-canary",
      CLAUDE_CODE_OAUTH_TOKEN: "claude-oauth-canary",
      PATH: "/usr/bin",
    });
  });

  test("uses stored Claude login when the daemon selects default authentication", () => {
    const ambient = {
      AGENT_CANVAS_CLAUDE_AUTH_MODE: "default",
      ANTHROPIC_API_KEY: "anthropic-canary",
      ANTHROPIC_AUTH_TOKEN: "anthropic-auth-canary",
      CLAUDE_CODE_OAUTH_TOKEN: "claude-oauth-canary",
      PATH: "/usr/bin",
    };

    expect(claudeRuntimeAuthEnvKeys(ambient)).toEqual([]);
    expect(agentRuntimeEnvironment({}, ambient, claudeRuntimeAuthEnvKeys(ambient))).toEqual({
      PATH: "/usr/bin",
    });
  });

  test("resolves a cwd-specific mise environment without reintroducing ambient secrets", () => {
    const env = projectRuntimeEnvironment({
      cwd: "/workspace/python-314",
      explicitOverrides: {
        AGENT_CANVAS_SESSION_CAPABILITY: "explicit-session-capability",
        TERM: "xterm-256color",
      },
      ambient: {
        PATH: "/toolchains/python-3.12/bin:/usr/bin",
        HOME: "/Users/example",
        OPENAI_API_KEY: "provider-canary",
      },
      allowedAmbientSecretKeys: CODEX_RUNTIME_AUTH_ENV_KEYS,
      resolveMiseEnvironment: (cwd, base) => {
        expect(cwd).toBe("/workspace/python-314");
        expect(base.OPENAI_API_KEY).toBe("provider-canary");
        return {
          PATH: "/toolchains/python-3.14/bin:/usr/bin",
          DATABASE_URL: "postgres://mise-secret",
          MISE_PROJECT_ROOT: cwd,
        };
      },
    });

    expect(env).toEqual({
      PATH: "/toolchains/python-3.14/bin:/usr/bin",
      HOME: "/Users/example",
      OPENAI_API_KEY: "provider-canary",
      MISE_PROJECT_ROOT: "/workspace/python-314",
      AGENT_CANVAS_SESSION_CAPABILITY: "explicit-session-capability",
      TERM: "xterm-256color",
    });
  });

  test("falls back to the sanitized ambient environment when mise resolution fails", () => {
    const warnings: string[] = [];
    const env = projectRuntimeEnvironment({
      cwd: "/workspace/no-mise",
      ambient: {
        PATH: "/usr/bin",
        AGENT_CANVAS_DAEMON_SECRET: "control-plane-secret",
      },
      onWarning: (warning) => warnings.push(warning),
      resolveMiseEnvironment: (_cwd, _base, onWarning) => {
        onWarning?.("mise env --json failed; using the daemon environment instead.");
        return undefined;
      },
    });

    expect(env).toEqual({ PATH: "/usr/bin" });
    expect(warnings).toEqual(["mise env --json failed; using the daemon environment instead."]);
  });

  test("bypasses Fermat only in programmatic Claude children, after project env resolution", () => {
    const ambient = {
      PATH: "/usr/bin",
      NO_FERMAT: "0",
      NO_FILETOFISH: "0",
      ANTHROPIC_API_KEY: "claude-provider-canary",
      DATABASE_URL: "unrelated-secret",
    };
    const env = programmaticClaudeEnvironment({
      cwd: "/workspace/project",
      ambient,
      explicitOverrides: { NO_FERMAT: "0", NO_FILETOFISH: "0" },
      resolveMiseEnvironment: () => ({ NO_FERMAT: "0", NO_FILETOFISH: "0" }),
    });
    expect(env).toEqual({
      PATH: "/usr/bin",
      NO_FERMAT: "1",
      NO_FILETOFISH: "1",
      ANTHROPIC_API_KEY: "claude-provider-canary",
    });
    expect(ambient.NO_FERMAT).toBe("0");
    expect(ambient.NO_FILETOFISH).toBe("0");
    const interactive = agentRuntimeEnvironment({}, ambient, CLAUDE_RUNTIME_AUTH_ENV_KEYS);
    expect(interactive.NO_FERMAT).toBe("0");
    expect(interactive.NO_FILETOFISH).toBe("0");
  });

  test("programmatic Claude still honors default login authentication", () => {
    const env = programmaticClaudeEnvironment({
      cwd: "/workspace/project",
      ambient: {
        AGENT_CANVAS_CLAUDE_AUTH_MODE: "default",
        ANTHROPIC_API_KEY: "not-the-selected-credential",
      },
      resolveMiseEnvironment: () => undefined,
    });
    expect(env).toEqual({ NO_FERMAT: "1", NO_FILETOFISH: "1" });
  });
});
