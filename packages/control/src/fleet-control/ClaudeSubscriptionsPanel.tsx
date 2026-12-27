import React from "react";
import type {
  ClaudeSubscriptionsAction,
  ClaudeSubscriptionsState,
  HostRecord,
} from "@agent-canvas/shared";
import { Banner } from "@astryxdesign/core/Banner";
import { Button } from "@astryxdesign/core/Button";
import { List, ListItem } from "@astryxdesign/core/List";
import { Selector } from "@astryxdesign/core/Selector";
import { HStack, VStack } from "@astryxdesign/core/Stack";
import { Switch } from "@astryxdesign/core/Switch";
import { Heading, Text } from "@astryxdesign/core/Text";
import { Token } from "@astryxdesign/core/Token";
import { claudeSubscriptionsClient } from "../data/client-claude-subscriptions";
import { ClaudeUsageInsights } from "./ClaudeUsageInsights";
import { claudeUsagePresentation, subscriptionAccountQuota } from "./claude-usage-ui-model";

const resetLabel = (value?: string | null) =>
  value
    ? new Date(value).toLocaleString(undefined, {
        month: "short",
        day: "numeric",
        hour: "numeric",
        minute: "2-digit",
      })
    : "Not reported";

export function ClaudeSubscriptionsPanel({ hosts }: { hosts: HostRecord[] }) {
  const [selectedHostId, selectHost] = React.useState(hosts[0]?.id ?? "");
  const hostId = hosts.some((h) => h.id === selectedHostId) ? selectedHostId : (hosts[0]?.id ?? "");
  const host = hosts.find((h) => h.id === hostId);
  const available =
    host?.capabilities.some((c) => c.id === "provider.claude-subscriptions.v1" && c.available) ===
    true;
  const writable =
    host?.status === "online" &&
    !host.pairing?.readOnly &&
    (host.access === undefined || host.access === "owner");
  const client = React.useMemo(() => claudeSubscriptionsClient(hostId), [hostId]);
  const [state, setState] = React.useState<ClaudeSubscriptionsState>();
  const [now, setNow] = React.useState(Date.now);
  const [busy, setBusy] = React.useState(false);
  const [error, setError] = React.useState("");
  const [removeId, setRemoveId] = React.useState<string>();
  const generation = React.useRef(0);
  React.useEffect(() => {
    const current = ++generation.current;
    setState(undefined);
    setError("");
    setBusy(false);
    setRemoveId(undefined);
    if (!available) return;
    const load = () =>
      client
        .state()
        .then((value) => {
          if (generation.current === current) setState(value);
        })
        .catch((e) => {
          if (generation.current === current) setError(String(e));
        });
    void load();
    // This reads cached host state; provider usage polling belongs to the daemon.
    const ageTimer = setInterval(() => {
      if (!document.hidden) setNow(Date.now());
    }, 1_000);
    const timer = setInterval(() => {
      if (!document.hidden) void load();
    }, 15_000);
    return () => {
      clearInterval(timer);
      clearInterval(ageTimer);
      generation.current = current + 1;
    };
  }, [client, available]);
  const act = async (action: ClaudeSubscriptionsAction) => {
    if (busy || !writable) return;
    const current = generation.current;
    setBusy(true);
    setError("");
    try {
      const next = await client.act(action);
      if (current === generation.current) {
        setState(next);
        setRemoveId(undefined);
      }
    } catch (e) {
      if (current === generation.current) setError(e instanceof Error ? e.message : String(e));
    } finally {
      if (current === generation.current) setBusy(false);
    }
  };
  if (!hosts.length) return null;
  return (
    // Frame: existing settings shell, full-width content column. Account rows
    // use the available width; actions wrap on narrow settings panels.
    <VStack gap={3}>
      <Heading level={3}>Claude default subscription pool</Heading>
      <Text color="secondary">
        Save subscriptions for the host’s default native login. Switch account changes that login;
        choosing an isolated profile in the composer selects its separate directory.
      </Text>
      <Selector
        label="Subscription host"
        value={hostId}
        options={hosts.map((h) => ({ value: h.id, label: h.name }))}
        onChange={(id) => selectHost(String(id))}
        width="100%"
      />
      {!writable && (
        <Text type="supporting">
          This host is read-only or offline. Cached subscription status remains visible.
        </Text>
      )}
      {!available ? (
        <Banner
          status="info"
          title="Host update required"
          description="Update this host’s daemon to manage Claude subscriptions here."
        />
      ) : (
        <>
          <HStack gap={2} wrap="wrap">
            <Button
              label="Save current login"
              onClick={() => void act({ action: "capture", source: "native" })}
              isDisabled={!writable || busy}
            />
            <Button
              label="Import SSH login"
              onClick={() => void act({ action: "capture", source: "ssh" })}
              isDisabled={!writable || busy}
            />
            <Button
              label="Refresh usage"
              isDisabled={!writable || busy}
              variant="ghost"
              onClick={() => void act({ action: "refresh" })}
              isLoading={busy}
            />
          </HStack>
          <Text type="supporting">
            These accounts apply to this host’s default Claude login. Profiles with their own
            account settings use those settings instead.
          </Text>
          <Text type="supporting">
            To add another account, sign in with Claude Code on {host?.name}, then save the login
            here. Use Import SSH login after signing in over SSH. Avoid /logout when switching
            between saved accounts: it can revoke the previous login.
          </Text>
          {state && (
            <>
              <Switch
                label="Switch accounts automatically"
                description="When either usage window reaches the threshold, use an enabled account with available quota. When all accounts are limited, wait for a reset."
                value={state.automatic}
                isDisabled={!writable || busy || (!state.automatic && state.accounts.length < 2)}
                onChange={(automatic) =>
                  void act({ action: "configure", automatic, threshold: state.threshold })
                }
              />
              <Selector
                label="Switch at usage"
                value={String(state.threshold)}
                options={[
                  { value: "100", label: "100% — when a limit is reached" },
                  { value: "95", label: "95% — leave a little headroom" },
                  { value: "90", label: "90% — switch earlier" },
                ]}
                isDisabled={!writable || busy}
                onChange={(value) =>
                  void act({
                    action: "configure",
                    automatic: state.automatic,
                    threshold: Number(value),
                  })
                }
              />
              <Banner
                status={state.phase === "unavailable" ? "warning" : "info"}
                title={
                  state.phase === "waiting_for_reset"
                    ? "Waiting for subscription quota"
                    : "Subscription status"
                }
                description={`${state.message}${state.nextResetAt ? ` Earliest reported reset: ${resetLabel(state.nextResetAt)}. ${state.automatic ? "Usage will be checked again." : "Refresh usage after the reset or enable automatic switching."}` : ""}`}
              />
              <List header={<Heading level={4}>Saved accounts</Heading>} hasDividers>
                {state.accounts.map((account) => {
                  const quota = subscriptionAccountQuota(account);
                  const usage = claudeUsagePresentation(quota, now);
                  return (
                    <ListItem
                      key={account.id}
                      label={account.label}
                      description={
                        <VStack gap={2} paddingBlock={2}>
                          <HStack gap={2} wrap="wrap">
                            <Token
                              label={
                                account.active
                                  ? "Active"
                                  : account.status === "limited" && usage.fresh
                                    ? "Limit reached"
                                    : account.status === "login_required"
                                      ? "Sign in again"
                                      : account.status === "ready"
                                        ? usage.fresh
                                          ? "Usage checked"
                                          : "Usage stale"
                                        : "Usage unknown"
                              }
                              color={
                                account.active
                                  ? "green"
                                  : account.status === "limited" && usage.fresh
                                    ? "orange"
                                    : "gray"
                              }
                            />
                            <Text type="supporting">
                              {account.subscriptionType} · {account.organizationId.slice(0, 8)}
                            </Text>
                          </HStack>
                          <ClaudeUsageInsights quota={quota} now={now} />
                          {account.message && <Text type="supporting">{account.message}</Text>}
                          <HStack gap={3} wrap="wrap" vAlign="center">
                            <Switch
                              label={`Include ${account.email} in automatic switching`}
                              value={account.enabled}
                              isDisabled={!writable || busy}
                              onChange={(enabled) =>
                                void act({ action: "account", accountId: account.id, enabled })
                              }
                            />
                            {!account.active && (
                              <Button
                                label={`Switch account to ${account.email}`}
                                size="sm"
                                isDisabled={
                                  !writable ||
                                  busy ||
                                  !account.enabled ||
                                  account.status !== "ready" ||
                                  !usage.fresh
                                }
                                onClick={() =>
                                  void act({ action: "switch", accountId: account.id })
                                }
                              />
                            )}
                            {!account.active && (
                              <Button
                                label={`Remove ${account.email}`}
                                size="sm"
                                variant="ghost"
                                isDisabled={!writable || busy}
                                onClick={() => setRemoveId(account.id)}
                              />
                            )}
                          </HStack>
                          {removeId === account.id && (
                            <HStack gap={2} wrap="wrap">
                              <Text>
                                Remove this saved login from {host?.name}? You can add it again by
                                signing in.
                              </Text>
                              <Button
                                label="Remove saved login"
                                variant="destructive"
                                isDisabled={!writable || busy}
                                onClick={() =>
                                  void act({ action: "remove", accountId: account.id })
                                }
                              />
                              <Button
                                label="Keep login"
                                variant="ghost"
                                onClick={() => setRemoveId(undefined)}
                              />
                            </HStack>
                          )}
                        </VStack>
                      }
                    />
                  );
                })}
              </List>
              {state.accounts.length === 0 && (
                <Text color="secondary">No subscriptions saved on this host yet.</Text>
              )}
              {state.lastSwitch && (
                <Text type="supporting">
                  Last account switch: {resetLabel(state.lastSwitch.at)} (
                  {state.lastSwitch.reason === "limit"
                    ? "automatic"
                    : state.lastSwitch.reason === "ssh_login"
                      ? "SSH login imported"
                      : "manual"}
                  ).
                </Text>
              )}
            </>
          )}
          {error && (
            <Banner status="error" title="Could not update subscriptions" description={error} />
          )}
        </>
      )}
    </VStack>
  );
}
