import { createHash } from "node:crypto";
import {
  canonicalWorkflowJson,
  type WorkflowExternalEventIngressAuthority,
} from "@agent-canvas/shared";

export const GITHUB_WORKFLOW_TRIGGER_CAPABILITY = "pull_request_lifecycle_events";
export const GITHUB_WORKFLOW_TRIGGER_AUTHORIZATION_PROFILE = "webhook-and-pull-request-read";
export const GITHUB_WORKFLOW_TRIGGER_READ_SCOPE = "pull_requests:read";

export type GitHubWorkflowTriggerIngressIdentityInput = {
  integrationId: string;
  definitionId: string;
  definitionVersion: number;
  bindingId: string;
  hostId: string;
  authorizationProfileId: string;
  capabilities: readonly string[];
  scopes: readonly string[];
  repositorySubject: {
    githubHost: string;
    repositoryId: string;
    repositoryFullName: string;
  };
};

const HOST =
  /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)(?:\.(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?))+$/u;
const REPOSITORY = /^[A-Za-z0-9_.-]{1,100}\/[A-Za-z0-9_.-]{1,100}$/u;
const PROVIDER_ID = /^\d{1,30}$/u;

function exactKeys(value: object, expected: readonly string[], name: string): void {
  const actual = Object.keys(value).sort();
  const sortedExpected = [...expected].sort();
  if (canonicalWorkflowJson(actual) !== canonicalWorkflowJson(sortedExpected)) {
    throw new Error(`${name} must contain only its declared credential-free fields.`);
  }
}

function requiredText(value: string, name: string, maxLength = 200): string {
  if (!value || value !== value.trim() || value.length > maxLength || value.includes("\0")) {
    throw new Error(`${name} is invalid.`);
  }
  return value;
}

function canonicalSet(values: readonly string[], name: string): string[] {
  if (!Array.isArray(values) || values.some((value) => typeof value !== "string")) {
    throw new Error(`${name} must be a string set.`);
  }
  const normalized = values.map((value) => requiredText(value, name)).sort();
  if (new Set(normalized).size !== normalized.length) {
    throw new Error(`${name} must not contain duplicates.`);
  }
  return normalized;
}

export function githubWorkflowTriggerIngressAuthority(
  input: GitHubWorkflowTriggerIngressIdentityInput,
): WorkflowExternalEventIngressAuthority {
  exactKeys(
    input,
    [
      "integrationId",
      "definitionId",
      "definitionVersion",
      "bindingId",
      "hostId",
      "authorizationProfileId",
      "capabilities",
      "scopes",
      "repositorySubject",
    ],
    "GitHub workflow-trigger ingress identity",
  );
  exactKeys(
    input.repositorySubject,
    ["githubHost", "repositoryId", "repositoryFullName"],
    "GitHub repository subject",
  );
  const integrationId = requiredText(input.integrationId, "Integration id");
  const definitionId = requiredText(input.definitionId, "Integration definition id");
  if (!Number.isSafeInteger(input.definitionVersion) || input.definitionVersion < 1) {
    throw new Error("Integration definition version is invalid.");
  }
  const bindingId = requiredText(input.bindingId, "Integration binding id");
  const hostId = requiredText(input.hostId, "Integration host id");
  const authorizationProfileId = requiredText(
    input.authorizationProfileId,
    "Authorization profile id",
  );
  if (authorizationProfileId !== GITHUB_WORKFLOW_TRIGGER_AUTHORIZATION_PROFILE) {
    throw new Error("GitHub workflow-trigger authorization profile is ineligible.");
  }
  const capabilities = canonicalSet(input.capabilities, "GitHub binding capabilities");
  if (!capabilities.includes(GITHUB_WORKFLOW_TRIGGER_CAPABILITY)) {
    throw new Error("GitHub workflow-trigger capability is unavailable.");
  }
  const scopes = canonicalSet(input.scopes, "GitHub binding scopes");
  if (!scopes.includes(GITHUB_WORKFLOW_TRIGGER_READ_SCOPE)) {
    throw new Error("GitHub workflow-trigger read scope is unavailable.");
  }
  const githubHost = requiredText(input.repositorySubject.githubHost, "GitHub host", 253);
  const repositoryId = requiredText(
    input.repositorySubject.repositoryId,
    "GitHub repository id",
    30,
  );
  const repositoryFullName = requiredText(
    input.repositorySubject.repositoryFullName,
    "GitHub repository full name",
    201,
  );
  if (
    githubHost !== githubHost.toLowerCase() ||
    !HOST.test(githubHost) ||
    !PROVIDER_ID.test(repositoryId) ||
    !REPOSITORY.test(repositoryFullName)
  ) {
    throw new Error("GitHub repository subject is invalid.");
  }
  const identity = {
    integrationId,
    definitionId,
    definitionVersion: input.definitionVersion,
    bindingId,
    hostId,
    authorizationProfileId,
    capabilities,
    scopes,
    repositorySubject: { githubHost, repositoryId, repositoryFullName },
  };
  return {
    definitionId,
    definitionVersion: input.definitionVersion,
    bindingDigest: `sha256:${createHash("sha256")
      .update(canonicalWorkflowJson(identity))
      .digest("hex")}`,
  };
}
