import React from "react";
import { Button } from "@astryxdesign/core/Button";
import { HStack, VStack } from "@astryxdesign/core/Stack";
import { Text } from "@astryxdesign/core/Text";
import { conversationClient } from "../data/client-conversation";
import {
  CodeDraftFailure,
  codeDraftAvailable,
  submitCodeDraft,
  waitForCodeDraft,
  type CodeDraft,
  type CodeDraftKind,
  type PendingCodeDraft,
} from "../data/client-code-draft";

export function CodeDraftGenerator({
  sessionId,
  kind,
  draft,
  loadContext,
  onGenerated,
}: {
  sessionId: string;
  kind: CodeDraftKind;
  draft: CodeDraft;
  loadContext: () => Promise<{ revision: string; text: string }>;
  onGenerated: (result: CodeDraft, original: CodeDraft) => void;
}) {
  const key = `agent-canvas.code-draft.${sessionId}.${kind}`;
  const [pending, setPending] = React.useState<PendingCodeDraft>();
  const [available, setAvailable] = React.useState(false);
  const [busy, setBusy] = React.useState(false);
  const [message, setMessage] = React.useState("");
  const controller = React.useRef<AbortController | undefined>(undefined);
  React.useEffect(() => {
    let active = true;
    setPending(undefined);
    setBusy(false);
    setMessage("");
    setAvailable(false);
    try {
      const saved = localStorage.getItem(key);
      if (saved) setPending(JSON.parse(saved) as PendingCodeDraft);
    } catch {
      /* Native submissions remain durable when browser storage is unavailable. */
    }
    const refresh = () => {
      void conversationClient
        .state(sessionId)
        .then((state) => {
          if (active) setAvailable(codeDraftAvailable(state));
        })
        .catch(() => {
          if (active) setAvailable(false);
        });
    };
    refresh();
    const timer = setInterval(refresh, 3000);
    return () => {
      active = false;
      clearInterval(timer);
      controller.current?.abort();
    };
  }, [key, sessionId]);
  const generate = async () => {
    setBusy(true);
    setMessage("");
    controller.current = new AbortController();
    const signal = controller.current.signal;
    try {
      let operation = pending;
      if (!operation) {
        const context = await loadContext();
        if (signal.aborted) return;
        operation = {
          id: crypto.randomUUID(),
          kind,
          revision: context.revision,
          original: { ...draft },
        };
        setPending(operation);
        try {
          localStorage.setItem(key, JSON.stringify(operation));
        } catch {
          /* In-memory identity still prevents duplicate dispatch. */
        }
        await submitCodeDraft(sessionId, operation, context.text);
      }
      const result = await waitForCodeDraft(sessionId, operation, signal);
      if (signal.aborted) return;
      onGenerated(result, operation.original);
      setPending(undefined);
      try {
        localStorage.removeItem(key);
      } catch {
        /* No browser persistence was available. */
      }
      setMessage(
        "Generated text is ready. Fields edited while waiting are preserved; review before submitting.",
      );
    } catch (error) {
      if (!signal.aborted) {
        if (error instanceof CodeDraftFailure && error.definite) {
          setPending(undefined);
          try {
            localStorage.removeItem(key);
          } catch {
            /* In-memory state has cleared. */
          }
        }
        setMessage(error instanceof Error ? error.message : String(error));
      }
    } finally {
      if (!signal.aborted) setBusy(false);
    }
  };
  return (
    <VStack gap={2}>
      <HStack gap={2} wrap="wrap">
        <Button
          size="sm"
          variant="ghost"
          label={
            pending
              ? "Check generation"
              : kind === "commit"
                ? "Generate commit message"
                : "Generate PR text"
          }
          isDisabled={busy || (!pending && !available)}
          onClick={() => {
            void generate();
          }}
        />
        {busy && (
          <Button
            size="sm"
            variant="ghost"
            label="Stop waiting"
            onClick={() => {
              controller.current?.abort();
              setBusy(false);
              setMessage(
                "Stopped waiting. The provider turn remains in the conversation; your draft is unchanged.",
              );
            }}
          />
        )}
      </HStack>
      <Text type="supporting">
        {message ||
          (busy
            ? "Waiting for the selected provider. This generation is visible in the conversation."
            : pending
              ? "A generation is pending. Check it before starting another."
              : available
                ? "Uses the selected session provider and returns editable text."
                : "Generation requires an idle session with structured input support.")}
      </Text>
    </VStack>
  );
}
