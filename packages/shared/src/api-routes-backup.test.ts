import { expect, test } from "bun:test";
import { apiPath, matchApiRoute } from "./api-routes";
import { BACKUP_ROUTES } from "./api-routes-backup";

const EXPECTED_BACKUP_ROUTE_LITERALS = [
  ["POST", "/api/backups/export"],
  ["POST", "/api/backups/import"],
  ["POST", "/api/backups/content/export"],
  ["POST", "/api/backups/content/restore"],
  ["GET", "/api/backups/schedule"],
  ["PATCH", "/api/backups/schedule"],
  ["POST", "/api/backups/run"],
  ["POST", "/api/backups/scheduled/:backupId/retry"],
  ["POST", "/api/backups/scheduled/:backupId/validate"],
  ["POST", "/api/backups/scheduled/:backupId/restore"],
] as const;

test("BACKUP_ROUTES has exactly the 10 method+path pairs the pre-migration daemon handler matched", () => {
  const actual = Object.values(BACKUP_ROUTES)
    .map((route) => `${route.method} ${route.path}`)
    .sort();
  const expected = EXPECTED_BACKUP_ROUTE_LITERALS.map(
    ([method, path]) => `${method} ${path}`,
  ).sort();
  expect(actual).toEqual(expected);
  expect(Object.keys(BACKUP_ROUTES)).toHaveLength(10);
});

test("apiPath reproduces the old encodeURIComponent(backupId) template-literal call sites", () => {
  expect(apiPath(BACKUP_ROUTES.retryScheduledBackup, { backupId: "b 1" })).toBe(
    "/api/backups/scheduled/b%201/retry",
  );
  expect(apiPath(BACKUP_ROUTES.validateScheduledBackup, { backupId: "b 1" })).toBe(
    "/api/backups/scheduled/b%201/validate",
  );
  expect(apiPath(BACKUP_ROUTES.restoreScheduledBackup, { backupId: "b 1" })).toBe(
    "/api/backups/scheduled/b%201/restore",
  );
});

test("matchApiRoute distinguishes the three scheduled-backup actions that were one combined regex", () => {
  // The pre-migration handler used one regex capturing "retry"|"validate"|"restore";
  // matchApiRoute's literal-segment comparison must still pick exactly one.
  expect(
    matchApiRoute(BACKUP_ROUTES.retryScheduledBackup, "POST", "/api/backups/scheduled/b1/validate"),
  ).toBeNull();
  expect(
    matchApiRoute(
      BACKUP_ROUTES.validateScheduledBackup,
      "POST",
      "/api/backups/scheduled/b1/validate",
    ),
  ).toEqual({ backupId: "b1" });
});

test("matchApiRoute rejects a method mismatch on the schedule GET/PATCH pair", () => {
  expect(
    matchApiRoute(BACKUP_ROUTES.scheduledBackupState, "PATCH", "/api/backups/schedule"),
  ).toBeNull();
  expect(
    matchApiRoute(BACKUP_ROUTES.updateScheduledBackupConfig, "GET", "/api/backups/schedule"),
  ).toBeNull();
});
