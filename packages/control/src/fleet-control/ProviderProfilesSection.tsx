import React from "react";
import type {
  CreateProviderInstanceRequest,
  ProviderInstanceRecord,
  UpdateProviderInstanceRequest,
  HostRecord,
} from "@agent-canvas/shared";
import { Selector } from "@astryxdesign/core/Selector";
import { Banner } from "@astryxdesign/core/Banner";
import { Button } from "@astryxdesign/core/Button";
import { Divider } from "@astryxdesign/core/Divider";
import { EmptyState } from "@astryxdesign/core/EmptyState";
import { Icon } from "@astryxdesign/core/Icon";
import { HStack, VStack } from "@astryxdesign/core/Stack";
import { Heading, Text } from "@astryxdesign/core/Text";
import { providerMarkForKind } from "../ui/ProviderIcon";
import { AddProviderInstanceWizard } from "./AddProviderInstanceWizard";
import { ProviderInstanceCard } from "./ProviderInstanceCard";
import { groupProviderInstances } from "./provider-instance-panel-model";
import { ProviderSetupGuide } from "./ProviderSetupGuide";
import { ClaudeSubscriptionsPanel } from "./ClaudeSubscriptionsPanel";
import { CodexRuntimePanel } from "./CodexRuntimePanel";
import { DeploymentPanel } from "../deployment/DeploymentPanel";
import { profileHostAccess, sharedClaudeProfileLabels } from "./claude-profile-ui-model";
import { useClaudeProfileObservations } from "./use-claude-profile-observations";

export type ProviderProfilesModel = {
  adding: boolean;
  setAdding: (adding: boolean) => void;
  instances: ProviderInstanceRecord[];
  hosts?: HostRecord[];
  onCreate: (request: CreateProviderInstanceRequest) => Promise<unknown>;
  onUpdate: (
    id: string,
    request: UpdateProviderInstanceRequest,
    hostId?: string,
  ) => Promise<unknown>;
  onDelete: (id: string, hostId?: string) => Promise<unknown>;
  /** Refresh the full catalog; the store only holds it after a load. */
  load?: (hostId?: string) => Promise<unknown> | void;
};

/**
 * Settings → Providers. Profiles are how each harness is reached (which
 * transport, which machine, which defaults); they are set up once and chosen
 * per session from the composer's profile chip. This used to be a dialog
 * reachable only from that chip.
 */
export function ProviderProfilesSection({
  providers,
  profilesOnly = false,
}: {
  providers: ProviderProfilesModel;
  profilesOnly?: boolean;
}) {
  const { adding, setAdding, load } = providers;
  const [deploymentConfigured, setDeploymentConfigured] = React.useState(false);
  const [selectedHostId, setHostId] = React.useState("");
  const hosts = providers.hosts ?? [];
  const host =
    hosts.find((item) => item.id === selectedHostId) ??
    hosts.find((item) => item.reachableVia === "local") ??
    hosts[0];
  const hostId = host?.id;
  const access = profileHostAccess(host);
  const [loadState, setLoadState] = React.useState<{
    hostId?: string;
    loading?: boolean;
    error?: string;
  }>({});
  const instances = providers.instances.filter((instance) => instance.hostId === hostId);
  const { snapshots, observe } = useClaudeProfileObservations(instances);
  React.useEffect(() => {
    let active = true;
    setLoadState({ hostId, loading: true });
    if (!hostId || !access.supported) {
      setLoadState({ hostId });
      return;
    }
    void Promise.resolve(load?.(hostId))
      .then(() => {
        if (active) setLoadState({ hostId });
      })
      .catch(() => {
        if (active)
          setLoadState({
            hostId,
            error:
              "Could not load profiles from the selected host. Try reloading or check its connection.",
          });
      });
    return () => {
      active = false;
    };
  }, [load, hostId, access.supported]);
  const groups = groupProviderInstances(instances);
  const byId = new Map(instances.map((instance) => [instance.id, instance]));
  const existingIds = new Set(instances.map((instance) => instance.id));
  if (adding && hostId && access.writable)
    return (
      <VStack gap={3}>
        <Heading level={3}>Add profile</Heading>
        <AddProviderInstanceWizard
          key={hostId}
          hostId={hostId}
          hostName={host?.name}
          existingIds={existingIds}
          onCancel={() => setAdding(false)}
          onCreate={providers.onCreate}
        />
      </VStack>
    );
  return (
    // Frame: existing Settings shell, flexible full-width rows. No extra rail;
    // controls wrap at narrow widths and forms stack in their available region.
    <VStack gap={5}>
      {!profilesOnly && (
        <>
          <DeploymentPanel
            hosts={providers.hosts ?? []}
            onConfigurationChange={setDeploymentConfigured}
          />
          <Divider />
          <CodexRuntimePanel
            hosts={providers.hosts ?? []}
            deploymentConfigured={deploymentConfigured}
          />
          <ProviderSetupGuide showCodex={false} />
          <ClaudeSubscriptionsPanel hosts={providers.hosts ?? []} />
          <Divider />
        </>
      )}
      <Selector
        label="Profile execution host"
        value={hostId ?? ""}
        options={hosts.map((item) => ({
          value: item.id,
          label:
            hosts.filter((other) => other.name === item.name).length > 1
              ? `${item.name} · ${item.id}`
              : item.name,
        }))}
        width="100%"
        onChange={(id) => {
          setHostId(id);
          setAdding(false);
        }}
      />
      {!access.supported && (
        <Banner status="info" title="Host update required" description={access.reason} />
      )}
      {loadState.hostId === hostId && loadState.error && (
        <Banner status="error" title="Profile catalog unavailable" description={loadState.error} />
      )}
      {loadState.hostId === hostId && loadState.loading && (
        <Text role="status">Loading profiles…</Text>
      )}
      <HStack gap={2} vAlign="center" hAlign="between" wrap="wrap">
        <Text type="supporting" color="secondary">
          {instances.length} profile{instances.length === 1 ? "" : "s"}. Disabled profiles stay here
          but are hidden from the composer.
        </Text>
        <Button
          label="Add profile"
          variant="primary"
          isDisabled={!access.writable || loadState.loading === true || !!loadState.error}
          tooltip={access.reason}
          onClick={() => setAdding(true)}
        />
      </HStack>
      {groups.length === 0 ? (
        <EmptyState
          title="No provider profiles yet"
          description="Add a profile to start sessions with a provider."
        />
      ) : (
        <VStack gap={4}>
          {groups.map((group, groupIndex) => (
            <React.Fragment key={group.kind}>
              {groupIndex > 0 && <Divider />}
              <VStack gap={2}>
                <HStack gap={2} vAlign="center">
                  {providerMarkForKind(group.kind) && (
                    <Icon icon={providerMarkForKind(group.kind)!} size="lg" />
                  )}
                  <Heading level={3}>{group.brand}</Heading>
                  <Text type="supporting" color="secondary">
                    {group.cards.length} profile{group.cards.length === 1 ? "" : "s"}
                  </Text>
                </HStack>
                {group.cards.map((card, cardIndex) => {
                  const instance = byId.get(card.id);
                  if (!instance) return null;
                  return (
                    <React.Fragment key={card.id}>
                      {cardIndex > 0 && <Divider />}
                      <ProviderInstanceCard
                        key={JSON.stringify([instance.hostId, instance.id, instance.updatedAt])}
                        instance={instance}
                        host={host}
                        onSnapshot={observe}
                        sharedWith={sharedClaudeProfileLabels(instance, instances, snapshots)}
                        card={card}
                        setupAvailable={
                          providers.hosts
                            ?.find((host) => host.id === instance.hostId)
                            ?.capabilities.some(
                              (capability) =>
                                capability.id === "provider.setup.v1" && capability.available,
                            ) === true
                        }
                        onUpdate={providers.onUpdate}
                        onDelete={providers.onDelete}
                      />
                    </React.Fragment>
                  );
                })}
              </VStack>
            </React.Fragment>
          ))}
        </VStack>
      )}
    </VStack>
  );
}
