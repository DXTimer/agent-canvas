import React from "react";
import type {
  ProviderInstanceRecord,
  HostRecord,
  ClaudeProfileSnapshot,
  ProviderTransport,
  UpdateProviderInstanceRequest,
} from "@agent-canvas/shared";
import { normalizeProviderAccentColor, validTransportsForKind } from "@agent-canvas/shared";
import { ClaudeProfileFields } from "./ClaudeProfileFields";
import { ClaudeProfileStatus } from "./ClaudeProfileStatus";
import {
  claudeProfileFields,
  withClaudeProfileFields,
  profileHostAccess,
} from "./claude-profile-ui-model";
import { Collapsible } from "@astryxdesign/core/Collapsible";
import { Badge } from "@astryxdesign/core/Badge";
import { StatusNotice } from "../status/StatusCenter";
import { Button } from "@astryxdesign/core/Button";
import { CheckboxInput } from "@astryxdesign/core/CheckboxInput";
import { Grid } from "@astryxdesign/core/Grid";
import { Selector } from "@astryxdesign/core/Selector";
import { HStack, StackItem, VStack } from "@astryxdesign/core/Stack";
import { StatusDot } from "@astryxdesign/core/StatusDot";
import { Text } from "@astryxdesign/core/Text";
import { TextArea } from "@astryxdesign/core/TextArea";
import { TextInput } from "@astryxdesign/core/TextInput";
import { Token } from "@astryxdesign/core/Token";
import { PROVIDER_ACCENT_SWATCHES } from "./provider-instance-wizard-model";
import type { ProviderInstanceCardModel } from "./provider-instance-panel-model";

function configJsonForEdit(config: Record<string, unknown>, claude = false): string {
  const rest: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(config)) {
    if (
      key === "accentColor" ||
      (claude && ["homePath", "command", "binPath", "authMode"].includes(key))
    )
      continue;
    rest[key] = value;
  }
  return Object.keys(rest).length ? JSON.stringify(rest, null, 2) : "";
}

type ProviderInstanceCardProps = {
  instance: ProviderInstanceRecord;
  card: ProviderInstanceCardModel;
  setupAvailable?: boolean;
  host?: HostRecord;
  sharedWith?: string[];
  onSnapshot?: (snapshot: ClaudeProfileSnapshot) => void;
  onUpdate: (
    id: string,
    request: UpdateProviderInstanceRequest,
    hostId?: string,
  ) => Promise<unknown>;
  onDelete: (id: string, hostId?: string) => Promise<unknown>;
};

export function ProviderInstanceCard({
  instance,
  card,
  host,
  sharedWith,
  onSnapshot,
  onUpdate,
  onDelete,
}: ProviderInstanceCardProps) {
  const isClaude = instance.kind === "claude-code";
  const access = profileHostAccess(host);
  const [fields, setFields] = React.useState(() => claudeProfileFields(instance.config));
  const [editing, setEditing] = React.useState(false);
  const [label, setLabel] = React.useState(instance.label);
  const [accentColor, setAccentColor] = React.useState(card.accentColor ?? "");
  const [enabled, setEnabled] = React.useState(instance.enabled);
  const [transport, setTransport] = React.useState<ProviderTransport>(instance.transport);
  const [configJson, setConfigJson] = React.useState(configJsonForEdit(instance.config, isClaude));
  const [busy, setBusy] = React.useState(false);
  const [error, setError] = React.useState("");
  const [confirmDelete, setConfirmDelete] = React.useState(false);

  const beginEdit = () => {
    setFields(claudeProfileFields(instance.config));
    setLabel(instance.label);
    setAccentColor(card.accentColor ?? "");
    setEnabled(instance.enabled);
    setTransport(instance.transport);
    setConfigJson(configJsonForEdit(instance.config, isClaude));
    setError("");
    setEditing(true);
  };

  const save = async () => {
    let parsed: Record<string, unknown> = {};
    const trimmed = configJson.trim();
    if (trimmed) {
      try {
        const value = JSON.parse(trimmed);
        if (!value || typeof value !== "object" || Array.isArray(value)) {
          setError("Config must be a JSON object.");
          return;
        }
        parsed = value as Record<string, unknown>;
      } catch {
        setError("Config must be valid JSON.");
        return;
      }
    }
    if (isClaude) {
      if (/[\0\r\n]/.test(fields.homePath + fields.command)) {
        setError("Claude paths must be single-line values without null characters.");
        return;
      }
      parsed = withClaudeProfileFields(parsed, fields);
    }
    const accent = normalizeProviderAccentColor(accentColor);
    const untouched =
      configJson === configJsonForEdit(instance.config, isClaude) &&
      JSON.stringify(fields) === JSON.stringify(claudeProfileFields(instance.config)) &&
      accent === card.accentColor;
    const config = untouched
      ? instance.config
      : accent
        ? { ...parsed, accentColor: accent }
        : parsed;
    setBusy(true);
    setError("");
    try {
      await onUpdate(
        instance.id,
        {
          label: label.trim() || instance.label,
          transport,
          config,
          enabled,
        },
        instance.hostId,
      );
      setEditing(false);
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught));
    } finally {
      setBusy(false);
    }
  };

  const remove = async () => {
    if (!confirmDelete) {
      setConfirmDelete(true);
      return;
    }
    setBusy(true);
    setError("");
    try {
      await onDelete(instance.id, instance.hostId);
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught));
      setBusy(false);
      setConfirmDelete(false);
    }
  };

  const toggleEnabledQuick = async () => {
    setBusy(true);
    setError("");
    try {
      await onUpdate(instance.id, { enabled: !instance.enabled }, instance.hostId);
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught));
    } finally {
      setBusy(false);
    }
  };

  return (
    <VStack gap={3} paddingBlock={2}>
      <HStack gap={2} vAlign="center" wrap="wrap">
        <StatusDot
          variant={instance.enabled ? "success" : "neutral"}
          label={instance.enabled ? "enabled" : "disabled"}
        />
        <VStack gap={0}>
          <HStack gap={1} wrap="wrap" vAlign="center">
            <Text type="body" weight="semibold">
              {card.label}
            </Text>
            {card.isDefault && <Badge label="Default" variant="neutral" />}
          </HStack>
          <Text type="supporting" color="secondary">
            {host?.name ?? instance.hostId} · {card.id} · {card.transport}
          </Text>
        </VStack>
        <StackItem size="fill" />
        {!editing && (
          <>
            <Button
              label={instance.enabled ? "Disable" : "Enable"}
              variant="ghost"
              isLoading={busy}
              isDisabled={busy || !access.writable}
              tooltip={access.reason}
              onClick={() => void toggleEnabledQuick()}
            />
            <Button
              label="Edit"
              variant="secondary"
              isDisabled={busy || !access.writable}
              tooltip={access.reason}
              onClick={beginEdit}
            />
          </>
        )}
      </HStack>

      {!editing && !isClaude && card.configSummary && (
        <Text type="supporting" color="secondary">
          {card.configSummary}
        </Text>
      )}

      {!editing && isClaude && (
        <ClaudeProfileStatus
          instance={instance}
          host={host}
          sharedWith={sharedWith}
          onSnapshot={onSnapshot}
        />
      )}
      {!editing && !access.writable && <Text type="supporting">{access.reason}</Text>}

      {editing && (
        <VStack gap={3}>
          <Grid columns={{ minWidth: 220, max: 2, repeat: "fit" }} gap={3}>
            <TextInput label="Label" value={label} onChange={setLabel} width="100%" />
            <Selector
              label="Transport"
              value={transport}
              options={validTransportsForKind(instance.kind).map((option) => ({
                value: option,
                label: option,
              }))}
              onChange={(value) => setTransport(value as ProviderTransport)}
              width="100%"
            />
            <Selector
              label="Accent"
              value={accentColor}
              options={[
                { value: "", label: "No accent" },
                ...PROVIDER_ACCENT_SWATCHES.map((swatch) => ({ value: swatch, label: swatch })),
              ]}
              onChange={setAccentColor}
              width="100%"
            />
          </Grid>
          {accentColor && (
            <HStack gap={2} vAlign="center">
              <Text type="label" weight="semibold">
                Selected accent
              </Text>
              <Token label={accentColor} color="blue" size="sm" />
            </HStack>
          )}
          <Text type="supporting">
            Execution host: {host?.name ?? instance.hostId}. Create a new profile to use another
            host.
          </Text>
          {isClaude && <ClaudeProfileFields value={fields} onChange={setFields} />}
          <Collapsible trigger="Advanced configuration" defaultIsOpen={false}>
            <TextArea
              label="Config"
              description="JSON object merged with the selected accent."
              value={configJson}
              onChange={setConfigJson}
              placeholder={'{ "model": "…" }'}
              rows={4}
              width="100%"
            />
          </Collapsible>
          <CheckboxInput label="Enabled" value={enabled} onChange={setEnabled} />
          {error && (
            <StatusNotice
              source="Provider settings"
              status="error"
              title="Profile update failed"
              description={error}
            />
          )}
          <HStack gap={2} vAlign="center">
            {card.deletable && (
              <Button
                label={confirmDelete ? "Confirm delete" : "Delete"}
                variant="destructive"
                isDisabled={busy || !access.writable}
                onClick={() => void remove()}
              />
            )}
            <StackItem size="fill" />
            <Button
              label="Cancel"
              variant="ghost"
              isDisabled={busy || !access.writable}
              onClick={() => setEditing(false)}
            />
            <Button
              label="Save"
              variant="primary"
              isLoading={busy}
              isDisabled={busy || !access.writable}
              onClick={() => void save()}
            />
          </HStack>
        </VStack>
      )}

      {!editing && error && (
        <StatusNotice
          source="Provider settings"
          status="error"
          title="Profile action failed"
          description={error}
        />
      )}
    </VStack>
  );
}
