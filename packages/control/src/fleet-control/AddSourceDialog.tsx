import { useState } from "react";
import { ArrowLeft, ChevronRight, FileText, Link2, Search } from "lucide-react";
import type {
  DataConnectionRecord,
  DiscoveredSourceItem,
  SourceItemRecord,
  SourceSensitivity,
} from "@agent-canvas/shared";
import { Banner } from "@astryxdesign/core/Banner";
import { Button } from "@astryxdesign/core/Button";
import { Collapsible } from "@astryxdesign/core/Collapsible";
import { DateInput, type DateInputProps } from "@astryxdesign/core/DateInput";
import { DateTimeInput, type DateTimeInputProps } from "@astryxdesign/core/DateTimeInput";
import { Dialog, DialogHeader } from "@astryxdesign/core/Dialog";
import { EmptyState } from "@astryxdesign/core/EmptyState";
import { Grid } from "@astryxdesign/core/Grid";
import { Icon } from "@astryxdesign/core/Icon";
import { Layout, LayoutContent, LayoutFooter } from "@astryxdesign/core/Layout";
import { List, ListItem } from "@astryxdesign/core/List";
import { SegmentedControl, SegmentedControlItem } from "@astryxdesign/core/SegmentedControl";
import { Selector } from "@astryxdesign/core/Selector";
import { HStack, StackItem, VStack } from "@astryxdesign/core/Stack";
import { StatusDot } from "@astryxdesign/core/StatusDot";
import { Text } from "@astryxdesign/core/Text";
import { TextArea } from "@astryxdesign/core/TextArea";
import { TextInput } from "@astryxdesign/core/TextInput";
import { externalDataApi } from "../data/client-external-data";
import { defaultSourceSensitivity, sensitivityLabel } from "./source-browser-model";
import {
  connectionStatusLabel,
  connectionStatusVariant,
  errorText,
  ProviderIcon,
  providerName,
} from "./source-ui";

type Step = 1 | 2 | 3;
type CaptureMode = "managed_copy" | "reference_only";

/**
 * Add a source in three steps: where it comes from, what to capture, and how
 * to name and label it. Placing it on a canvas happens once, on the new
 * source's page, so this dialog never asks for a destination.
 */
export function AddSourceDialog({
  isOpen,
  connections,
  initialConnectionId,
  onClose,
  onCreated,
  onManageConnections,
}: {
  isOpen: boolean;
  connections: DataConnectionRecord[];
  initialConnectionId?: string;
  onClose: () => void;
  onCreated: (item: SourceItemRecord) => void;
  onManageConnections: () => void;
}) {
  const [step, setStep] = useState<Step>(1);
  const [connectionId, setConnectionId] = useState(initialConnectionId ?? connections[0]?.id ?? "");
  const [providerQuery, setProviderQuery] = useState("");
  const [discovered, setDiscovered] = useState<DiscoveredSourceItem[]>([]);
  const [value, setValue] = useState("");
  const [title, setTitle] = useState("");
  const [mode, setMode] = useState<CaptureMode>("managed_copy");
  const [directory, setDirectory] = useState(false);
  const [sensitivity, setSensitivity] = useState<SourceSensitivity>(
    defaultSourceSensitivity(
      connections.find((item) => item.id === initialConnectionId)?.kind ?? "local-files",
    ),
  );
  const [rowLimit, setRowLimit] = useState("500");
  const [byteLimitMb, setByteLimitMb] = useState("10");
  const [timeFrom, setTimeFrom] = useState("");
  const [timeTo, setTimeTo] = useState("");
  const [uptimeResource, setUptimeResource] = useState<"monitors" | "incidents">("monitors");
  const [busy, setBusy] = useState("");
  const [error, setError] = useState("");

  const connection = connections.find((item) => item.id === connectionId);
  const isUptime = connection?.kind === "better-stack" && connection.config.accessMode === "uptime";
  const browsable = connection?.kind === "notion" || connection?.kind === "linear" || isUptime;
  const querySource =
    !!connection &&
    ["postgresql", "posthog", "better-stack"].includes(connection.kind) &&
    !isUptime;
  const defaultTitle =
    connection?.kind === "local-files"
      ? (value.trim().split("/").filter(Boolean).pop() ?? "")
      : connection
        ? `${connection.label} snapshot`
        : "";
  const canContinue =
    step === 1
      ? Boolean(connection)
      : !connection
        ? false
        : isUptime
          ? uptimeResource !== "incidents" || Boolean(timeFrom && timeTo)
          : Boolean(value.trim());

  const run = async (label: string, work: () => Promise<void>) => {
    setBusy(label);
    setError("");
    try {
      await work();
    } catch (reason) {
      setError(errorText(reason));
    } finally {
      setBusy("");
    }
  };

  const search = () =>
    run("search", async () => {
      if (!connection) return;
      if (connection.kind === "notion") {
        setDiscovered((await externalDataApi.discoverNotion(connection.id, providerQuery)).items);
      } else if (connection.kind === "linear") {
        setDiscovered((await externalDataApi.discoverLinear(connection.id, providerQuery)).items);
      } else if (isUptime) {
        const result = await externalDataApi.listBetterStackUptime({
          connectionId: connection.id,
          resource: uptimeResource,
          ...(uptimeResource === "incidents"
            ? { from: uptimeDate(timeFrom), to: uptimeDate(timeTo) }
            : {}),
        });
        setDiscovered(result.items);
      }
    });

  const capture = () =>
    run("capture", async () => {
      if (!connection) return;
      const common = { connectionId: connection.id, sensitivity };
      const name = title.trim() || undefined;
      let captured: { item: SourceItemRecord };
      if (connection.kind === "local-files") {
        const request = { ...common, path: value, title: name, mode };
        captured = directory
          ? await externalDataApi.captureDirectory(request)
          : await externalDataApi.captureFile(request);
      } else if (connection.kind === "notion") {
        captured = await externalDataApi.captureNotion({
          ...common,
          pageId: value,
          title: name,
          includeAttachments: true,
        });
      } else if (connection.kind === "linear") {
        captured = await externalDataApi.captureLinear({ ...common, issueId: value, title: name });
      } else if (isUptime) {
        captured = await externalDataApi.captureBetterStackUptime({
          ...common,
          resource: uptimeResource,
          title: name ?? `${connection.label} ${uptimeResource}`,
          ...(uptimeResource === "incidents"
            ? { from: uptimeDate(timeFrom), to: uptimeDate(timeTo) }
            : {}),
        });
      } else if (querySource) {
        const queryRequest = {
          ...common,
          title: name ?? defaultTitle,
          query: value,
          rowLimit: positiveInteger(rowLimit, "Row limit"),
          byteLimit: positiveInteger(byteLimitMb, "Size limit") * 1024 * 1024,
        };
        if (connection.kind === "postgresql") {
          captured = await externalDataApi.capturePostgres(queryRequest);
        } else if (connection.kind === "posthog") {
          captured = await externalDataApi.capturePostHog({
            ...queryRequest,
            timeRange: explicitRange(timeFrom, timeTo, false),
          });
        } else {
          captured = await externalDataApi.captureBetterStack({
            ...queryRequest,
            timeRange: explicitRange(timeFrom, timeTo, true)!,
          });
        }
      } else {
        throw new Error(`Sources can't be added from ${connection.label} here.`);
      }
      onCreated(captured.item);
    });

  const chooseConnection = (next: DataConnectionRecord) => {
    setConnectionId(next.id);
    setSensitivity(defaultSourceSensitivity(next.kind));
    setDiscovered([]);
    setValue("");
  };

  return (
    <Dialog isOpen={isOpen} onOpenChange={(open) => !open && onClose()} width={720}>
      <Layout
        header={
          <DialogHeader
            title="Add source"
            subtitle={
              step === 1 ? "Where it comes from" : step === 2 ? "What to capture" : "Name and label"
            }
            onOpenChange={(open) => !open && onClose()}
          />
        }
        content={
          <LayoutContent padding={4}>
            <VStack gap={4}>
              {error && (
                <Banner status="error" title="Couldn't add the source" description={error} />
              )}
              {step === 1 && (
                <VStack gap={3}>
                  {connections.length ? (
                    <List hasDividers density="balanced">
                      {connections.map((item) => (
                        <ListItem
                          key={item.id}
                          isSelected={item.id === connectionId}
                          onClick={() => chooseConnection(item)}
                          startContent={<ProviderIcon kind={item.kind} size={17} />}
                          label={item.label}
                          description={providerName(item.kind)}
                          endContent={
                            <HStack gap={1} vAlign="center">
                              <StatusDot
                                variant={connectionStatusVariant(item.status)}
                                label={connectionStatusLabel(item.status)}
                              />
                              <Text type="supporting" color="secondary">
                                {connectionStatusLabel(item.status)}
                              </Text>
                            </HStack>
                          }
                        />
                      ))}
                    </List>
                  ) : (
                    <EmptyState
                      isCompact
                      icon={<Icon icon={Link2} size="lg" color="secondary" />}
                      title="Connect a service first"
                      description="Sources come from a connection: local files or a service like Notion."
                    />
                  )}
                  <HStack>
                    <Button
                      label="Manage connections"
                      variant="ghost"
                      size="sm"
                      onClick={onManageConnections}
                    />
                  </HStack>
                </VStack>
              )}

              {step === 2 && connection && (
                <VStack gap={3}>
                  {browsable && !isUptime && (
                    <HStack gap={2} vAlign="end">
                      <StackItem size="fill">
                        <TextInput
                          label={`Search ${providerName(connection.kind)}`}
                          isLabelHidden
                          startIcon={<Icon icon={Search} size="sm" />}
                          value={providerQuery}
                          onChange={setProviderQuery}
                          placeholder={`Search ${providerName(connection.kind)}`}
                          width="100%"
                        />
                      </StackItem>
                      <Button
                        label="Search"
                        variant="secondary"
                        isLoading={busy === "search"}
                        isDisabled={Boolean(busy)}
                        onClick={() => void search()}
                      />
                    </HStack>
                  )}
                  {isUptime && (
                    <VStack gap={3}>
                      <Grid columns={{ minWidth: 200, max: 3, repeat: "fit" }} gap={3}>
                        <Selector
                          label="What to capture"
                          value={uptimeResource}
                          options={[
                            { value: "monitors", label: "Monitors" },
                            { value: "incidents", label: "Incidents" },
                          ]}
                          onChange={(next) => setUptimeResource(next as typeof uptimeResource)}
                          width="100%"
                        />
                        {uptimeResource === "incidents" && (
                          <>
                            <DateInput
                              label="From"
                              value={(timeFrom || undefined) as DateInputProps["value"]}
                              onChange={(next) => setTimeFrom(next ?? "")}
                              format="system_date"
                              width="100%"
                            />
                            <DateInput
                              label="To"
                              value={(timeTo || undefined) as DateInputProps["value"]}
                              onChange={(next) => setTimeTo(next ?? "")}
                              format="system_date"
                              width="100%"
                            />
                          </>
                        )}
                      </Grid>
                      <HStack>
                        <Button
                          label="Show what matches"
                          variant="secondary"
                          isDisabled={
                            Boolean(busy) ||
                            (uptimeResource === "incidents" && (!timeFrom || !timeTo))
                          }
                          onClick={() => void search()}
                        />
                      </HStack>
                    </VStack>
                  )}
                  {discovered.length > 0 && (
                    <List hasDividers density="balanced" header="Results">
                      {discovered.map((item) => (
                        <ListItem
                          key={item.externalId}
                          isSelected={item.externalId === value}
                          onClick={() => {
                            setValue(item.externalId);
                            setTitle(item.title);
                          }}
                          startContent={<Icon icon={FileText} size="sm" color="secondary" />}
                          label={item.title}
                        />
                      ))}
                    </List>
                  )}
                  {browsable && !isUptime && !discovered.length && (
                    <Text type="supporting" color="secondary">
                      Search, then pick the {connection.kind === "notion" ? "page" : "issue"} to
                      add.
                    </Text>
                  )}
                  {connection.kind === "local-files" && (
                    <VStack gap={3}>
                      <TextInput
                        label="Path to the file or folder"
                        value={value}
                        placeholder="/path/to/notes.md"
                        onChange={setValue}
                        width="100%"
                      />
                      <SegmentedControl
                        label="Capture"
                        value={directory ? "directory" : "file"}
                        onChange={(next) => setDirectory(next === "directory")}
                      >
                        <SegmentedControlItem value="file" label="A file" />
                        <SegmentedControlItem value="directory" label="A folder" />
                      </SegmentedControl>
                      <SegmentedControl
                        label="Keep"
                        value={mode}
                        onChange={(next) => setMode(next as CaptureMode)}
                      >
                        <SegmentedControlItem value="managed_copy" label="A copy" />
                        <SegmentedControlItem value="reference_only" label="A link only" />
                      </SegmentedControl>
                      <Text type="supporting" color="secondary">
                        {mode === "managed_copy"
                          ? "A copy works on any host and stays the same if the file changes."
                          : "A link reads the file where it is, so it only works on this host."}
                      </Text>
                    </VStack>
                  )}
                  {querySource && (
                    <VStack gap={3}>
                      <TextArea
                        label={connection.kind === "postgresql" ? "SQL query (read-only)" : "Query"}
                        value={value}
                        placeholder={connection.kind === "postgresql" ? "SELECT …" : ""}
                        onChange={setValue}
                        rows={6}
                        width="100%"
                      />
                      {connection.kind !== "postgresql" && (
                        <Grid columns={{ minWidth: 200, max: 2, repeat: "fit" }} gap={3}>
                          <DateTimeInput
                            label="From"
                            value={(timeFrom || undefined) as DateTimeInputProps["value"]}
                            onChange={(next) => setTimeFrom(next ?? "")}
                            width="100%"
                          />
                          <DateTimeInput
                            label="To"
                            value={(timeTo || undefined) as DateTimeInputProps["value"]}
                            onChange={(next) => setTimeTo(next ?? "")}
                            width="100%"
                          />
                        </Grid>
                      )}
                      <Collapsible trigger="Advanced" defaultIsOpen={false}>
                        <Grid columns={{ minWidth: 200, max: 2, repeat: "fit" }} gap={3}>
                          <TextInput
                            label="Most rows to keep"
                            value={rowLimit}
                            onChange={setRowLimit}
                            width="100%"
                          />
                          <TextInput
                            label="Largest size to keep (MB)"
                            value={byteLimitMb}
                            onChange={setByteLimitMb}
                            width="100%"
                          />
                        </Grid>
                      </Collapsible>
                    </VStack>
                  )}
                </VStack>
              )}

              {step === 3 && connection && (
                <VStack gap={3}>
                  <TextInput
                    label="Name"
                    value={title}
                    placeholder={defaultTitle}
                    onChange={setTitle}
                    width="100%"
                  />
                  <Selector
                    label="How sensitive is it?"
                    value={sensitivity}
                    options={(["public", "internal", "confidential", "restricted"] as const).map(
                      (level) => ({ value: level, label: sensitivityLabel(level) }),
                    )}
                    onChange={(next) => setSensitivity(next as SourceSensitivity)}
                    width="100%"
                  />
                  <Text type="supporting" color="secondary">
                    Agents see this label and handle the content accordingly. You can add it to a
                    canvas from its page once it's captured.
                  </Text>
                </VStack>
              )}
            </VStack>
          </LayoutContent>
        }
        footer={
          <LayoutFooter>
            <HStack gap={2} width="100%" vAlign="center">
              {step > 1 && (
                <Button
                  label="Back"
                  variant="ghost"
                  icon={<Icon icon={ArrowLeft} size="sm" />}
                  onClick={() => setStep((step - 1) as Step)}
                />
              )}
              <StackItem size="fill" />
              <Button label="Cancel" variant="ghost" onClick={onClose} />
              {step < 3 ? (
                <Button
                  label="Continue"
                  variant="primary"
                  endContent={<Icon icon={ChevronRight} size="sm" />}
                  isDisabled={!canContinue}
                  onClick={() => setStep((step + 1) as Step)}
                />
              ) : (
                <Button
                  label="Add source"
                  variant="primary"
                  isLoading={busy === "capture"}
                  isDisabled={Boolean(busy)}
                  onClick={() => void capture()}
                />
              )}
            </HStack>
          </LayoutFooter>
        }
      />
    </Dialog>
  );
}

function explicitRange(from: string, to: string, required: boolean) {
  if (!from && !to && !required) return undefined;
  if (!from || !to) throw new Error("Choose both a start and an end time.");
  return { from: new Date(from).toISOString(), to: new Date(to).toISOString() };
}

function uptimeDate(value: string) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) throw new Error("Choose both incident dates.");
  return value;
}

function positiveInteger(value: string, label: string) {
  const number = Number(value);
  if (!Number.isSafeInteger(number) || number <= 0)
    throw new Error(`${label} must be a whole number above zero.`);
  return number;
}
