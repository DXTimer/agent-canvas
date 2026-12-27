import type { SourceControlPullRequest } from "@agent-canvas/shared";
import type { SchemaDatabase } from "../db/migrations";

export function linkSourceControlPullRequest(
  db: SchemaDatabase,
  sessionId: string,
  pullRequest: SourceControlPullRequest,
): void {
  const { repository, number } = pullRequest;
  const identity = JSON.stringify([
    repository.kind,
    repository.host.toLowerCase(),
    repository.repository,
    number,
  ]);
  db.prepare(
    "INSERT INTO session_source_control_links(session_id, identity, record_json, linked_at) VALUES (?, ?, ?, ?) ON CONFLICT(session_id, identity) DO UPDATE SET record_json = excluded.record_json",
  ).run(sessionId, identity, JSON.stringify(pullRequest), new Date().toISOString());
}

export function linkedSourceControlPullRequests(
  db: SchemaDatabase,
  sessionId: string,
): SourceControlPullRequest[] {
  return (
    db
      .prepare(
        "SELECT record_json FROM session_source_control_links WHERE session_id = ? ORDER BY linked_at",
      )
      .all(sessionId) as { record_json: string }[]
  ).map((row) => JSON.parse(row.record_json) as SourceControlPullRequest);
}
