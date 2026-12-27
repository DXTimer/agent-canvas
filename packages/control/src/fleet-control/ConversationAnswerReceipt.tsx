import React from "react";
import type { RuntimeUserInputResponse } from "@agent-canvas/shared";
import { ChatMessage, ChatMessageBubble } from "@astryxdesign/core/Chat";
import { Button } from "@astryxdesign/core/Button";
import { HStack, VStack } from "@astryxdesign/core/Stack";
import { Text } from "@astryxdesign/core/Text";
import { Markdown } from "@astryxdesign/core/Markdown";
import { ComposerAttachment } from "./ComposerAttachment";
import { conversationClient } from "../data/client-conversation";

export function ConversationAnswerReceipt({
  sessionId,
  requestId,
  response,
}: {
  sessionId: string;
  requestId: string;
  response: RuntimeUserInputResponse;
}) {
  const [full, setFull] = React.useState<RuntimeUserInputResponse>();
  const [busy, setBusy] = React.useState(false);
  const [error, setError] = React.useState("");
  const receipt = full ?? response;
  return (
    <ChatMessage sender="user" density="compact" aria-label="Your answers">
      <ChatMessageBubble>
        <VStack gap={3}>
          <Text type="supporting" color="secondary">
            Answer submitted
          </Text>
          {receipt.questions.map((question) => (
            <VStack key={question.id} gap={1}>
              <Text type="label">{question.header}</Text>
              <Text type="supporting" color="secondary">
                {question.question}
              </Text>
              {question.isSecret ? (
                <Text type="supporting">Private answer submitted</Text>
              ) : (
                question.answers.map((answer, index) => <Markdown key={index}>{answer}</Markdown>)
              )}
              {question.attachments?.length ? (
                <HStack gap={1} wrap="wrap">
                  {question.attachments.map((attachment, index) => (
                    <ComposerAttachment key={attachment.id ?? index} attachment={attachment} />
                  ))}
                </HStack>
              ) : null}
            </VStack>
          ))}
          {receipt.truncated && (
            <>
              <Text type="supporting">
                Answer preview shortened. The complete response is saved.
              </Text>
              <Button
                label={busy ? "Loading complete answer…" : "Show complete answer"}
                size="sm"
                variant="ghost"
                isDisabled={busy}
                onClick={async () => {
                  setBusy(true);
                  setError("");
                  try {
                    setFull(
                      (await conversationClient.answerReceipt(sessionId, requestId)).response,
                    );
                  } catch (reason) {
                    setError(String(reason));
                  } finally {
                    setBusy(false);
                  }
                }}
              />
            </>
          )}
          {error && <Text role="alert">{error}</Text>}
        </VStack>
      </ChatMessageBubble>
    </ChatMessage>
  );
}
