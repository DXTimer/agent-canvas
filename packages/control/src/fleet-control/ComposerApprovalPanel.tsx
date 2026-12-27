import React from "react";
import { QuestionAttachments } from "./QuestionAttachments";
import { Check, X } from "lucide-react";
import { Banner } from "@astryxdesign/core/Banner";
import { Button } from "@astryxdesign/core/Button";
import { Collapsible } from "@astryxdesign/core/Collapsible";
import { CodeBlock } from "@astryxdesign/core/CodeBlock";
import { Divider } from "@astryxdesign/core/Divider";
import { Icon } from "@astryxdesign/core/Icon";
import { HStack, StackItem, VStack } from "@astryxdesign/core/Stack";
import { StatusDot } from "@astryxdesign/core/StatusDot";
import { Heading, Text } from "@astryxdesign/core/Text";
import { TextArea } from "@astryxdesign/core/TextArea";
import { TextInput } from "@astryxdesign/core/TextInput";
import { conversationClient } from "../data/client-conversation";
import { Token } from "@astryxdesign/core/Token";
import { List, ListItem } from "@astryxdesign/core/List";
import type { ApprovalLifecycleRecord } from "@agent-canvas/shared";
import { buildComposerApprovalModel } from "./composer-approval-model";

/* eslint-disable @typescript-eslint/no-explicit-any */

const retainComposerFocus = (event: React.MouseEvent) => event.preventDefault();

function ApprovalPanel({ sel }: { sel: any }) {
  const pending = React.useRef(false);
  const actionId = React.useRef(crypto.randomUUID());
  const [sending, setSending] = React.useState(false);
  const [error, setError] = React.useState("");
  const model = buildComposerApprovalModel({
    pendingApprovals: sel.timeline?.pendingApprovals ?? [],
    pendingUserInputs: [],
  });
  const approval = model.approval;
  const blocked =
    !approval ||
    sel.approvalRecovery?.status !== "ready" ||
    !!sel.approvalRecovery?.blocked?.[approval.approvalId ?? ""];
  React.useEffect(() => {
    if (!blocked) setError("");
  }, [blocked]);
  if (!approval) return null;

  const respond = async (decision: "allow" | "deny", note?: string, choiceId?: string) => {
    if (pending.current || blocked || !approval.approvalId || !approval.bindingId) return;
    pending.current = true;
    setSending(true);
    setError("");
    try {
      await sel.respondToApproval(approval.requestId, decision, note, {
        approvalId: approval.approvalId,
        bindingId: approval.bindingId,
        actionId: actionId.current,
        ...(choiceId ? { choiceId } : {}),
      });
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason));
    } finally {
      pending.current = false;
      setSending(false);
    }
  };

  return (
    <VStack gap={3}>
      {error && (
        <Banner status="warning" title="Approval outcome is unconfirmed" description={error} />
      )}
      <HStack gap={2} vAlign="center" wrap="wrap">
        <StatusDot variant="warning" label="Pending approval" />
        <Text type="label">Approval required</Text>
        <Heading level={6} accessibilityLevel={3} color="secondary">
          {approval.tool}
        </Heading>
        <StackItem size="fill" />
        {approval.count > 1 && (
          <Token label={`${approval.index} of ${approval.count}`} color="gray" size="sm" />
        )}
      </HStack>
      {approval.summary && <Text type="body">{approval.summary}</Text>}
      {approval.detail && approval.detail !== approval.summary && (
        <CodeBlock
          code={approval.detail}
          language="text"
          size="sm"
          width="100%"
          maxHeight={180}
          isWrapped
          hasCopyButton
        />
      )}
      <HStack gap={2} vAlign="center" wrap="wrap">
        {approval.choices?.length ? (
          approval.choices.map((choice) => (
            <StackItem
              key={choice.id}
              data-session-focus={
                choice.decision === "allow" && choice.scope === "once"
                  ? "approval-approve"
                  : undefined
              }
            >
              <Button
                label={choice.label}
                tooltip={`Applies ${choice.scope === "once" ? "once" : choice.scope === "session" ? "for this session" : "always"}`}
                isDisabled={sending || blocked || !approval.approvalId || !approval.bindingId}
                variant={
                  choice.decision === "deny"
                    ? "secondary"
                    : choice.scope === "once"
                      ? "primary"
                      : "secondary"
                }
                size="sm"
                onMouseDown={retainComposerFocus}
                onClick={() => void respond(choice.decision, undefined, choice.id)}
              />
            </StackItem>
          ))
        ) : (
          <>
            <StackItem data-session-focus="approval-approve">
              <Button
                label="Approve"
                isDisabled={sending || blocked || !approval.approvalId || !approval.bindingId}
                variant="primary"
                size="sm"
                icon={<Icon icon={Check} size="sm" />}
                onMouseDown={retainComposerFocus}
                onClick={() => void respond("allow")}
              />
            </StackItem>
            <Button
              label="Deny"
              isDisabled={sending || blocked || !approval.approvalId || !approval.bindingId}
              variant="secondary"
              size="sm"
              icon={<Icon icon={X} size="sm" />}
              onMouseDown={retainComposerFocus}
              onClick={() => void respond("deny")}
            />
          </>
        )}
        {sel.onStop && (
          <Button
            label="Cancel run"
            variant="ghost"
            size="sm"
            isDisabled={sel.stopDisabled}
            onMouseDown={retainComposerFocus}
            onClick={() => sel.onStop()}
          />
        )}
      </HStack>
    </VStack>
  );
}

export function ComposerUserInputPanel({ sel }: { sel: any }) {
  const model = buildComposerApprovalModel({
    pendingApprovals: [],
    pendingUserInputs: sel.timeline?.pendingUserInputs ?? [],
  });
  const userInput = model.userInput;
  const [text, setText] = React.useState("");
  const [attachments, setAttachments] = React.useState<Record<string, string[]>>({});
  const [uploadBusy, setUploadBusy] = React.useState<Record<string, boolean>>({});
  const [answers, setAnswers] = React.useState<Record<string, string[]>>({});
  const [sending, setSending] = React.useState(false);
  const [error, setError] = React.useState("");
  const [answered, setAnswered] = React.useState(false);
  const pending = React.useRef(false);
  const activeId = userInput?.requestId ?? "";
  React.useEffect(() => {
    setText("");
    setAnswers({});
    setAttachments({});
    setUploadBusy({});
    setError("");
    setAnswered(false);
  }, [activeId]);
  if (!userInput || answered) return null;
  const questions = userInput.questions ?? [];
  const ready = questions.length
    ? questions.every((question) => answers[question.id]?.some((answer) => answer.trim()))
    : !!text.trim();
  const submit = async () => {
    if (!ready || Object.values(uploadBusy).some(Boolean) || pending.current) return;
    pending.current = true;
    setSending(true);
    setError("");
    try {
      if (questions.length)
        await conversationClient.answers(sel.id, userInput.requestId, answers, attachments);
      else await sel.respondToUserInput?.(userInput.requestId, text.trim());
      setAnswered(true);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason));
    } finally {
      pending.current = false;
      setSending(false);
    }
  };
  return (
    <VStack gap={3}>
      <HStack gap={2} vAlign="center" wrap="wrap">
        <StatusDot variant="warning" label="Input requested" />
        <Text type="label">
          {userInput.responseMode === "message"
            ? "Question from the agent"
            : "Your input is needed"}
        </Text>
        {userInput.count > 1 && (
          <Token label={`${userInput.index} of ${userInput.count}`} color="gray" size="sm" />
        )}
      </HStack>
      {error && <Banner status="error" title="Answer was not sent" description={error} />}
      {questions.length ? (
        questions.map((question) => (
          <VStack key={`${activeId}:${question.id}`} gap={2}>
            <Heading level={3}>{question.header}</Heading>
            <Text type="body">{question.question}</Text>
            {sel.conversationHistory?.catalog?.capabilities?.questionAttachments && (
              <QuestionAttachments
                sessionId={sel.id}
                questionId={question.id}
                disabled={sending}
                onChange={(ids, busy) => {
                  setAttachments((value) => ({ ...value, [question.id]: ids }));
                  setUploadBusy((value) => ({ ...value, [question.id]: busy }));
                }}
              />
            )}
            <HStack gap={1} wrap="wrap">
              {question.options?.map((option) => (
                <Button
                  key={option.label}
                  label={option.label}
                  tooltip={option.description}
                  variant={answers[question.id]?.includes(option.label) ? "primary" : "secondary"}
                  size="sm"
                  isDisabled={sending}
                  onClick={() =>
                    setAnswers((value) => ({ ...value, [question.id]: [option.label] }))
                  }
                />
              ))}
            </HStack>
            {(!question.options?.length || question.isOther) && (
              <TextInput
                label={
                  question.options?.length ? `Other answer for ${question.header}` : question.header
                }
                type={question.isSecret ? "password" : "text"}
                value={answers[question.id]?.[0] ?? ""}
                isDisabled={sending}
                onChange={(value) =>
                  setAnswers((current) => ({ ...current, [question.id]: [value] }))
                }
              />
            )}
          </VStack>
        ))
      ) : (
        <>
          <Text type="body">{userInput.prompt}</Text>
          <StackItem size="fill" data-session-focus="user-input">
            <TextArea
              label="Answer"
              isLabelHidden
              value={text}
              placeholder="Type your answer…"
              rows={2}
              width="100%"
              onChange={setText}
              onKeyDown={(event) => {
                if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) {
                  event.preventDefault();
                  void submit();
                }
              }}
            />
          </StackItem>
        </>
      )}
      <HStack gap={2} hAlign="end" wrap="wrap">
        {userInput.responseMode === "message" && (
          <Button
            label="Dismiss question"
            variant="ghost"
            size="sm"
            isDisabled={sending}
            onClick={() => {
              if (pending.current) return;
              pending.current = true;
              setSending(true);
              setError("");
              void conversationClient
                .dismissQuestion(sel.id, userInput.requestId)
                .then(() => setAnswered(true))
                .catch((reason) =>
                  setError(reason instanceof Error ? reason.message : String(reason)),
                )
                .finally(() => {
                  pending.current = false;
                  setSending(false);
                });
            }}
          />
        )}
        <Button
          label={sending ? "Sending…" : "Send"}
          variant="primary"
          size="sm"
          isDisabled={!ready || sending || Object.values(uploadBusy).some(Boolean)}
          onClick={() => void submit()}
        />
      </HStack>
    </VStack>
  );
}

export function ComposerApprovalPanel({ sel }: { sel: any }) {
  if (sel.mutationsDisabled) return null;
  if (!sel.capabilities?.structuredApprovals) return null;

  const hasApproval = (sel.timeline?.pendingApprovals ?? []).length > 0;
  const hasUserInput = (sel.timeline?.pendingUserInputs ?? []).length > 0;
  const history: ApprovalLifecycleRecord[] = (sel.timeline?.approvalHistory ?? []).filter(
    (record: ApprovalLifecycleRecord) => record.state !== "pending",
  );
  const legacy: { requestId: string; tool: string }[] = sel.timeline?.unverifiedApprovals ?? [];
  const recovery = sel.approvalRecovery;
  const recoveryNeeded = recovery?.status !== "ready";
  const uncertain = Object.values(recovery?.blocked ?? {}).includes("uncertain");
  if (
    !hasApproval &&
    !hasUserInput &&
    !history.length &&
    !legacy.length &&
    !recoveryNeeded &&
    !uncertain
  )
    return null;

  return (
    <VStack gap={3} padding={3}>
      {recoveryNeeded && (
        <Banner
          status={recovery?.status === "error" ? "error" : "info"}
          title={
            recovery?.status === "error"
              ? "Approval state could not be refreshed"
              : "Loading approval state"
          }
          description={
            recovery?.error ??
            "Approval decisions are read-only until authoritative state is available."
          }
        />
      )}
      {uncertain && (
        <Banner
          status="warning"
          title="Approval delivery may have occurred"
          description="This occurrence is read-only until an authoritative refresh confirms its state. Refreshing does not resend the decision."
        />
      )}
      {(recoveryNeeded || uncertain) && (
        <Button
          label="Retry approval refresh"
          isDisabled={recovery?.status === "loading"}
          onClick={() => void sel.refreshApprovals?.()}
        />
      )}
      {hasApproval && (
        <ApprovalPanel key={`${sel.id}:${sel.timeline.pendingApprovals[0].approvalId}`} sel={sel} />
      )}
      {hasApproval && hasUserInput && <Divider />}
      {hasUserInput && <ComposerUserInputPanel sel={sel} />}
      {!!history.length && (
        <Collapsible
          trigger={`Approval history (${history.length})`}
          defaultIsOpen={false}
          isOpen={history.some((record) => record.state !== "resolved") ? true : undefined}
        >
          <List>
            {history.map((record) => (
              <ListItem
                key={record.approvalId}
                label={`${record.tool} · ${record.requestId}`}
                description={
                  record.state === "resolved"
                    ? `Resolved: ${record.decision} · ${record.resolvedAt}`
                    : record.state === "delivery_unknown"
                      ? "Delivery unknown — automatic retry disabled"
                      : `Unavailable: ${record.reason}`
                }
              />
            ))}
          </List>
        </Collapsible>
      )}
      {!!legacy.length && (
        <Banner
          status="warning"
          title="Historical approvals are not actionable"
          description={`No authoritative lifecycle receipt is available for: ${legacy.map((request) => request.requestId).join(", ")}.`}
        />
      )}
    </VStack>
  );
}
