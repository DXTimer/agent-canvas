import { useCallback, useEffect, useState } from "react";
import { ArrowLeft, Plus } from "lucide-react";
import type {
  DataConnectionKind,
  DataConnectionRecord,
  HostRecord,
  HumanControlStatusResponse,
  ProviderWriteGrantRecord,
  ProviderWriteGrantRequestRecord,
  SourceItemRecord,
} from "@agent-canvas/shared";
import { StatusNotice } from "../status/StatusCenter";
import { Button } from "@astryxdesign/core/Button";
import { CodeBlock } from "@astryxdesign/core/CodeBlock";
import { Collapsible } from "@astryxdesign/core/Collapsible";
import { Dialog, DialogHeader } from "@astryxdesign/core/Dialog";
import { EmptyState } from "@astryxdesign/core/EmptyState";
import { Icon } from "@astryxdesign/core/Icon";
import { Layout, LayoutContent, LayoutFooter } from "@astryxdesign/core/Layout";
import { List, ListItem } from "@astryxdesign/core/List";
import { NumberInput } from "@astryxdesign/core/NumberInput";
import { Selector } from "@astryxdesign/core/Selector";
import { HStack, StackItem, VStack } from "@astryxdesign/core/Stack";
import { StatusDot } from "@astryxdesign/core/StatusDot";
import { Switch } from "@astryxdesign/core/Switch";
import { Tab, TabList } from "@astryxdesign/core/TabList";
import { Heading, Text } from "@astryxdesign/core/Text";
import { TextArea } from "@astryxdesign/core/TextArea";
import { TextInput } from "@astryxdesign/core/TextInput";
import {
  browserPlatformAuthenticatorAvailable,
  controlAuthorizationRequestId,
  controlSettingsHandoffUrl,
} from "../browser-origin";
import { externalDataApi } from "../data/client-external-data";
import { integrationApi } from "../data/client-integrations";
import { IntegrationSetupPanel } from "./IntegrationSetupPanel";
import { sourceCountForConnection } from "./source-browser-model";
import {
  connectionStatusLabel,
  connectionStatusVariant,
  errorText,
  formatTimestamp,
  ProviderIcon,
  providerName,
  relativeTime,
} from "./source-ui";
import { TouchIdBrowserHandoff } from "./TouchIdBrowserHandoff";

const MANUAL_KINDS: DataConnectionKind[] = [
  "local-files",
  "postgresql",
  "linear",
  "notion",
  "posthog",
  "better-stack",
];

/**
 * Settings → Connections: the services sources come from. Set up once, then
 * checked now and then, so it lives here rather than in the everyday Sources
 * list. Each connection opens a page with its health, a test, credential
 * replacement and what agents may change there.
 */
export function ConnectionsSettingsSection({ hosts }: { hosts: HostRecord[] }) {
  const [connections, setConnections] = useState<DataConnectionRecord[]>([]);
  const [sources, setSources] = useState<SourceItemRecord[]>([]);
  const [requests, setRequests] = useState<ProviderWriteGrantRequestRecord[]>([]);
  const [grants, setGrants] = useState<ProviderWriteGrantRecord[]>([]);
  const [humanControl, setHumanControl] = useState<HumanControlStatusResponse>();
  const [browserSupported, setBrowserSupported] = useState(false);
  const [selectedId, setSelectedId] = useState("");
  // An approval handoff (?authorizationRequestId=…) resumes guided setup.
  const [adding, setAdding] = useState(
    () =>
      typeof window !== "undefined" &&
      controlAuthorizationRequestId(window.location.href) !== undefined,
  );
  const [busy, setBusy] = useState("");
  const [error, setError] = useState("");
  const [message, setMessage] = useState("");

  const load = useCallback(async () => {
    const [nextConnections, nextSources, nextRequests, nextGrants, nextHumanControl] =
      await Promise.all([
        externalDataApi.connections(),
        externalDataApi.sources(),
        externalDataApi.writeGrantRequests(),
        externalDataApi.writeGrants(),
        integrationApi.humanControlStatus().catch(() => undefined),
      ]);
    setConnections(nextConnections);
    setSources(nextSources);
    setRequests(nextRequests);
    setGrants(nextGrants);
    setHumanControl(nextHumanControl);
  }, []);

  useEffect(() => {
    const reload = () => void load().catch((reason) => setError(errorText(reason)));
    reload();
    window.addEventListener("focus", reload);
    void browserPlatformAuthenticatorAvailable(window.PublicKeyCredential).then(
      setBrowserSupported,
    );
    return () => window.removeEventListener("focus", reload);
  }, [load]);

  const run = async (label: string, work: () => Promise<unknown>, done?: string) => {
    setBusy(label);
    setError("");
    setMessage("");
    try {
      await work();
      if (done) setMessage(done);
      await load();
    } catch (reason) {
      setError(errorText(reason));
    } finally {
      setBusy("");
    }
  };

  const selected = connections.find((connection) => connection.id === selectedId);
  const hostName = (id: string) => hosts.find((host) => host.id === id)?.name ?? "Another host";

  return (
    <VStack gap={4} data-connections-settings>
      {error && (
        <StatusNotice
          source="Connections settings"
          status="error"
          title="Something went wrong"
          description={error}
        />
      )}
      {message && <StatusNotice source="Connections settings" status="success" title={message} />}
      {selected ? (
        <ConnectionPage
          connection={selected}
          sourceCount={sourceCountForConnection(sources, selected.id)}
          hostName={hostName(selected.connectorHostId)}
          requests={requests.filter((request) => request.connectionId === selected.id)}
          grants={grants.filter((grant) => grant.connectionId === selected.id)}
          humanControl={humanControl}
          browserSupported={browserSupported}
          busy={busy}
          onBack={() => setSelectedId("")}
          run={run}
        />
      ) : (
        <>
          <HStack>
            <Button
              label="Add connection"
              variant="primary"
              icon={<Icon icon={Plus} size="sm" />}
              onClick={() => setAdding(true)}
            />
          </HStack>
          {connections.length ? (
            <List hasDividers density="balanced">
              {connections.map((connection) => {
                const count = sourceCountForConnection(sources, connection.id);
                return (
                  <ListItem
                    key={connection.id}
                    onClick={() => setSelectedId(connection.id)}
                    startContent={<ProviderIcon kind={connection.kind} size={18} />}
                    label={connection.label}
                    description={`${providerName(connection.kind)} · ${count} source${count === 1 ? "" : "s"}${
                      connection.lastCheckedAt
                        ? ` · checked ${relativeTime(connection.lastCheckedAt)}`
                        : ""
                    }`}
                    endContent={
                      <HStack gap={1} vAlign="center">
                        <StatusDot
                          variant={connectionStatusVariant(connection.status)}
                          label={connectionStatusLabel(connection.status)}
                        />
                        <Text type="supporting" color="secondary">
                          {connectionStatusLabel(connection.status)}
                        </Text>
                      </HStack>
                    }
                  />
                );
              })}
            </List>
          ) : (
            <EmptyState
              isCompact
              title="No connections yet"
              description="Connect local files or a service like Notion, Linear or a database, and you can add sources from it."
            />
          )}
        </>
      )}
      {adding && (
        <AddConnectionDialog
          hosts={hosts}
          busy={busy}
          onClose={() => setAdding(false)}
          onCreated={(id, note) => {
            setAdding(false);
            setSelectedId(id);
            setMessage(note);
            void load();
          }}
          onError={setError}
          run={run}
        />
      )}
    </VStack>
  );
}

function ConnectionPage({
  connection,
  sourceCount,
  hostName,
  requests,
  grants,
  humanControl,
  browserSupported,
  busy,
  onBack,
  run,
}: {
  connection: DataConnectionRecord;
  sourceCount: number;
  hostName: string;
  requests: ProviderWriteGrantRequestRecord[];
  grants: ProviderWriteGrantRecord[];
  humanControl?: HumanControlStatusResponse;
  browserSupported: boolean;
  busy: string;
  onBack: () => void;
  run: (label: string, work: () => Promise<unknown>, done?: string) => Promise<void>;
}) {
  const replaceable =
    connection.kind !== "local-files" &&
    connection.credentialBindingRef?.startsWith("integration-binding:");
  return (
    <VStack gap={5}>
      <HStack>
        <Button
          label="All connections"
          size="sm"
          variant="ghost"
          icon={<Icon icon={ArrowLeft} size="sm" />}
          onClick={onBack}
        />
      </HStack>
      <HStack gap={2} vAlign="center">
        <ProviderIcon kind={connection.kind} size={20} />
        <VStack gap={0.5}>
          <Heading level={3}>{connection.label}</Heading>
          <HStack gap={1} vAlign="center">
            <StatusDot
              variant={connectionStatusVariant(connection.status)}
              label={connectionStatusLabel(connection.status)}
            />
            <Text type="supporting" color="secondary">
              {connectionStatusLabel(connection.status)} · {providerName(connection.kind)} ·{" "}
              {sourceCount} source{sourceCount === 1 ? "" : "s"} ·{" "}
              {connection.lastCheckedAt
                ? `checked ${relativeTime(connection.lastCheckedAt)}`
                : "not checked yet"}
            </Text>
          </HStack>
        </VStack>
      </HStack>
      <HStack gap={2} wrap="wrap">
        <Button
          label="Test connection"
          variant="secondary"
          isLoading={busy === "test"}
          isDisabled={Boolean(busy)}
          onClick={() =>
            void run(
              "test",
              async () => {
                const result = await externalDataApi.testConnection(connection.id);
                if (!result.ok) throw new Error(result.detail ?? "The connection check failed.");
              },
              "The connection works.",
            )
          }
        />
        {replaceable && (
          <Button
            label="Replace credential"
            data-testid="replace-integration-credential"
            variant="secondary"
            isLoading={busy === "replace"}
            isDisabled={Boolean(busy)}
            onClick={() =>
              void run("replace", async () => {
                const authorization = await integrationApi.requestCredentialReplacement(
                  connection.id,
                  connection.connectorHostId,
                );
                const handoff = new URL(window.location.href);
                handoff.searchParams.set("settings", "connections");
                handoff.searchParams.set("authorizationRequestId", authorization.request.id);
                window.location.assign(handoff.toString());
              })
            }
          />
        )}
      </HStack>
      <ConnectionWriteAccess
        connection={connection}
        requests={requests}
        grants={grants}
        humanControl={humanControl}
        browserSupported={browserSupported}
        busy={busy}
        run={run}
      />
      <Collapsible trigger="Technical details" defaultIsOpen={false}>
        <VStack gap={2} paddingBlock={2}>
          <Text type="supporting" color="secondary">
            Signs in from {hostName}. Settings the connection was created with (never secrets):
          </Text>
          <CodeBlock code={JSON.stringify(connection.config, null, 2)} language="json" size="sm" />
          <Text type="supporting" color="secondary">
            Connection id: {connection.id}
          </Text>
        </VStack>
      </Collapsible>
    </VStack>
  );
}

const GRANT_STATE: Record<string, string> = {
  active: "Allowed",
  expired: "Expired",
  revoked: "Revoked",
};

/** "What agents may change": one action on one item, for a limited time, approved with Touch ID. */
function ConnectionWriteAccess({
  connection,
  requests,
  grants,
  humanControl,
  browserSupported,
  busy,
  run,
}: {
  connection: DataConnectionRecord;
  requests: ProviderWriteGrantRequestRecord[];
  grants: ProviderWriteGrantRecord[];
  humanControl?: HumanControlStatusResponse;
  browserSupported: boolean;
  busy: string;
  run: (label: string, work: () => Promise<unknown>, done?: string) => Promise<void>;
}) {
  const [capability, setCapability] = useState("");
  const [resource, setResource] = useState("");
  const [hours, setHours] = useState<number | null>(1);
  const handoffUrl = controlSettingsHandoffUrl(window.location.href, "connections");
  const awaiting = requests.filter((request) => request.state === "awaiting_user");
  const now = Date.now();
  return (
    <VStack gap={3} data-testid="provider-write-authority">
      <VStack gap={0.5}>
        <Heading level={4}>What agents may change</Heading>
        <Text type="supporting" color="secondary">
          Agents only read from {connection.label} unless you allow one change to one item, for at
          most 24 hours. You approve it with Touch ID.
        </Text>
      </VStack>
      <Collapsible trigger="Allow a change" defaultIsOpen={false}>
        <VStack gap={3} paddingBlock={2}>
          <TextInput
            data-testid="provider-write-capability"
            label="What the agent may do"
            value={capability}
            placeholder={
              connection.kind === "notion"
                ? "page.update"
                : connection.kind === "linear"
                  ? "issue.update"
                  : connection.kind === "postgresql"
                    ? "row.update"
                    : "The action, as the service names it"
            }
            onChange={setCapability}
            width="100%"
          />
          <TextInput
            data-testid="provider-write-resource-scope"
            label="On which item"
            value={resource}
            placeholder="page:roadmap"
            onChange={setResource}
            width="100%"
          />
          <HStack gap={2} vAlign="end">
            <NumberInput
              label="For how long"
              value={hours}
              min={0.1}
              max={24}
              step={0.5}
              units="hours"
              onChange={setHours}
            />
            <Button
              data-testid="provider-write-request"
              label="Ask for approval"
              variant="secondary"
              isDisabled={Boolean(busy) || !capability.trim() || !resource.trim() || !hours}
              onClick={() =>
                void run("request", async () => {
                  if (!hours || hours <= 0 || hours > 24)
                    throw new Error("Choose a time between a few minutes and 24 hours.");
                  await externalDataApi.requestWriteGrant({
                    connectionId: connection.id,
                    capability: capability.trim(),
                    resourceScope: resource.trim(),
                    expiresAt: new Date(Date.now() + hours * 3_600_000).toISOString(),
                  });
                  setCapability("");
                  setResource("");
                })
              }
            />
          </HStack>
        </VStack>
      </Collapsible>
      {(awaiting.length > 0 || grants.length > 0) && (
        <List hasDividers density="balanced">
          {awaiting.map((request) => (
            <ListItem
              key={request.id}
              startContent={<StatusDot variant="warning" label="Waiting for your approval" />}
              label={`${request.capability} on ${request.resourceScope}`}
              description={`Waiting for your approval · asked to last until ${formatTimestamp(request.expiresAt)}`}
              endContent={
                <VStack gap={1} hAlign="end">
                  {!humanControl?.configured ? (
                    <Button
                      data-testid="provider-write-register-human"
                      label="Set up Touch ID"
                      variant="secondary"
                      isDisabled={Boolean(busy) || !humanControl?.supported || !browserSupported}
                      onClick={() =>
                        void run("register", () => integrationApi.registerHumanControl("This Mac"))
                      }
                    />
                  ) : (
                    <Button
                      data-testid="provider-write-approve"
                      label="Approve with Touch ID"
                      variant="primary"
                      isDisabled={Boolean(busy) || !browserSupported}
                      onClick={() =>
                        void run("approve", () => integrationApi.approveProviderWriteGrant(request))
                      }
                    />
                  )}
                  <TouchIdBrowserHandoff
                    handoffUrl={handoffUrl}
                    ariaLabel="Provider write authorization handoff URL"
                  />
                </VStack>
              }
            />
          ))}
          {grants.map((grant) => {
            const expired = new Date(grant.expiresAt).getTime() <= now;
            const state = expired && grant.state === "active" ? "expired" : grant.state;
            return (
              <ListItem
                key={grant.id}
                startContent={
                  <StatusDot
                    variant={state === "active" ? "success" : "neutral"}
                    label={GRANT_STATE[state] ?? "Ended"}
                  />
                }
                label={`${grant.capability} on ${grant.resourceScope}`}
                description={`${GRANT_STATE[state] ?? "Ended"} · until ${formatTimestamp(grant.expiresAt)}`}
                endContent={
                  state === "active" ? (
                    <Button
                      data-testid="provider-write-revoke"
                      label="Revoke"
                      variant="secondary"
                      isDisabled={Boolean(busy)}
                      onClick={() =>
                        void run("revoke", () => externalDataApi.revokeWriteGrant(grant.id))
                      }
                    />
                  ) : undefined
                }
              />
            );
          })}
        </List>
      )}
    </VStack>
  );
}

function AddConnectionDialog({
  hosts,
  busy,
  onClose,
  onCreated,
  onError,
  run,
}: {
  hosts: HostRecord[];
  busy: string;
  onClose: () => void;
  onCreated: (id: string, note: string) => void;
  onError: (message: string) => void;
  run: (label: string, work: () => Promise<unknown>, done?: string) => Promise<void>;
}) {
  const [manual, setManual] = useState(false);
  const [kind, setKind] = useState<DataConnectionKind>("local-files");
  const [label, setLabel] = useState("");
  const [folder, setFolder] = useState("");
  const [pg, setPg] = useState({
    hostname: "",
    port: "5432",
    database: "",
    username: "",
    tls: true,
  });
  const [json, setJson] = useState("{}");
  const config = (): Record<string, unknown> => {
    if (kind === "local-files") return folder.trim() ? { root: folder.trim() } : {};
    if (kind === "postgresql")
      return {
        hostname: pg.hostname.trim(),
        port: Number(pg.port) || 5432,
        database: pg.database.trim(),
        username: pg.username.trim(),
        tls: pg.tls,
      };
    const parsed: unknown = JSON.parse(json || "{}");
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed))
      throw new Error("Settings must be a JSON object.");
    return parsed as Record<string, unknown>;
  };
  const ready =
    Boolean(label.trim()) &&
    (kind !== "postgresql" ||
      Boolean(pg.hostname.trim() && pg.database.trim() && pg.username.trim()));
  return (
    <Dialog isOpen onOpenChange={(open) => !open && onClose()} width={720}>
      <Layout
        header={
          <DialogHeader
            title="Add connection"
            subtitle="Agents use it without ever seeing the credentials"
            onOpenChange={(open) => !open && onClose()}
          />
        }
        content={
          <LayoutContent padding={0}>
            <TabList
              value={manual ? "manual" : "guided"}
              onChange={(value) => setManual(value === "manual")}
              size="sm"
              hasDivider
              aria-label="How to set it up"
            >
              <Tab value="guided" label="Guided setup" />
              <Tab value="manual" label="Manual" />
            </TabList>
            <VStack gap={3} padding={4}>
              {!manual ? (
                <IntegrationSetupPanel
                  hosts={hosts}
                  onPlan={() => undefined}
                  onVerified={(id) => onCreated(id, "Connected. It's ready to add sources from.")}
                  onError={onError}
                />
              ) : (
                <>
                  <Selector
                    label="Service"
                    options={MANUAL_KINDS.map((value) => ({ value, label: providerName(value) }))}
                    value={kind}
                    onChange={(value) => setKind(value as DataConnectionKind)}
                    width="100%"
                  />
                  <TextInput
                    label="Name"
                    value={label}
                    placeholder="e.g. Product notes"
                    onChange={setLabel}
                    width="100%"
                  />
                  {kind === "local-files" && (
                    <TextInput
                      label="Folder agents may read from (optional)"
                      value={folder}
                      placeholder="/Users/you/notes"
                      onChange={setFolder}
                      width="100%"
                    />
                  )}
                  {kind === "postgresql" && (
                    <VStack gap={3}>
                      <HStack gap={2}>
                        <StackItem size="fill">
                          <TextInput
                            label="Host"
                            value={pg.hostname}
                            onChange={(hostname) => setPg({ ...pg, hostname })}
                            width="100%"
                          />
                        </StackItem>
                        <TextInput
                          label="Port"
                          value={pg.port}
                          onChange={(port) => setPg({ ...pg, port })}
                          width={110}
                        />
                      </HStack>
                      <HStack gap={2}>
                        <StackItem size="fill">
                          <TextInput
                            label="Database"
                            value={pg.database}
                            onChange={(database) => setPg({ ...pg, database })}
                            width="100%"
                          />
                        </StackItem>
                        <StackItem size="fill">
                          <TextInput
                            label="User"
                            value={pg.username}
                            onChange={(username) => setPg({ ...pg, username })}
                            width="100%"
                          />
                        </StackItem>
                      </HStack>
                      <Switch
                        label="Use an encrypted connection (TLS)"
                        value={pg.tls}
                        onChange={(tls) => setPg({ ...pg, tls })}
                      />
                    </VStack>
                  )}
                  {kind !== "local-files" && kind !== "postgresql" && (
                    <VStack gap={2}>
                      <Text type="supporting" color="secondary">
                        {providerName(kind)} is easiest through Guided setup, which also stores its
                        credential. Use this only if the credential is already provisioned.
                      </Text>
                      <Collapsible trigger="Advanced: settings as JSON" defaultIsOpen={false}>
                        <TextArea
                          label="Settings (JSON, no secrets)"
                          value={json}
                          onChange={setJson}
                          rows={5}
                          width="100%"
                        />
                      </Collapsible>
                    </VStack>
                  )}
                </>
              )}
            </VStack>
          </LayoutContent>
        }
        footer={
          manual ? (
            <LayoutFooter>
              <HStack gap={2} width="100%">
                <StackItem size="fill" />
                <Button label="Cancel" variant="ghost" onClick={onClose} />
                <Button
                  label="Add connection"
                  variant="primary"
                  isDisabled={!ready || Boolean(busy)}
                  isLoading={busy === "create"}
                  onClick={() =>
                    void run("create", async () => {
                      const created = await externalDataApi.createConnection({
                        kind,
                        label: label.trim(),
                        config: config(),
                      });
                      onCreated(created.id, "Connection added. Test it to make sure it works.");
                    })
                  }
                />
              </HStack>
            </LayoutFooter>
          ) : undefined
        }
      />
    </Dialog>
  );
}
