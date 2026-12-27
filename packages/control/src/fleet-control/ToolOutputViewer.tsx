import React from "react";
import type { ToolOutputReference, ToolOutputPage } from "@agent-canvas/shared";
import { Button } from "@astryxdesign/core/Button";
import { CodeBlock } from "@astryxdesign/core/CodeBlock";
import { HStack, VStack } from "@astryxdesign/core/Stack";
import { Text } from "@astryxdesign/core/Text";
import { conversationClient } from "../data/client-conversation";

/** Mounting/expanding a tool never downloads its bulk output automatically. */
export function ToolOutputViewer({
  sessionId,
  reference,
  preview,
}: {
  sessionId: string;
  reference: ToolOutputReference;
  preview: string;
}) {
  const [page, setPage] = React.useState<ToolOutputPage>();
  const [cursors, setCursors] = React.useState<(number | undefined)[]>([]);
  const [error, setError] = React.useState("");
  const [loading, setLoading] = React.useState(false);
  const request = React.useRef(0);
  React.useEffect(
    () => () => {
      request.current++;
    },
    [],
  );
  async function load(afterChunk: number | undefined, previous: (number | undefined)[]) {
    const id = ++request.current;
    setLoading(true);
    setError("");
    try {
      const result = await conversationClient.toolOutput(
        sessionId,
        reference.id,
        reference.version,
        afterChunk,
      );
      if (request.current !== id) return;
      setPage(result);
      setCursors([...previous, afterChunk]);
    } catch (failure) {
      if (request.current === id)
        setError(failure instanceof Error ? failure.message : "Output could not be loaded.");
    } finally {
      if (request.current === id) setLoading(false);
    }
  }
  return (
    <VStack gap={2}>
      <CodeBlock
        code={page?.text ?? preview}
        language="plaintext"
        size="sm"
        width="100%"
        title={page ? `Output · page ${cursors.length}` : "Output preview"}
        maxHeight="calc(var(--spacing-12) * 6)"
        isWrapped
        hasCopyButton
      />
      <HStack gap={2} vAlign="center">
        {!page && (
          <Button
            label="View full output"
            size="sm"
            variant="ghost"
            isLoading={loading}
            onClick={() => void load(undefined, [])}
          />
        )}
        {page && (
          <>
            <Button
              label="Previous page"
              size="sm"
              variant="ghost"
              isDisabled={loading || cursors.length < 2}
              onClick={() => void load(cursors.at(-2), cursors.slice(0, -2))}
            />
            <Button
              label="Next page"
              size="sm"
              variant="ghost"
              isDisabled={loading || page.afterChunk === undefined}
              onClick={() => void load(page.afterChunk, cursors)}
            />
            <Button
              label="Show preview"
              size="sm"
              variant="ghost"
              isDisabled={loading}
              onClick={() => {
                request.current++;
                setPage(undefined);
                setCursors([]);
                setError("");
              }}
            />
          </>
        )}
        <Text type="supporting" color="secondary">
          {reference.byteLength.toLocaleString()} bytes
        </Text>
      </HStack>
      {error && (
        <Text type="supporting" role="alert">
          {error}
        </Text>
      )}
    </VStack>
  );
}
