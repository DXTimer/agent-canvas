import React from "react";
import type { ConversationLimits, StructuredTurnInput } from "@agent-canvas/shared";
import { VStack, HStack } from "@astryxdesign/core/Stack";
import { Button } from "@astryxdesign/core/Button";
import { Text } from "@astryxdesign/core/Text";
import { TextInput } from "@astryxdesign/core/TextInput";
import { Selector } from "@astryxdesign/core/Selector";
import { conversationClient } from "../data/client-conversation";
import { editComposerPrompt } from "./composer-context-bridge";

function providerUsageRows(value: unknown): { label: string; detail: string }[] {
  const rows: { label: string; detail: string }[] = [];
  const visit = (input: unknown, path: string, depth = 0) => {
    if (!input || typeof input !== "object" || depth > 5) return;
    const record = input as Record<string, unknown>;
    if (typeof record.usedPercent === "number") {
      const remaining = Math.max(0, Math.min(100, 100 - record.usedPercent));
      const minutes =
        typeof record.windowDurationMins === "number" ? record.windowDurationMins : undefined;
      const resets =
        typeof record.resetsAt === "number"
          ? new Date(record.resetsAt * 1000).toLocaleString()
          : undefined;
      rows.push({
        label: minutes
          ? `${minutes >= 1440 ? `${minutes / 1440} day` : `${minutes / 60} hour`} limit`
          : path,
        detail: `${remaining}% remaining${resets ? ` · Resets ${resets}` : ""}`,
      });
      return;
    }
    for (const [key, child] of Object.entries(record)) {
      if (["email", "planType"].includes(key) && typeof child === "string")
        rows.push({ label: key === "email" ? "Account" : "Plan", detail: child });
      else if (child && typeof child === "object") visit(child, key, depth + 1);
    }
  };
  visit(value, "Usage");
  return rows;
}

export function RewindPrompt({
  sessionId,
  text,
  input,
  turns,
  expectedTurnId,
}: {
  sessionId: string;
  text: string;
  input?: StructuredTurnInput;
  turns: number;
  expectedTurnId: string;
}) {
  const [confirm, setConfirm] = React.useState(false);
  const [busy, setBusy] = React.useState(false);
  const [error, setError] = React.useState("");
  return (
    <VStack gap={1}>
      {!confirm ? (
        <Button label="Edit prompt" variant="ghost" size="sm" onClick={() => setConfirm(true)} />
      ) : (
        <>
          <Text type="supporting">
            Rewind {turns} conversation {turns === 1 ? "turn" : "turns"} and edit this prompt. Files
            remain as they are. Your current draft will be stashed.
          </Text>
          <HStack gap={1}>
            <Button
              label={busy ? "Rewinding…" : "Rewind and edit"}
              variant="secondary"
              size="sm"
              isDisabled={busy}
              onClick={async () => {
                setBusy(true);
                setError("");
                try {
                  await conversationClient.rewind(sessionId, turns, expectedTurnId);
                  editComposerPrompt(sessionId, input ?? text);
                  setConfirm(false);
                } catch (reason) {
                  setError(String(reason));
                } finally {
                  setBusy(false);
                }
              }}
            />
            <Button
              label="Cancel"
              variant="ghost"
              size="sm"
              isDisabled={busy}
              onClick={() => setConfirm(false)}
            />
          </HStack>
        </>
      )}
      {error && (
        <Text color="secondary" type="supporting">
          {error}
        </Text>
      )}
    </VStack>
  );
}
export function ConversationOperations({
  sessionId,
  panel,
  onClose,
}: {
  sessionId: string;
  panel: "feedback" | "limits";
  onClose: () => void;
}) {
  const [reason, setReason] = React.useState("");
  const [classification, setClassification] = React.useState("bug");
  const [includeLogs, setIncludeLogs] = React.useState("no");
  const [busy, setBusy] = React.useState(false);
  const [error, setError] = React.useState("");
  const [usage, setUsage] = React.useState<{ sessionId: string; value: ConversationLimits }>();
  const limits = usage?.sessionId === sessionId ? usage.value : undefined;
  React.useEffect(() => {
    let active = true;
    setUsage(undefined);
    setError("");
    if (panel === "limits")
      void conversationClient
        .limits(sessionId)
        .then((value) => {
          if (active) setUsage({ sessionId, value });
        })
        .catch((reason) => {
          if (active) setError(String(reason));
        });
    return () => {
      active = false;
    };
  }, [sessionId, panel]);
  const usageRows = limits?.unavailable ? [] : providerUsageRows(limits);
  return (
    <VStack gap={2} padding={2}>
      <HStack gap={2}>
        <Text type="label">
          {panel === "feedback" ? "Provider feedback" : "Provider account and usage"}
        </Text>
        <Button label="Close" size="sm" variant="ghost" onClick={onClose} />
      </HStack>
      {panel === "limits" ? (
        <VStack gap={1}>
          {limits?.unavailable ? (
            <Text type="supporting">Account usage unavailable. {limits.reason}</Text>
          ) : usageRows.length ? (
            usageRows.map((row, index) => (
              <HStack key={`${row.label}:${index}`} gap={2}>
                <Text type="label">{row.label}</Text>
                <Text type="supporting">{row.detail}</Text>
              </HStack>
            ))
          ) : (
            <Text type="supporting">
              {error
                ? "Account usage unavailable."
                : limits
                  ? "No account usage windows are available."
                  : "Loading account usage…"}
            </Text>
          )}
          {!limits?.unavailable && limits?.observedAt && (
            <Text type="supporting">Observed {new Date(limits.observedAt).toLocaleString()}</Text>
          )}
        </VStack>
      ) : (
        <>
          <Selector
            label="Feedback type"
            value={classification}
            onChange={setClassification}
            options={[
              { value: "bug", label: "Bug" },
              { value: "feature", label: "Feature request" },
              { value: "other", label: "Other" },
            ]}
          />
          <TextInput label="Details" value={reason} onChange={setReason} />
          <Selector
            label="Include provider logs"
            value={includeLogs}
            onChange={setIncludeLogs}
            options={[
              { value: "no", label: "No" },
              { value: "yes", label: "Yes" },
            ]}
          />
          <Button
            label={busy ? "Sending…" : "Send feedback"}
            size="sm"
            isDisabled={busy || !reason.trim()}
            onClick={async () => {
              setBusy(true);
              setError("");
              try {
                await conversationClient.feedback(
                  sessionId,
                  classification,
                  reason,
                  includeLogs === "yes",
                );
                onClose();
              } catch (reason) {
                setError(String(reason));
              } finally {
                setBusy(false);
              }
            }}
          />
        </>
      )}
      {error && (
        <Text color="secondary" type="supporting">
          {error}
        </Text>
      )}
    </VStack>
  );
}
