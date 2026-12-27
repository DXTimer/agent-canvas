import type { IncomingMessage, ServerResponse } from "node:http";
import { httpError, readBoundedRawBody, sendJson } from "../http";
import type { GitHubWorkflowTriggerAdapter } from "./github-trigger-adapter";

export const GITHUB_WORKFLOW_TRIGGER_BODY_LIMIT_BYTES = 256 * 1024;
export const GITHUB_WORKFLOW_TRIGGER_PATH_PREFIX = "/api/workflow-triggers/github/";

export function isGitHubWorkflowTriggerRequestPath(pathname: string): boolean {
  return pathname.startsWith(GITHUB_WORKFLOW_TRIGGER_PATH_PREFIX);
}

function singleHeader(request: IncomingMessage, name: string): string {
  const value = request.headers[name];
  if (typeof value !== "string" || !value.trim()) {
    throw httpError(400, `GitHub header ${name} is required exactly once.`);
  }
  return value;
}

function routeIntegrationId(pathname: string): string | undefined {
  const match = /^\/api\/workflow-triggers\/github\/([^/]+)\/webhook$/u.exec(pathname);
  if (!match) return undefined;
  try {
    const integrationId = decodeURIComponent(match[1]!);
    return integrationId && !integrationId.includes("/") ? integrationId : undefined;
  } catch {
    throw httpError(400, "GitHub workflow-trigger path is malformed.");
  }
}

/**
 * The provider-HMAC boundary. Compose this before host-signed API verification:
 * GitHub authenticates this request with `x-hub-signature-256`, not a daemon
 * host signature, and this handler must be the first consumer of the raw body.
 */
export async function handleGitHubWorkflowTriggerHttpRoute({
  request,
  response,
  url,
  adapter,
}: {
  request: IncomingMessage;
  response: ServerResponse;
  url: URL;
  adapter: GitHubWorkflowTriggerAdapter;
}): Promise<boolean> {
  if (!isGitHubWorkflowTriggerRequestPath(url.pathname)) return false;
  const integrationId = routeIntegrationId(url.pathname);
  if (!integrationId) {
    throw httpError(404, "Unknown GitHub workflow-trigger route.");
  }
  if (request.method !== "POST") {
    throw httpError(405, "GitHub workflow-trigger webhooks require POST.");
  }
  const eventName = singleHeader(request, "x-github-event");
  const deliveryId = singleHeader(request, "x-github-delivery");
  const signature = singleHeader(request, "x-hub-signature-256");
  const rawBody = await readBoundedRawBody(request, GITHUB_WORKFLOW_TRIGGER_BODY_LIMIT_BYTES);
  const result = await adapter.receiveWebhook({
    integrationId,
    eventName,
    deliveryId,
    signature,
    rawBody,
  });
  sendJson(response, result, 202);
  return true;
}
