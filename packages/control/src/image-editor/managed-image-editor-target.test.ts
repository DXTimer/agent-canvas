import { expect, test } from "bun:test";
import {
  managedImageEditorTarget,
  managedImageEditorTargetForPresentation,
} from "./managed-image-editor-target";

const richCard = {
  isSource: true,
  presentationFamily: "image",
  sourceItemId: "source-1",
  sourceRevisionId: "revision-current",
  sourceCurrentRevisionId: "revision-current",
  sourceRevisionPolicyValue: "follow_current",
  sourcePrimaryResourceId: "resource-1",
  sourceConnectionId: "system:uploads",
  sourceFileName: "photo.png",
  primaryDataUrl: "/api/source-revision-resources/resource-1/content",
  primaryMediaType: "image/png",
};

test("builds an update target from a managed raster presentation", () => {
  expect(managedImageEditorTarget(richCard, "presentation-1", "Photo")).toEqual({
    presentationId: "presentation-1",
    title: "Photo",
    sourceItemId: "source-1",
    parentRevisionId: "revision-current",
    currentRevisionId: "revision-current",
    revisionPolicy: "follow_current",
    primaryResourceId: "resource-1",
    primaryUrl: "/api/source-revision-resources/resource-1/content",
    fileName: "photo.png",
    mediaType: "image/png",
    saveMode: "update_source",
  });
});

test("uses copy semantics for a stale pinned revision", () => {
  expect(
    managedImageEditorTarget(
      {
        ...richCard,
        sourceRevisionId: "revision-pinned",
        sourceRevisionPolicyValue: "pinned",
      },
      "presentation-1",
      "Photo",
    )?.saveMode,
  ).toBe("create_copy");
});

test("resolves the exact requested presentation when one source has current and pinned cards", () => {
  const current = { id: "presentation-current", title: "Current", richCard };
  const pinned = {
    id: "presentation-pinned",
    title: "Pinned",
    richCard: {
      ...richCard,
      sourceRevisionId: "revision-pinned",
      sourceRevisionPolicyValue: "pinned",
    },
  };
  expect(
    managedImageEditorTargetForPresentation([current, pinned], "presentation-pinned"),
  ).toMatchObject({
    presentationId: "presentation-pinned",
    parentRevisionId: "revision-pinned",
    revisionPolicy: "pinned",
    saveMode: "create_copy",
  });
});

test("does not offer unsafe or unsupported managed image inputs", () => {
  expect(
    managedImageEditorTarget(
      { ...richCard, primaryMediaType: "image/svg+xml" },
      "presentation-1",
      "Vector",
    ),
  ).toBeUndefined();
  expect(
    managedImageEditorTarget(
      { ...richCard, sourcePrimaryResourceId: "" },
      "presentation-1",
      "Photo",
    ),
  ).toBeUndefined();
  expect(
    managedImageEditorTarget(
      { ...richCard, sourceConnectionId: "connector:google-drive" },
      "presentation-1",
      "Connector image",
    ),
  ).toBeUndefined();
});
