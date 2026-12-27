import type { Mcp, NodeState } from "./library";

type NodeMap = Record<string, NodeState>;
const N = (
  a: NodeState,
  b: NodeState,
  c: NodeState,
  d: NodeState,
  e: NodeState,
  f: NodeState,
): NodeMap => ({
  "mac-mini-01": a,
  "studio-imac": b,
  "mac-mini-02": c,
  "pi-04": d,
  "nuc-01": e,
  "pi-05": f,
});
const S = (ver: string): NodeState => ({ state: "synced", ver });
const D = (ver: string): NodeState => ({ state: "drift", ver });
const M = (): NodeState => ({ state: "missing" });

/** Fresh, independently-mutable MCP server list (one per component instance). */
export function seedMcps(): Mcp[] {
  const seenAt = "seed";
  const mcps: Array<Omit<Mcp, "status" | "definition" | "activations">> = [
    {
      id: "github-mcp",
      name: "github",
      desc: "Repos, issues, pull requests and Actions over the GitHub API.",
      transport: "http",
      source: "marketplace",
      repo: "mcp-registry",
      scope: "global",
      version: "1.8.0",
      harnesses: ["claude", "codex"],
      tools: 24,
      env: ["GITHUB_TOKEN"],
      update: null,
      plugin: null,
      runningIn: 3,
      needsRestart: false,
      nodes: N(S("1.8.0"), S("1.8.0"), S("1.8.0"), S("1.8.0"), M(), M()),
      variants: [],
    },
    {
      id: "postgres-mcp",
      name: "postgres",
      desc: "Read-only SQL access to project databases, scoped per environment.",
      transport: "stdio",
      source: "github",
      repo: "acme/mcp",
      scope: "project",
      version: "0.6.1",
      harnesses: ["claude", "codex"],
      tools: 6,
      env: ["DATABASE_URL"],
      update: { ver: "0.7.0", note: "prepared statements", age: "5h" },
      plugin: null,
      runningIn: 2,
      needsRestart: true,
      nodes: N(S("0.6.1"), S("0.6.1"), D("0.5.0"), M(), M(), M()),
      variants: [],
    },
    {
      id: "linear-mcp",
      name: "linear",
      desc: "Issues, projects and cycles from Linear, with comment threads.",
      transport: "sse",
      source: "marketplace",
      repo: "mcp-registry",
      scope: "global",
      version: "2.0.3",
      harnesses: ["claude", "codex"],
      tools: 12,
      env: ["LINEAR_API_KEY"],
      update: null,
      plugin: null,
      runningIn: 1,
      needsRestart: false,
      nodes: N(S("2.0.3"), S("2.0.3"), S("2.0.3"), M(), M(), M()),
      variants: [],
    },
    {
      id: "playwright-mcp",
      name: "playwright",
      desc: "Drives a headless browser for E2E checks and screenshots.",
      transport: "stdio",
      source: "github",
      repo: "acme/mcp",
      scope: "global",
      version: "1.1.0",
      harnesses: ["claude", "codex"],
      tools: 9,
      env: [],
      update: null,
      plugin: null,
      runningIn: 0,
      needsRestart: false,
      nodes: N(S("1.1.0"), S("1.1.0"), M(), M(), M(), M()),
      variants: [],
    },
    {
      id: "sentry-mcp",
      name: "sentry",
      desc: "Errors, traces and release health from Sentry projects.",
      transport: "http",
      source: "marketplace",
      repo: "observability",
      scope: "project",
      version: "0.9.4",
      harnesses: ["claude", "codex"],
      tools: 8,
      env: ["SENTRY_AUTH_TOKEN"],
      update: null,
      plugin: "observability",
      runningIn: 1,
      needsRestart: false,
      nodes: N(S("0.9.4"), D("0.9.0"), M(), M(), M(), M()),
      variants: [],
    },
  ];
  return mcps.map((mcp) => ({
    ...mcp,
    status: mcp.needsRestart ? "drift" : "active",
    definition: {
      id: mcp.id,
      name: mcp.name,
      desc: mcp.desc,
      transport: mcp.transport,
      source: mcp.source,
      repo: mcp.repo,
      version: mcp.version,
      env: mcp.env,
      headers: [],
      args: [],
      discoveredFrom: [],
      createdAt: seenAt,
      updatedAt: seenAt,
    },
    activations: mcp.harnesses.map((harness) => ({
      id: `${mcp.id}:${harness}:activation:seed`,
      definitionId: mcp.id,
      name: mcp.name,
      harness,
      scope: mcp.scope,
      hostId: "seed",
      path:
        harness === "claude"
          ? mcp.scope === "global"
            ? "~/.claude.json"
            : "<repo>/.mcp.json"
          : mcp.scope === "global"
            ? "~/.codex/config.toml"
            : "<repo>/.codex/config.toml",
      transport: mcp.transport,
      enabled: true,
      status: "active",
      hash: mcp.version,
      env: mcp.env,
      headers: [],
      args: [],
      rawConfig: "seed",
      createdAt: seenAt,
      lastSeenAt: seenAt,
    })),
    variants:
      mcp.variants.length > 0
        ? mcp.variants
        : mcp.harnesses.map((harness) => ({
            id: `${mcp.id}:${harness}:seed`,
            mcpId: mcp.id,
            name: mcp.name,
            harness,
            scope: mcp.scope,
            hostId: "seed",
            path:
              harness === "claude"
                ? mcp.scope === "global"
                  ? "~/.claude.json"
                  : "<repo>/.mcp.json"
                : mcp.scope === "global"
                  ? "~/.codex/config.toml"
                  : "<repo>/.codex/config.toml",
            transport: mcp.transport,
            version: mcp.version,
            hash: mcp.version,
            env: mcp.env,
            args: [],
            createdAt: seenAt,
            lastSeenAt: seenAt,
          })),
  }));
}
