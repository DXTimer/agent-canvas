import { useRef, useState } from "react";
import { ArrowUpRight, RefreshCw, Trash2, Undo2, Upload, X } from "lucide-react";
import type {
  DataConnectionRecord,
  RequestSourceDerivationRequest,
  SourceItemRecord,
  SourceOriginBindingRecord,
  SourceRevisionContentView,
  SourceRevisionRecord,
} from "@agent-canvas/shared";
import { Banner } from "@astryxdesign/core/Banner";
import { Button } from "@astryxdesign/core/Button";
import { Collapsible } from "@astryxdesign/core/Collapsible";
import { DropdownMenu } from "@astryxdesign/core/DropdownMenu";
import { Icon } from "@astryxdesign/core/Icon";
import { IconButton } from "@astryxdesign/core/IconButton";
import { List, ListItem } from "@astryxdesign/core/List";
import { Selector } from "@astryxdesign/core/Selector";
import { HStack, StackItem, VStack } from "@astryxdesign/core/Stack";
import { StatusDot } from "@astryxdesign/core/StatusDot";
import { Heading, Text } from "@astryxdesign/core/Text";
import { Token } from "@astryxdesign/core/Token";
import type { SourceLifecyclePreview } from "../data/client-external-data";
import { useWorkspaceDialog } from "../dialogs/use-workspace-dialog";
import { buildFilePreviewModel, FilePreviewRenderer } from "../file-preview";
import { WorkspaceInspector } from "./WorkspaceInspector";
import {
  sensitivityLabel,
  sourceKindLabel,
  sourceRefreshRequest,
  sourceStatusInfo,
  trustLabel,
} from "./source-browser-model";
import { formatBytes, relativeTime, SourceKindIcon, sourceToneVariant } from "./source-ui";

const ORIGIN_STATE: Record<SourceOriginBindingRecord["availability"], string> = {
  unverified: "Not checked yet",
  ready: "Found",
  unavailable: "Missing",
  changed: "Changed since it was added",
  error: "Couldn't be checked",
};

export type SourcePageProps = {
  source: SourceItemRecord;
  connection?: DataConnectionRecord;
  revisions: SourceRevisionRecord[];
  origins: SourceOriginBindingRecord[];
  contentView?: SourceRevisionContentView;
  lifecyclePreview?: SourceLifecyclePreview;
  canvases: Array<{ id: string; title: string }>;
  busy: boolean;
  onClose: () => void;
  onRefresh: (request: NonNullable<ReturnType<typeof sourceRefreshRequest>>) => void;
  onRequestDerivation: (request: RequestSourceDerivationRequest) => void;
  onRelink: (origin: SourceOriginBindingRecord, path: string) => void;
  onUploadRevision: (file: File) => void;
  onPlace: (canvasId: string) => void;
  onSoftDelete: () => void;
  onRestore: () => void;
  onPurge: () => void;
};

/**
 * One source, read top down by what people open it for: what it is, its
 * preview, the things to do with it. History, originals and size wait in
 * Details. Identifiers never show; "Copy technical details" covers support.
 */
export function SourcePage(props: SourcePageProps) {
  const { source, connection, revisions, contentView, lifecyclePreview, canvases, busy } = props;
  const status = sourceStatusInfo(source.state);
  const current =
    revisions.find((revision) => revision.id === source.currentRevisionId) ?? revisions[0];
  const refreshRequest = sourceRefreshRequest(source, current);
  const deleted = source.state === "deleted";
  const isUpload = connection?.kind === "uploads";
  const revisionInputRef = useRef<HTMLInputElement>(null);
  const relinkDialog = useWorkspaceDialog();
  const [canvasId, setCanvasId] = useState("");
  const targetCanvas = canvasId || canvases[0]?.id || "";
  const previewModel =
    contentView && contentView.revision.id === source.currentRevisionId
      ? buildFilePreviewModel({
          sourceRevisionId: contentView.revision.id,
          sourceKind: source.kind,
          title: source.title,
          resources: contentView.resources,
          derivations: contentView.derivations,
        })
      : undefined;
  const size = contentView?.resources.reduce((sum, resource) => sum + resource.sizeBytes, 0);
  const onCanvases = (lifecyclePreview?.canvasIds ?? []).map(
    (id) => canvases.find((canvas) => canvas.id === id)?.title ?? "A canvas you can't open here",
  );
  const copyTechnicalDetails = () =>
    void navigator.clipboard?.writeText(
      JSON.stringify(
        {
          sourceId: source.id,
          kind: source.kind,
          state: source.state,
          connectionId: source.connectionId,
          revisionId: source.currentRevisionId,
          contentHash: current?.contentHash,
        },
        null,
        2,
      ),
    );

  return (
    <WorkspaceInspector id="source-detail" onClose={props.onClose} title={`${source.title} source`}>
      <VStack height="100%" gap={0} data-source-page>
        <HStack gap={2} padding={4} vAlign="center">
          <SourceKindIcon kind={source.kind} size={18} />
          <VStack gap={0.5}>
            <Text type="supporting" color="secondary">
              {sourceKindLabel(source.kind)}
              {connection ? ` · ${connection.label}` : ""}
            </Text>
            <Heading level={3}>{source.title}</Heading>
          </VStack>
          <StackItem size="fill" />
          <IconButton
            label="Close source"
            variant="ghost"
            icon={<Icon icon={X} size="sm" />}
            onClick={props.onClose}
          />
        </HStack>
        <StackItem size="fill" isScrollable>
          <VStack gap={5} padding={4}>
            <HStack gap={1.5} wrap="wrap" vAlign="center">
              <StatusDot
                variant={sourceToneVariant(status.tone)}
                label={status.label}
                isPulsing={source.state === "capturing"}
              />
              <Text type="body" weight="medium">
                {status.label}
              </Text>
              <Text type="supporting" color="secondary">
                · updated {relativeTime(source.lastSeenAt)}
              </Text>
              {current && (
                <>
                  <Token label={sensitivityLabel(current.sensitivity)} size="sm" />
                  <Token label={trustLabel(current.trustLevel)} size="sm" />
                </>
              )}
            </HStack>

            {deleted ? (
              <VStack gap={2}>
                <Banner
                  status="warning"
                  title="In trash"
                  description="It's hidden from every canvas. Restore it to use it again, or delete it permanently."
                />
                <HStack gap={2} wrap="wrap">
                  <Button
                    label="Restore"
                    size="sm"
                    variant="secondary"
                    icon={<Icon icon={Undo2} size="sm" />}
                    isDisabled={busy}
                    onClick={props.onRestore}
                  />
                  <Button
                    label="Delete permanently"
                    size="sm"
                    variant="destructive"
                    icon={<Icon icon={Trash2} size="sm" />}
                    isDisabled={busy}
                    onClick={props.onPurge}
                  />
                </HStack>
              </VStack>
            ) : (
              <HStack gap={2} wrap="wrap" vAlign="center">
                {refreshRequest && !isUpload && (
                  <Button
                    label="Update from source"
                    variant={source.state === "stale" ? "primary" : "secondary"}
                    icon={<Icon icon={RefreshCw} size="sm" />}
                    isDisabled={busy}
                    tooltip="Capture the latest version. Earlier versions are kept."
                    onClick={() => props.onRefresh(refreshRequest)}
                  />
                )}
                {isUpload && (
                  <>
                    <Button
                      label="Upload new version"
                      variant="secondary"
                      icon={<Icon icon={Upload} size="sm" />}
                      isDisabled={busy}
                      onClick={() => revisionInputRef.current?.click()}
                    />
                    <input
                      aria-label={`Upload a new version of ${source.title}`}
                      onChange={(event) => {
                        const file = event.currentTarget.files?.[0];
                        if (file) props.onUploadRevision(file);
                        event.currentTarget.value = "";
                      }}
                      ref={revisionInputRef}
                      style={{ display: "none" }}
                      type="file"
                    />
                  </>
                )}
                {source.externalUrl && (
                  <Button
                    label="Open original"
                    variant="ghost"
                    icon={<Icon icon={ArrowUpRight} size="sm" />}
                    href={source.externalUrl}
                    target="_blank"
                    rel="noreferrer"
                  />
                )}
                <StackItem size="fill" />
                <DropdownMenu
                  button={{ label: "More", size: "sm", variant: "ghost" }}
                  items={[
                    { label: "Move to trash", onClick: props.onSoftDelete, isDisabled: busy },
                    { label: "Copy technical details", onClick: copyTechnicalDetails },
                  ]}
                  alignment="end"
                />
              </HStack>
            )}

            {!deleted &&
              (previewModel ? (
                <FilePreviewRenderer
                  model={previewModel}
                  onRequestDerivation={props.onRequestDerivation}
                />
              ) : (
                <Text type="supporting" color="secondary">
                  {source.state === "capturing"
                    ? "Capturing. The preview appears here when it's done."
                    : source.currentRevisionId
                      ? "No preview for this kind of source."
                      : "Nothing captured yet."}
                </Text>
              ))}

            {!deleted && (
              <VStack gap={2}>
                <Heading level={4}>Add to a canvas</Heading>
                {canvases.length ? (
                  <HStack gap={2} vAlign="end">
                    <StackItem size="fill">
                      <Selector
                        label="Canvas"
                        isLabelHidden
                        value={targetCanvas}
                        options={canvases.map((canvas) => ({
                          value: canvas.id,
                          label: canvas.title,
                        }))}
                        onChange={setCanvasId}
                        width="100%"
                      />
                    </StackItem>
                    <Button
                      label="Add to canvas"
                      variant="secondary"
                      isDisabled={!targetCanvas || !source.currentRevisionId || busy}
                      onClick={() => props.onPlace(targetCanvas)}
                    />
                  </HStack>
                ) : (
                  <Text type="supporting" color="secondary">
                    Create a canvas first; you can also drag a source from the list onto one.
                  </Text>
                )}
              </VStack>
            )}

            <Collapsible
              trigger={
                <Text type="label" weight="semibold">
                  Details
                </Text>
              }
              defaultIsOpen={false}
            >
              <VStack gap={4} paddingBlock={2}>
                <List hasDividers density="compact">
                  <ListItem
                    label="On canvases"
                    description={onCanvases.length ? onCanvases.join(", ") : "Not on any canvas"}
                  />
                  {size !== undefined && <ListItem label="Size" endContent={formatBytes(size)} />}
                  {current && (
                    <ListItem
                      label="Agents treat it as"
                      description={`${sensitivityLabel(current.sensitivity)} · ${trustLabel(current.trustLevel)}`}
                    />
                  )}
                </List>

                <VStack gap={1.5}>
                  <Heading level={4}>Versions</Heading>
                  {revisions.length ? (
                    <List hasDividers density="compact">
                      {revisions.map((revision, index) => {
                        const prior = revisions[index + 1];
                        const files = revision.contentManifest.length;
                        const delta = prior ? files - prior.contentManifest.length : undefined;
                        return (
                          <ListItem
                            key={revision.id}
                            label={
                              revision.id === source.currentRevisionId
                                ? "Current version"
                                : `Version ${revisions.length - index}`
                            }
                            description={`${files} file${files === 1 ? "" : "s"}${
                              delta ? ` · ${delta > 0 ? "+" : ""}${delta} since the one before` : ""
                            }`}
                            endContent={
                              <Text type="supporting" color="secondary">
                                {relativeTime(revision.capturedAt)}
                              </Text>
                            }
                          />
                        );
                      })}
                    </List>
                  ) : (
                    <Text type="supporting" color="secondary">
                      No versions captured yet.
                    </Text>
                  )}
                </VStack>

                {props.origins.length > 0 && (
                  <VStack gap={1.5}>
                    <Heading level={4}>Original</Heading>
                    <List hasDividers density="compact">
                      {props.origins.map((origin) => (
                        <ListItem
                          key={origin.id}
                          label={origin.displayHint || "Original file"}
                          description={`${ORIGIN_STATE[origin.availability]}${
                            origin.lastCheckedAt
                              ? ` · checked ${relativeTime(origin.lastCheckedAt)}`
                              : ""
                          }`}
                          endContent={
                            origin.kind === "filesystem_path" ? (
                              <Button
                                label="Point to new location"
                                variant="ghost"
                                size="sm"
                                isDisabled={busy}
                                onClick={async () => {
                                  const path = await relinkDialog.open({
                                    title: "Point to the file's new location",
                                    description:
                                      "If the original moved, enter where it is now. The captured versions stay as they are.",
                                    field: { label: "New path", defaultValue: "" },
                                    confirmLabel: "Use this location",
                                  });
                                  if (path?.trim()) props.onRelink(origin, path.trim());
                                }}
                              />
                            ) : undefined
                          }
                        />
                      ))}
                    </List>
                  </VStack>
                )}

                <Text type="supporting" color="secondary">
                  Moving a source to trash hides it from canvases; you can restore it until it's
                  deleted permanently. Updating keeps every earlier version.
                </Text>
                {deleted && (
                  <HStack>
                    <Button
                      label="Copy technical details"
                      size="sm"
                      variant="ghost"
                      onClick={copyTechnicalDetails}
                    />
                  </HStack>
                )}
              </VStack>
            </Collapsible>
          </VStack>
        </StackItem>
      </VStack>
      {relinkDialog.element}
    </WorkspaceInspector>
  );
}
