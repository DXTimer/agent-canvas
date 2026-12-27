import { expect, test } from "bun:test";
import { apiPath, matchApiRoute } from "./api-routes";
import { FILE_IMPORT_ROUTES } from "./api-routes-file-import";

const EXPECTED_FILE_IMPORT_ROUTE_LITERALS = [
  ["POST", "/api/image-edits"],
  ["PUT", "/api/image-edits/:importId/files/:fileId/content"],
  ["POST", "/api/image-edits/:importId/finalize"],
  ["GET", "/api/image-edits/:importId"],
  ["GET", "/api/source-items/:sourceItemId/image-edit"],
  ["GET", "/api/source-revisions/:sourceRevisionId/image-edit"],
  ["GET", "/api/source-revisions/:sourceRevisionId/image-edit/document"],
  ["GET", "/api/file-imports"],
  ["POST", "/api/file-imports"],
  ["PUT", "/api/file-imports/:importId/files/:fileId/content"],
  ["POST", "/api/file-imports/:importId/finalize"],
  ["POST", "/api/file-imports/:importId/retry"],
  ["POST", "/api/file-imports/:importId/pause"],
  ["GET", "/api/file-imports/:importId"],
  ["DELETE", "/api/file-imports/:importId"],
] as const;

test("FILE_IMPORT_ROUTES has exactly the 15 method+path pairs the pre-migration daemon handler matched", () => {
  const actual = Object.values(FILE_IMPORT_ROUTES)
    .map((route) => `${route.method} ${route.path}`)
    .sort();
  const expected = EXPECTED_FILE_IMPORT_ROUTE_LITERALS.map(
    ([method, path]) => `${method} ${path}`,
  ).sort();
  expect(actual).toEqual(expected);
  expect(Object.keys(FILE_IMPORT_ROUTES)).toHaveLength(15);
});

test("apiPath fills the two-param upload-content paths for both domains", () => {
  expect(
    apiPath(FILE_IMPORT_ROUTES.uploadSavedImageEditContent, { importId: "imp 1", fileId: "f/1" }),
  ).toBe("/api/image-edits/imp%201/files/f%2F1/content");
  expect(
    apiPath(FILE_IMPORT_ROUTES.uploadFileImportContent, { importId: "imp-1", fileId: "f-1" }),
  ).toBe("/api/file-imports/imp-1/files/f-1/content");
});

test("matchApiRoute distinguishes the file-imports and image-edits domains despite the shared :importId shape", () => {
  expect(
    matchApiRoute(FILE_IMPORT_ROUTES.getStagedImageEdit, "GET", "/api/file-imports/imp-1"),
  ).toBeNull();
  expect(
    matchApiRoute(FILE_IMPORT_ROUTES.getFileImport, "GET", "/api/image-edits/imp-1"),
  ).toBeNull();
  expect(
    matchApiRoute(FILE_IMPORT_ROUTES.getStagedImageEdit, "GET", "/api/image-edits/imp-1"),
  ).toEqual({ importId: "imp-1" });
  expect(matchApiRoute(FILE_IMPORT_ROUTES.getFileImport, "GET", "/api/file-imports/imp-1")).toEqual(
    {
      importId: "imp-1",
    },
  );
});

test("matchApiRoute distinguishes the three saved-image-edit path shapes sharing the /image-edit suffix", () => {
  expect(
    matchApiRoute(
      FILE_IMPORT_ROUTES.getCurrentSavedImageEdit,
      "GET",
      "/api/source-items/item-1/image-edit",
    ),
  ).toEqual({ sourceItemId: "item-1" });
  expect(
    matchApiRoute(
      FILE_IMPORT_ROUTES.getSavedImageEdit,
      "GET",
      "/api/source-revisions/rev-1/image-edit",
    ),
  ).toEqual({ sourceRevisionId: "rev-1" });
  expect(
    matchApiRoute(
      FILE_IMPORT_ROUTES.getSavedImageEditDocument,
      "GET",
      "/api/source-revisions/rev-1/image-edit/document",
    ),
  ).toEqual({ sourceRevisionId: "rev-1" });
  expect(
    matchApiRoute(
      FILE_IMPORT_ROUTES.getSavedImageEdit,
      "GET",
      "/api/source-revisions/rev-1/image-edit/document",
    ),
  ).toBeNull();
  expect(
    matchApiRoute(
      FILE_IMPORT_ROUTES.getCurrentSavedImageEdit,
      "GET",
      "/api/source-revisions/rev-1/image-edit",
    ),
  ).toBeNull();
});

test("matchApiRoute distinguishes literal file-import action segments (finalize/retry/pause) from the bare :importId route", () => {
  expect(
    matchApiRoute(FILE_IMPORT_ROUTES.getFileImport, "GET", "/api/file-imports/imp-1/retry"),
  ).toBeNull();
  expect(
    matchApiRoute(FILE_IMPORT_ROUTES.retryFileImport, "POST", "/api/file-imports/imp-1/retry"),
  ).toEqual({ importId: "imp-1" });
});

test("matchApiRoute distinguishes GET (staged view) from DELETE (cancel) at the same file-imports path", () => {
  expect(
    matchApiRoute(FILE_IMPORT_ROUTES.getFileImport, "DELETE", "/api/file-imports/imp-1"),
  ).toBeNull();
  expect(
    matchApiRoute(FILE_IMPORT_ROUTES.cancelFileImport, "DELETE", "/api/file-imports/imp-1"),
  ).toEqual({ importId: "imp-1" });
});

test("matchApiRoute returns raw, undecoded param values — the daemon decodes them itself via decodePathSegment", () => {
  expect(
    matchApiRoute(FILE_IMPORT_ROUTES.getFileImport, "GET", "/api/file-imports/imp%201"),
  ).toEqual({ importId: "imp%201" });
});
