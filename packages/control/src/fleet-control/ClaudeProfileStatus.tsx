import React from "react";
import type {
  ClaudeProfileSnapshot,
  HostRecord,
  ProviderInstanceRecord,
} from "@agent-canvas/shared";
import { Banner } from "@astryxdesign/core/Banner";
import { Button } from "@astryxdesign/core/Button";
import { CodeBlock } from "@astryxdesign/core/CodeBlock";
import { Collapsible } from "@astryxdesign/core/Collapsible";
import { Selector } from "@astryxdesign/core/Selector";
import { HStack, VStack } from "@astryxdesign/core/Stack";
import { StatusDot } from "@astryxdesign/core/StatusDot";
import { Text } from "@astryxdesign/core/Text";
import { Tooltip } from "@astryxdesign/core/Tooltip";
import {
  accountPresentation,
  claudeLoginGuidance,
  profileFailureMessage,
  profileHostAccess,
} from "./claude-profile-ui-model";
import { useClaudeProfileStatus } from "./use-claude-profile-status";
import { ClaudeUsageInsights } from "./ClaudeUsageInsights";
import { checkedAgo } from "./claude-usage-ui-model";

const timestamp = (value: string) => new Date(value).toLocaleString();

export function ClaudeProfileStatus({
  instance,
  host,
  contextId,
  sharedWith = [],
  compact = false,
  showDetails = true,
  onSnapshot,
}: {
  instance: ProviderInstanceRecord;
  host?: HostRecord;
  contextId?: string;
  sharedWith?: string[];
  compact?: boolean;
  showDetails?: boolean;
  onSnapshot?: (snapshot: ClaudeProfileSnapshot) => void;
}) {
  const access = profileHostAccess(host);
  const [shell, setShell] = React.useState<"posix" | "powershell">("posix");
  const { snapshot, now, busy, check, error } = useClaudeProfileStatus(
    instance,
    access.supported && host?.status === "online",
    contextId,
  );
  React.useEffect(() => {
    if (snapshot) onSnapshot?.(snapshot);
  }, [snapshot, onSnapshot]);
  const account = accountPresentation(snapshot, now);
  const login = claudeLoginGuidance(snapshot, shell);
  if (!access.supported) return <Text type="supporting">{access.reason}</Text>;
  return (
    <VStack gap={2} aria-label={`Claude account for ${instance.label}`}>
      <HStack gap={2} wrap="wrap" vAlign="center">
        {compact && (
          <Text type="supporting" weight="semibold">
            {instance.label}
          </Text>
        )}
        <StatusDot
          variant={
            error
              ? "warning"
              : account.verified
                ? "success"
                : account.observation.state === "stale"
                  ? "warning"
                  : "neutral"
          }
          label={account.label}
        />
        <Text type="supporting">{account.label}</Text>
        {account.value && (
          <Text type="supporting" wordBreak="break-word">
            {account.identity} · {account.mode}
            {account.value.organizationName && account.identity !== account.value.organizationName
              ? ` · ${account.value.organizationName}`
              : ""}
          </Text>
        )}
        <Button
          label="Check account"
          size="sm"
          variant="ghost"
          isLoading={busy}
          isDisabled={!access.writable || busy}
          tooltip={
            access.reason ??
            "Checks this profile on its execution host without sending a conversation prompt."
          }
          onClick={() => void check()}
        />
      </HStack>
      {error && (
        <Text role="alert" type="supporting">
          {error}
        </Text>
      )}
      {!access.writable && (
        <Text type="supporting">{access.reason} Cached status remains visible.</Text>
      )}
      {account.observation.state === "unavailable" && (
        <Text type="supporting">{profileFailureMessage(account.observation.error)}</Text>
      )}
      {(account.observation.state === "current" || account.observation.state === "stale") && (
        <Tooltip
          content={`Account checked ${timestamp(account.observation.checkedAt)} · valid until ${timestamp(account.observation.validUntil)}`}
        >
          <Text type="supporting" color="secondary" tabIndex={0}>
            {checkedAgo(account.observation.checkedAt, now)} ·{" "}
            {account.observation.state === "stale" ? "Last known identity" : "Latest account check"}
            {account.observation.state === "stale" && account.observation.error
              ? ` · ${profileFailureMessage(account.observation.error)}`
              : ""}
          </Text>
        </Tooltip>
      )}
      <ClaudeUsageInsights
        quota={snapshot?.quota ?? { state: "unknown" }}
        now={now}
        compact={compact}
      />
      {!compact && (
        <>
          {sharedWith.length > 0 && (
            <Text type="supporting">
              Shared login with {sharedWith.join(", ")}. Signing in or switching this login affects
              all of these profiles.
            </Text>
          )}
          {showDetails && (
            <Collapsible trigger="Login and profile details" defaultIsOpen={false}>
              <VStack gap={2}>
                {snapshot && (
                  <Text type="supporting" wordBreak="break-word">
                    {host?.name ?? instance.hostId} · {snapshot.identity.configDirectory}
                    {snapshot.identity.configDirectoryOverride
                      ? " · explicit directory"
                      : " · native default namespace"}
                  </Text>
                )}
                {snapshot &&
                  !snapshot.identity.configDirectoryOverride &&
                  (snapshot.identity.authMode === "subscription" ||
                    account.value?.authMode === "subscription") && (
                    <Text type="supporting">
                      This profile uses the native default login. The host’s subscription pool may
                      switch that login. Choosing a separate directory isolates a profile from the
                      default pool.
                    </Text>
                  )}

                <Text>
                  Open a terminal on {host?.name ?? instance.hostId} with the same workspace
                  environment as the daemon. Sign in there, then choose Check account here.
                </Text>
                {login ? (
                  <>
                    <Selector
                      label="Terminal shell"
                      value={shell}
                      onChange={(value) => setShell(value as "posix" | "powershell")}
                      options={[
                        { value: "posix", label: "sh, bash, zsh, or fish" },
                        { value: "powershell", label: "PowerShell on macOS or Linux" },
                      ]}
                      width="100%"
                    />
                    <Text type="supporting">
                      The command uses the host-resolved directory and executable; it preserves the
                      native default when no directory override is set. Create an isolated directory
                      before signing in.
                    </Text>
                    <CodeBlock
                      code={login}
                      title={`Run on ${host?.name ?? instance.hostId}`}
                      language={shell === "powershell" ? "powershell" : "bash"}
                      size="sm"
                      container="section"
                      width="100%"
                      isWrapped
                    />
                  </>
                ) : (
                  <Banner
                    status="info"
                    title="Confirm the authentication environment"
                    description="Use Claude subscription intent or check a configured native login to get its login command. API, cloud, or gateway profiles may use different credentials. Check the account after changing the profile or workspace environment."
                  />
                )}
                <Text type="supporting">
                  Profile selection chooses an execution configuration. Switch account in the
                  subscription pool changes the host’s default native login.
                </Text>
              </VStack>
            </Collapsible>
          )}
        </>
      )}
    </VStack>
  );
}
