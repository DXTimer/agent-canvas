import { expect, test } from "bun:test";
import type { CanvasContextPackageRecord } from "@agent-canvas/shared";
import { formatContextPackageForPrompt } from "./context-package-prompt";

const contextPackage: CanvasContextPackageRecord = {
  id: "context-package-1",
  objective: "Refine the selected prompt.",
  scope: {
    kind: "provenance_chain",
    canvasId: "canvas-1",
    rootObjectId: "image-1",
    selectedObjectIds: ["image-1"],
    candidateRelatedObjectIds: ["prompt-1"],
    explicitExtraObjectIds: [],
    excludedObjectIds: [],
    relationIds: ["prompt-produced-image"],
  },
  selectedObjects: [
    {
      id: "image-1",
      kind: "image",
      title: "Selected image",
      inclusion: "selected",
      content: { prompt: "A cabin at sunset" },
    },
  ],
  includedObjects: [
    {
      id: "image-1",
      kind: "image",
      title: "Selected image",
      inclusion: "selected",
      content: { prompt: "A cabin at sunset" },
    },
    {
      id: "prompt-1",
      kind: "text",
      title: "Original prompt",
      summary: "The prompt that produced the selected image.",
      inclusion: "related",
      omissionReason: "Full content exceeded the context token budget; stored summary only.",
    },
  ],
  relationSummary: [
    {
      id: "prompt-produced-image",
      sourceObjectId: "prompt-1",
      targetObjectId: "image-1",
      kind: "produced",
      status: "confirmed",
      origin: "agent",
    },
  ],
  excludedObjects: [],
  tokenEstimate: 480,
  createdAt: "2026-01-01T00:00:00.000Z",
};

test("formats a compact semantic context index with optional exact retrieval", () => {
  const formatted = formatContextPackageForPrompt(contextPackage, {
    httpUrl: "http://127.0.0.1:4127/api/context-packages/context-package-1",
  });

  expect(formatted).toContain("package context-package-1");
  expect(formatted).toContain('- image-1 [image; selected] "Selected image"');
  expect(formatted).toContain("prompt-1 -produced-> image-1");
  expect(formatted).toContain(
    "curl -fsS 'http://127.0.0.1:4127/api/context-packages/context-package-1'",
  );
  expect(formatted).not.toContain("selectedObjects");
  expect(formatted).not.toContain("candidateRelatedObjectIds");
  expect(formatted.length).toBeLessThan(JSON.stringify(contextPackage, null, 2).length);
});

test("does not advertise retrieval when the harness cannot reach a resolver", () => {
  expect(formatContextPackageForPrompt(contextPackage)).not.toContain("curl");
});
