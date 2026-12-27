import { useEffect, useState } from "react";
import type {
  DeploymentExecutionProfile,
  DeploymentMember,
  ProviderCatalog,
  SessionLaunchOperation,
} from "@agent-canvas/shared";
import { AppShell } from "@astryxdesign/core/AppShell";
import { SideNav, SideNavItem, SideNavSection } from "@astryxdesign/core/SideNav";
import { Button } from "@astryxdesign/core/Button";
import { HStack, VStack } from "@astryxdesign/core/Stack";
import { Heading, Text } from "@astryxdesign/core/Text";
import { TextInput } from "@astryxdesign/core/TextInput";
import { TextArea } from "@astryxdesign/core/TextArea";
import { Selector } from "@astryxdesign/core/Selector";
import { List, ListItem } from "@astryxdesign/core/List";
import type { FleetControl } from "../fleet-control";
import type { FleetControlRenderModel } from "../fleet-control/fleet-control-render-model";
import { renderTerminalView } from "../fleet-control/TerminalView";
import { WorkspaceConnectionBanner } from "../fleet-control/WorkspaceConnectionBanner";
import { enqueueSessionLaunch } from "../data/client";
import { jsonRequest } from "../data/client-request";
import { browserSession, browserLogout } from "./browser-access";
import { ProviderProfilesSection } from "../fleet-control/ProviderProfilesSection";
import { ClaudeProfileStatus } from "../fleet-control/ClaudeProfileStatus";
import { ClaudeSubscriptionInsights } from "../fleet-control/ClaudeSubscriptionInsights";
import { ShareControl } from "./ShareControl";

export function BrowserFleetFrame({
  controller,
  v,
}: {
  controller: FleetControl;
  v: FleetControlRenderModel;
}) {
  const [account, setAccount] = useState(false);
  const [managingProfiles, setManagingProfiles] = useState(false);
  const [viewingSubscriptions, setViewingSubscriptions] = useState(false);
  const [profiles, setProfiles] = useState<DeploymentExecutionProfile[]>([]);
  const [error, setError] = useState("");
  const [profilesError, setProfilesError] = useState("");
  useEffect(() => {
    void jsonRequest<{ profiles: DeploymentExecutionProfile[] }>(
      "/api/deployment/execution-profiles",
    )
      .then((result) => setProfiles(result.profiles.filter((profile) => profile.enabled)))
      .catch((error) => setProfilesError(error.message));
  }, []);
  const member = browserSession()?.member;
  const sessions = controller.currentSessions();
  const terminal = {
    ...v,
    addHeartbeat: undefined,
    sel: v.sel && {
      ...v.sel,
      forkDisabled: true,
      openWorktreeDisabled: true,
      cleanupWorkspaceDisabled: true,
      libraryOverlay: { supported: false },
      relocation: { canStart: false },
    },
  };
  // Frame: Astryx's 260px navigation budget | flexible existing conversation surface.
  // At the md breakpoint AppShell moves navigation into its mobile drawer.
  return (
    <AppShell
      height="fill"
      contentPadding={0}
      sideNav={
        <SideNav
          header={
            <VStack padding={3} gap={1}>
              <Heading level={2}>Agent Canvas</Heading>
              <Text type="supporting">Team pilot</Text>
            </VStack>
          }
        >
          <SideNavSection title="Workspace">
            <SideNavItem
              label="New session"
              onClick={() => {
                setAccount(false);
                setManagingProfiles(false);
                setViewingSubscriptions(false);
                controller.newSession();
              }}
            />
            <SideNavItem
              label="Account"
              isSelected={account}
              onClick={() => {
                setAccount(true);
                setManagingProfiles(false);
                setViewingSubscriptions(false);
              }}
            />
            {member?.administrator && (
              <SideNavItem
                label="Subscriptions"
                isSelected={viewingSubscriptions}
                onClick={() => {
                  setAccount(false);
                  setManagingProfiles(false);
                  setViewingSubscriptions(true);
                }}
              />
            )}
            {member?.administrator && (
              <SideNavItem
                label="Provider profiles"
                isSelected={managingProfiles}
                onClick={() => {
                  setAccount(false);
                  setManagingProfiles(true);
                  setViewingSubscriptions(false);
                }}
              />
            )}
          </SideNavSection>
          <SideNavSection title="Sessions">
            {sessions.map((session) => (
              <SideNavItem
                key={session.id}
                label={session.name}
                isSelected={
                  !account &&
                  !managingProfiles &&
                  !viewingSubscriptions &&
                  controller.state.selectedId === session.id
                }
                onClick={() => {
                  setAccount(false);
                  setManagingProfiles(false);
                  setViewingSubscriptions(false);
                  controller.selectSession(session.id);
                }}
              />
            ))}
          </SideNavSection>
        </SideNav>
      }
    >
      <VStack height="100%" gap={0}>
        <WorkspaceConnectionBanner />
        {error && <Text role="alert">{error}</Text>}
        {profilesError && !managingProfiles && !viewingSubscriptions && (
          <Text role="alert">{profilesError}</Text>
        )}
        {viewingSubscriptions && member?.administrator ? (
          <VStack padding={6} gap={4} isScrollable>
            <ClaudeSubscriptionInsights
              {...v.subscriptionProfiles}
              headingLevel={1}
              manage={() => {
                setViewingSubscriptions(false);
                setManagingProfiles(true);
              }}
            />
          </VStack>
        ) : managingProfiles && member?.administrator ? (
          <VStack padding={6} gap={4} isScrollable>
            <Heading level={1}>Provider profiles</Heading>
            <ProviderProfilesSection providers={v.settings.providers} profilesOnly />
          </VStack>
        ) : account ? (
          <BrowserAccount profiles={profiles} />
        ) : controller.state.detailMode === "compose" ||
          !sessions.some((session) => session.id === controller.state.selectedId) ? (
          <BrowserComposer controller={controller} profiles={profiles} />
        ) : (
          renderTerminalView(terminal)
        )}
        <HStack padding={2} gap={3} hAlign="end">
          <Text type="supporting">{member?.name}</Text>
          <Button
            label="Sign out"
            size="sm"
            onClick={() => void browserLogout().catch((error) => setError(error.message))}
          />
        </HStack>
      </VStack>
    </AppShell>
  );
}
function BrowserComposer({
  controller,
  profiles,
}: {
  controller: FleetControl;
  profiles: DeploymentExecutionProfile[];
}) {
  const [profileId, setProfileId] = useState("");
  const [projectId, setProjectId] = useState("");
  const [prompt, setPrompt] = useState("");
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  const [catalog, setCatalog] = useState<ProviderCatalog>();
  const [model, setModel] = useState("");
  const availableProfiles = profiles.filter((profile) =>
    controller.store.snapshot.providerInstances?.some(
      (instance) =>
        instance.hostId === profile.hostId &&
        instance.id === profile.providerInstanceId &&
        instance.enabled,
    ),
  );
  const profile = availableProfiles.find((item) => item.id === profileId) ?? availableProfiles[0];
  const projects = controller
    .currentProjects()
    .filter((item) => profile?.projectIds.includes(item.id));
  const project = projects.find((item) => item.id === projectId) ?? projects[0];
  const deployment = controller.store.snapshot?.deployments.find(
    (item) => item.hostId === profile?.hostId && item.projectId === project?.id,
  );
  const selectedProfileId = profile?.id;
  const selectedHostId = profile?.hostId;
  const selectedProviderId = profile?.providerInstanceId;
  const selectedContextId = deployment?.contextId;
  useEffect(() => {
    setCatalog(undefined);
    setModel("");
    if (!selectedProfileId || !selectedHostId || !selectedProviderId || !selectedContextId) return;
    let active = true;
    const query = new URLSearchParams({
      hostId: selectedHostId,
      contextId: selectedContextId,
      executionProfileId: selectedProfileId,
    });
    void jsonRequest<ProviderCatalog>(
      `/api/provider-instances/${encodeURIComponent(selectedProviderId)}/conversation-catalog?${query}`,
    )
      .then((result) => {
        if (active) {
          setCatalog(result);
          setMessage("");
        }
      })
      .catch((error) => {
        if (active) setMessage(error.message);
      });
    return () => {
      active = false;
    };
  }, [selectedProfileId, selectedHostId, selectedProviderId, selectedContextId]);
  async function start() {
    if (!profile || !project || !prompt.trim() || busy) return;
    setBusy(true);
    setMessage("Submitting…");
    try {
      let { operation } = await enqueueSessionLaunch(crypto.randomUUID(), {
        deploymentExecutionProfileId: profile.id,
        hostId: profile.hostId,
        projectId: project.id,
        runtimeAdapter: profile.runtimeAdapter,
        providerInstanceId: profile.providerInstanceId,
        prompt: prompt.trim(),
        worktree: { create: true },
        launchOptions: { runtimeMode: "auto-accept-edits", ...(model ? { model } : {}) },
      });
      while (!["ready", "failed", "canceled"].includes(operation.phase)) {
        setMessage(operation.message ?? "Preparing the session…");
        await new Promise((resolve) => setTimeout(resolve, 750));
        ({ operation } = await jsonRequest<{ operation: SessionLaunchOperation }>(
          `/api/session-launches/${encodeURIComponent(operation.id)}`,
        ));
      }
      if (operation.phase !== "ready" || !operation.sessionId)
        throw new Error(operation.error ?? operation.message ?? "Session launch did not complete.");
      await controller.store.load();
      controller.selectSession(operation.sessionId);
      setPrompt("");
    } catch (error) {
      setMessage(error instanceof Error ? error.message : String(error));
    } finally {
      setBusy(false);
    }
  }
  return (
    <VStack padding={6} gap={4} isScrollable>
      <Heading level={1}>Start a session</Heading>
      <Selector
        label="Agent profile"
        value={profile?.id ?? ""}
        onChange={(value) => {
          setProfileId(value);
          setProjectId("");
        }}
        options={availableProfiles.map((item) => ({ value: item.id, label: item.label }))}
      />
      <Selector
        label="Prepared project"
        value={project?.id ?? ""}
        onChange={setProjectId}
        options={projects.map((item) => ({ value: item.id, label: item.name }))}
      />
      {catalog && (
        <Selector
          label="Model"
          value={model}
          onChange={setModel}
          options={[
            { value: "", label: "Execution host default" },
            ...catalog.models.map((item) => ({ value: item.id, label: item.name })),
          ]}
        />
      )}
      {browserSession()?.member?.administrator &&
        (() => {
          const instance = controller.store.snapshot.providerInstances?.find(
            (item) => item.id === selectedProviderId && item.hostId === selectedHostId,
          );
          const host = controller.store.snapshot.hosts.find((item) => item.id === selectedHostId);
          return instance?.kind === "claude-code" ? (
            <ClaudeProfileStatus
              key={JSON.stringify([selectedHostId, selectedProviderId, selectedContextId])}
              instance={instance}
              host={host}
              contextId={selectedContextId}
              compact
            />
          ) : null;
        })()}
      <Text type="supporting">
        Uses the selected profile’s account on its execution host and that account’s usage limits.
        Each session gets a separate worktree. Edits are accepted automatically; provider approval
        prompts remain enabled.
      </Text>
      <TextArea label="What do you want to work on?" value={prompt} onChange={setPrompt} rows={6} />
      {message && <Text role="status">{message}</Text>}
      {!availableProfiles.length && (
        <Text>Your administrator needs to enable compute before you can start a session.</Text>
      )}
      <Button
        label="Start session"
        variant="primary"
        isLoading={busy}
        isDisabled={!profile || !project || !prompt.trim()}
        onClick={() => void start()}
      />
    </VStack>
  );
}
function BrowserAccount({ profiles }: { profiles: DeploymentExecutionProfile[] }) {
  const [email, setEmail] = useState("");
  const [invitedMemberId, setInvitedMemberId] = useState("");
  const [invitation, setInvitation] = useState("");
  const [error, setError] = useState("");
  const [members, setMembers] = useState<(DeploymentMember & { enabled: boolean })[]>([]);
  const administrator = browserSession()?.member?.administrator;
  useEffect(() => {
    if (!administrator) return;
    void jsonRequest<{ members: (DeploymentMember & { enabled: boolean })[] }>(
      "/api/deployment/browser/members",
    )
      .then((result) => setMembers(result.members))
      .catch((error) => setError(error.message));
  }, [administrator]);
  return (
    <VStack padding={6} gap={4} isScrollable>
      <Heading level={1}>Account</Heading>
      <Text>{browserSession()?.member?.name}</Text>
      <Text>Your browser session lasts eight hours. Signing out leaves remote work running.</Text>
      {administrator && (
        <>
          <Heading level={2}>Invite a teammate</Heading>
          <Selector
            label="Invitation recipient"
            value={invitedMemberId}
            onChange={setInvitedMemberId}
            options={[
              { value: "", label: "New teammate" },
              ...members
                .filter((member) => !member.administrator)
                .map((member) => ({ value: member.id, label: member.name })),
            ]}
          />
          <Text type="supporting">
            Choose an existing teammate to restore their access and keep their sessions.
          </Text>
          <TextInput label="Google account email" type="email" value={email} onChange={setEmail} />
          <Button
            label="Create invitation"
            isDisabled={!email.trim()}
            onClick={() => {
              void jsonRequest<{ invitation: string }>("/api/deployment/browser/invitations", {
                method: "POST",
                body: JSON.stringify({
                  email,
                  ...(invitedMemberId ? { memberId: invitedMemberId } : {}),
                }),
              })
                .then((result) =>
                  setInvitation(`${window.location.origin}/#invitation=${result.invitation}`),
                )
                .catch((error) => setError(error.message));
            }}
          />
          {invitation && (
            <TextInput
              label="One-use invitation · expires in 24 hours"
              value={invitation}
              onChange={() => {}}
            />
          )}
          <List header="Browser access" hasDividers>
            {members
              .filter((member) => member.enabled && member.id !== browserSession()?.member?.id)
              .map((member) => (
                <ListItem
                  key={member.id}
                  label={member.name}
                  endContent={
                    <Button
                      label="Revoke browser access"
                      size="sm"
                      onClick={() => {
                        void jsonRequest(
                          `/api/deployment/browser/members/${encodeURIComponent(member.id)}`,
                          { method: "DELETE" },
                        ).catch((error) => setError(error.message));
                      }}
                    />
                  }
                />
              ))}
          </List>
          <Heading level={2}>Shared compute</Heading>
          {[...new Set(profiles.map((profile) => profile.hostId))].map((id) => (
            <HStack key={id} gap={3}>
              <Text>Mac Mini</Text>
              <ShareControl kind="host" id={id} />
            </HStack>
          ))}
        </>
      )}
      {error && <Text role="alert">{error}</Text>}
    </VStack>
  );
}
