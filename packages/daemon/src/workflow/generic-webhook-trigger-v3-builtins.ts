import issueFixture from "../../../../docs/contracts/generic-webhook-trigger-v3/fixtures/github.issue.opened@1.json";
import pullRequestFixture from "../../../../docs/contracts/generic-webhook-trigger-v3/fixtures/github.pull_request.opened@1.json";
import type { GenericWebhookManifest, GenericWebhookPolicy } from "@agent-canvas/shared";

type Fixture = {
  policy: GenericWebhookPolicy;
  manifest: GenericWebhookManifest;
};

function fixture(value: unknown): Fixture {
  const record = value as Record<string, unknown>;
  return {
    policy: record.policy as GenericWebhookPolicy,
    manifest: record.manifest as GenericWebhookManifest,
  };
}

/** Frozen contract fixtures are the only source for the built-in definitions. */
export const BUILTIN_GENERIC_WEBHOOK_TRIGGERS = [
  fixture(issueFixture),
  fixture(pullRequestFixture),
] as const;

export const BUILTIN_GITHUB_ISSUE_OPENED = BUILTIN_GENERIC_WEBHOOK_TRIGGERS[0];
export const BUILTIN_GITHUB_PULL_REQUEST_OPENED = BUILTIN_GENERIC_WEBHOOK_TRIGGERS[1];

export function getBuiltinGenericWebhookTrigger(eventKey: string): Fixture | undefined {
  return BUILTIN_GENERIC_WEBHOOK_TRIGGERS.find(({ manifest }) => manifest.event_key === eventKey);
}
