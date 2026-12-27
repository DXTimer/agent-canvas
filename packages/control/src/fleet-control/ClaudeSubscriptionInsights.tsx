import React from "react";
import { type HostRecord, type ProviderInstanceRecord } from "@agent-canvas/shared";
import { Banner } from "@astryxdesign/core/Banner";
import { Button } from "@astryxdesign/core/Button";
import { Divider } from "@astryxdesign/core/Divider";
import { EmptyState } from "@astryxdesign/core/EmptyState";
import { Selector } from "@astryxdesign/core/Selector";
import { HStack, VStack } from "@astryxdesign/core/Stack";
import { Heading, Text } from "@astryxdesign/core/Text";
import { ClaudeProfileStatus } from "./ClaudeProfileStatus";
import { profileHostAccess, sharedClaudeProfileLabels } from "./claude-profile-ui-model";
import { useClaudeProfileObservations } from "./use-claude-profile-observations";

export type ClaudeSubscriptionInsightsModel = {
  hosts: HostRecord[];
  instances: ProviderInstanceRecord[];
  load?: (hostId?: string) => Promise<unknown> | void;
  manage: () => void;
  headingLevel?: 1 | 2;
};

/** Read-only overview; an explicit account check uses the existing owner-authorized port. */
export function ClaudeSubscriptionInsights({
  hosts,
  instances,
  load,
  manage,
  headingLevel = 2,
}: ClaudeSubscriptionInsightsModel) {
  const [selectedHost, selectHost] = React.useState("");
  const host =
    hosts.find((h) => h.id === selectedHost) ??
    hosts.find((h) => h.reachableVia === "local") ??
    hosts[0];
  const hostId = host?.id;
  const access = profileHostAccess(host);
  const [loading, setLoading] = React.useState(false);
  const [error, setError] = React.useState("");
  const profiles = instances.filter(
    (p) => p.hostId === hostId && p.kind === "claude-code" && p.enabled,
  );
  const { snapshots, observe } = useClaudeProfileObservations(profiles);
  React.useEffect(() => {
    let active = true;
    setError("");
    setLoading(false);
    if (!hostId || !access.supported || host?.status !== "online") return;
    setLoading(true);
    void Promise.resolve(load?.(hostId))
      .catch(() => {
        if (active)
          setError(
            "Could not load Claude profiles from this host. Check its connection and try again.",
          );
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, [load, hostId, access.supported, host?.status]);
  return (
    // Frame: existing Insights/browser shell, full-width account rows. Each
    // row budgets 3 × 220px usage columns, collapsing to 2/1 on narrow surfaces.
    <VStack gap={4} aria-label="Claude subscription overview">
      <HStack gap={3} wrap="wrap" hAlign="between" vAlign="center">
        <VStack gap={1}>
          <Heading level={headingLevel}>Claude subscriptions</Heading>
          <Text type="supporting" color="secondary">
            Quota left, reset times, and usage pace for each profile on its execution host.
          </Text>
        </VStack>
        <Button label="Manage profiles" size="sm" onClick={manage} />
      </HStack>
      <Selector
        label="Subscription execution host"
        value={hostId ?? ""}
        options={hosts.map((h) => ({
          value: h.id,
          label:
            hosts.filter((other) => other.name === h.name).length > 1
              ? `${h.name} · ${h.id}`
              : h.name,
        }))}
        width="100%"
        onChange={selectHost}
      />
      {error && (
        <Banner status="error" title="Subscription profiles unavailable" description={error} />
      )}
      {loading && (
        <Text role="status" type="supporting">
          Loading subscription profiles…
        </Text>
      )}
      {!access.supported ? (
        <Text type="supporting">{access.reason}</Text>
      ) : profiles.length === 0 ? (
        !loading &&
        !error && (
          <EmptyState
            title={
              host?.status === "online"
                ? "No enabled Claude profiles on this host"
                : "Execution host offline"
            }
            description={
              host?.status === "online"
                ? "Add or enable a Claude profile in provider settings to see its subscription here."
                : "Reconnect the host to read its profiles and check subscription usage."
            }
          />
        )
      ) : (
        <>
          <Text type="supporting" color="secondary">
            Limits belong to the signed-in subscription. Profiles sharing a login spend the same
            quota; their percentages are not added. Checks run only when you choose Check account.
          </Text>
          {profiles.map((instance, index) => {
            const sharedWith = sharedClaudeProfileLabels(instance, profiles, snapshots);
            return (
              <React.Fragment
                key={JSON.stringify([instance.hostId, instance.id, instance.updatedAt])}
              >
                {index > 0 && <Divider />}
                <VStack gap={2}>
                  <HStack gap={2} wrap="wrap" vAlign="center">
                    <Heading level={3}>{instance.label}</Heading>
                    <Text type="supporting" color="secondary">
                      {instance.transport === "claude-sdk" ? "Agent SDK" : "Claude Code"}
                    </Text>
                  </HStack>
                  <ClaudeProfileStatus
                    instance={instance}
                    host={host}
                    sharedWith={sharedWith}
                    onSnapshot={observe}
                    showDetails={false}
                  />
                </VStack>
              </React.Fragment>
            );
          })}
        </>
      )}
    </VStack>
  );
}
