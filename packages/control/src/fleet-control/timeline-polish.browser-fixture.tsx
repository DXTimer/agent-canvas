import React, { useState } from "react";
import { createRoot } from "react-dom/client";
import { Theme } from "@astryxdesign/core/theme";
import { neutralTheme } from "@astryxdesign/theme-neutral/built";
import { VStack, StackItem } from "@astryxdesign/core/Stack";
import { Text } from "@astryxdesign/core/Text";
import "@astryxdesign/core/reset.css";
import "@astryxdesign/core/astryx.css";
import "@astryxdesign/theme-neutral/theme.css";
import "../styles.css";
import { SessionRichView } from "./SessionRichView";
import { ComposerApprovalPanel } from "./ComposerApprovalPanel";
import { CodingConversationColumn } from "./CodingConversationColumn";

// Production presentation with controlled content. No provider acceptance claim.
const params = new URLSearchParams(location.search);
function Fixture() {
  const [decision, setDecision] = useState("");
  const question = params.has("question");
  const minimal = params.has("minimal");
  const timeline = {
    entries: minimal
      ? [
          { kind: "message", id: "user", role: "user", text: "Hello" },
          { kind: "message", id: "assistant", role: "assistant", text: "Hello!" },
        ]
      : [
          {
            kind: "message",
            id: "user",
            role: "user",
            text: "Check the sign-in flow and add a regression test for expired sessions.",
          },
          {
            kind: "message",
            id: "intro",
            role: "assistant",
            text: "I’ll check how expired sessions are handled and verify the fix against the existing tests.",
          },
          {
            kind: "tool_call",
            toolCallId: "read",
            name: "Read",
            status: "completed",
            input: { file_path: "src/auth/session.ts" },
            output: "Existing session handler inspected.",
          },
          {
            kind: "tool_call",
            toolCallId: "test",
            name: "Bash",
            status: "completed",
            input: { description: "Run authentication tests", command: "bun test auth" },
            output: "8 tests passed.",
          },
          {
            kind: "message",
            id: "answer",
            role: "assistant",
            text: "The session refresh now retries the original request after renewing an expired token.\n\n- Added a regression for expired sessions.\n- Existing sign-in and sign-out tests still pass.\n\nThe change is ready for review.",
          },
        ],
    pendingApprovals:
      question || minimal || decision
        ? []
        : [
            {
              approvalId: "approval-1",
              bindingId: "binding-1",
              requestId: "request-1",
              tool: "Run command",
              detail: "bun test auth",
              choices: [
                { id: "once", label: "Allow once", decision: "allow", scope: "once" },
                { id: "deny", label: "Deny", decision: "deny", scope: "once" },
              ],
            },
          ],
    pendingUserInputs: question
      ? [
          {
            requestId: "question-1",
            prompt: "Choose coverage",
            responseMode: "rpc",
            questions: [
              {
                id: "coverage",
                header: "Test coverage",
                question: "Should the regression cover both browser and API sessions?",
                options: [
                  { label: "Both", description: "Cover the complete sign-in flow." },
                  { label: "API only", description: "Keep this change limited to the API." },
                ],
              },
            ],
          },
        ]
      : [],
    usage: {
      totalTokens: 22400,
      inputTokens: 21800,
      outputTokens: 600,
      cacheReadInputTokens: 18000,
      totalCostUsd: 0.026,
    },
    activeTurn: minimal,
  };
  return (
    <VStack
      height="100vh"
      gap={0}
      style={{ background: "var(--color-background-surface)", color: "var(--color-text-primary)" }}
    >
      <StackItem size="fill" style={{ minHeight: 0, display: "flex", flexDirection: "column" }}>
        <SessionRichView sel={{ id: "polish", providerKind: "codex-cli", timeline }} />
      </StackItem>
      {!minimal && (
        <VStack
          paddingBlock={3}
          style={{ paddingInline: "clamp(var(--spacing-4), 3%, var(--spacing-6))" }}
        >
          <CodingConversationColumn>
            <ComposerApprovalPanel
              sel={{
                id: "polish",
                timeline,
                capabilities: { structuredApprovals: true },
                approvalRecovery: { status: "ready" },
                respondToApproval: async (_id: string, value: string) => setDecision(value),
              }}
            />
            {decision && <Text role="status">Decision: {decision}</Text>}
          </CodingConversationColumn>
        </VStack>
      )}
    </VStack>
  );
}
createRoot(document.getElementById("root")!).render(
  <Theme theme={neutralTheme} mode={params.get("theme") === "dark" ? "dark" : "light"}>
    <Fixture />
  </Theme>,
);
