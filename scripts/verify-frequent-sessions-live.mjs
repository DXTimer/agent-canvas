// Read-only acceptance against existing provider-backed session records.
// Usage: bun scripts/verify-frequent-sessions-live.mjs <database> <session-id> ...
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { Database } from "bun:sqlite";
import { validateSessionPageIds } from "../packages/shared/src/sessions.ts";
import { listSessionPage } from "../packages/daemon/src/sessions/store.ts";
import { handleSessionHttpRoute } from "../packages/daemon/src/sessions/http-routes.ts";

const [databasePath, ...requestedIds] = process.argv.slice(2);
if (!databasePath)
  throw Error("Pass the real daemon database path and one to six existing session IDs.");
const sessionIds = validateSessionPageIds(requestedIds);
const db = new Database(databasePath, { readonly: true });
const server = createServer((request, response) => {
  const url = new URL(request.url, "http://localhost");
  void handleSessionHttpRoute({
    request,
    response,
    url,
    actions: {
      listSessionPage: (query) => listSessionPage(db, query),
    },
  }).catch((error) => {
    response.writeHead(error.status ?? 500);
    response.end(error.message);
  });
});
try {
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${server.address().port}/api/sessions/page`;
  const params = new URLSearchParams({
    scope: "local",
    limit: "6",
    sessionIds: JSON.stringify(sessionIds),
  });
  const response = await fetch(`${base}?${params}`);
  assert.equal(response.status, 200);
  const result = await response.json();
  assert.deepEqual(result.sessions.map((session) => session.id).sort(), [...sessionIds].sort());
  const missing = await fetch(
    `${base}?${new URLSearchParams({ scope: "local", sessionIds: JSON.stringify(["frequent-acceptance-nonexistent"]) })}`,
  ).then((value) => value.json());
  assert.deepEqual(missing.sessions, []);
  assert.equal((await fetch(`${base}?scope=local&sessionIds=[]`)).status, 400);
  console.log(
    JSON.stringify(
      {
        verifiedAt: new Date().toISOString(),
        databaseMode: "readonly",
        boundary: "HTTP route → real SQLite session store",
        sessions: result.sessions.map(({ id, runtimeAdapter, status, disposition }) => ({
          id,
          runtimeAdapter,
          status,
          disposition,
        })),
        checks: [
          "exact identity lookup",
          "missing identity returns no sessions",
          "empty filter rejected",
        ],
      },
      null,
      2,
    ),
  );
} finally {
  await new Promise((resolve) => server.close(resolve));
  db.close();
}
