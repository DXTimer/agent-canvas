import React from "react";
import { Copy, ExternalLink, RefreshCw } from "lucide-react";
import type {
  PreviewEnvironment,
  PreviewResource,
  PreviewService,
  PreviewServiceStatus,
} from "@agent-canvas/shared";
import { Banner } from "@astryxdesign/core/Banner";
import { Button } from "@astryxdesign/core/Button";
import { EmptyState } from "@astryxdesign/core/EmptyState";
import { Icon } from "@astryxdesign/core/Icon";
import { IconButton } from "@astryxdesign/core/IconButton";
import { HStack, StackItem, VStack } from "@astryxdesign/core/Stack";
import { StatusDot } from "@astryxdesign/core/StatusDot";
import { Text } from "@astryxdesign/core/Text";
import { Token, type TokenColor } from "@astryxdesign/core/Token";
import { getContextPreview } from "../data/client";
import { subscribeToPreviewEnvironments } from "../data/preview-stream";

/**
 * The session's preview environment: which of its services are up, and what it
 * allocated. Read-only — provisioning belongs to the harness and the CLI.
 *
 * Resource values render from `label`, which the daemon has already masked;
 * `value` carries the real string and only ever reaches the clipboard through
 * an explicit copy.
 */

type StatusDotVariant = "success" | "warning" | "error" | "accent" | "neutral";

const SERVICE_DOT: Record<PreviewServiceStatus, StatusDotVariant> = {
  running: "success",
  dead: "error",
  not_started: "neutral",
  unknown: "warning",
};

const SERVICE_LABEL: Record<PreviewServiceStatus, string> = {
  running: "running",
  dead: "dead",
  // Distinct from "dead" on purpose: the process was never launched — an
  // `overmind -l lean` start omits the whole async group — which is normal
  // rather than broken.
  not_started: "not started",
  unknown: "unknown",
};

const RESOURCE_COLOR: Record<PreviewResource["kind"], TokenColor> = {
  postgres: "blue",
  redis: "red",
  mongodb: "green",
  sqlite: "teal",
  port: "cyan",
  url: "default",
  path: "default",
  value: "default",
};

export function PreviewEnvironmentSurface({ contextId }: { contextId?: string }) {
  const [environment, setEnvironment] = React.useState<PreviewEnvironment | null>(null);
  const [error, setError] = React.useState<string | null>(null);
  const [loading, setLoading] = React.useState(true);

  const load = React.useCallback(async () => {
    if (!contextId) {
      setLoading(false);
      return;
    }
    setLoading(true);
    try {
      const response = await getContextPreview(contextId);
      setEnvironment(response.environment ?? null);
      setError(null);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setLoading(false);
    }
  }, [contextId]);

  React.useEffect(() => {
    void load();
  }, [load]);

  // The daemon's shared tick pushes an update whenever this env's derived state
  // flips, so a stack coming up is reflected without the user pressing Refresh.
  React.useEffect(() => {
    if (!contextId) return undefined;
    return subscribeToPreviewEnvironments((incoming) => {
      if (incoming.contextId === contextId) setEnvironment(incoming);
    });
  }, [contextId]);

  if (!contextId) {
    return <EmptyState title="No session selected" />;
  }

  if (loading && !environment) {
    return <EmptyState title="Checking for a preview environment…" />;
  }

  if (error) {
    return (
      <VStack gap={2} padding={2}>
        <Banner status="error" title="Could not read the preview environment" description={error} />
        <Button label="Retry" variant="secondary" onClick={() => void load()} />
      </VStack>
    );
  }

  if (!environment) {
    return (
      <EmptyState
        title="No preview environment"
        description="This session does not run in a worktree with preview lifecycle scripts."
      />
    );
  }

  if (environment.status === "not_provisioned") {
    return (
      <EmptyState
        title="Not provisioned"
        description={`This worktree defines .preview/ scripts but has no environment yet. Run \`penv up\` in ${environment.repoRoot} to create its isolated database, indices and ports.`}
      />
    );
  }

  return (
    <VStack gap={3} padding={2}>
      <HStack gap={2} vAlign="center">
        <StackItem size="fill" className="preview-cell-astryx">
          <VStack gap={0}>
            <Text type="body" weight="semibold">
              {environment.up}/{environment.total} services up
            </Text>
            <Text type="supporting" color="secondary">
              {environment.penvId}
              {environment.serviceSource === "ports" && " · liveness from port probes"}
            </Text>
          </VStack>
        </StackItem>
        <IconButton
          label="Refresh"
          tooltip="Re-check services"
          variant="ghost"
          icon={<Icon icon={RefreshCw} size="sm" />}
          onClick={() => void load()}
        />
      </HStack>

      {environment.leaks.map((leak) => (
        <Banner
          key={leak.kind}
          status="warning"
          title={
            leak.kind === "orphaned_worktree" ? "Orphaned environment" : "Stale supervisor socket"
          }
          description={leak.detail}
        />
      ))}

      {environment.services.length > 0 && (
        <VStack gap={1}>
          <Text type="supporting" weight="semibold">
            Services
          </Text>
          {environment.services.map((service) => (
            <ServiceRow key={service.name} service={service} />
          ))}
        </VStack>
      )}

      {environment.serviceSource === "none" && (
        <Text type="supporting" color="secondary">
          This environment allocates no ports and runs no supervisor, so there is nothing to report
          on.
        </Text>
      )}

      {environment.resources.length > 0 && (
        <VStack gap={1}>
          <Text type="supporting" weight="semibold">
            Resources
          </Text>
          {environment.resources.map((resource) => (
            <ResourceRow key={`${resource.kind}:${resource.key}`} resource={resource} />
          ))}
        </VStack>
      )}
    </VStack>
  );
}

function ServiceRow({ service }: { service: PreviewService }) {
  return (
    <HStack gap={2} vAlign="center">
      <StatusDot variant={SERVICE_DOT[service.status]} label={SERVICE_LABEL[service.status]} />
      <StackItem size="fill">
        <Text type="body">{service.name}</Text>
      </StackItem>
      <Text type="supporting" color="secondary">
        {SERVICE_LABEL[service.status]}
      </Text>
      {service.url && service.status === "running" && (
        <IconButton
          label={`Open ${service.name}`}
          tooltip={service.url}
          variant="ghost"
          icon={<Icon icon={ExternalLink} size="sm" />}
          onClick={() => window.open(service.url, "_blank", "noopener,noreferrer")}
        />
      )}
    </HStack>
  );
}

function ResourceRow({ resource }: { resource: PreviewResource }) {
  const [copied, setCopied] = React.useState(false);

  const copy = React.useCallback(async () => {
    try {
      // The full, unmasked value — the point of the copy action. It never
      // appears on screen.
      await navigator.clipboard.writeText(resource.value);
      setCopied(true);
      setTimeout(() => setCopied(false), 1200);
    } catch {
      // Clipboard access can be denied; the row stays readable either way.
    }
  }, [resource.value]);

  return (
    <HStack gap={2} vAlign="start">
      <Token
        label={resource.kind}
        color={RESOURCE_COLOR[resource.kind]}
        size="sm"
        className="preview-kind-astryx"
      />
      <StackItem size="fill" className="preview-cell-astryx">
        <VStack gap={0}>
          <Text type="supporting" weight="semibold">
            {resource.key}
          </Text>
          <Text type="supporting" color="secondary">
            {resource.label}
          </Text>
        </VStack>
      </StackItem>
      <IconButton
        label={copied ? "Copied" : `Copy ${resource.key}`}
        tooltip={copied ? "Copied" : "Copy full value"}
        variant="ghost"
        icon={<Icon icon={Copy} size="sm" />}
        onClick={() => void copy()}
      />
    </HStack>
  );
}
