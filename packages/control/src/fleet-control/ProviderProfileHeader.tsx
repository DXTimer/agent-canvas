import React, { useEffect, useRef, useState } from "react";
import {
  Bot,
  Check,
  ChevronDown,
  Circle,
  LockKeyhole,
  Play,
  RefreshCw,
  Square,
  X,
} from "lucide-react";
import { Button } from "@astryxdesign/core/Button";
import { Dialog, DialogHeader } from "@astryxdesign/core/Dialog";
import { Grid } from "@astryxdesign/core/Grid";
import { Icon } from "@astryxdesign/core/Icon";
import { IconButton } from "@astryxdesign/core/IconButton";
import { Layout, LayoutContent } from "@astryxdesign/core/Layout";
import { List, ListItem } from "@astryxdesign/core/List";
import { Popover } from "@astryxdesign/core/Popover";
import { ProgressBar } from "@astryxdesign/core/ProgressBar";
import { HStack, StackItem, VStack } from "@astryxdesign/core/Stack";
import { Text } from "@astryxdesign/core/Text";
import { Token } from "@astryxdesign/core/Token";
import { ToggleButton } from "@astryxdesign/core/ToggleButton";
import { useMediaQuery } from "@astryxdesign/core/hooks";
import {
  claudeProfileKey,
  type HostRecord,
  type ProviderContinuationState,
  type ProviderInstanceRecord,
} from "@agent-canvas/shared";
import { loadAllProviderInstances } from "../data/client";
import { providerMarkForKind } from "../ui/ProviderIcon";
import {
  accountPresentation,
  profileHostAccess,
  sharedClaudeProfileLabels,
} from "./claude-profile-ui-model";
import { checkedAgo, claudeUsagePresentation } from "./claude-usage-ui-model";
import { useHeaderProfileAccounts } from "./use-header-profile-accounts";
import { useSessionProfiles } from "./SessionProfileScope";

type HeaderProps = {
  host?: HostRecord;
  contextId?: string;
  instances: ProviderInstanceRecord[];
  activeId: string;
  fallbackLabel?: string;
  continuation?: ProviderContinuationState;
  open: boolean;
  onOpen: (open: boolean) => void;
  onSelect: (id: string) => void | Promise<void>;
  disabled?: boolean;
  busy?: boolean;
  loading?: boolean;
  error?: string;
  operationMessage?: string;
  onCancel?: () => Promise<void>;
  onReload?: () => Promise<void>;
  launchOptions?: readonly { id: string; disabled?: boolean; reason?: string }[];
  retryId?: string;
};

/** Frame: 384px desktop popover; viewport-bounded dialog at <=767px or for long catalogs.
 * Profile rows are edge-to-edge. The composer owns no account UI or profile mutations. */
export function ProviderProfileHeader(props: HeaderProps) {
  const { host, contextId, instances, activeId, open, onOpen } = props;
  const narrow = useMediaQuery("(max-width: 767px)");
  const dialog = narrow || instances.length > 3;
  const [chosen, setChosen] = useState(activeId);
  const trigger = useRef<HTMLButtonElement>(null);
  const accounts = useHeaderProfileAccounts(instances, host, contextId, activeId, open);
  useEffect(() => {
    if (open) setChosen(props.retryId ?? activeId);
  }, [open, activeId, props.retryId]);
  const active = instances.find((p) => p.id === activeId);
  const selected = instances.find((p) => p.id === chosen);
  const snapshot = (p?: ProviderInstanceRecord) =>
    p ? accounts.snapshots[claudeProfileKey({ hostId: p.hostId, instanceId: p.id })] : undefined;
  const usage = claudeUsagePresentation(
    snapshot(active)?.quota ?? { state: "unknown" },
    accounts.now,
  );
  const target = props.continuation?.targets.find((p) => p.id === chosen);
  const canSelect =
    !props.disabled &&
    profileHostAccess(host).writable &&
    !props.busy &&
    selected &&
    chosen !== activeId &&
    !props.launchOptions?.find((option) => option.id === chosen)?.disabled &&
    (props.continuation ? props.continuation.available && target?.compatible : selected.enabled);
  const close = () => onOpen(false);
  const choose = async () => {
    if (canSelect) await props.onSelect(chosen);
  };
  const title = props.continuation ? "Provider profiles" : "Choose provider profile";
  const content = (
    <VStack gap={0} className="provider-profile-menu" width="100%">
      {!dialog && (
        <HStack padding={3} gap={2} vAlign="center">
          <StackItem size="fill">
            <VStack gap={0}>
              <Text type="label">{title}</Text>
              <Text type="supporting" color="secondary">
                {host?.name ?? host?.id ?? "Execution host"}
              </Text>
            </VStack>
          </StackItem>
          <IconButton
            label="Close provider profiles"
            tooltip="Close provider profiles"
            icon={<Icon icon={X} size="sm" />}
            variant="ghost"
            size="sm"
            onClick={close}
          />
        </HStack>
      )}
      {props.loading && !instances.length && (
        <VStack padding={3}>
          <Text type="supporting">Loading profiles…</Text>
        </VStack>
      )}
      <VStack gap={0} className="provider-profile-rows" isScrollable>
        <List
          hasDividers
          density="compact"
          header={
            <Text type="supporting" color="secondary">
              Profiles on {host?.name ?? "this host"}
            </Text>
          }
        >
          {[...instances]
            .sort((a, b) => Number(b.id === activeId) - Number(a.id === activeId))
            .map((instance) => {
              const compatibility = props.continuation?.targets.find((p) => p.id === instance.id);
              const current = instance.id === activeId;
              const launchOption = props.launchOptions?.find((option) => option.id === instance.id);
              const reason = current
                ? undefined
                : launchOption?.disabled
                  ? (launchOption.reason ?? "This provider is unavailable on the selected host.")
                  : !instance.enabled
                    ? "This profile is disabled."
                    : props.continuation
                      ? (compatibility?.reason ??
                        (!props.continuation.available ? props.continuation.reason : undefined) ??
                        (!compatibility ? "Compatibility has not been confirmed." : undefined))
                      : undefined;
              const observed = snapshot(instance);
              const account = accountPresentation(observed, accounts.now);
              const quota = claudeUsagePresentation(
                observed?.quota ?? { state: "unknown" },
                accounts.now,
              );
              const aliases = sharedClaudeProfileLabels(instance, instances, accounts.snapshots);
              return (
                <ProfileChoiceRow
                  key={instance.id}
                  instance={instance}
                  onSelect={() => setChosen(instance.id)}
                  disabled={Boolean(props.busy || props.disabled || reason)}
                  selected={chosen === instance.id}
                  current={current}
                  reason={reason}
                  description={
                    <VStack gap={2}>
                      {instance.kind === "claude-code" && (
                        <Text type="supporting" color="secondary" wordBreak="break-word">
                          {account.value
                            ? `${account.identity} · ${account.mode}${account.verified ? "" : " · last known"}`
                            : account.label}
                        </Text>
                      )}
                      {instance.kind === "claude-code" &&
                        (quota.windows.length ? (
                          <Grid columns={2} gap={3}>
                            {quota.windows.map((window) => (
                              <VStack key={window.id} gap={1}>
                                <HStack gap={1} wrap="wrap" hAlign="between">
                                  <Text type="supporting" color="secondary">
                                    {window.label}
                                  </Text>
                                  <Text type="supporting">
                                    {window.used}
                                    {!quota.fresh ? " at last check" : ""}
                                  </Text>
                                </HStack>
                                {window.usedPercent !== null && (
                                  <ProgressBar
                                    label={`${window.label}: ${window.used}${quota.fresh ? "" : " at last check"}`}
                                    isLabelHidden
                                    value={window.usedPercent}
                                    variant={
                                      !quota.fresh
                                        ? "neutral"
                                        : window.severity === "exhausted"
                                          ? "error"
                                          : window.severity === "near_limit"
                                            ? "warning"
                                            : "neutral"
                                    }
                                  />
                                )}
                                <Text type="supporting" color="secondary">
                                  {window.reset}
                                </Text>
                              </VStack>
                            ))}
                          </Grid>
                        ) : (
                          <Text type="supporting" color="secondary">
                            {quota.summary}
                          </Text>
                        ))}
                      {quota.observation.state === "current" ||
                      quota.observation.state === "stale" ? (
                        <Text type="supporting" color="secondary">
                          {checkedAgo(quota.observation.checkedAt, accounts.now)}
                          {quota.fresh ? "" : " · historical usage; current capacity unknown"}
                        </Text>
                      ) : null}
                      {aliases.length > 0 && (
                        <Text type="supporting" color="secondary">
                          Shared native login with {aliases.join(", ")}; these profiles share quota.
                        </Text>
                      )}
                      {reason && (
                        <Text type="supporting" color="secondary">
                          {reason}
                        </Text>
                      )}
                    </VStack>
                  }
                />
              );
            })}
        </List>
      </VStack>
      <VStack padding={3} gap={2}>
        {props.operationMessage && (
          <Text type="supporting" role="status">
            {props.operationMessage}
          </Text>
        )}
        {props.continuation?.reason && (
          <Text type="supporting" color="secondary">
            {props.continuation.reason}
          </Text>
        )}
        {host?.status !== "online" && (
          <Text type="supporting" color="secondary">
            The owning host is offline. Cached observations remain visible.
          </Text>
        )}
        {(props.error || accounts.error) && (
          <Text type="supporting" role="alert">
            {props.error || accounts.error}
          </Text>
        )}
        <HStack gap={2} vAlign="center" hAlign="between" wrap="wrap">
          <HStack gap={1}>
            {props.onReload && (
              <IconButton
                label="Refresh compatible profiles"
                tooltip="Refresh compatible profiles"
                icon={<Icon icon={RefreshCw} size="sm" />}
                variant="ghost"
                size="sm"
                isDisabled={props.busy || props.loading}
                onClick={() => void props.onReload!().catch(() => {})}
              />
            )}
            {selected?.kind === "claude-code" && (
              <Button
                label="Check account"
                tooltip={`Check ${selected.label} on its owning host without sending a message`}
                icon={<Icon icon={RefreshCw} size="sm" />}
                variant="ghost"
                size="sm"
                isLoading={accounts.busyId === chosen}
                isDisabled={Boolean(
                  accounts.busyId || !profileHostAccess(host).writable || props.busy,
                )}
                onClick={() => void accounts.check(chosen)}
              />
            )}
          </HStack>
          {props.onCancel ? (
            <Button
              label="Cancel switch"
              size="sm"
              variant="secondary"
              onClick={() => void props.onCancel!()}
            />
          ) : (
            <Button
              label={
                props.continuation
                  ? `${props.retryId === chosen ? "Retry" : "Continue with"} ${selected?.label ?? "profile"}`
                  : `Use ${selected?.label ?? "profile"}`
              }
              size="sm"
              variant="primary"
              isDisabled={!canSelect}
              onClick={() => void choose()}
            />
          )}
        </HStack>
        {canSelect && props.continuation && (
          <Text type="supporting" color="secondary">
            Keep this chat and its native history. Your draft stays unsent.
          </Text>
        )}
      </VStack>
    </VStack>
  );
  const button = (
    <Button
      ref={trigger}
      label={active?.label ?? props.fallbackLabel ?? "Provider profiles"}
      aria-label={`Provider profile: ${active?.label ?? props.fallbackLabel ?? "current"}`}
      tooltip={`Profiles and subscription usage · ${host?.name ?? host?.id ?? "owning host"}`}
      icon={<Icon icon={providerMarkForKind(active?.kind) ?? Bot} size="sm" />}
      endContent={
        <HStack gap={2}>
          {active?.kind === "claude-code" && (
            <Text
              type="supporting"
              color="secondary"
              className="provider-profile-summary"
              maxLines={1}
            >
              {usage.summary}
            </Text>
          )}
          <Icon icon={ChevronDown} size="sm" />
        </HStack>
      }
      variant="secondary"
      size="sm"
      className="provider-profile-trigger"
      onClick={dialog ? () => onOpen(true) : undefined}
    />
  );
  return dialog ? (
    <>
      {button}
      <Dialog
        isOpen={open}
        onOpenChange={onOpen}
        width="min(calc(var(--spacing-12) * 9), calc(100vw - var(--spacing-4)))"
        maxHeight="calc(100dvh - var(--spacing-8))"
        purpose="info"
      >
        <Layout
          height="fill"
          header={
            <DialogHeader title={title} subtitle={host?.name ?? host?.id} onOpenChange={onOpen} />
          }
          content={<LayoutContent padding={0}>{content}</LayoutContent>}
        />
      </Dialog>
    </>
  ) : (
    <Popover
      label={title}
      isOpen={open}
      onOpenChange={onOpen}
      placement="below"
      alignment="end"
      width="min(calc(var(--spacing-12) * 8), calc(100vw - var(--spacing-6)))"
      content={content}
    >
      {button}
    </Popover>
  );
}

function ProfileChoiceRow({
  instance,
  current,
  selected,
  disabled,
  reason,
  onSelect,
  description,
}: {
  instance: ProviderInstanceRecord;
  current: boolean;
  selected: boolean;
  disabled: boolean;
  reason?: string;
  onSelect: () => void;
  description: React.ReactNode;
}) {
  const control = useRef<HTMLButtonElement>(null);
  return (
    <ListItem
      label={
        <HStack gap={2} vAlign="center">
          <Icon icon={providerMarkForKind(instance.kind) ?? Bot} size="sm" />
          <StackItem size="fill">
            <Text type="label">{instance.label}</Text>
          </StackItem>
          {current && <Token label="Current" color="gray" size="sm" />}
          <ToggleButton
            ref={control}
            label={`Select profile: ${instance.label}`}
            tooltip={reason ?? `Select ${instance.label}`}
            icon={<Icon icon={reason ? LockKeyhole : selected ? Check : Circle} size="sm" />}
            isIconOnly
            size="sm"
            isPressed={selected}
            isDisabled={disabled}
            onPressedChange={onSelect}
          />
        </HStack>
      }
      description={description}
      interactiveRef={control}
      isDisabled={disabled}
      isSelected={selected}
    />
  );
}

export function SessionProfileHeader({ sessionId }: { sessionId: string }) {
  const profiles = useSessionProfiles(sessionId);
  if (!profiles) return null;
  const { session, state, operation } = profiles;
  const family =
    profiles.instances.find((p) => p.id === state?.activeProviderInstanceId)?.kind ??
    session.providerKind;
  return (
    <ProviderProfileHeader
      host={session.profileHost}
      contextId={session.contextId}
      instances={profiles.instances.filter((p) => p.kind === family)}
      activeId={state?.activeProviderInstanceId ?? session.providerProfile?.id ?? ""}
      fallbackLabel={session.providerProfile?.label}
      continuation={state}
      open={profiles.open}
      onOpen={profiles.setOpen}
      onSelect={profiles.select}
      disabled={session.mutationsDisabled || session.profileHost?.status !== "online" || !state}
      busy={!!operation && operation.phase !== "paused"}
      loading={profiles.loading}
      error={profiles.error}
      operationMessage={operation?.message}
      retryId={operation?.phase === "paused" ? operation.targetId : undefined}
      onCancel={operation?.phase === "switching" ? profiles.cancel : undefined}
      onReload={profiles.reload}
    />
  );
}

/** Visible outside the menu for the entire operation, including after dismissal. */
export function SessionProfileOperationNotice({ sessionId }: { sessionId: string }) {
  const profiles = useSessionProfiles(sessionId);
  const operation = profiles?.operation;
  if (!profiles || !operation) return null;
  const label =
    profiles.state?.targets.find((p) => p.active)?.label ??
    profiles.session.providerProfile?.label ??
    "selected profile";
  return (
    <VStack
      gap={2}
      padding={3}
      role="status"
      aria-live="polite"
      className="session-profile-operation"
    >
      <HStack gap={1}>
        <Token
          label={
            operation.phase === "paused"
              ? "Chat paused"
              : operation.phase === "cancelling"
                ? "Cancelling switch"
                : operation.phase === "resuming"
                  ? "Resuming profile"
                  : `Switching to ${operation.target}`
          }
          size="sm"
          color={operation.phase === "paused" ? "orange" : "gray"}
        />
      </HStack>
      <Text type="supporting">{operation.message}</Text>
      <HStack gap={2} wrap="wrap">
        {operation.phase === "switching" && (
          <Button
            label="Cancel switch"
            icon={<Icon icon={Square} size="sm" />}
            size="sm"
            variant="secondary"
            onClick={() => void profiles.cancel()}
          />
        )}
        {operation.phase === "paused" && (
          <>
            <Button
              label={`Resume ${label}`}
              icon={<Icon icon={Play} size="sm" />}
              size="sm"
              variant="secondary"
              isDisabled={profiles.session.mutationsDisabled}
              onClick={() => void profiles.resume()}
            />
            <Button
              label="Choose profile"
              size="sm"
              variant="ghost"
              onClick={() => profiles.setOpen(true)}
            />
          </>
        )}
      </HStack>
    </VStack>
  );
}

export function LaunchProfileHeader({
  host,
  contextId,
  active,
  onSelect,
  options,
}: {
  host?: HostRecord;
  contextId?: string;
  active?: ProviderInstanceRecord;
  onSelect: (id: string) => void;
  options?: HeaderProps["launchOptions"];
}) {
  const [open, setOpen] = useState(false);
  const [catalog, setCatalog] = useState<{ hostId: string; instances: ProviderInstanceRecord[] }>();
  const [error, setError] = useState("");
  useEffect(() => {
    if (!host?.id) return;
    let disposed = false;
    void loadAllProviderInstances(host.id)
      .then((value) => {
        if (!disposed) {
          setCatalog({
            hostId: host.id,
            instances: value.instances.filter((p) => p.hostId === host.id),
          });
          setError("");
        }
      })
      .catch(() => {
        if (!disposed)
          setError(
            "Provider profiles are unavailable. Refresh this host before changing profiles.",
          );
      });
    return () => {
      disposed = true;
    };
  }, [host?.id, open]);
  const instances =
    catalog?.hostId === host?.id ? (catalog?.instances ?? []) : active ? [active] : [];
  return (
    <ProviderProfileHeader
      host={host}
      contextId={contextId}
      instances={instances.filter((instance) => instance.enabled || instance.id === active?.id)}
      activeId={active?.id ?? ""}
      fallbackLabel={active?.label}
      open={open}
      onOpen={setOpen}
      launchOptions={options}
      onSelect={(id) => {
        onSelect(id);
        setOpen(false);
      }}
      error={error}
      disabled={host?.status !== "online"}
    />
  );
}
