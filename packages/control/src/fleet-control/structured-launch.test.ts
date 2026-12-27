import { expect, test } from "bun:test";
import { createInitialFleetState } from "./initial-state";
import {
  sessionComposerDraftSignature,
  captureSessionLaunchSubmission,
} from "./session-launch-composer-state";
import { startSessionRequestFromCompose } from "./session-compose-requests";

test("structured initial inputs participate in launch identity and remain immutable after capture", () => {
  const state = createInitialFleetState();
  state.cPrompt = "Review";
  state.cInitialDraftId = "draft";
  state.cInitialInput = {
    text: "Review",
    model: "model-a",
    reasoningEffort: "high",
    mode: "plan",
    attachments: [{ id: "image", type: "image", name: "test.png", mimeType: "image/png" }],
    contexts: [{ id: "file", kind: "file", label: "@app.ts", path: "app.ts" }],
    skills: [{ name: "review", path: "/skills/review" }],
  };
  const signature = sessionComposerDraftSignature(state);
  const request = startSessionRequestFromCompose({
    state,
    hostId: "host",
    contextId: "context",
    projectId: "project",
    runtimeAdapter: "codex-cli",
    prompt: "Review",
  });
  const captured = captureSessionLaunchSubmission({
    state,
    idempotencyKey: "key",
    submissionSequence: 1,
    request,
    hostId: "host",
    hostLabel: "Host",
    projectId: "project",
    projectLabel: "Project",
    prompt: "Review",
    preserveDraft: false,
  });
  state.cInitialInput.model = "model-b";
  state.cInitialInput.attachments![0]!.name = "edited.png";
  expect(sessionComposerDraftSignature(state)).not.toBe(signature);
  expect(captured.request).toMatchObject({
    initialDraftId: "draft",
    initialInput: {
      model: "model-a",
      reasoningEffort: "high",
      mode: "plan",
      attachments: [{ name: "test.png" }],
      contexts: [{ path: "app.ts" }],
      skills: [{ name: "review" }],
    },
  });
});
