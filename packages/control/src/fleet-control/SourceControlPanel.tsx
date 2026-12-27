import { StatusNotice } from "../status/StatusCenter";
import React from "react";
import { LocalCommitPanel } from "./LocalCommitPanel";
import { CodeDraftGenerator } from "./CodeDraftGenerator";
import { codeReviewClient } from "../data/client-code-review";
import { Button } from "@astryxdesign/core/Button";
import { CodeBlock } from "@astryxdesign/core/CodeBlock";
import { Collapsible } from "@astryxdesign/core/Collapsible";
import { Layout, LayoutContent } from "@astryxdesign/core/Layout";
import { Link } from "@astryxdesign/core/Link";
import { List, ListItem } from "@astryxdesign/core/List";
import { MultiSelector } from "@astryxdesign/core/MultiSelector";
import { Section } from "@astryxdesign/core/Section";
import { Selector } from "@astryxdesign/core/Selector";
import { HStack, VStack } from "@astryxdesign/core/Stack";
import { Text } from "@astryxdesign/core/Text";
import { TextArea } from "@astryxdesign/core/TextArea";
import { TextInput } from "@astryxdesign/core/TextInput";
import { Token } from "@astryxdesign/core/Token";
import type {
  ConversationContext,
  SourceControlStack,
  SourceControlReaction,
  SourceControlActor,
  SourceControlCheck,
  SourceControlComment,
  SourceControlLabel,
  SourceControlPullRequest,
  SourceControlPullRequestAction,
  SourceControlPullRequestDetail,
} from "@agent-canvas/shared";
import { jsonRequestStatus } from "../data/client-request";
import {
  sourceControlClient as client,
  sourceDiffFiles,
  type LocalGitStatus,
  type RepositoryDetail,
  type SourceMutation,
} from "../data/client-source-control";

export type SourceControlPanelProps = {
  sessionId: string;
  onInsertContext?: (context: ConversationContext) => void;
  fallback?: React.ReactNode;
};
const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error));
const actionLabels: Record<SourceControlPullRequestAction, string> = {
  close: "Close pull request",
  reopen: "Reopen pull request",
  draft: "Convert to draft",
  ready: "Mark ready for review",
  "enable-auto-merge": "Enable auto-merge",
  "disable-auto-merge": "Disable auto-merge",
  revert: "Create revert pull request",
  "approve-workflows": "Approve fork workflows",
};

/** Fits the existing 340–420 px inspector; header stays fixed and details scroll. */
export function SourceControlPanel(props: SourceControlPanelProps) {
  return <SourceControlPanelSession key={props.sessionId} {...props} />;
}
function SourceControlPanelSession({
  sessionId,
  onInsertContext,
  fallback,
}: SourceControlPanelProps) {
  const [repository, setRepository] = React.useState<RepositoryDetail>();
  const [linked, setLinked] = React.useState<SourceControlPullRequest[]>([]);
  const [pulls, setPulls] = React.useState<SourceControlPullRequest[]>([]);
  const [search, setSearch] = React.useState(""),
    [searchApplied, setSearchApplied] = React.useState(""),
    [lookup, setLookup] = React.useState("");
  const [cloneRemote, setCloneRemote] = React.useState(""),
    [cloneName, setCloneName] = React.useState("");
  const [nextPage, setNextPage] = React.useState<number>();
  const [selected, setSelected] = React.useState<SourceControlPullRequestDetail>();
  const [error, setError] = React.useState("");
  const [message, setMessage] = React.useState("");
  const [unavailable, setUnavailable] = React.useState(false);
  const [busy, setBusy] = React.useState(false);
  const [creating, setCreating] = React.useState(false);
  const [pendingOperations, setPendingOperations] = React.useState<SourceMutation[]>([]);
  const busyRef = React.useRef(false),
    alive = React.useRef(true);
  React.useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);
  const load = React.useCallback(async () => {
    const [repo, page, operations, links] = await Promise.all([
      client.repository(sessionId),
      client.list(sessionId),
      client.operations(sessionId),
      client.linked(sessionId).catch(() => ({ linkedPullRequests: [] })),
    ]);
    if (alive.current) {
      if (repo.protocolVersion !== 1) {
        setUnavailable(true);
        setError(
          "This owning daemon does not support review protocol v1. Update it to use source control.",
        );
        return;
      }
      setUnavailable(false);
      setRepository(repo);
      setLinked(links.linkedPullRequests ?? []);
      setPulls(page.items);
      setNextPage(page.nextPage);
      setPendingOperations(
        operations.operations.filter(
          (operation) => operation.state === "uncertain" || operation.state === "pending",
        ),
      );
    }
  }, [sessionId]);
  React.useEffect(() => {
    void load().catch((reason: unknown) => {
      if (alive.current) {
        setError(errorText(reason));
        setUnavailable(jsonRequestStatus(reason) === 404);
      }
    });
  }, [load]);
  const perform = async (operation: () => Promise<void>) => {
    if (busyRef.current) return;
    busyRef.current = true;
    setBusy(true);
    setError("");
    setMessage("");
    try {
      await operation();
    } catch (reason) {
      if (alive.current) {
        setError(errorText(reason));
        const operations = await client.operations(sessionId).catch(() => undefined);
        if (alive.current && operations)
          setPendingOperations(
            operations.operations.filter(
              (operation) => operation.state === "uncertain" || operation.state === "pending",
            ),
          );
      }
    } finally {
      busyRef.current = false;
      if (alive.current) setBusy(false);
    }
  };
  const open = (number: number) =>
    perform(async () => {
      const detail = await client.detail(sessionId, number);
      if (alive.current) {
        setSelected(detail);
        setCreating(false);
      }
    });
  return (
    <Layout
      height="fill"
      header={
        <Section padding={3} dividers={["bottom"]}>
          <HStack gap={2} wrap="wrap" vAlign="center">
            {selected || creating ? (
              <Button
                size="sm"
                variant="ghost"
                label="All pull requests"
                onClick={() => {
                  setSelected(undefined);
                  setCreating(false);
                  setMessage("");
                }}
              />
            ) : (
              <Text type="label">Pull requests</Text>
            )}
            <Button
              size="sm"
              variant="ghost"
              label="Refresh"
              isDisabled={busy}
              onClick={() => {
                void perform(async () => {
                  await load();
                  if (selected)
                    setSelected(await client.detail(sessionId, selected.pullRequest.number));
                });
              }}
            />
            {!selected && !creating && repository?.capabilities.createPullRequest && (
              <Button
                size="sm"
                label="Create pull request"
                isDisabled={busy}
                onClick={() => setCreating(true)}
              />
            )}
          </HStack>
        </Section>
      }
      content={
        <LayoutContent padding={0} label="Source control">
          <VStack gap={3}>
            {error && (
              <StatusNotice
                source="Source control"
                status="error"
                title="Source control action failed"
                description={error}
              />
            )}
            {message && <StatusNotice source="Source control" status="info" title={message} />}
            {!!pendingOperations.length && (
              <Section padding={3} dividers={["bottom"]}>
                <VStack gap={2}>
                  <Text type="label">Awaiting provider confirmation</Text>
                  <Text type="supporting">
                    These requests may have been applied. Repeating them is blocked until their
                    outcome is known.
                  </Text>
                  <List density="compact">
                    {pendingOperations.map((operation) => (
                      <ListItem
                        key={operation.id}
                        label={operation.route}
                        description={operation.id}
                        endContent={
                          <Button
                            label="Check outcome"
                            size="sm"
                            isDisabled={busy}
                            onClick={() => {
                              void perform(async () => {
                                await client.reconcile(sessionId, operation.id);
                                setPendingOperations((items) =>
                                  items.filter((item) => item.id !== operation.id),
                                );
                                setMessage("The provider confirmed the operation's result.");
                              });
                            }}
                          />
                        }
                      />
                    ))}
                  </List>
                </VStack>
              </Section>
            )}
            {!selected && repository?.protocolVersion === 1 && (
              <LocalCommitPanel sessionId={sessionId} />
            )}
            {!selected && linked.length > 0 && (
              <Section padding={3}>
                <Text type="label">Linked to this session</Text>
                <List density="compact" hasDividers>
                  {linked.map((pr) => (
                    <ListItem
                      key={`${pr.repository.host}:${pr.repository.repository}:${pr.number}`}
                      label={`#${pr.number} ${pr.title}`}
                      description={pr.repository.repository}
                      endContent={
                        <Link href={pr.url} isExternalLink>
                          Open
                        </Link>
                      }
                    />
                  ))}
                </List>
              </Section>
            )}
            {unavailable && fallback ? (
              fallback
            ) : selected ? (
              <PullRequestDetail
                key={`${selected.pullRequest.number}:${selected.pullRequest.headSha}`}
                sessionId={sessionId}
                detail={selected}
                busy={busy}
                perform={perform}
                onRefresh={setSelected}
                onMessage={setMessage}
                onInsertContext={onInsertContext}
              />
            ) : creating && repository ? (
              <CreatePullRequest
                sessionId={sessionId}
                repository={repository}
                busy={busy}
                perform={perform}
                onCreated={setSelected}
                onMessage={setMessage}
                onInsertContext={onInsertContext}
              />
            ) : (
              <>
                {repository && (
                  <Section padding={3}>
                    <VStack gap={2}>
                      <HStack gap={2}>
                        <TextInput
                          label="Pull request number"
                          value={lookup}
                          onChange={setLookup}
                        />
                        <Button
                          label="Open number"
                          size="sm"
                          isDisabled={busy || !/^[1-9]\d*$/.test(lookup)}
                          onClick={() => {
                            void open(Number(lookup));
                          }}
                        />
                      </HStack>
                      {repository.capabilities.search && (
                        <>
                          <TextInput
                            label="Search pull requests"
                            value={search}
                            onChange={setSearch}
                          />
                          <Button
                            label="Search"
                            size="sm"
                            isDisabled={busy}
                            onClick={() => {
                              void perform(async () => {
                                const page = await client.list(sessionId, 1, search);
                                setPulls(page.items);
                                setNextPage(page.nextPage);
                                setSearchApplied(search);
                              });
                            }}
                          />
                        </>
                      )}
                      <Collapsible
                        trigger={<Text type="label">Clone a repository</Text>}
                        defaultIsOpen={false}
                      >
                        <VStack gap={2}>
                          <TextInput
                            label="Repository HTTPS URL"
                            value={cloneRemote}
                            onChange={setCloneRemote}
                          />
                          <TextInput
                            label="New workspace name"
                            value={cloneName}
                            onChange={setCloneName}
                          />
                          <Button
                            label="Clone"
                            size="sm"
                            isDisabled={busy || !cloneRemote || !cloneName}
                            onClick={() => {
                              void perform(async () => {
                                const result = await client.clone(
                                  sessionId,
                                  cloneRemote,
                                  cloneName,
                                );
                                setMessage(`Repository cloned on the owning host: ${result.path}`);
                              });
                            }}
                          />
                        </VStack>
                      </Collapsible>
                    </VStack>
                  </Section>
                )}
                {repository && (
                  <Section padding={3}>
                    <VStack gap={1}>
                      <Text type="label">
                        {repository.name || repository.repository.repository}
                      </Text>
                      <Text type="supporting">{repository.repository.host}</Text>
                    </VStack>
                  </Section>
                )}
                <List density="compact" hasDividers>
                  {pulls.map((pull) => (
                    <ListItem
                      key={pull.number}
                      label={`#${pull.number} ${pull.title}`}
                      description={`${pull.headRef} → ${pull.baseRef}`}
                      endContent={
                        <Token
                          size="sm"
                          label={pull.draft ? "Draft" : pull.state}
                          color={
                            pull.state === "merged"
                              ? "purple"
                              : pull.state === "open"
                                ? "green"
                                : "gray"
                          }
                        />
                      }
                      isDisabled={busy}
                      onClick={() => {
                        void open(pull.number);
                      }}
                    />
                  ))}
                </List>
                {repository && pulls.length === 0 && (
                  <Section padding={3}>
                    <Text type="supporting">No pull requests found.</Text>
                  </Section>
                )}
                {nextPage && (
                  <Section padding={3}>
                    <Button
                      label="Load more pull requests"
                      size="sm"
                      isDisabled={busy}
                      onClick={() => {
                        void perform(async () => {
                          const page = await client.list(sessionId, nextPage, searchApplied);
                          setPulls((current) => [
                            ...current,
                            ...page.items.filter(
                              (item) => !current.some((old) => old.number === item.number),
                            ),
                          ]);
                          setNextPage(page.nextPage);
                        });
                      }}
                    />
                  </Section>
                )}
              </>
            )}
          </VStack>
        </LayoutContent>
      }
    />
  );
}

type DetailProps = {
  sessionId: string;
  detail: SourceControlPullRequestDetail;
  busy: boolean;
  perform: (operation: () => Promise<void>) => Promise<void>;
  onRefresh: (detail: SourceControlPullRequestDetail) => void;
  onMessage: (message: string) => void;
  onInsertContext?: (context: ConversationContext) => void;
};
function PullRequestDetail({
  sessionId,
  detail,
  busy,
  perform,
  onRefresh,
  onMessage,
  onInsertContext,
}: DetailProps) {
  const { pullRequest: pr, capabilities: caps } = detail;
  const [tab, setTab] = React.useState("overview"),
    [title, setTitle] = React.useState(pr.title),
    [description, setDescription] = React.useState(pr.body);
  const [patch, setPatch] = React.useState(""),
    [truncated, setTruncated] = React.useState(false),
    [selectedPath, setSelectedPath] = React.useState("");
  const [checks, setChecks] = React.useState<SourceControlCheck[]>([]),
    [comments, setComments] = React.useState<SourceControlComment[]>([]),
    [commentPage, setCommentPage] = React.useState<number>();
  const [viewed, setViewed] = React.useState<string[]>([]),
    [review, setReview] = React.useState(""),
    [inlineLine, setInlineLine] = React.useState(""),
    [inlineSide, setInlineSide] = React.useState("new");
  const [mergeMethod, setMergeMethod] = React.useState<"merge" | "squash" | "rebase">(
    caps.mergeMethods[0] ?? "merge",
  );
  const [reviewers, setReviewers] = React.useState<SourceControlActor[]>([]),
    [reviewer, setReviewer] = React.useState("");
  const [labels, setLabels] = React.useState<SourceControlLabel[]>([]),
    [label, setLabel] = React.useState<string[]>([]);
  const [replyParent, setReplyParent] = React.useState(""),
    [replyText, setReplyText] = React.useState("");
  const [stack, setStack] = React.useState<SourceControlStack | null>();
  const [editCommentId, setEditCommentId] = React.useState(""),
    [editCommentText, setEditCommentText] = React.useState("");
  const [reactionGroups, setReactionGroups] = React.useState<SourceControlReaction[]>([]);
  const [commentsTruncated, setCommentsTruncated] = React.useState(false);
  const [reactionTarget, setReactionTarget] = React.useState<string | null>(null),
    [reaction, setReaction] = React.useState("+1");
  const loadReactions = (id: string) => {
    setReactionTarget(id);
    setReactionGroups([]);
    void perform(async () =>
      setReactionGroups((await client.reactions(sessionId, pr.number, id || undefined)).items),
    );
  };
  const files = React.useMemo(() => sourceDiffFiles(patch), [patch]);
  const currentFile = files.find((file) => file.path === selectedPath) ?? files[0];
  const refresh = async () => onRefresh(await client.detail(sessionId, pr.number));
  const context = (text?: string): ConversationContext => ({
    id: `pr:${pr.repository.kind}:${pr.repository.host}:${pr.repository.repository}:${pr.number}:${pr.headSha}`,
    kind: "pull_request",
    label: `#${pr.number} ${pr.title}`,
    url: pr.url,
    revision: pr.headSha,
    text:
      text ?? `${pr.title}\n${pr.body}\nBase: ${pr.baseRef}\nHead: ${pr.headRef} (${pr.headSha})`,
  });
  const loadTab = (next: string) => {
    setTab(next);
    void perform(async () => {
      if (next === "code") {
        const result = await client.diff(sessionId, pr.number, pr.headSha);
        setPatch(result.patch);
        setTruncated(result.truncated);
        setViewed((await client.viewed(sessionId, pr.number, pr.headSha)).paths);
      } else if (next === "checks") setChecks((await client.checks(sessionId, pr.number)).items);
      else if (next === "discussion") {
        const result = await client.comments(sessionId, pr.number);
        setComments(result.items);
        setCommentsTruncated(Boolean(result.truncated));
        setCommentPage(result.nextPage);
      }
    });
  };
  const reviewInput = (verdict?: "approve" | "request-changes") => ({
    body: verdict && ["gitlab", "bitbucket"].includes(pr.repository.kind) ? "" : review,
    expectedHeadSha: pr.headSha,
    ...(verdict ? { verdict } : {}),
    ...(!verdict && inlineLine && currentFile
      ? {
          inline: {
            path: currentFile.path,
            line: Number(inlineLine),
            side: inlineSide as "old" | "new",
          },
        }
      : {}),
  });
  const actions = caps.actions.filter((action) =>
    action === "revert"
      ? pr.state === "merged"
      : action === "approve-workflows"
        ? pr.state === "open"
        : action === "draft"
          ? !pr.draft && pr.state === "open"
          : action === "ready"
            ? pr.draft && pr.state === "open"
            : action === "close"
              ? pr.state === "open"
              : action === "reopen"
                ? pr.state === "closed"
                : pr.state === "open" && !pr.draft,
  );
  return (
    <VStack gap={3}>
      <Section padding={3}>
        <VStack gap={2}>
          <Text type="label">
            #{pr.number} {pr.title}
          </Text>
          <HStack gap={2} wrap="wrap">
            <Token
              label={pr.draft ? "Draft" : pr.state}
              size="sm"
              color={pr.state === "merged" ? "purple" : "gray"}
            />
            <Text type="supporting">
              {pr.headRef} → {pr.baseRef}
            </Text>
          </HStack>
          <Text type="code">{pr.headSha.slice(0, 12)}</Text>
          <HStack gap={2} wrap="wrap">
            <Link href={pr.url} isExternalLink>
              Open on {pr.repository.host}
            </Link>
            <Button
              size="sm"
              variant="ghost"
              label="Link to session"
              isDisabled={busy}
              onClick={() => {
                void perform(async () => {
                  await client.link(sessionId, pr.number, pr.headSha);
                  onMessage("Pull request linked to this session.");
                });
              }}
            />
            {onInsertContext && (
              <Button
                size="sm"
                variant="ghost"
                label="Attach to conversation"
                onClick={() => onInsertContext(context())}
              />
            )}
          </HStack>
          <Selector
            label="Pull request section"
            size="sm"
            isLabelHidden
            value={tab}
            onChange={loadTab}
            options={[
              { value: "overview", label: "Overview" },
              ...(caps.diff ? [{ value: "code", label: "Code" }] : []),
              ...(caps.checks ? [{ value: "checks", label: "Checks" }] : []),
              { value: "discussion", label: "Discussion" },
            ]}
            isDisabled={busy}
          />
        </VStack>
      </Section>
      {tab === "overview" && (
        <Section padding={3}>
          <VStack gap={3}>
            <Text type="body">{pr.body || "No description."}</Text>
            {caps.editMetadata && (
              <Collapsible
                defaultIsOpen={false}
                trigger={<Text type="label">Edit title and description</Text>}
              >
                <VStack gap={2}>
                  <TextInput label="Title" value={title} onChange={setTitle} />
                  <TextArea
                    label="Description"
                    value={description}
                    onChange={setDescription}
                    rows={5}
                  />
                  <Button
                    label="Save metadata"
                    size="sm"
                    isDisabled={busy || !title.trim()}
                    onClick={() => {
                      void perform(async () => {
                        onRefresh(
                          await client.metadata(sessionId, pr.number, {
                            title,
                            body: description,
                            expectedHeadSha: pr.headSha,
                          }),
                        );
                        onMessage("Pull request metadata updated.");
                      });
                    }}
                  />
                </VStack>
              </Collapsible>
            )}
            {caps.requestReviewers && (
              <Collapsible
                defaultIsOpen={false}
                trigger={<Text type="label">Request a reviewer</Text>}
              >
                <VStack gap={2}>
                  {caps.reviewerCandidates && (
                    <Button
                      label="Load repository reviewers"
                      size="sm"
                      isDisabled={busy}
                      onClick={() => {
                        void perform(async () =>
                          setReviewers((await client.reviewers(sessionId)).items),
                        );
                      }}
                    />
                  )}
                  {reviewers.length ? (
                    <Selector
                      label="Reviewer"
                      value={reviewer}
                      onChange={setReviewer}
                      hasSearch
                      options={reviewers.map((actor) => ({ value: actor.id, label: actor.name }))}
                    />
                  ) : (
                    <TextInput
                      label="Reviewer user ID or login"
                      value={reviewer}
                      onChange={setReviewer}
                    />
                  )}
                  <Button
                    label="Request review"
                    size="sm"
                    isDisabled={busy || !reviewer.trim()}
                    onClick={() => {
                      void perform(async () => {
                        await client.requestReviewers(sessionId, pr.number, [reviewer], pr.headSha);
                        onMessage("Review requested.");
                      });
                    }}
                  />
                  <Button
                    label="Remove review request"
                    size="sm"
                    variant="ghost"
                    isDisabled={busy || !reviewer.trim()}
                    onClick={() => {
                      void perform(async () => {
                        await client.requestReviewers(
                          sessionId,
                          pr.number,
                          [reviewer],
                          pr.headSha,
                          true,
                        );
                        onMessage("Review request removed.");
                      });
                    }}
                  />
                </VStack>
              </Collapsible>
            )}
            {caps.labels && (
              <Collapsible defaultIsOpen={false} trigger={<Text type="label">Set labels</Text>}>
                <VStack gap={2}>
                  <Button
                    label="Load labels"
                    size="sm"
                    isDisabled={busy}
                    onClick={() => {
                      void perform(async () => setLabels((await client.labels(sessionId)).items));
                    }}
                  />
                  <MultiSelector
                    label="Replacement labels"
                    placeholder="Choose labels"
                    value={label}
                    onChange={setLabel}
                    hasSearch
                    options={labels.map((item) => ({
                      value: ["forgejo", "gitea"].includes(pr.repository.kind)
                        ? item.id
                        : item.name,
                      label: item.name,
                    }))}
                  />
                  <Text type="supporting">
                    Replaces the current labels with the selected labels. An empty selection clears
                    labels.
                  </Text>
                  <Button
                    label="Replace labels"
                    size="sm"
                    isDisabled={busy || labels.length === 0}
                    onClick={() => {
                      void perform(async () => {
                        await client.setLabels(sessionId, pr.number, label, pr.headSha);
                        onMessage("Labels updated.");
                      });
                    }}
                  />
                </VStack>
              </Collapsible>
            )}
            {!!actions.length && (
              <Collapsible
                defaultIsOpen={false}
                trigger={<Text type="label">Pull request actions</Text>}
              >
                <HStack gap={2} wrap="wrap">
                  {actions.map((action) => (
                    <Button
                      key={action}
                      label={actionLabels[action]}
                      size="sm"
                      isDisabled={busy}
                      onClick={() => {
                        void perform(async () => {
                          onRefresh(await client.action(sessionId, pr.number, action, pr.headSha));
                          onMessage("Pull request refreshed after the action.");
                        });
                      }}
                    />
                  ))}
                </HStack>
              </Collapsible>
            )}
            {pr.state === "open" && !pr.draft && !!caps.mergeMethods.length && (
              <Collapsible
                defaultIsOpen={false}
                trigger={<Text type="label">Merge pull request</Text>}
              >
                <VStack gap={2}>
                  <Selector
                    label="Merge method"
                    value={mergeMethod}
                    onChange={(value) => setMergeMethod(value as typeof mergeMethod)}
                    options={caps.mergeMethods.map((method) => ({
                      value: method,
                      label:
                        method === "squash"
                          ? "Squash"
                          : method === "rebase"
                            ? "Rebase"
                            : "Merge commit",
                    }))}
                  />
                  <Text type="supporting">
                    Merge #{pr.number} at {pr.headSha.slice(0, 12)} into {pr.baseRef}.
                  </Text>
                  <Button
                    label={`Merge #${pr.number}`}
                    variant="primary"
                    isDisabled={busy}
                    onClick={() => {
                      void perform(async () => {
                        const result = await client.merge(
                          sessionId,
                          pr.number,
                          mergeMethod,
                          pr.headSha,
                        );
                        onRefresh(result);
                        onMessage(
                          result.pullRequest.state === "merged"
                            ? "Pull request merged."
                            : "The host accepted the request; refresh to check completion.",
                        );
                      });
                    }}
                  />
                </VStack>
              </Collapsible>
            )}
          </VStack>
        </Section>
      )}
      {tab === "code" && (
        <VStack gap={2}>
          {truncated && (
            <Section padding={3}>
              <Text type="supporting">
                The provider returned a partial diff. Open the pull request on its host to inspect
                the remaining changes.
              </Text>
            </Section>
          )}
          <Section padding={3}>
            <Text type="supporting">
              {caps.viewedFiles === "host"
                ? "Viewed files sync with your GitHub account."
                : "Viewed files are saved on this environment for the reviewed revision."}
            </Text>
          </Section>
          <List density="compact" hasDividers>
            {files.map((file) => (
              <ListItem
                key={file.path}
                label={file.path}
                isSelected={currentFile?.path === file.path}
                onClick={() => setSelectedPath(file.path)}
                endContent={
                  viewed.includes(file.path) ? (
                    <Token label="Viewed" size="sm" color="green" />
                  ) : undefined
                }
              />
            ))}
          </List>
          {currentFile && (
            <>
              <Section padding={3}>
                <HStack gap={2} wrap="wrap">
                  <Button
                    size="sm"
                    label={viewed.includes(currentFile.path) ? "Mark unviewed" : "Mark viewed"}
                    isDisabled={busy}
                    onClick={() => {
                      void perform(async () =>
                        setViewed(
                          (
                            await client.markViewed(
                              sessionId,
                              pr.number,
                              currentFile.path,
                              !viewed.includes(currentFile.path),
                              pr.headSha,
                            )
                          ).paths,
                        ),
                      );
                    }}
                  />
                  {onInsertContext && (
                    <Button
                      size="sm"
                      variant="ghost"
                      label="Discuss this diff"
                      onClick={() =>
                        onInsertContext({
                          ...context(currentFile.patch.slice(0, 30_000)),
                          id: `${context().id}:${currentFile.path}`,
                          kind: "review",
                          path: currentFile.path,
                          label: `#${pr.number} ${currentFile.path}`,
                        })
                      }
                    />
                  )}
                </HStack>
              </Section>
              <CodeBlock
                code={currentFile.patch}
                language="diff"
                title={currentFile.path}
                container="section"
                size="sm"
                width="100%"
                maxHeight="calc(var(--spacing-10) * 10)"
              />
            </>
          )}
          {!files.length && (
            <Section padding={3}>
              <Text type="supporting">No patch content loaded.</Text>
            </Section>
          )}
        </VStack>
      )}
      {tab === "checks" && (
        <List density="compact" hasDividers>
          {checks.length ? (
            checks.map((check, index) => (
              <ListItem
                key={`${check.name}:${index}`}
                label={check.name}
                endContent={
                  <Token
                    size="sm"
                    label={check.state}
                    color={
                      check.state === "success"
                        ? "green"
                        : check.state === "failure"
                          ? "red"
                          : "gray"
                    }
                  />
                }
                href={check.url}
                target="_blank"
              />
            ))
          ) : (
            <ListItem label="No checks reported" />
          )}
        </List>
      )}
      {tab === "discussion" && (
        <Section padding={3}>
          <VStack gap={3}>
            <List density="compact" hasDividers>
              {comments.map((comment) => (
                <ListItem
                  key={`${comment.commentKind}:${comment.id}`}
                  label={comment.author || "Comment"}
                  description={
                    <VStack gap={2}>
                      <Text type="body">{comment.body}</Text>
                      <HStack gap={1} wrap="wrap">
                        {caps.replies && comment.replyParentId && (
                          <Button
                            size="sm"
                            variant="ghost"
                            label="Reply"
                            onClick={() => setReplyParent(comment.replyParentId!)}
                          />
                        )}
                        {caps.resolveThreads && comment.threadId && (
                          <Button
                            size="sm"
                            variant="ghost"
                            label={comment.resolved ? "Reopen thread" : "Resolve thread"}
                            isDisabled={busy}
                            onClick={() => {
                              void perform(async () => {
                                await client.resolveThread(
                                  sessionId,
                                  pr.number,
                                  comment.threadId!,
                                  !comment.resolved,
                                  pr.headSha,
                                );
                                setComments((await client.comments(sessionId, pr.number)).items);
                              });
                            }}
                          />
                        )}
                        {caps.editComments && comment.editId && (
                          <Button
                            size="sm"
                            variant="ghost"
                            label="Edit comment"
                            isDisabled={busy}
                            onClick={() => {
                              setEditCommentId(comment.editId!);
                              setEditCommentText(comment.body);
                            }}
                          />
                        )}
                        {caps.reactions && comment.reactionSubjectId && (
                          <Button
                            size="sm"
                            variant="ghost"
                            label="React"
                            onClick={() => loadReactions(comment.reactionSubjectId!)}
                          />
                        )}
                      </HStack>
                    </VStack>
                  }
                />
              ))}
            </List>
            {commentsTruncated && (
              <Text type="supporting">
                Some review history exceeds the display limit. Open the pull request on its host for
                the complete discussion.
              </Text>
            )}
            {commentPage && (
              <Button
                label="More comments"
                size="sm"
                isDisabled={busy}
                onClick={() => {
                  void perform(async () => {
                    const page = await client.comments(sessionId, pr.number, commentPage);
                    setComments((current) => [...current, ...page.items]);
                    setCommentPage(page.nextPage);
                  });
                }}
              />
            )}
            {replyParent && (
              <VStack gap={2}>
                <TextArea label="Reply" value={replyText} onChange={setReplyText} />
                <HStack gap={2}>
                  <Button
                    label="Send reply"
                    size="sm"
                    isDisabled={busy || !replyText.trim()}
                    onClick={() => {
                      void perform(async () => {
                        await client.reply(
                          sessionId,
                          pr.number,
                          replyParent,
                          replyText,
                          pr.headSha,
                        );
                        setReplyText("");
                        setReplyParent("");
                        setComments((await client.comments(sessionId, pr.number)).items);
                        onMessage("Reply sent.");
                      });
                    }}
                  />
                  <Button
                    label="Cancel reply"
                    size="sm"
                    variant="ghost"
                    onClick={() => setReplyParent("")}
                  />
                </HStack>
              </VStack>
            )}
          </VStack>
        </Section>
      )}
      {caps.stacks && (
        <Section padding={3}>
          <VStack gap={2}>
            <Button
              label="Load GitHub stack"
              variant="ghost"
              size="sm"
              isDisabled={busy}
              onClick={() => {
                void perform(async () =>
                  setStack((await client.stack(sessionId, pr.number)).stack),
                );
              }}
            />
            {stack === null && (
              <Text type="supporting">This pull request is not part of a native GitHub stack.</Text>
            )}
            {stack && (
              <>
                <Text type="label">
                  Stack #{stack.number} · base {stack.base}
                </Text>
                <List density="compact" hasDividers>
                  {stack.layers.map((layer) => (
                    <ListItem
                      key={layer.number}
                      label={`#${layer.number} ${layer.title}`}
                      description={`${layer.headRef} · ${layer.headSha.slice(0, 12)}`}
                      endContent={<Token label={layer.draft ? "Draft" : layer.state} size="sm" />}
                    />
                  ))}
                </List>
                <Text type="supporting">
                  Layers are listed from base to top. Rebasing updates remote branches; earlier
                  layers remain updated if a later layer fails.
                </Text>
                <HStack gap={2} wrap="wrap">
                  {stack.layers.at(-1)?.number === pr.number && (
                    <Button
                      label="Rebase stack"
                      size="sm"
                      isDisabled={busy}
                      onClick={() => {
                        void perform(async () => {
                          const result = await client.stackAction(sessionId, pr.number, {
                            stackNumber: stack.number,
                            action: "rebase",
                            expectedHeadSha: pr.headSha,
                            expectedStackHeads: stack.layers
                              .filter((layer) => layer.state !== "merged")
                              .map(({ number, headSha }) => ({ number, headSha })),
                          });
                          setStack(result.stack);
                          onMessage(`Stack ${result.status}.`);
                          await refresh();
                        });
                      }}
                    />
                  )}
                  <Button
                    label="Merge stack through this PR"
                    size="sm"
                    variant="ghost"
                    isDisabled={busy || pr.state !== "open"}
                    onClick={() => {
                      void perform(async () => {
                        const layers = stack.layers
                          .slice(
                            0,
                            stack.layers.findIndex((layer) => layer.number === pr.number) + 1,
                          )
                          .filter((layer) => layer.state !== "merged");
                        const result = await client.stackAction(sessionId, pr.number, {
                          stackNumber: stack.number,
                          action: "merge",
                          mergeMethod,
                          expectedHeadSha: pr.headSha,
                          expectedStackHeads: layers.map(({ number, headSha }) => ({
                            number,
                            headSha,
                          })),
                        });
                        setStack(result.stack);
                        onMessage(`Stack ${result.status}.`);
                        await refresh();
                      });
                    }}
                  />
                </HStack>
              </>
            )}
          </VStack>
        </Section>
      )}
      {editCommentId && (
        <Section padding={3}>
          <VStack gap={2}>
            <TextArea label="Edit comment" value={editCommentText} onChange={setEditCommentText} />
            <HStack gap={2}>
              <Button
                size="sm"
                label="Save comment"
                isDisabled={busy || !editCommentText.trim()}
                onClick={() => {
                  void perform(async () => {
                    await client.editComment(
                      sessionId,
                      pr.number,
                      editCommentId,
                      editCommentText,
                      pr.headSha,
                    );
                    setEditCommentId("");
                    setComments((await client.comments(sessionId, pr.number)).items);
                    onMessage("Comment updated.");
                  });
                }}
              />
              <Button
                size="sm"
                variant="ghost"
                label="Cancel editing"
                onClick={() => setEditCommentId("")}
              />
            </HStack>
          </VStack>
        </Section>
      )}
      {caps.updateMethods?.length > 0 && pr.state === "open" && (
        <Section padding={3}>
          <VStack gap={2}>
            <Text type="supporting">Update this pull request branch from {pr.baseRef}.</Text>
            <HStack gap={2} wrap="wrap">
              {caps.updateMethods.map((method) => (
                <Button
                  key={method}
                  size="sm"
                  variant="ghost"
                  label={`Update with ${method}`}
                  isDisabled={busy}
                  onClick={() => {
                    void perform(async () => {
                      onRefresh(
                        await client.updateBranch(sessionId, pr.number, method, pr.headSha),
                      );
                      onMessage(
                        "Branch contains the reviewed target revision. Refresh to inspect its current state.",
                      );
                    });
                  }}
                />
              ))}
            </HStack>
          </VStack>
        </Section>
      )}
      {caps.reactions && (
        <Section padding={3}>
          <VStack gap={2}>
            <Button
              label="React to pull request"
              variant="ghost"
              size="sm"
              onClick={() => loadReactions("")}
            />
            {reactionTarget !== null && (
              <>
                <Text type="supporting">
                  {reactionTarget
                    ? "Reaction to selected comment"
                    : "Reaction to this pull request"}
                </Text>
                <HStack gap={2} wrap="wrap">
                  {reactionGroups.map((group) => (
                    <Token
                      key={group.content}
                      label={`${group.content} ${group.count}${group.viewerHasReacted ? " · you" : ""}`}
                      size="sm"
                    />
                  ))}
                </HStack>
                <Selector
                  label="Reaction"
                  value={reaction}
                  onChange={setReaction}
                  options={[
                    { value: "+1", label: "Thumbs up" },
                    { value: "-1", label: "Thumbs down" },
                    { value: "laugh", label: "Laugh" },
                    { value: "hooray", label: "Celebrate" },
                    { value: "heart", label: "Heart" },
                    { value: "rocket", label: "Rocket" },
                    { value: "eyes", label: "Eyes" },
                    { value: "confused", label: "Confused" },
                  ]}
                />
                <HStack gap={2} wrap="wrap">
                  {[true, false].map((reacted) => (
                    <Button
                      key={String(reacted)}
                      label={reacted ? "Add my reaction" : "Remove my reaction"}
                      size="sm"
                      variant="ghost"
                      isDisabled={busy}
                      onClick={() => {
                        void perform(async () => {
                          await client.reaction(
                            sessionId,
                            pr.number,
                            reaction,
                            reacted,
                            pr.headSha,
                            reactionTarget || undefined,
                          );
                          onMessage(reacted ? "Reaction added." : "Reaction removed.");
                          setReactionTarget(null);
                        });
                      }}
                    />
                  ))}
                </HStack>
              </>
            )}
          </VStack>
        </Section>
      )}
      {caps.comment && (
        <Section padding={3} dividers={["top"]}>
          <VStack gap={2}>
            <TextArea
              label="Review comment"
              value={review}
              onChange={setReview}
              placeholder="Leave feedback on this revision"
              rows={3}
            />
            {tab === "code" && caps.inlineComment && currentFile && (
              <HStack gap={2} wrap="wrap">
                <TextInput
                  label="File line (optional)"
                  value={inlineLine}
                  onChange={setInlineLine}
                />
                <Selector
                  label="Side"
                  value={inlineSide}
                  onChange={setInlineSide}
                  options={[
                    { value: "old", label: "Old" },
                    { value: "new", label: "New" },
                  ]}
                />
              </HStack>
            )}
            <HStack gap={2} wrap="wrap">
              <Button
                label="Post comment"
                size="sm"
                isDisabled={busy || !review.trim()}
                onClick={() => {
                  void perform(async () => {
                    await client.review(sessionId, pr.number, reviewInput());
                    setReview("");
                    setInlineLine("");
                    onMessage("Comment posted on the reviewed revision.");
                  });
                }}
              />
              {caps.reviewVerdicts.map((verdict) => (
                <Button
                  key={verdict}
                  label={verdict === "approve" ? "Approve" : "Request changes"}
                  size="sm"
                  isDisabled={busy || pr.state !== "open"}
                  onClick={() => {
                    void perform(async () => {
                      await client.review(sessionId, pr.number, reviewInput(verdict));
                      onMessage(
                        verdict === "approve" ? "Approval submitted." : "Changes requested.",
                      );
                      await refresh();
                    });
                  }}
                />
              ))}
            </HStack>
          </VStack>
        </Section>
      )}
    </VStack>
  );
}

function CreatePullRequest({
  sessionId,
  repository,
  busy,
  perform,
  onCreated,
  onMessage,
}: {
  sessionId: string;
  repository: RepositoryDetail;
  busy: boolean;
  perform: DetailProps["perform"];
  onCreated: DetailProps["onRefresh"];
  onMessage: DetailProps["onMessage"];
  onInsertContext?: DetailProps["onInsertContext"];
}) {
  const [status, setStatus] = React.useState<LocalGitStatus>(),
    [title, setTitle] = React.useState(""),
    [body, setBody] = React.useState(""),
    [branch, setBranch] = React.useState(""),
    [base, setBase] = React.useState(repository.defaultBranch || "main"),
    [draft, setDraft] = React.useState("ready");
  React.useEffect(() => {
    let active = true;
    void client
      .gitStatus(sessionId)
      .then((result) => {
        if (active) {
          setStatus(result);
          setBranch(result.branch ?? "");
        }
      })
      .catch((error: unknown) => {
        if (active) onMessage(errorText(error));
      });
    return () => {
      active = false;
    };
  }, [sessionId, onMessage]);
  const valid = Boolean(
    status && status.headSha !== "unborn" && branch.trim() && base.trim() && title.trim(),
  );
  return (
    <Section padding={3}>
      <VStack gap={3}>
        <Text type="label">Create a pull request</Text>
        <TextInput label="Source branch" value={branch} onChange={setBranch} />
        <TextInput label="Target branch" value={base} onChange={setBase} />
        <TextInput label="Title" value={title} onChange={setTitle} />
        <TextArea label="Description" value={body} onChange={setBody} rows={5} />
        {["github", "gitlab", "azure-devops"].includes(repository.repository.kind) && (
          <Selector
            label="Initial state"
            value={draft}
            onChange={setDraft}
            options={[
              { value: "ready", label: "Ready for review" },
              { value: "draft", label: "Draft" },
            ]}
          />
        )}
        {status && (
          <Text type="supporting">
            Publish commit {status.headSha.slice(0, 12)}. Uncommitted files are excluded.
          </Text>
        )}
        {status && (
          <CodeDraftGenerator
            sessionId={sessionId}
            kind="pull-request"
            draft={{ title, body }}
            loadContext={async () => {
              const current = await client.gitStatus(sessionId);
              if (current.branch !== branch.trim())
                throw new Error(
                  "Check out the source branch before generating its pull request text.",
                );
              setStatus(current);
              const { snapshot } = await codeReviewClient.diff(sessionId, {
                scope: "branch",
                baseRef: base,
              });
              if (!snapshot.files.length)
                throw new Error(
                  "No committed branch changes are available for a pull request description.",
                );
              if (snapshot.truncated)
                throw new Error(
                  "The diff is truncated. Narrow the changes before generating a description.",
                );
              return {
                revision: snapshot.id,
                text: JSON.stringify({
                  source: branch,
                  target: base,
                  head: snapshot.headCommit,
                  files: snapshot.files,
                }),
              };
            }}
            onGenerated={(result, original) => {
              setTitle((current) => (current === original.title ? result.title : current));
              setBody((current) => (current === original.body ? result.body : current));
            }}
          />
        )}
        <HStack gap={2} wrap="wrap">
          <Button
            label="Publish branch"
            size="sm"
            isDisabled={busy || !status || status.headSha === "unborn" || !branch.trim()}
            onClick={() => {
              void perform(async () => {
                await client.publish(sessionId, branch, status!.headSha);
                onMessage(`Published ${branch} at ${status!.headSha.slice(0, 12)}.`);
              });
            }}
          />
          <Button
            label="Create pull request"
            variant="primary"
            size="sm"
            isDisabled={busy || !valid}
            onClick={() => {
              void perform(async () => {
                const result = await client.create(sessionId, {
                  title,
                  body,
                  headRef: branch,
                  baseRef: base,
                  expectedHeadSha: status!.headSha,
                  draft: draft === "draft",
                });
                onCreated(result);
                onMessage(`Created pull request #${result.pullRequest.number}.`);
              });
            }}
          />
        </HStack>
      </VStack>
    </Section>
  );
}
