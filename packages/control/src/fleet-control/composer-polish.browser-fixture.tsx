import React from "react";
import { createRoot } from "react-dom/client";
import { Theme } from "@astryxdesign/core/theme";
import { neutralTheme } from "@astryxdesign/theme-neutral/built";
import { HStack, StackItem, VStack } from "@astryxdesign/core/Stack";
import { Button } from "@astryxdesign/core/Button";
import { Icon } from "@astryxdesign/core/Icon";
import { ToggleButton } from "@astryxdesign/core/ToggleButton";
import { GitBranch } from "lucide-react";
import { ChromeMark } from "../ui/ProviderIcon";
import "@astryxdesign/core/reset.css";
import "@astryxdesign/core/astryx.css";
import "@astryxdesign/theme-neutral/theme.css";
import "../styles.css";
import { CodingComposer } from "./CodingComposer";
import { SessionRichView } from "./SessionRichView";
import type { ConversationContext, ProviderCatalog } from "@agent-canvas/shared";
import { writeComposerMemory } from "./composer-state";

const params = new URLSearchParams(location.search);
const draftsKey = `polish-drafts-${params.get("run") ?? "fixture"}`;
const draftHistory = Array.from({ length: 8 }, (_, index) => ({
  text: [
    "Review the authentication changes",
    "Run the session refresh tests",
    "Explain the retry behavior",
    "Add a timeout to the network request",
    "Update the sign-in documentation",
    "Check mobile navigation",
    "Simplify the token renewal helper",
    "Inspect the oldest message and its request trace",
  ][index]!,
}));
if (params.has("drafts") && !localStorage.getItem(`agent-canvas:composer:v1:${draftsKey}`)) {
  writeComposerMemory(draftsKey, {
    draft: { text: "Keep my current draft while browsing." },
    stash: [
      {
        text: "Review expired-session handling in @session.ts and cover the retry path.",
        contexts: [
          { id: "session-file", kind: "file", label: "@session.ts", path: "src/auth/session.ts" },
        ],
        attachments: [
          {
            id: "trace",
            type: "resource",
            name: "request-trace.txt",
            url: "/api/sessions/fixture/conversation/attachments/trace",
          },
        ],
      },
      {
        text: "",
        attachments: [
          {
            id: "plan",
            type: "resource",
            name: "migration-plan.md",
            url: "/api/sessions/fixture/conversation/attachments/plan",
          },
        ],
      },
      {
        text: "Polish the composer so the search field stays focused, previews are easy to read, and the controls feel natural on a narrow screen.",
      },
    ],
    history: draftHistory,
  });
}
const commands = params.has("suggestions")
  ? [
      { name: "review", description: "Review the current changes" },
      { name: "test", description: "Run focused tests", inputHint: "test pattern" },
      { name: "explain", description: "Explain how this code works" },
      { name: "refactor", description: "Simplify code without changing behavior" },
      { name: "debug", description: "Find the cause of an issue" },
      { name: "security", description: "Check for security problems" },
      { name: "docs", description: "Update project documentation" },
      { name: "summarize", description: "Summarize progress so far" },
      { name: "diff", description: "Inspect the working tree" },
      { name: "status", description: "Show session status" },
      { name: "help", description: "Show available commands" },
    ]
  : [];
const skills = params.has("suggestions")
  ? [
      {
        name: "frontend-design",
        path: ".agents/skills/frontend-design",
        description: "Build polished interfaces",
      },
      {
        name: "testing",
        path: ".agents/skills/testing",
        description: "Write useful regression tests",
      },
    ]
  : [];
async function searchContexts(kind: "@" | "#", query: string): Promise<ConversationContext[]> {
  if (query === "slow") await new Promise((resolve) => setTimeout(resolve, 1500));
  if (query === "error") throw new Error("The workspace search could not be reached. Try again.");
  if (query === "missing") return [];
  return kind === "#"
    ? [
        {
          id: "pr-42",
          kind: "pull_request",
          label: "#42 Fix expired sessions",
          text: "open · auth/session-refresh",
          url: "https://example.com/pull/42",
        },
      ]
    : [
        {
          id: `file-${query}`,
          kind: "file",
          label: "src/auth/session.ts",
          path: "src/auth/session.ts",
        },
        {
          id: "file-test",
          kind: "file",
          label: "src/auth/session.test.ts",
          path: "src/auth/session.test.ts",
        },
      ];
}
// Controlled catalogs exercise production presentation; they are not provider acceptance evidence.
const catalogs: Record<string, ProviderCatalog> = {
  codex: {
    models: [
      {
        id: "astra",
        name: "GPT-6 Astra",
        reasoningEfforts: ["low", "high"],
        serviceTiers: ["default", "fast"],
      },
      { id: "sol", name: "GPT-6.1 Sol", reasoningEfforts: ["low", "high"] },
    ],
    currentModel: "astra",
    commands,
    skills,
    configOptions: [
      {
        id: "permission",
        name: "Permissions",
        options: [{ value: "review", name: "Review changes" }],
        currentValue: "review",
      },
    ],
    capabilities: {
      structuredInput: true,
      modelSelection: true,
      attachments: true,
      planMode: true,
      steering: true,
      skills: true,
    },
  },
  claude: {
    models: [
      { id: "sonnet", name: "Claude Sonnet", reasoningEfforts: ["low", "high"] },
      { id: "opus", name: "Claude Opus" },
    ],
    currentModel: "sonnet",
    commands: [],
    skills: [],
    configOptions: [],
    capabilities: {
      structuredInput: true,
      modelSelection: true,
      attachments: true,
      planMode: true,
      steering: true,
    },
  },
};
const timeline = {
  entries: [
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
      kind: "message",
      id: "thought",
      role: "thought",
      text: "The retry should happen once after the token is renewed.\n\nI’ll inspect the session handler and cover the expired-token path.",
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
      toolCallId: "edit",
      name: "Edit",
      status: "completed",
      input: { file_path: "src/auth/session.test.ts" },
      output: "Added expired-token regression.",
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
  pendingApprovals: [],
  pendingUserInputs: [],
  activeTurn: false,
};
function Fixture() {
  const [worktree, setWorktree] = React.useState(false);
  const [chrome, setChrome] = React.useState(false);
  const [provider, setProvider] = React.useState("codex");
  const conversation = params.has("conversation");
  return (
    <VStack
      padding={3}
      height="100vh"
      vAlign={conversation ? "start" : "center"}
      className="product-workspace"
      style={{ background: "var(--color-background-surface)", color: "var(--color-text-primary)" }}
    >
      {conversation && (
        <StackItem size="fill" style={{ minHeight: 0, display: "flex", flexDirection: "column" }}>
          <SessionRichView sel={{ id: "polish", providerKind: "codex-cli", timeline }} />
        </StackItem>
      )}
      <CodingComposer
        draftKey={params.has("drafts") ? draftsKey : "polish"}
        promptHistory={
          params.has("drafts")
            ? [
                "Imported message from earlier in this chat",
                ...draftHistory.map((draft) => draft.text),
              ]
            : undefined
        }
        providerPicker={
          params.has("providers")
            ? {
                activeId: provider,
                providers: [
                  { id: "codex", label: "Codex", kind: "codex-cli" },
                  { id: "claude", label: "Claude", kind: "claude-code" },
                  {
                    id: "offline",
                    label: "Unavailable profile",
                    disabled: true,
                    reason: "This profile cannot continue this conversation.",
                  },
                ],
                loadCatalog: async (id) => catalogs[id]!,
                selectProvider: async (id) => {
                  if (params.has("fail-switch"))
                    throw new Error("The provider could not be reached. Your draft is preserved.");
                  setProvider(id);
                },
              }
            : undefined
        }
        extraHeader={
          !conversation && (
            <HStack gap={2} wrap="wrap" vAlign="center">
              <Button label="This Mac" size="sm" variant="ghost" />
              <Button label="Agent Canvas" size="sm" variant="ghost" />
              <Button label="Codex" size="sm" variant="ghost" />
              <Button label="Supervised" size="sm" variant="ghost" />
            </HStack>
          )
        }
        extraToolbar={
          <>
            <ToggleButton
              label="Worktree"
              icon={<Icon icon={GitBranch} size="sm" />}
              isIconOnly
              size="sm"
              isPressed={worktree}
              onPressedChange={setWorktree}
            />
            <ToggleButton
              label="Chrome"
              icon={<Icon icon={ChromeMark} size="sm" />}
              isIconOnly
              size="sm"
              isPressed={chrome}
              onPressedChange={setChrome}
            />
          </>
        }
        catalog={catalogs[provider]}
        searchContexts={params.has("suggestions") ? searchContexts : undefined}
        loadContextPreview={async (context) => {
          if (params.has("previews")) {
            const query = new URLSearchParams({ kind: context.kind, path: context.path ?? "" });
            const response = await fetch(`/api/test/context-preview?${query}`);
            if (!response.ok) throw new Error("This context could not be read. Try again.");
            return response.json();
          }
          if (context.path?.includes("error"))
            throw new Error("This context could not be read. Try again.");
          if (context.kind === "skill")
            return {
              kind: "text",
              text: "# Frontend design\n\nUse clear hierarchy, quiet borders, and compact controls.",
            };
          return {
            kind: "text",
            sizeBytes: 156,
            text: "export async function refreshSession(token: string) {\n  const session = await loadSession(token);\n  return session ?? renewSession(token);\n}",
          };
        }}
        upload={async (file) =>
          params.has("previews")
            ? (
                await (
                  await fetch(
                    `/api/conversation/drafts/00000000-0000-0000-0000-000000000000/attachments?name=${encodeURIComponent(file.name)}`,
                    { method: "POST", headers: { "content-type": file.type }, body: file },
                  )
                ).json()
              ).attachment
            : {
                id: crypto.randomUUID(),
                type: "resource",
                name: file.name,
                mimeType: file.type,
                sizeBytes: file.size,
                url: URL.createObjectURL(file),
              }
        }
        onSubmit={async () => undefined}
      />
    </VStack>
  );
}
createRoot(document.getElementById("root")!).render(
  <Theme theme={neutralTheme} mode={params.get("theme") === "dark" ? "dark" : "light"}>
    <Fixture />
  </Theme>,
);
