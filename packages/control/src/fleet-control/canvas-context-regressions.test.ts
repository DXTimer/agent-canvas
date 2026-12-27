import { describe, expect, test } from "bun:test";
import type { PersistedFileImportJob } from "../file-import/types";
import { imageAltTextSaveValue } from "./CanvasDetailContent";
import { canvasImportPlaceholderJobs } from "./CanvasFileImportSurface";
import { sourceRevisionPolicyPatch } from "./canvas-detail-state";

describe("canvas context regressions", () => {
  test("pending file placeholders stay scoped to their destination canvas", () => {
    const job = (localId: string, canvasId: string) =>
      ({
        localId,
        requestOptions: { canvasId, position: { x: 10, y: 20 } },
      }) as PersistedFileImportJob;

    expect(
      canvasImportPlaceholderJobs(
        [job("on-current", "canvas-1"), job("on-other", "canvas-2")],
        "canvas-1",
      ).map((candidate) => candidate.localId),
    ).toEqual(["on-current"]);
  });

  test("alt text only produces a save when the committed draft changed", () => {
    expect(imageAltTextSaveValue("Existing description", "Existing description")).toBeUndefined();
    expect(imageAltTextSaveValue("Existing description", "Edited description")).toBe(
      "Edited description",
    );
  });

  test("pin-current asks the daemon to resolve the revision instead of sending projected data", () => {
    expect(sourceRevisionPolicyPatch("pinned")).toEqual({
      sourceRevisionPolicy: "pinned",
      pinCurrentSourceRevision: true,
      pinnedSourceRevisionId: undefined,
      pinnedSourceSummary: undefined,
      pinnedSourceContentHash: undefined,
      pinnedSourceMediaType: undefined,
      pinnedSourceFileName: undefined,
    });
  });
});
