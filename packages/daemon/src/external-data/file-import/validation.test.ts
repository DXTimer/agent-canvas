import { describe, expect, test } from "bun:test";
import { semanticFileFamily, validateCreateFileImportRequest } from "./validation";

const limits = {
  maxFileBytes: 1_000,
  maxImportBytes: 2_000,
  maxParts: 10,
  maxDirectoryDepth: 5,
  maxFileNameBytes: 255,
};

describe("file import validation", () => {
  test("uses generic-MIME extensions only for semantic family classification", () => {
    expect(semanticFileFamily("report.docx", "application/octet-stream")).toBe("document");
    expect(semanticFileFamily("book.xlsx", "application/octet-stream")).toBe("spreadsheet");
    expect(semanticFileFamily("deck.pptx", "application/octet-stream")).toBe("presentation");
    expect(semanticFileFamily("bundle.zip", "application/octet-stream")).toBe("archive");
  });

  test("normalizes directory leaves and rejects normalized descriptor collisions", () => {
    const validated = validateCreateFileImportRequest(
      {
        idempotencyKey: "directory",
        acquisitionChannel: "directory",
        files: [{ fileName: "wrong.txt", relativePath: "Folder/right.txt", sizeBytes: 1 }],
      },
      limits,
    );
    expect(validated.files[0]).toMatchObject({
      fileName: "right.txt",
      relativePath: "Folder/right.txt",
    });
    expect(() =>
      validateCreateFileImportRequest(
        {
          idempotencyKey: "collision",
          acquisitionChannel: "directory",
          files: [
            { fileName: "A", relativePath: "Folder/\u202eA.txt", sizeBytes: 1 },
            { fileName: "a", relativePath: "folder/a.txt", sizeBytes: 1 },
          ],
        },
        limits,
      ),
    ).toThrow("collide after safe path");
  });
});
