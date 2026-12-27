import React from "react";
import { Eraser, FolderX, Layers3, Send, Square, Trash2, X, type LucideIcon } from "lucide-react";
import { Banner } from "@astryxdesign/core/Banner";
import { Button } from "@astryxdesign/core/Button";
import { Center } from "@astryxdesign/core/Center";
import { Divider } from "@astryxdesign/core/Divider";
import { Icon } from "@astryxdesign/core/Icon";
import { List, ListItem } from "@astryxdesign/core/List";
import { LayoutContent } from "@astryxdesign/core/Layout";
import { HStack, StackItem, VStack } from "@astryxdesign/core/Stack";
import { StatusDot } from "@astryxdesign/core/StatusDot";
import { Heading, Text } from "@astryxdesign/core/Text";
import { TextArea } from "@astryxdesign/core/TextArea";
import type { BulkSessionActionResult } from "./bulk-session-actions";

type BulkSessionRow = {
  id: string;
  name: string;
  host: string;
  project: string;
  status: string;
  glyph: string;
  color: string;
};

type BulkSessionsModel = {
  sessions: BulkSessionRow[];
  stoppableCount: number;
  selectedContextCount: number;
  cleanupEligibleCount: number;
  deleteAndCleanupEligibleCount: number;
  onClear: () => void;
  onSendMessage: (text: string) => Promise<BulkSessionActionResult>;
  onStop: () => Promise<BulkSessionActionResult | null>;
  onMarkDoneAndRemove: () => Promise<unknown>;
  onDiscardAndRemove: () => Promise<unknown>;
  onDelete: () => Promise<unknown>;
  onDeleteAndCleanup: () => Promise<unknown>;
};

export function BulkSessionsView({ model }: { model: BulkSessionsModel }) {
  const [message, setMessage] = React.useState("");
  const [busy, setBusy] = React.useState<
    "send" | "stop" | "done-remove" | "discard-remove" | "delete" | "delete-cleanup" | ""
  >("");
  const [result, setResult] = React.useState<{
    tone: "success" | "warning";
    text: string;
  } | null>(null);

  const sendMessage = async () => {
    const trimmed = message.trim();
    if (!trimmed || busy) return;
    setBusy("send");
    setResult(null);
    try {
      const summary = await model.onSendMessage(trimmed);
      setResult(summaryMessage("Message sent", summary));
      if (!summary.failed.length) setMessage("");
    } finally {
      setBusy("");
    }
  };

  const stopSessions = async () => {
    if (!model.stoppableCount || busy) return;
    setBusy("stop");
    setResult(null);
    try {
      const summary = await model.onStop();
      if (summary) setResult(summaryMessage("Stop requested", summary));
    } finally {
      setBusy("");
    }
  };

  const runWorkspaceAction = async (
    action: "done-remove" | "discard-remove" | "delete" | "delete-cleanup",
    callback: () => Promise<unknown>,
  ) => {
    if (busy) return;
    setBusy(action);
    setResult(null);
    try {
      await callback();
    } finally {
      setBusy("");
    }
  };

  return (
    <LayoutContent padding={5} isScrollable>
      <Center axis="horizontal" width="100%">
        <VStack gap={5} width="100%" maxWidth={820}>
          <HStack gap={3} vAlign="start">
            <Icon icon={Layers3} size="lg" />
            <VStack gap={1}>
              <Heading level={2}>{model.sessions.length} sessions selected</Heading>
              <Text type="supporting" color="secondary">
                Actions run independently on every selected session. Partial failures are reported
                here.
              </Text>
            </VStack>
            <StackItem size="fill" />
            <Button
              label="Clear selection"
              variant="ghost"
              size="sm"
              icon={<Icon icon={X} size="sm" />}
              onClick={model.onClear}
            />
          </HStack>

          <List hasDividers density="compact" header="Selected sessions">
            {model.sessions.map((session) => (
              <ListItem
                key={session.id}
                label={session.name}
                description={`${session.host} · ${session.project}`}
                startContent={<Text type="body">{session.glyph}</Text>}
                endContent={<StatusDot variant="neutral" label={session.status} />}
              />
            ))}
          </List>

          <VStack gap={3}>
            <VStack gap={1}>
              <Heading level={3}>Send the same message</Heading>
              <Text type="supporting" color="secondary">
                The message is sent independently to every selected session.
              </Text>
            </VStack>
            <TextArea
              label="Message every selected session"
              isLabelHidden
              value={message}
              onChange={setMessage}
              onKeyDown={(event) => {
                if ((event.metaKey || event.ctrlKey) && event.key === "Enter") void sendMessage();
              }}
              placeholder="Message every selected session…"
              rows={5}
              width="100%"
            />
            <HStack gap={2} vAlign="center">
              <Button
                label="Send to all"
                variant="primary"
                icon={<Icon icon={Send} size="sm" />}
                isLoading={busy === "send"}
                isDisabled={!message.trim() || Boolean(busy)}
                onClick={() => void sendMessage()}
              />
              <Text type="supporting" color="secondary">
                ⌘↵ to send
              </Text>
            </HStack>
          </VStack>

          <Divider />

          <VStack gap={3}>
            <VStack gap={1}>
              <Heading level={3}>Workspace and history</Heading>
              <Text type="supporting" color="secondary">
                Marking done or discarded records your intent. Removing a workspace reclaims its
                managed files; deleting removes Agent Canvas history. Shared, unmanaged, and
                physical repository contexts are retained.
              </Text>
            </VStack>
            <List hasDividers density="compact">
              <WorkspaceActionRow
                icon={Eraser}
                title="Mark done and remove workspaces"
                detail={`${model.cleanupEligibleCount} of ${model.selectedContextCount} managed workspace context${model.selectedContextCount === 1 ? " is" : "s are"} eligible; local changes are protected unless the runs are discarded`}
                label="Done & remove"
                loading={busy === "done-remove"}
                disabled={!model.cleanupEligibleCount || Boolean(busy)}
                onClick={() => void runWorkspaceAction("done-remove", model.onMarkDoneAndRemove)}
              />
              <WorkspaceActionRow
                icon={FolderX}
                title="Discard runs and remove workspaces"
                detail="Explicitly allows removal of uncommitted changes and local-only commits while retaining session history"
                label="Discard & remove"
                loading={busy === "discard-remove"}
                disabled={!model.cleanupEligibleCount || Boolean(busy)}
                onClick={() => void runWorkspaceAction("discard-remove", model.onDiscardAndRemove)}
                strong
              />
              <WorkspaceActionRow
                icon={Trash2}
                title="Delete session records"
                detail="Stops running selections, removes their Agent Canvas records, and leaves every workspace on disk"
                label="Delete"
                loading={busy === "delete"}
                disabled={Boolean(busy)}
                onClick={() => void runWorkspaceAction("delete", model.onDelete)}
              />
              <WorkspaceActionRow
                icon={FolderX}
                title="Delete history and remove workspaces"
                detail={`All ${model.sessions.length} session records can be deleted; dirty files and local-only commits in every one of the ${model.deleteAndCleanupEligibleCount} eligible managed host ${model.deleteAndCleanupEligibleCount === 1 ? "copy" : "copies"} will be permanently discarded`}
                label="Delete & remove"
                loading={busy === "delete-cleanup"}
                disabled={!model.deleteAndCleanupEligibleCount || Boolean(busy)}
                onClick={() => void runWorkspaceAction("delete-cleanup", model.onDeleteAndCleanup)}
                strong
              />
            </List>
          </VStack>

          <List density="compact">
            <ListItem
              label="Stop running sessions"
              description={
                model.stoppableCount
                  ? `${model.stoppableCount} selected session${model.stoppableCount === 1 ? " is" : "s are"} currently stoppable`
                  : "No selected sessions are currently stoppable"
              }
              startContent={
                <StatusDot variant={model.stoppableCount ? "warning" : "neutral"} label="Runtime" />
              }
              endContent={
                <Button
                  label="Stop"
                  variant="destructive"
                  size="sm"
                  icon={<Icon icon={Square} size="sm" />}
                  isLoading={busy === "stop"}
                  isDisabled={!model.stoppableCount || Boolean(busy)}
                  onClick={() => void stopSessions()}
                />
              }
            />
          </List>

          {result && (
            <Banner
              status={result.tone === "success" ? "success" : "warning"}
              title={
                result.tone === "success"
                  ? "Bulk action complete"
                  : "Bulk action partially complete"
              }
              description={result.text}
            />
          )}
        </VStack>
      </Center>
    </LayoutContent>
  );
}

function WorkspaceActionRow({
  icon,
  title,
  detail,
  label,
  loading,
  disabled,
  onClick,
  strong = false,
}: {
  icon: LucideIcon;
  title: string;
  detail: string;
  label: string;
  loading: boolean;
  disabled: boolean;
  onClick: () => void;
  strong?: boolean;
}) {
  return (
    <ListItem
      label={title}
      description={detail}
      startContent={<Icon icon={icon} size="sm" />}
      endContent={
        <Button
          label={label}
          variant={strong ? "destructive" : "secondary"}
          size="sm"
          isLoading={loading}
          isDisabled={disabled}
          onClick={onClick}
        />
      }
    />
  );
}

function summaryMessage(
  verb: string,
  result: BulkSessionActionResult,
): { tone: "success" | "warning"; text: string } {
  if (!result.failed.length) {
    return {
      tone: "success",
      text: `${verb} for ${result.succeeded.length} session${result.succeeded.length === 1 ? "" : "s"}.`,
    };
  }
  return {
    tone: "warning",
    text: `${verb} for ${result.succeeded.length}; ${result.failed.length} failed: ${result.failed
      .map((failure) => failure.message)
      .join(" · ")}`,
  };
}
