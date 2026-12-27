import { useEffect, useMemo, useState } from "react";
import type {
  CredentialBackendProfileRecord,
  CredentialBackendSetupReview,
  HostRecord,
  HumanControlStatusResponse,
} from "@agent-canvas/shared";
import {
  browserPlatformAuthenticatorAvailable,
  controlCredentialBackendHandoffUrl,
  controlCredentialBackendSetupRequestId,
  controlSettingsHandoffUrl,
} from "../browser-origin";
import { integrationApi } from "../data/client-integrations";
import { Badge } from "@astryxdesign/core/Badge";
import { Banner } from "@astryxdesign/core/Banner";
import { Button } from "@astryxdesign/core/Button";
import { Grid } from "@astryxdesign/core/Grid";
import { List, ListItem } from "@astryxdesign/core/List";
import { Selector } from "@astryxdesign/core/Selector";
import { HStack, VStack } from "@astryxdesign/core/Stack";
import { StatusDot } from "@astryxdesign/core/StatusDot";
import { Heading, Text } from "@astryxdesign/core/Text";
import { TextInput } from "@astryxdesign/core/TextInput";
import { Token } from "@astryxdesign/core/Token";
import { TouchIdBrowserHandoff } from "./TouchIdBrowserHandoff";
import { SecretAccessSection } from "./SecretAccessSection";
import { isDesktop } from "../platform";
import { SecretCatalogBrowser } from "./SecretCatalogBrowser";

export function CredentialBackendPanel({ hosts }: { hosts: HostRecord[] }) {
  if (isDesktop()) {
    const requestId = controlCredentialBackendSetupRequestId(window.location.href);
    return (
      <VStack gap={4}>
        <SecretCatalogBrowser />
        <TouchIdBrowserHandoff
          handoffUrl={
            requestId
              ? controlCredentialBackendHandoffUrl(window.location.href, requestId)
              : controlSettingsHandoffUrl(window.location.href, "credentials")
          }
          ariaLabel="Credential storage browser handoff"
          description="Credential storage and Touch ID are managed in your browser. Continue there, then come back to the app."
        />
      </VStack>
    );
  }
  return <BrowserCredentialBackendPanel hosts={hosts} />;
}

function BrowserCredentialBackendPanel({ hosts }: { hosts: HostRecord[] }) {
  const defaultHostId =
    hosts.find((host) => host.reachableVia === "local")?.id ?? hosts[0]?.id ?? "";
  const [profiles, setProfiles] = useState<CredentialBackendProfileRecord[]>([]);
  const [setup, setSetup] = useState<CredentialBackendSetupReview>();
  const [humanControl, setHumanControl] = useState<HumanControlStatusResponse>();
  const [browserSupported, setBrowserSupported] = useState(false);
  const [profileId, setProfileId] = useState("default");
  const [hostId, setHostId] = useState(defaultHostId);
  const [apiUrl, setApiUrl] = useState("https://app.infisical.com");
  const [projectId, setProjectId] = useState("");
  const [environment, setEnvironment] = useState("prod");
  const [secretPath, setSecretPath] = useState("/");
  const [clientId, setClientId] = useState("");
  const [clientSecret, setClientSecret] = useState("");
  const [busy, setBusy] = useState("");
  const [message, setMessage] = useState("");
  const [error, setError] = useState("");

  useEffect(() => {
    if (!hostId && defaultHostId) setHostId(defaultHostId);
  }, [defaultHostId, hostId]);

  useEffect(() => {
    let active = true;
    const requestId = controlCredentialBackendSetupRequestId(window.location.href);
    void Promise.all([
      integrationApi.credentialBackendProfiles(),
      integrationApi.humanControlStatus(),
      browserPlatformAuthenticatorAvailable(window.PublicKeyCredential),
      requestId
        ? integrationApi.credentialBackendSetupReview(requestId)
        : Promise.resolve(undefined),
    ])
      .then(([nextProfiles, nextHumanControl, supported, pendingSetup]) => {
        if (!active) return;
        setProfiles(nextProfiles);
        setHumanControl(nextHumanControl);
        setBrowserSupported(supported);
        if (pendingSetup) {
          setSetup(pendingSetup);
          hydrateProfile(pendingSetup.profile);
        }
      })
      .catch((reason) => active && setError(errorText(reason)));
    return () => {
      active = false;
    };
  }, []);

  const activeProfile = useMemo(
    () => profiles.find((profile) => profile.id === profileId),
    [profileId, profiles],
  );

  const hydrateProfile = (profile: CredentialBackendProfileRecord) => {
    setProfileId(profile.id);
    setHostId(profile.hostId);
    setApiUrl(profile.apiUrl);
    setProjectId(profile.projectId);
    setEnvironment(profile.environment);
    setSecretPath(profile.secretPath);
  };

  const run = async (label: string, work: () => Promise<void>) => {
    setBusy(label);
    setMessage("");
    setError("");
    try {
      await work();
    } catch (reason) {
      setError(errorText(reason));
    } finally {
      setBusy("");
    }
  };

  const propose = () =>
    run("propose", async () => {
      const next = await integrationApi.proposeCredentialBackend({
        profileId: profileId.trim(),
        kind: "infisical",
        hostId,
        apiUrl: apiUrl.trim(),
        projectId: projectId.trim(),
        environment: environment.trim(),
        secretPath: secretPath.trim(),
        requestSurface: "control_form",
      });
      setSetup(next);
      setMessage(
        activeProfile?.state === "active"
          ? "Credential rotation is ready for human approval."
          : "Credential store setup is ready for human approval.",
      );
      const handoff = new URL(window.location.href);
      handoff.searchParams.set("view", "sources");
      handoff.searchParams.set("credentialBackendSetupRequestId", next.request.id);
      window.history.replaceState({}, "", handoff);
    });

  const fulfill = () =>
    run("fulfill", async () => {
      if (!setup) throw new Error("Propose the credential store first.");
      const completed = await integrationApi.fulfillCredentialBackend(setup, {
        clientId,
        clientSecret,
      });
      setSetup(completed);
      setClientSecret("");
      setMessage("Infisical access was verified and the credential store is active.");
      setProfiles(await integrationApi.credentialBackendProfiles());
    });

  const register = () =>
    run("register", async () => {
      await integrationApi.registerHumanControl("This Mac");
      setHumanControl(await integrationApi.humanControlStatus());
      setMessage("Touch ID human control is enabled for this browser origin.");
    });

  const revoke = () =>
    run("revoke", async () => {
      if (!activeProfile) throw new Error("Select an active credential store.");
      const revoked = await integrationApi.revokeCredentialBackend(activeProfile);
      setProfiles((current) =>
        current.map((profile) => (profile.id === revoked.id ? revoked : profile)),
      );
      setSetup(undefined);
      setClientSecret("");
      setMessage(
        "This host's local Infisical connection was removed. Its project memberships are unchanged.",
      );
    });

  const pending = setup?.request.state === "awaiting_user";
  const handoffUrl = setup
    ? controlCredentialBackendHandoffUrl(window.location.href, setup.request.id)
    : undefined;

  return (
    <VStack data-testid="credential-backend-panel" gap={4}>
      <SecretCatalogBrowser />
      <VStack gap={1}>
        <HStack gap={1.5} vAlign="center">
          <Heading level={3}>Infisical</Heading>
          <Badge label={String(profiles.length)} />
        </HStack>
        <Text type="supporting" color="secondary">
          Hosts can use a new or shared machine identity. Bootstrap credentials stay in protected
          files outside repositories and backups. Setup requires approval; ordinary credential use
          does not.
        </Text>
      </VStack>
      <Banner
        status="info"
        title="Access is project-wide"
        description="On the free plan, a host can read all environments, paths and keys in each granted project. Selected keys control what is injected, not what the host is authorized to read. Production uses separate projects. Pairing alone grants no secrets access."
      />
      <SecretAccessSection
        connection={profileId}
        canApprove={Boolean(humanControl?.configured && browserSupported)}
        register={
          !humanControl?.configured && humanControl?.supported && browserSupported
            ? () => void register()
            : undefined
        }
      />
      {profiles.length > 0 && (
        <Selector
          label="Saved connection"
          value={profileId}
          options={[
            ...(!profiles.some((profile) => profile.id === profileId)
              ? [{ value: profileId, label: profileId }]
              : []),
            ...profiles.map((profile) => ({
              value: profile.id,
              label: `${profile.id} · ${profile.state}`,
            })),
          ]}
          onChange={(value) => {
            setProfileId(value);
            const profile = profiles.find((candidate) => candidate.id === value);
            if (profile) hydrateProfile(profile);
          }}
          width="100%"
        />
      )}
      <TextInput
        label="Connection name"
        value={profileId}
        {...{ maxLength: 64 }}
        onChange={setProfileId}
        width="100%"
      />
      {hosts.length ? (
        <Selector
          label="Consuming host"
          value={hostId}
          options={[
            ...(!hosts.some((host) => host.id === hostId) && hostId
              ? [{ value: hostId, label: hostId }]
              : []),
            ...hosts.map((host) => ({
              value: host.id,
              label: `${host.name} · ${host.reachableVia ?? host.status}`,
            })),
          ]}
          onChange={setHostId}
          width="100%"
        />
      ) : (
        <TextInput
          label="Consuming host"
          value={hostId}
          placeholder="Local daemon host ID"
          onChange={setHostId}
          width="100%"
        />
      )}
      <TextInput label="Infisical API URL" value={apiUrl} onChange={setApiUrl} width="100%" />
      <TextInput
        label="Platform credentials project ID"
        value={projectId}
        placeholder="Infisical project ID"
        onChange={setProjectId}
        width="100%"
      />
      <Grid columns={{ minWidth: 220, max: 2, repeat: "fit" }} gap={3}>
        <TextInput
          label="Environment"
          value={environment}
          placeholder="Environment slug"
          onChange={setEnvironment}
          width="100%"
        />
        <TextInput
          label="Secret path"
          value={secretPath}
          placeholder="Secret path"
          onChange={setSecretPath}
          width="100%"
        />
      </Grid>
      <Button
        data-testid="credential-backend-propose"
        label={activeProfile?.state === "active" ? "Update machine identity" : "Review setup"}
        variant="primary"
        isLoading={busy === "propose"}
        isDisabled={
          Boolean(busy) ||
          !profileId.trim() ||
          !hostId ||
          !apiUrl.trim() ||
          !projectId.trim() ||
          !environment.trim() ||
          !secretPath.trim()
        }
        onClick={() => void propose()}
      />

      {activeProfile?.state === "active" && !pending && (
        <VStack gap={2}>
          <Banner
            status="success"
            title="Infisical configured"
            description={`${activeProfile.environment} · ${activeProfile.secretPath}. Cached reads are not proof of a fresh cloud check.`}
          />
          {!humanControl?.configured ? (
            <Button
              label="Enable Touch ID before disconnecting"
              variant="secondary"
              isDisabled={Boolean(busy) || !humanControl?.supported || !browserSupported}
              onClick={() => void register()}
            />
          ) : (
            <Button
              data-testid="credential-backend-revoke"
              label="Disconnect this host with Touch ID"
              variant="destructive"
              isLoading={busy === "revoke"}
              isDisabled={Boolean(busy) || !browserSupported}
              onClick={() => void revoke()}
            />
          )}
          <TouchIdBrowserHandoff
            handoffUrl={controlSettingsHandoffUrl(window.location.href, "credentials")}
            ariaLabel="Credential store revocation handoff URL"
          />
        </VStack>
      )}

      {pending && setup && (
        <VStack gap={3}>
          <Banner
            status="warning"
            title="Host connection awaiting approval"
            description="Review the host and storage location. Environment and path select where credentials are stored; they do not restrict the identity's project-wide grant. Use a runtime identity, not the operator's administrative identity."
          />
          <List density="balanced" header="Requested scope">
            <ListItem
              startContent={<StatusDot variant="warning" label="Awaiting approval" />}
              label={setup.profile.apiUrl}
              description={`project ${setup.profile.projectId} · ${setup.profile.environment}`}
              endContent={<Token label={setup.profile.secretPath} size="sm" />}
            />
            <ListItem label="Host" description={setup.profile.hostId} />
          </List>
          <TextInput
            label="Machine identity client ID"
            {...{ autoComplete: "off" }}
            value={clientId}
            placeholder="Machine identity client ID"
            onChange={setClientId}
            width="100%"
          />
          <TextInput
            label="Machine identity client secret"
            {...{ autoComplete: "new-password" }}
            type="password"
            value={clientSecret}
            placeholder="Machine identity client secret"
            onChange={setClientSecret}
            width="100%"
          />
          {!humanControl?.configured ? (
            <Button
              label="Enable Touch ID"
              variant="secondary"
              isDisabled={Boolean(busy) || !humanControl?.supported || !browserSupported}
              onClick={() => void register()}
            />
          ) : (
            <Button
              data-testid="credential-backend-fulfill"
              label="Save and verify with Touch ID"
              variant="primary"
              isLoading={busy === "fulfill"}
              isDisabled={Boolean(busy) || !browserSupported || !clientId.trim() || !clientSecret}
              onClick={() => void fulfill()}
            />
          )}
          {handoffUrl && (
            <TouchIdBrowserHandoff
              handoffUrl={handoffUrl}
              ariaLabel="Credential store setup handoff URL"
            />
          )}
        </VStack>
      )}
      {error && (
        <Banner status="error" title="Credential store action failed" description={error} />
      )}
      {message && <Banner status="success" title={message} />}
    </VStack>
  );
}

function errorText(reason: unknown) {
  return reason instanceof Error ? reason.message : String(reason);
}
