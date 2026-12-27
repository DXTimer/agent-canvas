import React from "react";
import type { CodexRuntimeAction, CodexRuntimeState, HostRecord } from "@agent-canvas/shared";
import { Banner } from "@astryxdesign/core/Banner";
import { Button } from "@astryxdesign/core/Button";
import { Divider } from "@astryxdesign/core/Divider";
import { List, ListItem } from "@astryxdesign/core/List";
import { Selector } from "@astryxdesign/core/Selector";
import { HStack, VStack } from "@astryxdesign/core/Stack";
import { StatusDot } from "@astryxdesign/core/StatusDot";
import { Switch } from "@astryxdesign/core/Switch";
import { Heading, Text } from "@astryxdesign/core/Text";
import { TextInput } from "@astryxdesign/core/TextInput";
import { codexRuntimeClient } from "../data/client-codex-runtime";
import { platform } from "../platform";

const inProgress = (state: CodexRuntimeState | undefined) =>
  state?.jobs.find((job) => job.state === "running" || job.state === "queued");
const sourceLabel = {
  desktop: "Codex desktop app",
  external: "Existing CLI",
  managed: "Managed by Agent Canvas",
};

export function CodexRuntimePanel({
  hosts,
  deploymentConfigured = false,
}: {
  hosts: HostRecord[];
  deploymentConfigured?: boolean;
}) {
  if (!hosts.length) return null;
  // Frame: use the settings content column; host rows and their details use its
  // full width. Actions wrap without adding a second panel or cards.
  return (
    <VStack gap={3}>
      <Heading level={3}>Codex</Heading>
      <Text color="secondary">
        Use the Codex installation already on each host, or let Agent Canvas set it up and keep it
        current.
      </Text>
      {deploymentConfigured && (
        <Text color="secondary">
          Codex uses the ChatGPT account connected in Team deployment above.
        </Text>
      )}
      {hosts.map((host, index) => (
        <React.Fragment key={host.id}>
          {index > 0 && <Divider />}
          <CodexHostRow host={host} deploymentConfigured={deploymentConfigured} />
        </React.Fragment>
      ))}
    </VStack>
  );
}

function CodexHostRow({
  host,
  deploymentConfigured,
}: {
  host: HostRecord;
  deploymentConfigured: boolean;
}) {
  const supported = host.capabilities.some(
    (item) => item.id === "provider.codex-runtime.v1" && item.available,
  );
  const client = React.useMemo(() => codexRuntimeClient(host.id), [host.id]);
  const [state, setState] = React.useState<CodexRuntimeState>();
  const [error, setError] = React.useState("");
  const [busy, setBusy] = React.useState(false);
  const [advanced, setAdvanced] = React.useState(false);
  const [pin, setPin] = React.useState("");
  const generation = React.useRef(0);
  const revision = React.useRef(0);
  const submitting = React.useRef(false);
  const active = React.useRef(false);
  React.useEffect(() => {
    active.current = !!inProgress(state);
  }, [state]);
  React.useEffect(() => {
    const current = ++generation.current;
    if (!supported) return;
    let stopped = false;
    let loading = false;
    let lastRead = 0;
    const load = async () => {
      if (loading || submitting.current || document.hidden) return;
      const requestRevision = revision.current;
      try {
        loading = true;
        lastRead = Date.now();
        const next = await client.state();
        if (generation.current === current && !stopped && requestRevision === revision.current) {
          setState(next);
          setError("");
        }
      } catch (failure) {
        if (generation.current === current && !stopped && requestRevision === revision.current)
          setError(failure instanceof Error ? failure.message : String(failure));
      } finally {
        loading = false;
      }
    };
    void load();
    const timer = setInterval(() => {
      if (active.current || Date.now() - lastRead >= 15000) void load();
    }, 1500);
    return () => {
      stopped = true;
      clearInterval(timer);
      generation.current = current + 1;
    };
  }, [client, supported]);
  const act = async (action: CodexRuntimeAction) => {
    if (submitting.current) return;
    const current = generation.current;
    revision.current++;
    submitting.current = true;
    setBusy(true);
    setError("");
    try {
      const next = await client.act(action);
      if (generation.current === current) setState(next);
    } catch (failure) {
      if (generation.current === current)
        setError(failure instanceof Error ? failure.message : String(failure));
    } finally {
      submitting.current = false;
      if (generation.current === current) setBusy(false);
    }
  };
  const job = inProgress(state);
  const latest = state?.jobs.at(-1);
  const failure = latest?.state === "failed" ? latest : undefined;
  const waiting = state?.jobs.find((item) => item.state === "waiting");
  const selected = state?.selected;
  const readOnly = host.pairing?.readOnly === true || host.status === "offline";
  const disabled = busy || !!job || readOnly;
  const status = !supported
    ? "Update Agent Canvas"
    : host.status === "offline"
      ? "Host offline"
      : !state
        ? "Checking Codex"
        : !selected
          ? "Setup required"
          : deploymentConfigured
            ? "Installed"
            : state.account === "signed_out"
              ? "Sign in required"
              : state.account === "signed_in"
                ? "Ready"
                : "Account status unavailable";
  return (
    <VStack gap={2}>
      <HStack gap={2} vAlign="center" hAlign="between" wrap="wrap">
        <HStack gap={2} vAlign="center">
          <StatusDot
            label={`${host.name}: ${status}`}
            variant={status === "Ready" ? "success" : "neutral"}
          />
          <Text type="label">{host.name}</Text>
          <Text type="supporting">{status}</Text>
        </HStack>
        {supported && (
          <HStack gap={2} wrap="wrap">
            {state && !selected && (
              <Button
                label="Set up Codex"
                variant="primary"
                isDisabled={disabled}
                onClick={() => void act({ action: "setup" })}
              />
            )}
            {selected && !deploymentConfigured && state?.account !== "signed_in" && (
              <Button
                label="Sign in"
                isDisabled={disabled}
                onClick={() =>
                  void act({ action: "login", deviceCode: host.reachableVia !== "local" })
                }
              />
            )}
            <Button
              label="Check now"
              variant="ghost"
              isDisabled={disabled}
              onClick={() =>
                void act({ action: selected?.source === "managed" ? "check" : "discover" })
              }
            />
            <Button
              label={advanced ? "Hide Advanced" : "Advanced"}
              variant="ghost"
              onClick={() => {
                setPin(state?.settings.pinnedVersion ?? "");
                setAdvanced(!advanced);
              }}
            />
          </HStack>
        )}
      </HStack>
      {!supported && (
        <Text color="secondary">
          Update Agent Canvas on {host.name} to set up and manage Codex here.
        </Text>
      )}
      {selected && (
        <Text type="supporting">
          Installed {selected.version} · {sourceLabel[selected.source]}
          {state?.running.length
            ? ` · Running ${[...new Set(state.running.map((item) => item.runtime.version))].join(", ")}`
            : ""}
        </Text>
      )}
      {readOnly && supported && (
        <Text type="supporting">
          {host.status === "offline"
            ? "Reconnect this host to manage Codex."
            : "This host is paired with read-only access."}
        </Text>
      )}
      {job && (
        <VStack gap={2}>
          <Text role="status">{job.stage}</Text>
          {job.login && (
            <>
              {job.login.code && <Text type="label">Device code: {job.login.code}</Text>}
              <Button
                label="Continue sign-in"
                onClick={() =>
                  void platform
                    .openExternal(job.login!.url)
                    .catch((failure) => setError(String(failure)))
                }
              />
            </>
          )}
          {job.action !== "refresh" && (
            <Button
              label="Cancel"
              variant="ghost"
              isDisabled={busy || readOnly}
              onClick={() => void act({ action: "cancel", jobId: job.id })}
            />
          )}
        </VStack>
      )}
      {waiting && (
        <Text role="status">
          {waiting.stage}. Existing chats keep using their running version until they can safely
          reconnect.
        </Text>
      )}
      {failure && (
        <Banner
          status="warning"
          title="Codex needs attention"
          description={failure.error}
          endContent={
            <Button
              label="Retry"
              isDisabled={disabled}
              onClick={() =>
                void act(
                  failure.action === "login"
                    ? { action: "login", deviceCode: host.reachableVia !== "local" }
                    : { action: failure.action },
                )
              }
            />
          }
        />
      )}
      {error && <Banner status="error" title="Could not manage Codex" description={error} />}
      {advanced && state && (
        <VStack gap={3}>
          <Selector
            label={`Codex installation on ${host.name}`}
            value={selected?.id ?? ""}
            options={state.installations.map((item) => ({
              value: item.id,
              label: `${sourceLabel[item.source]} · ${item.version}${item.usable ? "" : " · Unavailable"}`,
              isDisabled: !item.usable,
            }))}
            isDisabled={disabled}
            onChange={(value) => void act({ action: "configure", selectedId: String(value) })}
          />
          <Text type="supporting">
            {selected?.executable ?? "No compatible installation found."}
          </Text>
          {selected && selected.source !== "managed" && (
            <Button
              label="Use Agent Canvas-managed Codex"
              isDisabled={disabled}
              onClick={() => void act({ action: "setup" })}
            />
          )}
          {selected?.source === "managed" ? (
            <>
              <Switch
                label="Update Codex automatically"
                description="Use verified releases from the stable channel. Idle chats reconnect safely; active chats keep their current version."
                value={state.settings.automaticUpdates}
                isDisabled={disabled}
                onChange={(automaticUpdates) => void act({ action: "configure", automaticUpdates })}
              />
              <TextInput
                label="Pin Codex version"
                description="Leave empty to follow the stable channel. Older versions cannot be selected automatically."
                value={pin}
                onChange={setPin}
                isDisabled={disabled}
              />
              <HStack gap={2} wrap="wrap">
                <Button
                  label="Save version preference"
                  isDisabled={disabled}
                  onClick={() => void act({ action: "configure", pinnedVersion: pin || null })}
                />
                <Button
                  label="Check for updates"
                  isDisabled={disabled}
                  onClick={() => void act({ action: "check" })}
                />
                {!state.settings.automaticUpdates && (
                  <Button
                    label="Update Codex"
                    isDisabled={disabled}
                    onClick={() => void act({ action: "update" })}
                  />
                )}
              </HStack>
              <Text type="supporting">
                {state.settings.lastCheckedAt
                  ? `Last checked ${new Date(state.settings.lastCheckedAt).toLocaleString()}`
                  : "Updates have not been checked yet."}
              </Text>
            </>
          ) : (
            <Text type="supporting">
              {selected?.source === "desktop"
                ? "Update Codex in its desktop app. Agent Canvas uses its bundled runtime and refreshes owned idle chats when it changes."
                : "This CLI is managed outside Agent Canvas. Update it with the installer or package manager you used, then Check now."}
            </Text>
          )}
          {!!state.running.length && (
            <List header={<Heading level={4}>Running Codex processes</Heading>} hasDividers>
              {state.running.map((item) => (
                <ListItem
                  key={item.id}
                  label={`Codex ${item.runtime.version}`}
                  description={
                    <Text type="supporting">
                      {item.sessionId ?? "Host operation"} · {item.runtime.executable}
                    </Text>
                  }
                />
              ))}
            </List>
          )}
          <Button
            label="Refresh idle chats"
            isDisabled={disabled}
            onClick={() => void act({ action: "refresh" })}
          />
        </VStack>
      )}
    </VStack>
  );
}
