import type { SessionRuntimeMode } from "@agent-canvas/shared";

/**
 * Permission modes in the words a person uses to pick one. The label says what
 * the agent may do on its own; the description says where it still stops.
 */
export const RUNTIME_MODE_COPY: Record<SessionRuntimeMode, { label: string; description: string }> =
  {
    "approval-required": {
      label: "Ask first",
      description: "Asks before editing files or running risky commands",
    },
    "auto-accept-edits": {
      label: "Auto-edit",
      description: "Edits files in the workspace; asks before escalating",
    },
    auto: {
      label: "AI review",
      description: "The provider's reviewer decides each approval request",
    },
    "full-access": {
      label: "Full access",
      description: "No sandbox and no approval prompts",
    },
  };
