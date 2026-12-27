import React from "react";
import { createRoot } from "react-dom/client";
import { ComposerApprovalPanel } from "./ComposerApprovalPanel";
import { CodingComposer } from "./CodingComposer";
import { RewindPrompt, ConversationOperations } from "./ConversationOperations";
import { QuestionAttachments } from "./QuestionAttachments";
import { LaunchCodingComposer } from "./LaunchCodingComposer";
import { ProviderContinuationPanel } from "./ProviderContinuationPanel";
import { SessionCodingComposer } from "./SessionCodingComposer";
import { Button } from "@astryxdesign/core/Button";

function Fixture() {
  const [launchText, setLaunchText] = React.useState("");
  const [answerIds, setAnswerIds] = React.useState<string[]>([]);
  const [usageSession, setUsageSession] = React.useState("first");
  if (location.pathname === "/limits")
    return (
      <>
        <Button label="Switch usage session" onClick={() => setUsageSession("second")} />
        <ConversationOperations sessionId={usageSession} panel="limits" onClose={() => {}} />
      </>
    );
  if (location.pathname === "/interrupt" || location.pathname === "/recovery")
    return (
      <SessionCodingComposer
        sel={{
          id: "fixture",
          providerKind: "codex-cli",
          adapterSessionId: "native-thread",
          timeline: { activeTurn: false },
          onStop: () => {
            if (location.pathname === "/recovery")
              return fetch("/session-stop-capture", { method: "POST" }).then((response) => {
                if (!response.ok) throw new Error("Session stop failed");
              });
            throw new Error("Lifecycle stop must not be used");
          },
        }}
      />
    );
  if (location.pathname === "/continuation")
    return (
      <>
        <CodingComposer draftKey="continuation-fixture" onSubmit={async () => undefined} />
        <ProviderContinuationPanel
          sessionId="fixture"
          adapterSessionId="native-thread"
          onClose={() => undefined}
          onChanged={async () => undefined}
        />
      </>
    );
  if (location.pathname === "/async" || location.pathname === "/rpc")
    return (
      <ComposerApprovalPanel
        sel={{
          id: "fixture",
          capabilities: { structuredApprovals: true },
          approvalRecovery: { status: "ready", blocked: {} },
          timeline: {
            pendingApprovals: [],
            pendingUserInputs: [
              {
                requestId: "question",
                prompt: "Choose a plan",
                responseMode: location.pathname === "/async" ? "message" : "rpc",
                questions: [
                  {
                    id: "choice",
                    header: "Plan",
                    question: "Which option?",
                    isOther: true,
                    options: [
                      { label: "First", description: "First plan" },
                      { label: "Second", description: "Second plan" },
                    ],
                  },
                ],
              },
            ],
          },
        }}
      />
    );
  if (location.pathname === "/launch")
    return (
      <LaunchCodingComposer
        v={{
          composeHostId: "host",
          conversationAvailable: true,
          composeProviderInstanceId: "codex-native",
          composeContextId: "context",
          startLabel: "Start",
          startDisabled: false,
          cPrompt: launchText,
          onStructuredDraft: (input: { text: string }) => setLaunchText(input.text),
          startStructuredSession: async (input: unknown, draftId: string) => {
            await fetch("/launch-capture", {
              method: "POST",
              body: JSON.stringify({ input, draftId }),
            });
          },
        }}
        footerActions={null}
      />
    );
  return (
    <>
      <ComposerApprovalPanel
        sel={{
          id: "fixture",
          capabilities: { structuredApprovals: true },
          approvalRecovery: { status: "ready", blocked: {} },
          timeline: {
            pendingApprovals: [
              {
                approvalId: "approval",
                bindingId: "binding",
                requestId: "request",
                tool: "command",
                state: "pending",
                choices: [
                  {
                    id: "session-choice",
                    label: "Allow this session",
                    decision: "allow",
                    scope: "session",
                  },
                  { id: "deny-choice", label: "Reject command", decision: "deny", scope: "once" },
                ],
              },
            ],
            pendingUserInputs: [],
          },
          respondToApproval: async (
            requestId: string,
            decision: string,
            note: unknown,
            identity: unknown,
          ) =>
            fetch("/approval-capture", {
              method: "POST",
              body: JSON.stringify({ requestId, decision, note, ...(identity as object) }),
            }),
        }}
      />
      <RewindPrompt
        sessionId="fixture"
        text="Earlier prompt"
        turns={2}
        expectedTurnId="latest-turn"
      />
      <CodingComposer draftKey="session:fixture" onSubmit={async () => undefined} />
      <ConversationOperations sessionId="fixture" panel="feedback" onClose={() => undefined} />
      <QuestionAttachments
        sessionId="fixture"
        questionId="question"
        disabled={false}
        onChange={(ids) => setAnswerIds(ids)}
      />
      <output aria-label="Answer attachment IDs">{answerIds.join(",")}</output>
    </>
  );
}
createRoot(document.getElementById("root")!).render(<Fixture />);
