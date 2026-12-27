import React from "react";
import { Boxes, RefreshCw, Trash2 } from "lucide-react";
import type { PreviewEnvironment } from "@agent-canvas/shared";
import { Badge } from "@astryxdesign/core/Badge";
import { Banner } from "@astryxdesign/core/Banner";
import { Button } from "@astryxdesign/core/Button";
import { EmptyState } from "@astryxdesign/core/EmptyState";
import { Icon } from "@astryxdesign/core/Icon";
import { IconButton } from "@astryxdesign/core/IconButton";
import { List, ListItem } from "@astryxdesign/core/List";
import { HStack, StackItem, VStack } from "@astryxdesign/core/Stack";
import { StatusDot, type StatusDotVariant } from "@astryxdesign/core/StatusDot";
import { Heading, Text } from "@astryxdesign/core/Text";
import { destroyPreviewEnvironment, listPreviewEnvironments } from "../data/client";
import { subscribeToPreviewEnvironments } from "../data/preview-stream";

/**
 * Every preview environment on this host, orphans first.
 *
 * This is the only surface where leaks are visible: an environment whose
 * worktree is gone still holds its database, cache indices and ports, and
 * nothing else in the product would ever mention it.
 */
export function PreviewEnvironmentsPanel() {
  const [environments, setEnvironments] = React.useState<PreviewEnvironment[]>([]);
  const [available, setAvailable] = React.useState(true);
  const [error, setError] = React.useState<string | null>(null);
  const [busyId, setBusyId] = React.useState<string | null>(null);
  const [loaded, setLoaded] = React.useState(false);

  const load = React.useCallback(async () => {
    try {
      const response = await listPreviewEnvironments();
      setEnvironments(response.environments);
      setAvailable(response.available);
      setError(null);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setLoaded(true);
    }
  }, []);

  React.useEffect(() => {
    void load();
  }, [load]);

  // Merge in place rather than refetching: the list is sorted leaks-first, and
  // re-sorting on every service transition would make rows jump under the
  // cursor while someone is reading them.
  React.useEffect(
    () =>
      subscribeToPreviewEnvironments((incoming) => {
        setEnvironments((current) =>
          current.some((environment) => environment.penvId === incoming.penvId)
            ? current.map((environment) =>
                environment.penvId === incoming.penvId ? incoming : environment,
              )
            : current,
        );
      }),
    [],
  );

  const destroy = React.useCallback(
    async (penvId: string) => {
      setBusyId(penvId);
      try {
        await destroyPreviewEnvironment(penvId);
        setError(null);
        await load();
      } catch (cause) {
        setError(cause instanceof Error ? cause.message : String(cause));
      } finally {
        setBusyId(null);
      }
    },
    [load],
  );

  if (!loaded) return null;

  if (!available) {
    return (
      <VStack gap={2}>
        <Heading level={2}>Preview environments</Heading>
        <Text type="supporting" color="secondary">
          penv is not installed on this host, so there are no preview environments to track.
        </Text>
      </VStack>
    );
  }

  const leaking = environments.filter((environment) => environment.leaks.length > 0).length;

  return (
    <VStack gap={3}>
      <HStack gap={2} wrap="wrap" vAlign="center">
        <Heading level={2}>Preview environments</Heading>
        <Badge label={String(environments.length)} />
        {leaking > 0 && <Badge variant="warning" label={`${leaking} leaking`} />}
        <StackItem size="fill" />
        <Text type="supporting" color="secondary">
          Isolated databases, cache indices and ports, one per worktree
        </Text>
        <IconButton
          label="Refresh"
          tooltip="Re-check every environment"
          variant="ghost"
          icon={<Icon icon={RefreshCw} size="sm" />}
          onClick={() => void load()}
        />
      </HStack>

      {error && (
        <Banner status="error" title="Preview environment action failed" description={error} />
      )}

      {environments.length === 0 ? (
        <EmptyState
          icon={<Icon icon={Boxes} size="lg" color="secondary" />}
          title="No preview environments"
          description="A worktree provisions one by running `penv up`; it appears here as soon as it does."
        />
      ) : (
        <List hasDividers density="spacious" header="Provisioned environments">
          {environments.map((environment) => (
            <ListItem
              key={environment.penvId}
              startContent={
                <StatusDot
                  variant={environmentVariant(environment)}
                  label={environmentStatusLabel(environment)}
                />
              }
              label={
                <HStack gap={1.5} wrap="wrap" vAlign="center">
                  <Text type="body" weight="semibold">
                    {environment.penvId}
                  </Text>
                  {environment.branch && (
                    <Text type="supporting" color="secondary">
                      {environment.branch}
                    </Text>
                  )}
                  {environment.status === "orphaned" ? (
                    <Badge variant="warning" label="orphaned" />
                  ) : (
                    <Badge label={`${environment.up}/${environment.total} up`} />
                  )}
                </HStack>
              }
              description={<EnvironmentDetails environment={environment} />}
              endContent={
                <Button
                  label={busyId === environment.penvId ? "Destroying…" : "Destroy"}
                  variant="ghost"
                  size="sm"
                  icon={<Icon icon={Trash2} size="sm" />}
                  isDisabled={busyId !== null || !canDestroy(environment)}
                  tooltip={destroyTooltip(environment)}
                  onClick={() => void destroy(environment.penvId)}
                />
              }
            />
          ))}
        </List>
      )}
    </VStack>
  );
}

function EnvironmentDetails({ environment }: { environment: PreviewEnvironment }) {
  return (
    <VStack gap={0.5}>
      <Text type="supporting" color="secondary">
        {environment.repoRoot}
      </Text>
      {environment.leaks.map((leak) => (
        <Text key={leak.kind} type="supporting" color="secondary">
          {leak.detail}
        </Text>
      ))}
    </VStack>
  );
}

/**
 * `penv destroy` resolves the env from its worktree and runs the repo's
 * teardown script from inside it. With the worktree gone there is nothing to
 * run, so the row stays read-only rather than offering an action that would
 * fail — or worse, appear to succeed while the database survives.
 */
function canDestroy(environment: PreviewEnvironment): boolean {
  return !environment.leaks.some((leak) => leak.kind === "orphaned_worktree" && !leak.destroyable);
}

function destroyTooltip(environment: PreviewEnvironment): string {
  return canDestroy(environment)
    ? "Run penv destroy: drop this environment's resources and release its slots"
    : "Its worktree is gone, so the repo's teardown script cannot run. Recreate the worktree, or drop the resources by hand.";
}

function environmentVariant(environment: PreviewEnvironment): StatusDotVariant {
  if (environment.status === "orphaned") return "error";
  if (environment.leaks.length > 0) return "warning";
  if (environment.total > 0 && environment.up === environment.total) return "success";
  if (environment.up > 0) return "warning";
  return "neutral";
}

function environmentStatusLabel(environment: PreviewEnvironment): string {
  if (environment.status === "orphaned") return "orphaned";
  if (environment.total === 0) return "provisioned";
  return `${environment.up} of ${environment.total} services up`;
}
