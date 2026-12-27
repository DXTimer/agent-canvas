import { useCallback, useEffect, useMemo, useState } from "react";
import { Database, Plus, Search } from "lucide-react";
import type {
  DataConnectionRecord,
  HostRecord,
  SourceItemRecord,
  SourceOriginBindingRecord,
  SourceRevisionContentView,
  SourceRevisionRecord,
} from "@agent-canvas/shared";
import { StatusNotice } from "../status/StatusCenter";
import { Button } from "@astryxdesign/core/Button";
import {
  Dialog as AstryxDialog,
  DialogHeader as AstryxDialogHeader,
} from "@astryxdesign/core/Dialog";
import { EmptyState } from "@astryxdesign/core/EmptyState";
import { Icon } from "@astryxdesign/core/Icon";
import { Layout, LayoutContent, LayoutFooter, LayoutHeader } from "@astryxdesign/core/Layout";
import { List, ListItem } from "@astryxdesign/core/List";
import { Selector } from "@astryxdesign/core/Selector";
import { HStack, StackItem, VStack } from "@astryxdesign/core/Stack";
import { StatusDot as AstryxStatusDot } from "@astryxdesign/core/StatusDot";
import { Switch } from "@astryxdesign/core/Switch";
import { Heading, Text } from "@astryxdesign/core/Text";
import { TextInput } from "@astryxdesign/core/TextInput";
import { FileText } from "lucide-react";
import { externalDataApi, type SourceLifecyclePreview } from "../data/client-external-data";
import { useWorkspaceDialog } from "../dialogs/use-workspace-dialog";
import { filePreviewApi } from "../file-preview";
import { AddSourceDialog } from "./AddSourceDialog";
import { browserFileImportQueue } from "./CanvasFileImportSurface";
import { SourcePage } from "./SourcePage";
import type { SettingsSectionId } from "./settings-sections";
import {
  actionableSourceCount,
  capturableSourceConnections,
  filterSourceItems,
  purgeBlockedMessage,
  sourceKindLabel,
  sourcesAreSettling,
  sourceStatusInfo,
  type SourceStatusFilter,
} from "./source-browser-model";
import {
  errorText,
  formatBytes,
  ProviderIcon,
  relativeTime,
  SourceKindIcon,
  sourceToneVariant,
} from "./source-ui";

type SourceBrowserProps = {
  hosts?: HostRecord[];
  /** Route-owned: the open source, and how to change it. */
  sourceId: string;
  onSelectSource: (sourceId: string) => void;
  onOpenSettings: (section: SettingsSectionId) => void;
};

export function renderSourceBrowserView(props: SourceBrowserProps) {
  return <SourceBrowserView {...props} />;
}

/**
 * Sources: the files, pages and data snapshots agents and canvases use. A list,
 * then one source's page. Connections, credentials and activity are set up or
 * looked at now and then, so they live in Settings.
 */
function SourceBrowserView({
  sourceId,
  onSelectSource: setSourceId,
  onOpenSettings,
}: SourceBrowserProps) {
  const actionDialog = useWorkspaceDialog();
  const [connections, setConnections] = useState<DataConnectionRecord[]>([]);
  const [sources, setSources] = useState<SourceItemRecord[]>([]);
  const [inventoryRevision, setInventoryRevision] = useState(0);
  const [revisions, setRevisions] = useState<SourceRevisionRecord[]>([]);
  const [origins, setOrigins] = useState<SourceOriginBindingRecord[]>([]);
  const [contentView, setContentView] = useState<SourceRevisionContentView>();
  const [lifecyclePreview, setLifecyclePreview] = useState<SourceLifecyclePreview>();
  const [canvases, setCanvases] = useState<Array<{ id: string; title: string }>>([]);
  const [restoring, setRestoring] = useState<{ canvases: number } | null>(null);
  const [adding, setAdding] = useState(false);
  const [connectionFilter, setConnectionFilter] = useState("");
  const [statusFilter, setStatusFilter] = useState<SourceStatusFilter>("all");
  const [query, setQuery] = useState("");
  const [busy, setBusy] = useState("");
  const [message, setMessage] = useState("");
  const [error, setError] = useState("");

  const sourceCaptureConnections = useMemo(
    () => capturableSourceConnections(connections),
    [connections],
  );
  const brokenConnections = connections.filter((connection) => connection.status === "error");
  const selectedSource = sources.find((source) => source.id === sourceId);
  const selectedSourceRevisionId = selectedSource?.currentRevisionId;

  const refresh = useCallback(async () => {
    const [nextConnections, nextSources, nextCanvases] = await Promise.all([
      externalDataApi.connections(),
      externalDataApi.sources(),
      externalDataApi.canvases(),
    ]);
    setConnections(nextConnections);
    setSources(nextSources);
    setCanvases(nextCanvases);
    setInventoryRevision((current) => current + 1);
  }, []);

  useEffect(() => {
    const refreshOnFocus = () => {
      void refresh().catch((reason) => setError(errorText(reason)));
    };
    refreshOnFocus();
    window.addEventListener("focus", refreshOnFocus);
    return () => window.removeEventListener("focus", refreshOnFocus);
  }, [refresh]);

  // Captures finish on the daemon; while one is running, poll just the list so
  // its state settles without anyone pressing anything.
  const settling = sourcesAreSettling(sources);
  useEffect(() => {
    if (!settling) return;
    const interval = window.setInterval(() => {
      void externalDataApi
        .sources()
        .then((next) => {
          setSources(next);
          setInventoryRevision((current) => current + 1);
        })
        .catch(() => undefined);
    }, 3_000);
    return () => window.clearInterval(interval);
  }, [settling]);

  useEffect(() => {
    void browserFileImportQueue.initialize().catch((reason) => setError(errorText(reason)));
    return browserFileImportQueue.subscribe((event) => {
      if (event.type !== "completed") return;
      void refresh().catch((reason) => setError(errorText(reason)));
    });
  }, [refresh]);

  useEffect(() => {
    if (!sourceId) {
      setRevisions([]);
      setOrigins([]);
      setContentView(undefined);
      setLifecyclePreview(undefined);
      return;
    }
    let active = true;
    void Promise.all([
      externalDataApi.revisions(sourceId),
      externalDataApi.origins(sourceId),
      // A preview is optional; a source without one still shows everything else.
      selectedSourceRevisionId
        ? filePreviewApi.contentView(selectedSourceRevisionId).catch(() => undefined)
        : Promise.resolve(undefined),
      externalDataApi.deletePreview(sourceId),
    ])
      .then(([nextRevisions, nextOrigins, nextContentView, nextLifecyclePreview]) => {
        if (active) {
          setRevisions(nextRevisions);
          setOrigins(nextOrigins);
          setContentView(nextContentView);
          setLifecyclePreview(nextLifecyclePreview);
        }
      })
      .catch((reason) => {
        if (active) setError(errorText(reason));
      });
    return () => {
      active = false;
    };
  }, [inventoryRevision, selectedSourceRevisionId, sourceId]);

  const visibleSources = useMemo(
    () =>
      filterSourceItems(sources, connections, {
        query,
        connectionId: connectionFilter,
        status: statusFilter,
      }),
    [connectionFilter, connections, query, sources, statusFilter],
  );

  /** `done` is what the person reads afterwards: "Added to the canvas." */
  const run = async (label: string, work: () => Promise<unknown>, done?: string) => {
    setBusy(label);
    setError("");
    setMessage("");
    try {
      await work();
      if (done) setMessage(done);
      await refresh();
    } catch (reason) {
      setError(errorText(reason));
    } finally {
      setBusy("");
    }
  };

  const softDeleteSelectedSource = async () => {
    if (!selectedSource) return;
    try {
      const preview = await externalDataApi.deletePreview(selectedSource.id);
      if (
        (await actionDialog.open({
          title: `Move “${selectedSource.title}” to trash?`,
          description: preview.canvasIds.length
            ? `It's hidden from the canvases it's on. You can restore it from the trash.`
            : "You can restore it from the trash.",
          confirmLabel: "Move to trash",
          destructive: true,
        })) === null
      ) {
        return;
      }
      await run(
        "Move to trash",
        () => externalDataApi.softDelete(selectedSource.id),
        "Moved to the trash.",
      );
    } catch (reason) {
      setError(errorText(reason));
    }
  };

  const restoreSelectedSource = async () => {
    if (!selectedSource) return;
    try {
      const preview = await externalDataApi.restorePreview(selectedSource.id);
      if (preview.presentationIds.length === 0) {
        await run("Restore", () => externalDataApi.restore(selectedSource.id, []), "Restored.");
        return;
      }
      setRestoring({ canvases: new Set(preview.canvasIds).size });
    } catch (reason) {
      setError(errorText(reason));
    }
  };

  const finishRestore = async (putBack: boolean) => {
    if (!selectedSource) return;
    setRestoring(null);
    await run(
      "Restore",
      async () => {
        const preview = await externalDataApi.restorePreview(selectedSource.id);
        await externalDataApi.restore(selectedSource.id, putBack ? preview.presentationIds : []);
      },
      putBack ? "Restored, and back on its canvases." : "Restored.",
    );
  };

  const purgeSelectedSource = async () => {
    if (!selectedSource) return;
    try {
      const preview = await externalDataApi.purgePreview(selectedSource.id);
      if (!preview.canPurge) {
        setError(purgeBlockedMessage(preview));
        return;
      }
      if (
        (await actionDialog.open({
          title: `Delete “${selectedSource.title}” permanently?`,
          description: `Every captured version is deleted and can't be restored. This frees about ${formatBytes(preview.eventuallyReclaimableBytes)}.`,
          confirmLabel: "Delete permanently",
          destructive: true,
        })) === null
      ) {
        return;
      }
      await run("Delete", () => externalDataApi.purge(selectedSource.id), "Deleted permanently.");
      setSourceId("");
    } catch (reason) {
      setError(errorText(reason));
    }
  };

  return (
    <Layout
      height="fill"
      header={
        <LayoutHeader padding={0}>
          <VStack gap={3} paddingInline={4} paddingBlock={3}>
            <HStack gap={3} wrap="wrap" vAlign="center">
              <Icon icon={Database} size="lg" color="accent" />
              <VStack gap={0.5}>
                <Heading level={1}>Sources</Heading>
                <Text type="supporting" color="secondary">
                  Files, pages and data snapshots that agents and canvases can use
                </Text>
              </VStack>
              <StackItem size="fill" />
              {actionableSourceCount(sources) > 0 && (
                <Button
                  label={`${actionableSourceCount(sources)} need attention`}
                  variant="ghost"
                  size="sm"
                  icon={<AstryxStatusDot variant="warning" label="Sources need attention" />}
                  onClick={() => setStatusFilter("attention")}
                />
              )}
              <Button
                label="Add source"
                variant="primary"
                icon={<Icon icon={Plus} size="sm" />}
                onClick={() => setAdding(true)}
              />
            </HStack>
            {brokenConnections.length > 0 && (
              <StatusNotice
                source="Sources"
                status="warning"
                title={
                  brokenConnections.length === 1
                    ? `${brokenConnections[0]!.label} needs fixing`
                    : `${brokenConnections.length} connections need fixing`
                }
                description="Sources from it can't be updated until it works again."
                endContent={
                  <Button
                    label="Fix in Settings"
                    size="sm"
                    variant="secondary"
                    onClick={() => onOpenSettings("connections")}
                  />
                }
              />
            )}
            {error && (
              <StatusNotice
                source="Sources"
                status="error"
                title="Something went wrong"
                description={error}
              />
            )}
            {message && <StatusNotice source="Sources" status="success" title={message} />}
          </VStack>
        </LayoutHeader>
      }
      content={
        <>
          <Layout
            height="fill"
            content={
              <LayoutContent padding={0} isScrollable={false}>
                <VStack height="100%" gap={0}>
                  <HStack gap={2} wrap="wrap" padding={3} vAlign="end">
                    <StackItem size="fill">
                      <TextInput
                        label="Search sources"
                        isLabelHidden
                        value={query}
                        onChange={setQuery}
                        placeholder="Search sources"
                        startIcon={<Icon icon={Search} size="sm" />}
                        hasClear
                        width="100%"
                      />
                    </StackItem>
                    {connections.length > 1 && (
                      <Selector
                        label="Connection"
                        isLabelHidden
                        value={connectionFilter}
                        options={[
                          { value: "", label: "From any connection" },
                          ...connections.map((connection) => ({
                            value: connection.id,
                            label: connection.label,
                          })),
                        ]}
                        onChange={setConnectionFilter}
                        width={200}
                      />
                    )}
                    <Selector
                      label="Show"
                      isLabelHidden
                      value={statusFilter}
                      options={[
                        { value: "all", label: "All sources" },
                        { value: "attention", label: "Needs attention" },
                        { value: "ready", label: "Ready" },
                        { value: "unavailable", label: "Not available" },
                        { value: "trash", label: "Trash" },
                      ]}
                      onChange={(value) => setStatusFilter(value as SourceStatusFilter)}
                      width={170}
                    />
                  </HStack>
                  <StackItem size="fill" isScrollable>
                    {visibleSources.length ? (
                      <List hasDividers density="balanced">
                        {visibleSources.map((source) => (
                          <SourceRow
                            key={source.id}
                            source={source}
                            connection={connections.find(
                              (connection) => connection.id === source.connectionId,
                            )}
                            selected={source.id === sourceId}
                            onSelect={() => setSourceId(source.id)}
                          />
                        ))}
                      </List>
                    ) : (
                      <SourceLibraryEmpty
                        hasSources={Boolean(sources.length)}
                        onlyTrash={
                          !query &&
                          !connectionFilter &&
                          statusFilter === "all" &&
                          sources.every((source) => source.state === "deleted")
                        }
                        onShowTrash={() => setStatusFilter("trash")}
                        hasConnections={Boolean(sourceCaptureConnections.length)}
                        onAdd={() => setAdding(true)}
                        onConnect={() => onOpenSettings("connections")}
                        onClear={() => {
                          setQuery("");
                          setConnectionFilter("");
                          setStatusFilter("all");
                        }}
                      />
                    )}
                  </StackItem>
                </VStack>
              </LayoutContent>
            }
            end={
              selectedSource ? (
                <SourcePage
                  source={selectedSource}
                  connection={connections.find(
                    (connection) => connection.id === selectedSource.connectionId,
                  )}
                  revisions={revisions}
                  origins={origins}
                  contentView={contentView}
                  lifecyclePreview={lifecyclePreview}
                  canvases={canvases}
                  busy={Boolean(busy)}
                  onClose={() => setSourceId("")}
                  onRefresh={(request) =>
                    void run(
                      "Update",
                      () => externalDataApi.refreshSource(selectedSource.id, request),
                      "Updated from the source.",
                    )
                  }
                  onRequestDerivation={(request) =>
                    void run("Generate preview", async () => {
                      if (!selectedSource.currentRevisionId) return;
                      await filePreviewApi.requestDerivation(
                        selectedSource.currentRevisionId,
                        request,
                      );
                      setContentView(
                        await filePreviewApi.contentView(selectedSource.currentRevisionId),
                      );
                    })
                  }
                  onRelink={(origin, path) =>
                    void run("Relink", async () => {
                      await externalDataApi.relinkOrigin(selectedSource.id, {
                        kind: origin.kind,
                        hostId: origin.hostId,
                        locatorRef: path,
                        displayHint: path.split("/").pop() || origin.displayHint,
                        filesystemIdentity: origin.filesystemIdentity,
                        fingerprint: origin.fingerprint,
                      });
                    })
                  }
                  onUploadRevision={(file) => {
                    setBusy("Upload new version");
                    setError("");
                    setMessage("");
                    void browserFileImportQueue
                      .enqueue(
                        [
                          {
                            blob: file,
                            fileName: file.name,
                            declaredMediaType: file.type,
                            lastModified: file.lastModified,
                          },
                        ],
                        {
                          acquisitionChannel: "picker",
                          targetSourceItemId: selectedSource.id,
                          sensitivity:
                            revisions.find(
                              (revision) => revision.id === selectedSource.currentRevisionId,
                            )?.sensitivity ?? "internal",
                        },
                      )
                      .then(() => setMessage("New version uploading. It appears when it's done."))
                      .catch((reason) => setError(errorText(reason)))
                      .finally(() => setBusy(""));
                  }}
                  onPlace={(canvasId) =>
                    void run(
                      "Add to canvas",
                      () => externalDataApi.place(selectedSource.id, canvasId),
                      `Added to ${canvases.find((canvas) => canvas.id === canvasId)?.title ?? "the canvas"}.`,
                    )
                  }
                  onSoftDelete={() => void softDeleteSelectedSource()}
                  onRestore={() => void restoreSelectedSource()}
                  onPurge={() => void purgeSelectedSource()}
                />
              ) : null
            }
          />
          {adding && (
            <AddSourceDialog
              isOpen
              connections={sourceCaptureConnections}
              onClose={() => setAdding(false)}
              onCreated={(item) => {
                setAdding(false);
                setSourceId(item.id);
                void refresh().catch((reason) => setError(errorText(reason)));
              }}
              onManageConnections={() => {
                setAdding(false);
                onOpenSettings("connections");
              }}
            />
          )}
          {restoring && selectedSource && (
            <RestoreSourceDialog
              title={selectedSource.title}
              canvases={restoring.canvases}
              onCancel={() => setRestoring(null)}
              onRestore={(putBack) => void finishRestore(putBack)}
            />
          )}
          {actionDialog.element}
        </>
      }
    />
  );
}

function SourceRow({
  source,
  connection,
  selected,
  onSelect,
}: {
  source: SourceItemRecord;
  connection?: DataConnectionRecord;
  selected: boolean;
  onSelect: () => void;
}) {
  const status = sourceStatusInfo(source.state);
  return (
    <VStack
      draggable
      onDragStart={(event) => {
        event.dataTransfer.setData("application/x-agent-canvas-source-item", source.id);
        event.dataTransfer.effectAllowed = "copy";
      }}
    >
      <ListItem
        isSelected={selected}
        onClick={onSelect}
        startContent={<SourceKindIcon kind={source.kind} size={18} />}
        label={
          <Text type="body" weight="medium" maxLines={1}>
            {source.title}
          </Text>
        }
        description={
          <HStack gap={1.5} wrap="wrap" vAlign="center">
            <Text type="supporting" color="secondary">
              {sourceKindLabel(source.kind)} ·
            </Text>
            <HStack gap={1} vAlign="center">
              <ProviderIcon kind={connection?.kind ?? "local-files"} size={13} />
              <Text type="supporting" color="secondary" maxLines={1}>
                {connection?.label ?? "Unknown connection"}
              </Text>
            </HStack>
          </HStack>
        }
        endContent={
          <VStack gap={0.5} hAlign="end">
            <HStack gap={1} vAlign="center">
              <AstryxStatusDot
                variant={sourceToneVariant(status.tone)}
                label={status.label}
                isPulsing={source.state === "capturing"}
              />
              <Text type="supporting" color="secondary">
                {status.label}
              </Text>
            </HStack>
            <Text type="supporting" color="disabled">
              {relativeTime(source.lastSeenAt)}
            </Text>
          </VStack>
        }
      />
    </VStack>
  );
}

function SourceLibraryEmpty({
  hasSources,
  hasConnections,
  onAdd,
  onConnect,
  onClear,
  onlyTrash,
  onShowTrash,
}: {
  onlyTrash: boolean;
  onShowTrash: () => void;
  hasSources: boolean;
  hasConnections: boolean;
  onAdd: () => void;
  onConnect: () => void;
  onClear: () => void;
}) {
  if (hasSources && onlyTrash) {
    return (
      <EmptyState
        title="Only the trash has sources"
        description="Restore one from the trash, or add a new source."
        actions={
          <HStack gap={2}>
            <Button label="Show the trash" variant="secondary" onClick={onShowTrash} />
            <Button label="Add source" variant="primary" onClick={onAdd} />
          </HStack>
        }
      />
    );
  }
  if (hasSources) {
    return (
      <EmptyState
        title="No sources match"
        description="Clear the search and filters to see every source."
        actions={<Button label="Clear filters" variant="secondary" onClick={onClear} />}
      />
    );
  }
  return (
    <EmptyState
      icon={<Icon icon={FileText} size="lg" color="secondary" />}
      title="No sources yet"
      description={
        hasConnections
          ? "Add a file, a Notion page or a data snapshot, and agents and canvases can use it."
          : "Sources come from a connection, like local files or Notion. Set one up first."
      }
      actions={
        <Button
          label={hasConnections ? "Add source" : "Set up a connection"}
          variant="primary"
          icon={<Icon icon={Plus} size="sm" />}
          onClick={hasConnections ? onAdd : onConnect}
        />
      }
    />
  );
}

function RestoreSourceDialog({
  title,
  canvases,
  onCancel,
  onRestore,
}: {
  title: string;
  canvases: number;
  onCancel: () => void;
  onRestore: (putBack: boolean) => void;
}) {
  const [putBack, setPutBack] = useState(true);
  return (
    <AstryxDialog isOpen onOpenChange={(open) => !open && onCancel()} width={480}>
      <Layout
        header={
          <AstryxDialogHeader
            title={`Restore “${title}”`}
            onOpenChange={(open) => !open && onCancel()}
          />
        }
        content={
          <LayoutContent padding={4}>
            <Switch
              label={`Put it back on the ${canvases === 1 ? "canvas" : `${canvases} canvases`} it was on`}
              value={putBack}
              onChange={setPutBack}
            />
          </LayoutContent>
        }
        footer={
          <LayoutFooter>
            <HStack gap={2} width="100%">
              <StackItem size="fill" />
              <Button label="Cancel" variant="ghost" onClick={onCancel} />
              <Button label="Restore" variant="primary" onClick={() => onRestore(putBack)} />
            </HStack>
          </LayoutFooter>
        }
      />
    </AstryxDialog>
  );
}
