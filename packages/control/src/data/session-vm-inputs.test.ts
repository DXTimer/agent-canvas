import { expect, test } from "bun:test";
import type { GitHubPullRequestRecord, SessionPullRequestRecord } from "@agent-canvas/shared";
import {
  createPullRequestGrouping,
  createSessionGrouping,
  EMPTY_GROUP,
} from "./session-vm-inputs";

const event = (sessionId: string, id: string) => ({ id, sessionId });

const pullRequest = (
  id: string,
  number: number,
  createdAt: string,
): GitHubPullRequestRecord => ({
  id,
  githubHost: "github.com",
  repositoryId: "repo-1",
  repositoryFullName: "acme/repo",
  number,
  url: `https://github.com/acme/repo/pull/${number}`,
  title: `PR ${number}`,
  state: "open",
  isDraft: false,
  headRef: "feature",
  headSha: "abc123",
  baseRef: "main",
  createdAt,
  updatedAt: createdAt,
  lastSyncedAt: createdAt,
});

const association = (sessionId: string, pullRequestId: string): SessionPullRequestRecord => ({
  sessionId,
  pullRequestId,
  attribution: "confirmed",
  evidenceSource: "github_url",
  firstDetectedAt: "2026-08-01T00:00:00.000Z",
  confirmedAt: "2026-08-01T00:00:00.000Z",
});

test("the same source array is grouped once", () => {
  const grouping = createSessionGrouping<{ id: string; sessionId: string }>();
  const events = [event("a", "1"), event("b", "2")];

  expect(grouping.of(events)).toBe(grouping.of(events));
});

test("a replaced source array keeps identity for the sessions that did not move", () => {
  // The store replaces the whole flat slice for one session's event, so without
  // this every session would receive a fresh array and any downstream memo keyed
  // on it would miss for all of them.
  const grouping = createSessionGrouping<{ id: string; sessionId: string }>();
  const a1 = event("a", "1");
  const b1 = event("b", "2");
  const before = grouping.of([a1, b1]);
  const beforeA = before.get("a");
  const beforeB = before.get("b");

  const after = grouping.of([a1, b1, event("b", "3")]);

  expect(after.get("a")).toBe(beforeA);
  expect(after.get("b")).not.toBe(beforeB);
  expect(after.get("b")?.map((record) => record.id)).toEqual(["2", "3"]);
});

test("records without a session are skipped rather than filtered by the caller", () => {
  // Attention items carry an optional sessionId. A caller-side filter would
  // allocate a new array every build and defeat the memo before it was reached.
  const grouping = createSessionGrouping<{ id: string; sessionId?: string }>();
  const items = [{ id: "1", sessionId: "a" }, { id: "2" }, { id: "3", sessionId: "a" }];

  const grouped = grouping.of(items);

  expect(grouped.size).toBe(1);
  expect(grouped.get("a")?.map((record) => record.id)).toEqual(["1", "3"]);
  expect(grouping.of(items)).toBe(grouped);
});

test("pull requests are resolved per session, ordered by createdAt then number", () => {
  const grouping = createPullRequestGrouping();
  const older = pullRequest("pr-old", 9, "2026-08-01T00:00:00.000Z");
  const newer = pullRequest("pr-new", 2, "2026-08-02T00:00:00.000Z");
  const sameDayLowNumber = pullRequest("pr-tie", 1, "2026-08-02T00:00:00.000Z");

  const grouped = grouping.of(
    [newer, older, sameDayLowNumber],
    [association("s1", "pr-new"), association("s1", "pr-old"), association("s1", "pr-tie")],
  );

  expect(grouped.get("s1")?.map((record) => record.id)).toEqual(["pr-old", "pr-tie", "pr-new"]);
});

test("the pull-request join is memoized on both of its inputs", () => {
  const grouping = createPullRequestGrouping();
  const prs = [pullRequest("pr-1", 1, "2026-08-01T00:00:00.000Z")];
  const links = [association("s1", "pr-1")];

  const first = grouping.of(prs, links);
  expect(grouping.of(prs, links)).toBe(first);
  // Either input changing has to invalidate it.
  expect(grouping.of([...prs], links)).not.toBe(first);
});

test("an association pointing at a missing pull request is dropped, as before", () => {
  const grouping = createPullRequestGrouping();
  const grouped = grouping.of([], [association("s1", "pr-gone")]);
  expect(grouped.get("s1")).toBeUndefined();
});

test("a session's pull requests keep identity when only another session's change", () => {
  const grouping = createPullRequestGrouping();
  const prA = pullRequest("pr-a", 1, "2026-08-01T00:00:00.000Z");
  const prB = pullRequest("pr-b", 2, "2026-08-02T00:00:00.000Z");
  const before = grouping.of([prA], [association("s1", "pr-a")]);
  const beforeS1 = before.get("s1");

  const after = grouping.of(
    [prA, prB],
    [association("s1", "pr-a"), association("s2", "pr-b")],
  );

  expect(after.get("s1")).toBe(beforeS1);
  expect(after.get("s2")?.map((record) => record.id)).toEqual(["pr-b"]);
});

test("the shared empty group is frozen", () => {
  // Every session with nothing shares it, so a write would corrupt all of them.
  expect(Object.isFrozen(EMPTY_GROUP)).toBe(true);
});
