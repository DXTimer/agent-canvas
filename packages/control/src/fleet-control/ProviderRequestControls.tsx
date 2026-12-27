import { useRef, useState } from "react";
import type { PendingProviderRequest } from "@agent-canvas/shared";
import { Banner } from "@astryxdesign/core/Banner";
import { Button } from "@astryxdesign/core/Button";
import { CodeBlock } from "@astryxdesign/core/CodeBlock";
import { Collapsible } from "@astryxdesign/core/Collapsible";
import { HStack, StackItem, VStack } from "@astryxdesign/core/Stack";
import { Heading, Text } from "@astryxdesign/core/Text";
import { TextArea } from "@astryxdesign/core/TextArea";
import { describeApprovalDetail, formatApprovalDetail } from "./composer-approval-model";

export function providerRequestIdentity(request: PendingProviderRequest) {
  return JSON.stringify([
    request.target.hostId,
    request.target.sessionId,
    request.target.providerInstanceId,
    request.event.type,
    request.event.requestId,
  ]);
}

export function ProviderRequestControls({
  request,
  disabled,
  onRespond,
}: {
  request: PendingProviderRequest;
  disabled?: boolean;
  onRespond: (request: PendingProviderRequest, answer: string) => Promise<boolean>;
}) {
  const [reviewedVersion, setReviewedVersion] = useState(request.target.token);
  const versionChanged = reviewedVersion !== request.target.token;
  disabled = disabled || versionChanged;
  const [text, setText] = useState("");
  const [answers, setAnswers] = useState<Record<string, string>>({});
  const answerFor = (id: string) => (Object.hasOwn(answers, id) ? answers[id]! : "");
  const [busy, setBusy] = useState(false);
  const submitting = useRef(false);
  const { event, target } = request;
  const questions = event.type === "user_input_request" ? event.questions : undefined;
  const multipleQuestions = questions && questions.length > 1 ? questions : null;
  async function submit(answer: string) {
    if (submitting.current || disabled) return;
    submitting.current = true;
    setBusy(true);
    try {
      if (await onRespond(request, answer)) {
        setText("");
        setAnswers({});
      }
    } finally {
      submitting.current = false;
      setBusy(false);
    }
  }
  return (
    <VStack
      gap={2}
      data-root-action-id={providerRequestIdentity(request)}
      data-root-action-active={!disabled && !busy}
      tabIndex={-1}
      style={{ overflowWrap: "anywhere" }}
    >
      <Heading level={4}>
        {event.type === "approval_request"
          ? approvalHeadline(event.tool)
          : "The agent needs your input"}
      </Heading>
      {event.type === "approval_request" ? (
        <>
          <Text type="supporting" color="secondary">
            {event.tool}
          </Text>
          {/* A detail with no readable summary would only repeat the JSON below. */}
          {!describeApprovalDetail(event.detail).startsWith("{") && (
            <Text>{describeApprovalDetail(event.detail)}</Text>
          )}
          <Collapsible trigger="Request details" defaultIsOpen={false}>
            <VStack gap={1}>
              <Text type="supporting" color="secondary">
                Host {target.hostId} · Session {target.sessionId} · Provider{" "}
                {target.providerInstanceId} · Request {event.requestId}
              </Text>
              <CodeBlock
                code={formatApprovalDetail(event.detail)}
                title="Full provider request"
                language="json"
                size="sm"
                width="100%"
                container="section"
                maxHeight="calc(var(--spacing-10) * 6)"
                isWrapped
              />
            </VStack>
          </Collapsible>
          <Text type="supporting">
            Applies to this request only. No persistent approval rule is added.
          </Text>
          <HStack gap={2} wrap="wrap">
            <StackItem data-session-focus="approval-approve">
              <Button
                label="Approve"
                size="sm"
                isDisabled={disabled || busy}
                onClick={() => void submit("allow")}
              />
            </StackItem>
            <Button
              label="Deny"
              variant="destructive"
              size="sm"
              isDisabled={disabled || busy}
              onClick={() => void submit("deny")}
            />
          </HStack>
        </>
      ) : (
        <>
          {!multipleQuestions && <Text>{event.prompt}</Text>}
          {multipleQuestions ? (
            multipleQuestions.map((question) => (
              <VStack key={question.id} gap={1}>
                <TextArea
                  label={question.question}
                  value={answerFor(question.id)}
                  onChange={(answer) =>
                    setAnswers((current) => ({ ...current, [question.id]: answer }))
                  }
                  rows={3}
                  width="100%"
                  isDisabled={busy}
                />
                {question.options?.map((option) => (
                  <Text key={option.label} type="supporting">
                    {option.label}: {option.description}
                  </Text>
                ))}
              </VStack>
            ))
          ) : (
            <>
              {questions?.[0]?.options?.map((option) => (
                <Text key={option.label} type="supporting">
                  {option.label}: {option.description}
                </Text>
              ))}
              <StackItem data-session-focus="user-input">
                <TextArea
                  label="Worker answer"
                  value={text}
                  onChange={setText}
                  rows={3}
                  width="100%"
                  isDisabled={busy}
                />
              </StackItem>
            </>
          )}
          <Button
            label="Send answer"
            size="sm"
            isDisabled={
              disabled ||
              busy ||
              (multipleQuestions
                ? multipleQuestions.some((question) => !answerFor(question.id).trim())
                : !text.trim())
            }
            onClick={() =>
              void submit(
                multipleQuestions
                  ? JSON.stringify(
                      Object.fromEntries(
                        multipleQuestions.map((question) => [
                          question.id,
                          answerFor(question.id).trim(),
                        ]),
                      ),
                    )
                  : text.trim(),
              )
            }
          />
        </>
      )}
      {disabled && (
        <Banner
          status="warning"
          title="Request needs refreshing"
          description="The live request could not be checked. Your draft is retained; reconnect or refresh before responding."
        />
      )}
      {versionChanged && (
        <Button
          label="Review updated request"
          size="sm"
          onClick={() => setReviewedVersion(request.target.token)}
        />
      )}
      {busy && <Text role="status">Sending response...</Text>}
    </VStack>
  );
}

/** What the agent is asking to do, in words, from the provider's tool name. */
function approvalHeadline(tool: string) {
  const name = tool.toLowerCase();
  if (/patch|edit|write|file/.test(name)) return "The agent wants to change files";
  if (/exec|shell|command|bash|run/.test(name)) return "The agent wants to run a command";
  if (/fetch|web|network|http/.test(name)) return "The agent wants network access";
  return `The agent wants to use ${tool}`;
}
