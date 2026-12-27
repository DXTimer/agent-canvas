import type { IntegrationDefinitionRecord } from "@agent-canvas/shared";

const CREATED_AT = "2026-07-17T00:00:00.000Z";

const base = (
  input: Omit<IntegrationDefinitionRecord, "source" | "createdAt" | "updatedAt" | "uiHints"> & {
    uiHints?: IntegrationDefinitionRecord["uiHints"];
  },
): IntegrationDefinitionRecord => ({
  ...input,
  source: "built_in",
  uiHints: input.uiHints ?? {},
  createdAt: CREATED_AT,
  updatedAt: CREATED_AT,
});

const staticSecret = (
  id: string,
  label: string,
  fields: IntegrationDefinitionRecord["authorizationProfiles"][number]["fields"],
  description: string,
  risk: "task_scoped" | "broad_high_risk" = "task_scoped",
): IntegrationDefinitionRecord["authorizationProfiles"][number] => ({
  id,
  label,
  method: "static_secret",
  risk,
  fields,
  scopes: [],
  description,
});

const linearOAuth: IntegrationDefinitionRecord["authorizationProfiles"][number] = {
  id: "oauth-read",
  label: "Linear OAuth read access",
  method: "oauth_expiring",
  risk: "task_scoped",
  fields: [],
  scopes: ["read"],
  description: "User-approved read access with PKCE and rotating refresh tokens.",
  oauth: {
    authorizationUrl: "https://linear.app/oauth/authorize",
    tokenUrl: "https://api.linear.app/oauth/token",
    clientIdConfigField: "oauthClientId",
    pkce: "S256",
    tokenEndpointAuth: "none",
  },
};

export const BUILT_IN_INTEGRATION_DEFINITIONS: readonly IntegrationDefinitionRecord[] = [
  base({
    version: 3,
    id: "github",
    providerKey: "github",
    label: "GitHub",
    description:
      "Read pull requests, receive merge events, and authorize release automation for a repository.",
    configSchema: {
      type: "object",
      properties: {
        githubHost: {
          type: "string",
          title: "GitHub host",
          default: "github.com",
          minLength: 3,
          maxLength: 253,
        },
        repositoryId: {
          type: "string",
          title: "Repository ID",
          minLength: 1,
          maxLength: 30,
        },
        repositoryFullName: {
          type: "string",
          title: "Owner/repository",
          minLength: 3,
          maxLength: 201,
        },
      },
      required: ["githubHost", "repositoryId", "repositoryFullName"],
      additionalProperties: false,
    },
    uiHints: {
      githubHost: { control: "text", order: 1 },
      repositoryId: { control: "text", order: 2, advanced: true },
      repositoryFullName: { control: "text", order: 3 },
    },
    capabilityProfiles: [
      {
        id: "pull_request_lifecycle_events",
        label: "Pull request lifecycle",
        description: "Authenticate lifecycle webhooks and read bounded pull-request state.",
        operations: ["discover", "read", "capture"],
        authorizationProfileIds: ["webhook-and-pull-request-read"],
      },
      {
        id: "release-automation",
        label: "Release automation",
        description: "Read merged PRs, create tags and releases, and manage repository webhooks.",
        operations: ["discover", "read", "write", "admin"],
        authorizationProfileIds: ["repository-release-automation"],
      },
    ],
    authorizationProfiles: [
      {
        id: "webhook-and-pull-request-read",
        label: "Webhook and pull-request read access",
        method: "static_secret",
        risk: "task_scoped",
        fields: [
          { id: "token", label: "Repository read token", secret: true },
          { id: "webhookSecret", label: "Webhook secret", secret: true },
        ],
        scopes: ["pull_requests:read"],
        description:
          "A repository-scoped read token plus the secret configured on the matching GitHub webhook.",
      },
      {
        id: "repository-release-automation",
        label: "Repository release and webhook access",
        method: "static_secret",
        // This profile requests operations on the configured repository, not account-wide administration.
        // A supplied token may be broader; verification never claims it is repository-restricted.
        risk: "task_scoped",
        fields: [{ id: "token", label: "GitHub token", secret: true }],
        scopes: ["pull_requests:read", "contents:write", "webhooks:write"],
        description:
          "Authorizes release and webhook operations for this repository. Read-only verification does not prove write permissions; the provider enforces the token's actual permissions during execution.",
      },
    ],
    routes: [
      {
        id: "native-github-workflow-triggers",
        kind: "native",
        label: "Native workflow trigger adapter",
        implementationStatus: "available",
        capabilityProfileIds: ["pull_request_lifecycle_events"],
        authorizationProfileIds: ["webhook-and-pull-request-read"],
        runtimeAdapters: ["claude", "codex"],
      },
      {
        id: "native-github-release-workflows",
        kind: "native",
        label: "Release workflow credential",
        implementationStatus: "available",
        capabilityProfileIds: ["release-automation"],
        authorizationProfileIds: ["repository-release-automation"],
        runtimeAdapters: ["claude", "codex"],
      },
    ],
  }),
  base({
    version: 1,
    id: "local-files",
    providerKey: "local-files",
    label: "Local files",
    description: "Capture approved local files and directories as immutable context.",
    configSchema: {
      type: "object",
      properties: {
        rootPath: { type: "string", title: "Approved root", minLength: 1, maxLength: 4096 },
      },
      required: ["rootPath"],
      additionalProperties: false,
    },
    uiHints: { rootPath: { control: "path", order: 1 } },
    capabilityProfiles: [
      {
        id: "capture",
        label: "Capture files",
        description: "Read and capture files under an approved root.",
        operations: ["discover", "read", "capture"],
        authorizationProfileIds: ["ambient-filesystem"],
      },
    ],
    authorizationProfiles: [
      {
        id: "ambient-filesystem",
        label: "Approved filesystem access",
        method: "none_ambient",
        risk: "none",
        fields: [],
        scopes: ["approved-root:read"],
        description: "Uses the daemon's existing approved-root policy without a provider secret.",
      },
    ],
    routes: [
      {
        id: "native-files",
        kind: "native",
        label: "Native file capture",
        implementationStatus: "available",
        capabilityProfileIds: ["capture"],
        authorizationProfileIds: ["ambient-filesystem"],
        runtimeAdapters: ["claude", "codex"],
      },
    ],
  }),
  base({
    version: 3,
    id: "postgresql",
    providerKey: "postgresql",
    label: "PostgreSQL",
    description: "Run bounded read-only SQL and capture deterministic result revisions.",
    configSchema: {
      type: "object",
      properties: {
        host: { type: "string", title: "Host", minLength: 1, maxLength: 255 },
        port: { type: "integer", title: "Port", default: 5432, minimum: 1, maximum: 65535 },
        database: { type: "string", title: "Database", minLength: 1, maxLength: 128 },
        sslMode: {
          type: "string",
          title: "SSL mode",
          default: "require",
          enum: ["disable", "prefer", "require", "verify-ca", "verify-full"],
        },
      },
      required: ["host", "database"],
      additionalProperties: false,
    },
    uiHints: {
      host: { control: "text", order: 1 },
      port: { control: "number", order: 2, advanced: true },
      database: { control: "text", order: 3 },
      sslMode: { control: "select", order: 4, advanced: true },
    },
    capabilityProfiles: [
      {
        id: "read-query",
        label: "Read-only queries",
        description: "Discover schema and execute bounded read-only queries.",
        operations: ["discover", "read", "capture"],
        authorizationProfileIds: ["database-readonly"],
      },
    ],
    authorizationProfiles: [
      staticSecret(
        "database-readonly",
        "Read-only database login",
        [
          { id: "username", label: "Username", secret: true },
          { id: "password", label: "Password", secret: true },
        ],
        "A provider account restricted to SELECT and schema inspection.",
      ),
    ],
    routes: [
      {
        id: "native-postgresql",
        kind: "native",
        label: "Native connector",
        implementationStatus: "available",
        capabilityProfileIds: ["read-query"],
        authorizationProfileIds: ["database-readonly"],
        runtimeAdapters: ["claude", "codex"],
      },
      {
        id: "mcp-postgresql",
        kind: "mcp",
        label: "Agent Canvas MCP bridge",
        implementationStatus: "available",
        capabilityProfileIds: ["read-query"],
        authorizationProfileIds: ["database-readonly"],
        runtimeAdapters: ["claude", "codex"],
        command: "agent-canvas-daemon",
        notes: "Adapters receive only a loopback URL; the daemon resolves credentials in-process.",
      },
      {
        id: "psql-cli",
        kind: "managed_cli",
        label: "Managed psql",
        implementationStatus: "available",
        capabilityProfileIds: ["read-query"],
        authorizationProfileIds: ["database-readonly"],
        runtimeAdapters: ["claude", "codex"],
        command: "psql",
      },
    ],
  }),
  ...["notion", "linear"].map(
    (provider): IntegrationDefinitionRecord =>
      base({
        version: provider === "linear" ? 3 : 2,
        id: provider,
        providerKey: provider,
        label: provider === "notion" ? "Notion" : "Linear",
        description: `Discover and capture ${provider === "notion" ? "pages" : "issues"} as context.`,
        configSchema: {
          type: "object",
          properties: {
            apiBaseUrl: {
              type: "string",
              title: "API base URL",
              default: provider === "notion" ? "https://api.notion.com" : "https://api.linear.app",
              enum: [provider === "notion" ? "https://api.notion.com" : "https://api.linear.app"],
              minLength: 8,
              maxLength: 2048,
              format: "uri",
            },
            ...(provider === "linear"
              ? {
                  oauthClientId: {
                    type: "string" as const,
                    title: "OAuth application client ID",
                    minLength: 1,
                    maxLength: 512,
                  },
                }
              : {}),
          },
          required: [],
          additionalProperties: false,
        },
        uiHints: {
          apiBaseUrl: { control: "url", order: 1, advanced: true },
          ...(provider === "linear"
            ? { oauthClientId: { control: "text" as const, order: 2, advanced: true } }
            : {}),
        },
        capabilityProfiles: [
          {
            id: "read-content",
            label: "Read content",
            description: "Search, read, and capture provider content.",
            operations: ["discover", "read", "capture"],
            authorizationProfileIds: ["integration-token"],
          },
          ...(provider === "linear"
            ? [
                {
                  id: "read-content-oauth",
                  label: "Read content with OAuth",
                  description:
                    "Search, read, and capture Linear content with expiring OAuth access.",
                  operations: ["discover", "read", "capture"] as Array<
                    "discover" | "read" | "capture"
                  >,
                  authorizationProfileIds: ["oauth-read"],
                },
              ]
            : []),
        ],
        authorizationProfiles: [
          staticSecret(
            "integration-token",
            `${provider === "notion" ? "Notion" : "Linear"} integration token`,
            [{ id: "token", label: "Token", secret: true }],
            "A workspace integration token limited to the content needed for this instance.",
          ),
          ...(provider === "linear" ? [linearOAuth] : []),
        ],
        routes: [
          {
            id: `native-${provider}`,
            kind: "native",
            label: "Native connector",
            implementationStatus: "available",
            capabilityProfileIds: ["read-content"],
            authorizationProfileIds: ["integration-token"],
            runtimeAdapters: ["claude", "codex"],
          },
          ...(provider === "linear"
            ? [
                {
                  id: "native-linear-oauth",
                  kind: "native" as const,
                  label: "Native connector with OAuth",
                  implementationStatus: "available" as const,
                  capabilityProfileIds: ["read-content-oauth"],
                  authorizationProfileIds: ["oauth-read"],
                  runtimeAdapters: ["claude", "codex"] as Array<"claude" | "codex">,
                },
              ]
            : []),
          {
            id: `mcp-${provider}`,
            kind: "mcp",
            label: "MCP activation",
            implementationStatus: "planned",
            capabilityProfileIds: ["read-content"],
            authorizationProfileIds: ["integration-token"],
            runtimeAdapters: ["claude", "codex"],
          },
        ],
      }),
  ),
  base({
    version: 1,
    id: "posthog",
    providerKey: "posthog",
    label: "PostHog",
    description: "Run bounded analytics queries and capture their results.",
    configSchema: {
      type: "object",
      properties: {
        baseUrl: {
          type: "string",
          title: "PostHog URL",
          default: "https://us.posthog.com",
          minLength: 8,
          maxLength: 2048,
          format: "uri",
        },
        projectId: { type: "string", title: "Project ID", minLength: 1, maxLength: 128 },
      },
      required: ["projectId"],
      additionalProperties: false,
    },
    uiHints: {
      baseUrl: { control: "url", order: 1, advanced: true },
      projectId: { control: "text", order: 2 },
    },
    capabilityProfiles: [
      {
        id: "read-analytics",
        label: "Read analytics",
        description: "Execute bounded read-only analytics queries.",
        operations: ["read", "capture"],
        authorizationProfileIds: ["project-api-key"],
      },
    ],
    authorizationProfiles: [
      staticSecret(
        "project-api-key",
        "Project API key",
        [{ id: "api_key", label: "Project API key", secret: true }],
        "A project-scoped key with read-only query access.",
      ),
    ],
    routes: [
      {
        id: "native-posthog",
        kind: "native",
        label: "Native connector",
        implementationStatus: "available",
        capabilityProfileIds: ["read-analytics"],
        authorizationProfileIds: ["project-api-key"],
        runtimeAdapters: ["claude", "codex"],
      },
    ],
  }),
  base({
    version: 2,
    id: "better-stack",
    providerKey: "better-stack",
    label: "Better Stack",
    description: "Use task-scoped log or uptime access without defaulting to a global token.",
    configSchema: {
      type: "object",
      properties: {
        logsEndpoint: {
          type: "string",
          title: "Logs SQL endpoint",
          minLength: 8,
          maxLength: 2048,
          format: "uri",
        },
        teamName: { type: "string", title: "Uptime team name", minLength: 1, maxLength: 200 },
        uptimeApiBaseUrl: {
          type: "string",
          title: "Uptime API URL",
          default: "https://uptime.betterstack.com",
          enum: ["https://uptime.betterstack.com"],
        },
      },
      required: [],
      additionalProperties: false,
    },
    uiHints: {
      logsEndpoint: { control: "url", order: 1 },
      teamName: { control: "text", order: 2 },
      uptimeApiBaseUrl: { control: "url", order: 3, advanced: true },
    },
    capabilityProfiles: [
      {
        id: "read-logs",
        label: "Read logs",
        description: "Run bounded read-only SQL against logs.",
        operations: ["read", "capture"],
        authorizationProfileIds: ["logs-sql-readonly"],
      },
      {
        id: "read-uptime",
        label: "Read team uptime",
        description: "Read uptime resources for one team.",
        operations: ["discover", "read", "capture"],
        authorizationProfileIds: ["team-uptime-token"],
      },
    ],
    authorizationProfiles: [
      staticSecret(
        "logs-sql-readonly",
        "Logs SQL credentials",
        [
          { id: "username", label: "Username", secret: true },
          { id: "password", label: "Password", secret: true },
        ],
        "Read-only SQL credentials for the selected logs source.",
      ),
      staticSecret(
        "team-uptime-token",
        "Team Uptime token",
        [{ id: "token", label: "Token", secret: true }],
        "Create this under API tokens → Team-based tokens → your team → Uptime API tokens. Do not paste a Global API token.",
      ),
      staticSecret(
        "global-api-token",
        "Global API token",
        [{ id: "token", label: "Token", secret: true }],
        "Organization-wide administrative authority; denied for ordinary read tasks.",
        "broad_high_risk",
      ),
    ],
    routes: [
      {
        id: "native-better-stack-logs",
        kind: "native",
        label: "Logs SQL connector",
        implementationStatus: "available",
        capabilityProfileIds: ["read-logs"],
        authorizationProfileIds: ["logs-sql-readonly"],
        runtimeAdapters: ["claude", "codex"],
      },
      {
        id: "mcp-better-stack-uptime",
        kind: "mcp",
        label: "Agent Canvas Uptime MCP bridge",
        implementationStatus: "available",
        capabilityProfileIds: ["read-uptime"],
        authorizationProfileIds: ["team-uptime-token"],
        runtimeAdapters: ["claude", "codex"],
        command: "agent-canvas-daemon-integration-mcp",
      },
    ],
  }),
];
