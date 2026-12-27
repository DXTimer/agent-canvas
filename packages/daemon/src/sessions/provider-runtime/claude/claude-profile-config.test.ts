import { expect, test } from "bun:test";
import {
  assertClaudeRuntimeIdentity,
  claudeBindingIdentity,
  decodeClaudeProfileConfig,
  resolveClaudeRuntime,
  type ClaudeResolutionContext,
} from "./claude-profile-config";

const context: ClaudeResolutionContext = {
  profile: { hostId: "host-a", instanceId: "personal" },
  configRevision: "revision-1",
  transport: "claude-sdk",
  homeDirectory: "/home/user",
  configurationBaseDirectory: "/daemon",
  cwd: "/repo",
  environment: { HOME: "/home/user", PATH: "/bin" },
};
function resolve(config: unknown, overrides: Partial<ClaudeResolutionContext> = {}) {
  return resolveClaudeRuntime(decodeClaudeProfileConfig(config), { ...context, ...overrides });
}

test.each([{}, { homePath: "" }, { homePath: "  " }])(
  "blank/absent home preserves native default credential namespace: %j",
  (config) => {
    const result = resolve(config);
    expect(result.environment.CLAUDE_CONFIG_DIR).toBeUndefined();
    expect(result.identity.configDirectory).toBe("/home/user/.claude");
    expect(result.identity.configDirectoryOverride).toBe(false);
    expect(result.identity.authMode).toBe("configured");
  },
);

test("explicit default directory shares history but has a distinct native credential namespace", () => {
  const implicit = resolve({});
  const explicit = resolve({ homePath: "~/.claude" });
  expect(explicit.identity.continuationKey).toBe(implicit.identity.continuationKey);
  expect(explicit.identity.credentialScopeKey).not.toBe(implicit.identity.credentialScopeKey);
  expect(explicit.environment.HOME).toBe("/home/user");
  expect(explicit.environment.CLAUDE_CONFIG_DIR).toBe("/home/user/.claude");
});

test("typed profile paths win over environment, while native environment paths retain cwd and literal tilde semantics", () => {
  const inherited = { ...context.environment, CLAUDE_CONFIG_DIR: "~/literal-directory" };
  expect(resolve({}, { environment: inherited }).identity.configDirectory).toBe(
    "/repo/~/literal-directory",
  );
  expect(
    resolve({ homePath: "relative-profile" }, { environment: inherited }).environment
      .CLAUDE_CONFIG_DIR,
  ).toBe("/daemon/relative-profile");
  expect(resolve({ env: { CLAUDE_CONFIG_DIR: "personal" } }).identity.configDirectory).toBe(
    "/repo/personal",
  );
});

test("explicit provider secrets and scoped MCP capabilities survive; ambient daemon credentials do not", () => {
  const result = resolve(
    { env: { GITHUB_TOKEN: "explicit-agent-credential" } },
    {
      environment: {
        ...context.environment,
        INFISICAL_TOKEN: "daemon-secret",
        DATABASE_URL: "daemon-db",
        CLAUDECODE: "1",
      },
      overlay: {
        AGENT_CANVAS_SESSION_CAPABILITY: "scoped-capability",
        AGENT_CANVAS_DAEMON_URL: "http://127.0.0.1:1",
      },
    },
  );
  expect(result.environment.GITHUB_TOKEN).toBe("explicit-agent-credential");
  expect(result.environment.AGENT_CANVAS_SESSION_CAPABILITY).toBe("scoped-capability");
  expect(result.environment.INFISICAL_TOKEN).toBeUndefined();
  expect(result.environment.DATABASE_URL).toBeUndefined();
  expect(result.environment.CLAUDECODE).toBeUndefined();
  expect(JSON.stringify(result.identity)).not.toContain("explicit-agent-credential");
  expect(Object.isFrozen(result.environment)).toBe(true);
});

test.each([
  "HOME",
  "CLAUDE_CONFIG_DIR",
  "ANTHROPIC_API_KEY",
  "ANTHROPIC_BASE_URL",
  "CLAUDE_CODE_OAUTH_TOKEN",
  "AWS_PROFILE",
  "AWS_SECRET_ACCESS_KEY",
  "GOOGLE_APPLICATION_CREDENTIALS",
  "AZURE_CLIENT_SECRET",
])("overlay cannot replace account selection via %s", (key) => {
  expect(() => resolve({}, { overlay: { [key]: "untrusted-overlay" } })).toThrow(
    expect.objectContaining({ code: "configuration_conflict" }),
  );
});

test.each([
  "ANTHROPIC_API_KEY",
  "ANTHROPIC_AUTH_TOKEN",
  "CLAUDE_CODE_OAUTH_TOKEN",
  "ANTHROPIC_BASE_URL",
  "CLAUDE_CODE_USE_BEDROCK",
  "CLAUDE_SECURESTORAGE_CONFIG_DIR",
])("subscription intent refuses effective %s", (key) => {
  expect(() => resolve({ authMode: "subscription", env: { [key]: "secret-canary" } })).toThrow(
    expect.objectContaining({ code: "configuration_conflict" }),
  );
  expect(resolve({ env: { [key]: "secret-canary" } }).environment[key]).toBe("secret-canary");
});

test.each(
  [
    null,
    [],
    { homePath: 42 },
    { authMode: "automatic" },
    { command: "a\0b" },
    { env: { ANTHROPIC_API_KEY: 42 } },
    { settings: { env: [] } },
  ].map((value) => ({ value })),
)("malformed profiles fail without echoing input: %j", ({ value }) => {
  expect(() => decodeClaudeProfileConfig(value)).toThrow(
    expect.objectContaining({ code: "invalid_configuration" }),
  );
});

test("settings.env cannot bypass account configuration; configured API credentials remain explicit", () => {
  expect(() =>
    resolve({
      authMode: "subscription",
      settings: { env: { ANTHROPIC_API_KEY: "secret-canary" } },
    }),
  ).toThrow(expect.objectContaining({ code: "configuration_conflict" }));
  expect(
    resolve({ settings: { env: { ANTHROPIC_API_KEY: "legacy-secret" } } }).environment
      .ANTHROPIC_API_KEY,
  ).toBe("legacy-secret");
  expect(
    resolve({
      settings: { env: { ANTHROPIC_API_KEY: "legacy-secret" } },
      env: { ANTHROPIC_API_KEY: "explicit-secret" },
    }).environment.ANTHROPIC_API_KEY,
  ).toBe("explicit-secret");
  const result = resolve({
    command: "~/bin/native-claude",
    binPath: "/ignored",
    env: { ANTHROPIC_API_KEY: "secret-canary" },
  });
  expect(result.identity.executable).toBe("/home/user/bin/native-claude");
  expect(JSON.stringify(result.identity)).not.toContain("secret-canary");
});

test("resume rejects changed host, executable, config revision or native history before launch", () => {
  const original = resolve({ homePath: "~/personal" });
  expect(() =>
    assertClaudeRuntimeIdentity(original.identity, resolve({ homePath: "~/work" }).identity),
  ).toThrow(expect.objectContaining({ code: "identity_changed" }));
  expect(() =>
    assertClaudeRuntimeIdentity(
      original.identity,
      resolve({ homePath: "~/personal" }, { configRevision: "changed" }).identity,
    ),
  ).toThrow("changed");
  expect(() =>
    assertClaudeRuntimeIdentity(
      original.identity,
      resolve({ homePath: "~/personal" }, { configRevision: "changed" }).identity,
      true,
    ),
  ).not.toThrow();
  expect(() =>
    assertClaudeRuntimeIdentity(original.identity, resolve({ homePath: "~/work" }).identity, true),
  ).toThrow("changed");
  expect(claudeBindingIdentity(JSON.parse(JSON.stringify(original.identity)))).toEqual(
    original.identity,
  );
  expect(() => claudeBindingIdentity({ configDirectory: "/somewhere" })).toThrow("invalid");
});
