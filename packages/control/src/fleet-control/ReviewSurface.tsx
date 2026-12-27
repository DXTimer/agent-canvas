import { LocalCommitPanel } from "./LocalCommitPanel";
import React from "react";
import { ReviewCodeView } from "./ReviewCodeView";
import { Banner } from "@astryxdesign/core/Banner";
import { Button } from "@astryxdesign/core/Button";
import { Selector } from "@astryxdesign/core/Selector";
import { TextInput } from "@astryxdesign/core/TextInput";
import { TextArea } from "@astryxdesign/core/TextArea";
import { HStack, StackItem, VStack } from "@astryxdesign/core/Stack";
import { Text } from "@astryxdesign/core/Text";
import { Token } from "@astryxdesign/core/Token";
import { IconButton } from "@astryxdesign/core/IconButton";
import { Icon } from "@astryxdesign/core/Icon";
import { EmptyState } from "@astryxdesign/core/EmptyState";
import { Section } from "@astryxdesign/core/Section";
import { Skeleton } from "@astryxdesign/core/Skeleton";
import { Collapsible } from "@astryxdesign/core/Collapsible";
import { RefreshCw, FileCheck2, MessageSquare, X } from "lucide-react";
import type {
  ReviewCheckpoint,
  ReviewLineComment,
  ReviewScope,
  ReviewSnapshot,
} from "@agent-canvas/shared";
import { codeReviewClient } from "../data/client-code-review";
import { jsonRequestStatus } from "../data/client-request";
import { attachComposerContext } from "./composer-context-bridge";
import { reviewCommentContext } from "./review-diff-model";

type SelectedLine = { path: string; side: "old" | "new"; line: number };
export function ReviewSurface({
  sessionId,
  fallback,
  disabled = false,
}: {
  sessionId: string;
  fallback: React.ReactNode;
  disabled?: boolean;
}) {
  const [scope, setScope] = React.useState<ReviewScope>("working-tree");
  const [baseRef, setBaseRef] = React.useState("");
  const [checkpoints, setCheckpoints] = React.useState<ReviewCheckpoint[]>([]);
  const [turnId, setTurnId] = React.useState("");
  const [snapshot, setSnapshot] = React.useState<ReviewSnapshot>();
  const [comments, setComments] = React.useState<ReviewLineComment[]>([]);
  const [selectedPath, setSelectedPath] = React.useState("");
  const [selectedLine, setSelectedLine] = React.useState<SelectedLine>();
  const [body, setBody] = React.useState("");
  const [error, setError] = React.useState("");
  const [notice, setNotice] = React.useState("");
  const [loading, setLoading] = React.useState(false);
  const [saving, setSaving] = React.useState(false);
  const [unavailable, setUnavailable] = React.useState(false);
  const [confirmRestore, setConfirmRestore] = React.useState(false);
  const request = React.useRef(0);
  const turns = [
    ...new Set(
      checkpoints
        .filter((checkpoint) => checkpoint.phase === "after")
        .map((checkpoint) => checkpoint.turnId),
    ),
  ];
  const effectiveTurn = turnId || turns.at(-1) || "";
  const before = checkpoints.find(
    (checkpoint) => checkpoint.turnId === effectiveTurn && checkpoint.phase === "before",
  );
  const after = checkpoints.find(
    (checkpoint) => checkpoint.turnId === effectiveTurn && checkpoint.phase === "after",
  );
  React.useEffect(() => {
    let disposed = false;
    void codeReviewClient
      .checkpoints(sessionId)
      .then((value) => {
        if (!disposed) setCheckpoints(value.checkpoints);
      })
      .catch(() => undefined);
    return () => {
      disposed = true;
    };
  }, [sessionId]);
  const load = React.useCallback(async () => {
    if (scope === "turn" && (!before || !after)) return;
    const generation = ++request.current;
    setLoading(true);
    setError("");
    setNotice("");
    setConfirmRestore(false);
    try {
      const value = await codeReviewClient.diff(sessionId, {
        scope,
        ...(scope === "branch" && baseRef.trim() ? { baseRef: baseRef.trim() } : {}),
        ...(scope === "turn"
          ? { beforeCheckpointId: before!.id, afterCheckpointId: after!.id }
          : {}),
      });
      if (generation !== request.current) return;
      setSnapshot(value.snapshot);
      setSelectedLine(undefined);
      setBody("");
      const saved = await codeReviewClient.comments(sessionId, value.snapshot.id);
      if (generation === request.current) setComments(saved.comments);
    } catch (reason) {
      if (generation === request.current) {
        if (jsonRequestStatus(reason) === 404) setUnavailable(true);
        else setError(String(reason));
      }
    } finally {
      if (generation === request.current) setLoading(false);
    }
  }, [sessionId, scope, baseRef, before, after]);
  React.useEffect(() => {
    void load();
    return () => {
      request.current += 1;
    };
  }, [load]);
  const file = snapshot?.files.find((item) => item.path === selectedPath) ?? snapshot?.files[0];
  const save = async () => {
    if (!snapshot || !selectedLine || !body.trim() || saving) return;
    setSaving(true);
    setError("");
    try {
      const { comment } = await codeReviewClient.comment(sessionId, {
        snapshotId: snapshot.id,
        ...selectedLine,
        body: body.trim(),
      });
      setComments((value) => [...value, comment]);
      attachComposerContext(sessionId, reviewCommentContext(snapshot, comment));
      setBody("");
      setSelectedLine(undefined);
      setNotice("Review comment added to your message.");
    } catch (reason) {
      setError(String(reason));
    } finally {
      setSaving(false);
    }
  };
  const restore = async () => {
    if (!snapshot || !before || saving || disabled) return;
    setSaving(true);
    setError("");
    try {
      await codeReviewClient.restore(sessionId, before.id, snapshot.worktreeTree);
      await load();
      setNotice("Workspace restored. A backup checkpoint was saved.");
    } catch (reason) {
      setError(String(reason));
    } finally {
      setSaving(false);
      setConfirmRestore(false);
    }
  };
  if (unavailable) return <>{fallback}</>;
  return (
    <VStack gap={0} height="100%" style={{ minHeight: 0, minWidth: 0 }}>
      <Section padding={3} paddingBlock={2} dividers={["bottom"]}>
        <VStack gap={2}>
          <HStack gap={1} wrap="wrap" vAlign="center">
            <Selector
              label="Review scope"
              isLabelHidden
              size="sm"
              variant="ghost"
              value={scope}
              options={[
                { value: "working-tree", label: "Working changes" },
                { value: "branch", label: "Branch changes" },
                { value: "turn", label: "Turn changes" },
              ]}
              onChange={(value) => {
                setScope(value as ReviewScope);
                setSnapshot(undefined);
              }}
            />
            <StackItem size="fill" />
            <IconButton
              label="Refresh review"
              tooltip="Refresh review"
              icon={<Icon icon={RefreshCw} size="sm" />}
              size="sm"
              variant="ghost"
              isLoading={loading}
              onClick={() => {
                void codeReviewClient
                  .checkpoints(sessionId)
                  .then((value) => setCheckpoints(value.checkpoints));
                void load();
              }}
            />
          </HStack>
          {scope === "branch" && (
            <TextInput
              label="Base branch"
              placeholder="Repository default"
              value={baseRef}
              onChange={setBaseRef}
              size="sm"
            />
          )}
          {scope === "turn" && (
            <Selector
              label="Turn"
              size="sm"
              value={effectiveTurn}
              options={turns.map((id, index) => ({
                value: id,
                label: `Turn ${index + 1} · ${id.slice(0, 8)}`,
              }))}
              isDisabled={!turns.length}
              disabledMessage="Turn checkpoints have not been captured yet"
              onChange={setTurnId}
            />
          )}
          {snapshot && (
            <HStack gap={2} vAlign="center" wrap="wrap">
              <Text type="supporting" weight="medium">
                {snapshot.files.length} {snapshot.files.length === 1 ? "file" : "files"} changed
              </Text>
              <StackItem size="fill" />
              <Token
                label={`+${snapshot.files.reduce((total, item) => total + item.additions, 0)}`}
                color="green"
                size="sm"
              />
              <Token
                label={`−${snapshot.files.reduce((total, item) => total + item.deletions, 0)}`}
                color="red"
                size="sm"
              />
            </HStack>
          )}
          {error && <Banner status="error" title="Review action failed" description={error} />}
          {notice && (
            <Text type="supporting" color="accent">
              {notice}
            </Text>
          )}
          {snapshot?.truncated && (
            <Banner
              status="warning"
              title="This review is truncated"
              description="Only the returned changes are available for line comments."
            />
          )}
          {!!snapshot?.files.length && (
            <Selector
              label="Changed file"
              isLabelHidden
              value={file?.path}
              hasSearch
              size="sm"
              options={snapshot.files.map((item) => ({
                value: item.path,
                label: item.path,
              }))}
              onChange={(value) => {
                setSelectedPath(value);
                setSelectedLine(undefined);
              }}
            />
          )}
        </VStack>
      </Section>
      {snapshot && !disabled && <LocalCommitPanel key={sessionId} sessionId={sessionId} />}
      {file ? (
        <ReviewCodeView
          key={`${snapshot?.id}:${file.path}`}
          file={file}
          selected={selectedLine}
          onSelect={(line) => {
            setSelectedLine({ path: file.path, side: line.side!, line: line.line! });
            setBody("");
          }}
        />
      ) : loading ? (
        <VStack gap={3} padding={3} role="status" aria-label="Loading changes" style={{ flex: 1 }}>
          <Text type="supporting">Loading changes…</Text>
          {["65%", "90%", "75%", "55%"].map((width, index) => (
            <Skeleton
              key={width}
              width={width}
              height="var(--spacing-3)"
              radius={1}
              index={index}
            />
          ))}
        </VStack>
      ) : (
        <VStack padding={4} style={{ flex: 1 }}>
          <EmptyState
            isCompact
            icon={<Icon icon={FileCheck2} size="lg" />}
            title={
              error
                ? "Changes unavailable"
                : scope === "turn" && !turns.length
                  ? "No captured turns yet"
                  : "No changes to review"
            }
            description={
              error
                ? "Refresh to load this revision again."
                : scope === "turn" && !turns.length
                  ? "Turn changes appear once a captured turn finishes."
                  : "Changes in this revision will appear here. Refresh after editing a file."
            }
          />
        </VStack>
      )}
      {selectedLine && (
        <Section padding={3} variant="muted" dividers={["top"]}>
          <VStack gap={2}>
            <HStack gap={2} vAlign="center">
              <Icon icon={MessageSquare} size="sm" />
              <Text type="label">Line comment</Text>
              <StackItem size="fill" />
              <IconButton
                label="Cancel comment"
                tooltip="Cancel comment"
                icon={<Icon icon={X} size="sm" />}
                size="sm"
                variant="ghost"
                onClick={() => setSelectedLine(undefined)}
              />
            </HStack>
            <Text type="supporting" maxLines={2}>
              {selectedLine.path}:{selectedLine.line} · {selectedLine.side} side
            </Text>
            <TextArea
              label="Review comment"
              value={body}
              onChange={setBody}
              rows={3}
              placeholder="Describe the change you want…"
            />
            <HStack gap={2} vAlign="center">
              <StackItem size="fill">
                <Text type="supporting">Pinned to this revision</Text>
              </StackItem>
              <Button
                label="Add to message"
                variant="primary"
                size="sm"
                isDisabled={!body.trim() || saving || disabled}
                onClick={() => void save()}
              />
            </HStack>
          </VStack>
        </Section>
      )}
      {!!comments.length && (
        <Section padding={3} paddingBlock={2} dividers={["top"]}>
          <Collapsible
            defaultIsOpen={false}
            trigger={
              <Text type="supporting" weight="medium">
                Saved comments · {comments.length}
              </Text>
            }
          >
            <VStack gap={1} style={{ maxHeight: "calc(var(--spacing-12) * 4)", overflowY: "auto" }}>
              {comments.map((comment) => (
                <Button
                  key={comment.id}
                  label={`${comment.path}:${comment.line} · ${comment.body.slice(0, 70)}`}
                  tooltip="Add this saved comment to your message"
                  variant="ghost"
                  size="sm"
                  onClick={() =>
                    snapshot &&
                    attachComposerContext(sessionId, reviewCommentContext(snapshot, comment))
                  }
                />
              ))}
            </VStack>
          </Collapsible>
        </Section>
      )}
      {scope === "turn" && before && snapshot && (
        <VStack gap={1} padding={2}>
          {confirmRestore ? (
            <>
              <Banner
                status="warning"
                title="Restore workspace to before this turn?"
                description="The daemon will refuse if this reviewed workspace changed. Current files are backed up first."
              />
              <HStack gap={1}>
                <Button
                  label="Restore checkpoint"
                  variant="destructive"
                  size="sm"
                  isDisabled={saving || disabled}
                  onClick={() => void restore()}
                />
                <Button
                  label="Keep changes"
                  variant="ghost"
                  size="sm"
                  onClick={() => setConfirmRestore(false)}
                />
              </HStack>
            </>
          ) : (
            <Button
              label="Revert this turn’s workspace changes…"
              variant="ghost"
              size="sm"
              isDisabled={disabled || loading || saving}
              onClick={() => setConfirmRestore(true)}
            />
          )}
        </VStack>
      )}
    </VStack>
  );
}
