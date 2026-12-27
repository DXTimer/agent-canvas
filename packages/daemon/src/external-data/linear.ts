import { createHash } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import type {
  CaptureLinearIssueRequest,
  CaptureSourceResponse,
  DataConnectionRecord,
  SearchLinearIssuesRequest,
  SearchLinearIssuesResponse,
} from "@agent-canvas/shared";
import type { createCaptureStore } from "./capture-store";
import { readBoundedResponse } from "./telemetry";

const LINEAR_ENDPOINT = "https://api.linear.app/graphql";
const MAX_GRAPHQL_BYTES = 16 * 1024 * 1024;

type LinearIssue = {
  id: string;
  identifier?: string;
  title: string;
  description?: string | null;
  url?: string;
  createdAt?: string;
  updatedAt?: string;
  dueDate?: string | null;
  priority?: number;
  estimate?: number | null;
  team?: { id: string; key?: string; name?: string } | null;
  state?: { id: string; name?: string; type?: string } | null;
  assignee?: { id: string; name?: string } | null;
  creator?: { id: string; name?: string } | null;
  project?: { id: string; name?: string } | null;
  labels?: { nodes?: Array<{ id: string; name: string }> };
  attachments?: {
    nodes?: Array<{
      id: string;
      title?: string;
      subtitle?: string | null;
      url?: string;
      createdAt?: string;
      updatedAt?: string;
    }>;
  };
};

export type LinearTransport = {
  discoverIssues: (
    credential: string,
    request: Omit<SearchLinearIssuesRequest, "connectionId"> & { pageSize: number },
    connection: DataConnectionRecord,
    signal?: AbortSignal,
  ) => Promise<{
    nodes: LinearIssue[];
    pageInfo: { hasNextPage: boolean; endCursor?: string | null };
    rateLimit?: Record<string, unknown>;
  }>;
  retrieveIssue: (
    credential: string,
    issueId: string,
    connection: DataConnectionRecord,
    signal?: AbortSignal,
  ) => Promise<LinearIssue>;
  viewer: (
    credential: string,
    connection: DataConnectionRecord,
    signal?: AbortSignal,
  ) => Promise<{ id: string }>;
};

export function createLinearConnector({
  getConnection,
  resolveCredential,
  captureStore,
  localHostId,
  transport = createLinearTransport(),
}: {
  getConnection: (id: string) => DataConnectionRecord | undefined;
  resolveCredential: (id: string) => string | undefined | Promise<string | undefined>;
  captureStore: ReturnType<typeof createCaptureStore>;
  localHostId: string;
  transport?: LinearTransport;
}) {
  const connectionAndCredential = async (connectionId: string, allowError = false) => {
    const connection = getConnection(connectionId);
    if (!connection) throw new Error(`Unknown data connection: ${connectionId}`);
    if (connection.kind !== "linear") throw new Error(`Connection ${connection.id} is not Linear.`);
    if (connection.connectorHostId !== localHostId) {
      throw new Error(`Linear access must run on connector host ${connection.connectorHostId}.`);
    }
    if (connection.status !== "active" && !(allowError && connection.status === "error")) {
      throw new Error(`Data connection is not active: ${connection.id}`);
    }
    const credential = await resolveCredential(connection.id);
    if (!credential) throw new Error(`Linear credential is not bound: ${connection.id}`);
    return { connection, credential };
  };

  const search = async (
    request: SearchLinearIssuesRequest,
    signal?: AbortSignal,
  ): Promise<SearchLinearIssuesResponse> => {
    const { connection, credential } = await connectionAndCredential(request.connectionId);
    const pageSize = boundedInteger(request.pageSize, 50, 1, 100, "Linear page size");
    const result = await transport.discoverIssues(
      credential,
      {
        query: boundedOptionalString(request.query, "Linear search query", 200),
        teamId: boundedOptionalIdentifier(request.teamId, "Linear team id"),
        updatedAfter: normalizedTimestamp(request.updatedAfter, "Linear updated-after cursor"),
        cursor: boundedOptionalString(request.cursor, "Linear cursor", 1_000),
        pageSize,
      },
      connection,
      signal,
    );
    const items = result.nodes.map((issue) => ({
      externalId: requiredIdentifier(issue.id, "Linear issue id"),
      externalUrl: safeLinearUrl(issue.url),
      kind: "linear-issue",
      title: boundedTitle(
        `${issue.identifier ? `${issue.identifier} ` : ""}${issue.title}`,
        "Untitled Linear issue",
      ),
      sourceUpdatedAt: normalizedTimestamp(issue.updatedAt, "Linear issue update time"),
    }));
    captureStore.persistDiscovery(request.connectionId, items);
    return {
      items,
      nextCursor: result.pageInfo.endCursor ?? undefined,
      hasMore: Boolean(result.pageInfo.hasNextPage),
    };
  };

  const captureIssue = async (
    request: CaptureLinearIssueRequest,
    signal?: AbortSignal,
  ): Promise<CaptureSourceResponse> => {
    const { connection, credential } = await connectionAndCredential(request.connectionId);
    const issueId = requiredIdentifier(request.issueId, "Linear issue id");
    const issue = await transport.retrieveIssue(credential, issueId, connection, signal);
    signal?.throwIfAborted();
    const normalized = sanitizeIssue(issue);
    const attachmentItems = (issue.attachments?.nodes ?? [])
      .filter((attachment) => attachment?.id)
      .map((attachment) => ({
        externalId: `attachment:${attachment.id}`,
        externalUrl: safeLinearUrl(attachment.url),
        kind: "linear-attachment",
        title: boundedTitle(attachment.title ?? "Linear attachment", "Linear attachment"),
        sourceUpdatedAt: normalizedTimestamp(
          attachment.updatedAt ?? attachment.createdAt,
          "Linear attachment update time",
        ),
      }));
    const persistedAttachments = captureStore.persistDiscovery(connection.id, attachmentItems);
    const title = boundedTitle(
      request.title ?? `${issue.identifier ? `${issue.identifier} ` : ""}${issue.title}`,
      "Untitled Linear issue",
    );
    const markdown = issueMarkdown(
      normalized,
      persistedAttachments.map((item) => item.id),
    );
    const markdownBytes = new TextEncoder().encode(markdown);
    const metadataBytes = new TextEncoder().encode(JSON.stringify(normalized, null, 2));
    if (markdownBytes.byteLength + metadataBytes.byteLength > 8 * 1024 * 1024) {
      throw new Error("Linear issue snapshot exceeds 8 MiB.");
    }
    const contentHash = createHash("sha256").update(markdownBytes).digest("hex");
    return captureStore.persist({
      connectionId: connection.id,
      externalId: issue.id,
      externalUrl: safeLinearUrl(issue.url),
      kind: "linear-issue",
      title,
      externalRevision: `${issue.updatedAt ?? "unknown"}:${contentHash}`,
      sourceUpdatedAt: normalizedTimestamp(issue.updatedAt, "Linear issue update time"),
      metadata: {
        summary: `Linear issue ${title}`,
        provider: "linear",
        identifier: issue.identifier,
        teamId: issue.team?.id,
        workspaceId: connection.config.workspaceId,
        state: issue.state?.name,
        attachmentSourceItemIds: persistedAttachments.map((item) => item.id),
        attachmentCount: persistedAttachments.length,
        api: "graphql",
      },
      representations: [
        {
          bytes: markdownBytes,
          mediaType: "text/markdown",
          fileName: "issue.md",
          role: "primary",
        },
        {
          bytes: metadataBytes,
          mediaType: "application/json",
          fileName: "issue-metadata.json",
          role: "data",
        },
      ],
      trustLevel: "untrusted_external",
      sensitivity: request.sensitivity ?? "internal",
      canvasId: request.canvasId,
      position: request.position,
    });
  };

  const validateConnection = async (id: string) => {
    const { connection, credential } = await connectionAndCredential(id, true);
    await transport.viewer(credential, connection);
    return { ok: true as const, detail: "Linear viewer query succeeded." };
  };

  return { search, captureIssue, validateConnection };
}

export function createLinearTransport(): LinearTransport {
  return {
    discoverIssues: async (credential, request, connection, signal) => {
      const filter: Record<string, unknown> = {};
      if (request.teamId) filter.team = { id: { eq: request.teamId } };
      if (request.updatedAfter) filter.updatedAt = { gte: request.updatedAfter };
      if (request.query) filter.title = { containsIgnoreCase: request.query };
      const data = await linearGraphql<{
        issues: {
          nodes: LinearIssue[];
          pageInfo: { hasNextPage: boolean; endCursor?: string | null };
        };
      }>(
        connection,
        credential,
        `query AgentCanvasIssues($first: Int!, $after: String, $filter: IssueFilter) {
          issues(first: $first, after: $after, orderBy: updatedAt, filter: $filter) {
            nodes { id identifier title url updatedAt }
            pageInfo { hasNextPage endCursor }
          }
        }`,
        {
          first: request.pageSize,
          after: request.cursor ?? null,
          filter: Object.keys(filter).length ? filter : null,
        },
        signal,
      );
      return data.issues;
    },
    retrieveIssue: async (credential, issueId, connection, signal) => {
      const data = await linearGraphql<{ issue: LinearIssue | null }>(
        connection,
        credential,
        `query AgentCanvasIssue($id: String!) {
          issue(id: $id) {
            id identifier title description url createdAt updatedAt dueDate priority estimate
            team { id key name }
            state { id name type }
            assignee { id name }
            creator { id name }
            project { id name }
            labels(first: 50) { nodes { id name } }
            attachments(first: 20) { nodes { id title subtitle url createdAt updatedAt } }
          }
        }`,
        { id: issueId },
        signal,
      );
      if (!data.issue) throw new Error(`Linear issue was not found: ${issueId}`);
      return data.issue;
    },
    viewer: async (credential, connection, signal) => {
      const data = await linearGraphql<{ viewer: { id: string } }>(
        connection,
        credential,
        "query AgentCanvasViewer { viewer { id } }",
        {},
        signal,
      );
      return data.viewer;
    },
  };
}

async function linearGraphql<T>(
  connection: DataConnectionRecord,
  credential: string,
  query: string,
  variables: Record<string, unknown>,
  signal?: AbortSignal,
): Promise<T> {
  const endpoint = linearEndpoint(connection.config.endpoint);
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const response = await fetch(endpoint, {
      method: "POST",
      headers: {
        authorization: connection.config.authMode === "oauth" ? `Bearer ${credential}` : credential,
        "content-type": "application/json",
      },
      body: JSON.stringify({ query, variables }),
      signal: signal
        ? AbortSignal.any([signal, AbortSignal.timeout(30_000)])
        : AbortSignal.timeout(30_000),
    });
    const bytes = await readBoundedResponse(response, MAX_GRAPHQL_BYTES);
    if (response.status === 429 && attempt < 2) {
      const retryAfter = Math.min(
        10,
        Math.max(0, Number(response.headers.get("retry-after")) || 1),
      );
      await delay(retryAfter * 1_000, undefined, signal ? { signal } : undefined);
      continue;
    }
    if (!response.ok) throw new Error(`Linear API request failed (${response.status}).`);
    const body = JSON.parse(new TextDecoder().decode(bytes)) as {
      data?: T;
      errors?: Array<{ extensions?: { code?: unknown } }>;
    };
    if (body.errors?.length) {
      const code = body.errors.find((error) => typeof error.extensions?.code === "string")
        ?.extensions?.code;
      throw new Error(
        `Linear GraphQL query failed${typeof code === "string" && /^[a-z0-9_-]{1,80}$/i.test(code) ? `: ${code}` : ""}.`,
      );
    }
    if (!body.data) throw new Error("Linear GraphQL response did not contain data.");
    return body.data;
  }
  throw new Error("Linear API retry limit reached.");
}

function linearEndpoint(value: unknown) {
  const url = new URL(value === undefined ? LINEAR_ENDPOINT : String(value));
  if (
    url.protocol !== "https:" ||
    url.hostname !== "api.linear.app" ||
    url.port ||
    url.pathname !== "/graphql" ||
    url.username ||
    url.password ||
    url.search ||
    url.hash
  ) {
    throw new Error("Linear endpoint must be the credential-free official GraphQL endpoint.");
  }
  return url;
}

function sanitizeIssue(issue: LinearIssue) {
  return {
    id: requiredIdentifier(issue.id, "Linear issue id"),
    identifier: issue.identifier,
    title: boundedTitle(issue.title, "Untitled Linear issue"),
    description:
      typeof issue.description === "string" ? issue.description.slice(0, 4 * 1024 * 1024) : "",
    url: safeLinearUrl(issue.url),
    createdAt: normalizedTimestamp(issue.createdAt, "Linear issue creation time"),
    updatedAt: normalizedTimestamp(issue.updatedAt, "Linear issue update time"),
    dueDate: issue.dueDate,
    priority: issue.priority,
    estimate: issue.estimate,
    team: issue.team,
    state: issue.state,
    assignee: issue.assignee,
    creator: issue.creator,
    project: issue.project,
    labels: (issue.labels?.nodes ?? [])
      .slice(0, 50)
      .map((label) => ({ id: label.id, name: label.name })),
    attachments: (issue.attachments?.nodes ?? []).slice(0, 20).map((attachment) => ({
      id: attachment.id,
      title: attachment.title,
      subtitle: attachment.subtitle,
      url: safeLinearUrl(attachment.url),
      createdAt: attachment.createdAt,
      updatedAt: attachment.updatedAt,
    })),
  };
}

function issueMarkdown(issue: ReturnType<typeof sanitizeIssue>, attachmentSourceItemIds: string[]) {
  const labels = issue.labels.map((label) => label.name).join(", ") || "none";
  const attachments = issue.attachments
    .map(
      (attachment, index) =>
        `- ${attachment.title ?? "Attachment"} (${attachmentSourceItemIds[index] ?? attachment.id})`,
    )
    .join("\n");
  return `# ${issue.identifier ? `${issue.identifier}: ` : ""}${issue.title}\n\n- State: ${issue.state?.name ?? "unknown"}\n- Team: ${issue.team?.name ?? "unknown"}\n- Assignee: ${issue.assignee?.name ?? "unassigned"}\n- Project: ${issue.project?.name ?? "none"}\n- Priority: ${issue.priority ?? "none"}\n- Labels: ${labels}\n- Updated: ${issue.updatedAt ?? "unknown"}\n\n## Description\n\n${issue.description || "No description."}${attachments ? `\n\n## Attachments\n\n${attachments}` : ""}\n`;
}

function safeLinearUrl(value: unknown) {
  if (typeof value !== "string" || !value) return undefined;
  try {
    const url = new URL(value);
    if (url.protocol !== "https:" || url.username || url.password) return undefined;
    url.search = "";
    url.hash = "";
    return url.toString();
  } catch {
    return undefined;
  }
}

function requiredIdentifier(value: unknown, label: string) {
  if (typeof value !== "string" || !/^[a-z0-9_.:-]{1,200}$/i.test(value)) {
    throw new Error(`${label} is invalid.`);
  }
  return value;
}

function boundedOptionalIdentifier(value: unknown, label: string) {
  if (value === undefined) return undefined;
  return requiredIdentifier(value, label);
}

function boundedOptionalString(value: unknown, label: string, maximum: number) {
  if (value === undefined) return undefined;
  if (
    typeof value !== "string" ||
    !value.trim() ||
    value.length > maximum ||
    /[\r\n]/.test(value)
  ) {
    throw new Error(`${label} is invalid.`);
  }
  return value.trim();
}

function normalizedTimestamp(value: unknown, label: string) {
  if (value === undefined || value === null) return undefined;
  const timestamp = new Date(String(value));
  if (!Number.isFinite(timestamp.getTime())) throw new Error(`${label} is invalid.`);
  return timestamp.toISOString();
}

function boundedInteger(
  value: number | undefined,
  fallback: number,
  minimum: number,
  maximum: number,
  label: string,
) {
  const resolved = value ?? fallback;
  if (!Number.isSafeInteger(resolved) || resolved < minimum || resolved > maximum) {
    throw new Error(`${label} must be between ${minimum} and ${maximum}.`);
  }
  return resolved;
}

function boundedTitle(value: string, fallback: string) {
  const title = value.trim() || fallback;
  if (title.length > 300 || /[\r\n]/.test(title)) throw new Error("Linear title is invalid.");
  return title;
}
