/**
 * Per-session slices of the fleet snapshot, grouped once and handed back with
 * stable identity wherever the slice did not actually move.
 *
 * Two separate wins, and the second is the one that matters.
 *
 * Skipping the work: the fleet snapshot is replaced on every delta, so a
 * derivation keyed on snapshot identity re-groups thousands of events and
 * re-runs the pull-request join even when the wake-up was a heartbeat that
 * touched neither. Keying on the SOURCE ARRAY identity instead skips it, since
 * the store replaces only the slice a delta actually changed.
 *
 * Keeping identity: when the source array genuinely is replaced — one session
 * received one event — every session's group is rebuilt and gets a fresh array,
 * even for the thirty sessions whose slice is element-for-element the same. Any
 * downstream memo keyed on those arrays would then miss for all of them because
 * one of them changed. Handing back the previous array where the members are
 * unchanged is what makes such a memo able to hit at all; an earlier attempt at
 * one failed for exactly this reason.
 *
 * Groups are shared, so nothing downstream may mutate them. `toSessionVM`
 * filters and sorts into fresh arrays, which is fine; a future caller that
 * wants to sort in place has to copy first.
 */

import type { GitHubPullRequestRecord, SessionPullRequestRecord } from "@agent-canvas/shared";

type Keyed = { sessionId?: string };

/**
 * Shared by every session with nothing, so "none" is not an allocation.
 *
 * Typed readonly and frozen at runtime: the consumers only ever read — the
 * view-model derivation filters and sorts into fresh arrays — and the freeze
 * means a caller that ever does try to write into it fails loudly here rather
 * than quietly corrupting every session that shares it.
 */
export const EMPTY_GROUP: readonly never[] = Object.freeze([]);

function sameMembers<T>(a: readonly T[], b: readonly T[]) {
  if (a.length !== b.length) return false;
  for (let index = 0; index < a.length; index += 1) if (a[index] !== b[index]) return false;
  return true;
}

/**
 * Groups records by `sessionId`, memoized on the source array's identity.
 *
 * Records with no `sessionId` are skipped rather than filtered out by the
 * caller: a caller-side `.filter()` would build a new array every time and
 * defeat the memo before it was consulted. That is the whole reason attention
 * items — the one slice where the field is optional — are handled here.
 */
export function createSessionGrouping<T extends Keyed>() {
  let source: readonly T[] | null = null;
  let groups = new Map<string, T[]>();

  return {
    of(records: readonly T[]): ReadonlyMap<string, T[]> {
      if (source === records) return groups;
      const next = new Map<string, T[]>();
      for (const record of records) {
        const sessionId = record.sessionId;
        if (!sessionId) continue;
        const bucket = next.get(sessionId);
        if (bucket) bucket.push(record);
        else next.set(sessionId, [record]);
      }
      for (const [sessionId, bucket] of next) {
        const previous = groups.get(sessionId);
        if (previous && sameMembers(previous, bucket)) next.set(sessionId, previous);
      }
      source = records;
      groups = next;
      return next;
    },
    reset() {
      source = null;
      groups = new Map();
    },
  };
}

/**
 * Resolves each session's pull requests once, instead of once per session.
 *
 * Done per session this is a scan of every association plus a scan of every
 * pull request, so the fleet pays sessions x (associations + pull requests) on
 * every rebuild. Here it is one pass over each, and the per-session lists carry
 * identity forward on the same terms as the groupings above.
 *
 * Ordering matches what `toSessionVM` produced when it did this itself — by
 * `createdAt`, then by number — so nothing downstream sees a different list.
 */
export function createPullRequestGrouping() {
  let pullRequestSource: readonly GitHubPullRequestRecord[] | null = null;
  let associationSource: readonly SessionPullRequestRecord[] | null = null;
  let groups = new Map<string, GitHubPullRequestRecord[]>();

  return {
    of(
      pullRequests: readonly GitHubPullRequestRecord[],
      associations: readonly SessionPullRequestRecord[],
    ): ReadonlyMap<string, GitHubPullRequestRecord[]> {
      if (pullRequestSource === pullRequests && associationSource === associations) return groups;

      const byId = new Map<string, GitHubPullRequestRecord>();
      for (const pullRequest of pullRequests) byId.set(pullRequest.id, pullRequest);

      const next = new Map<string, GitHubPullRequestRecord[]>();
      for (const association of associations) {
        const pullRequest = byId.get(association.pullRequestId);
        // An association can outlive the pull request it points at; the
        // filter-based join dropped those silently, so this does too.
        if (!pullRequest) continue;
        const bucket = next.get(association.sessionId);
        if (bucket) {
          // Associations are not guaranteed unique per (session, pull request).
          if (!bucket.includes(pullRequest)) bucket.push(pullRequest);
        } else next.set(association.sessionId, [pullRequest]);
      }
      for (const [sessionId, bucket] of next) {
        bucket.sort(
          (left, right) =>
            Date.parse(left.createdAt) - Date.parse(right.createdAt) || left.number - right.number,
        );
        const previous = groups.get(sessionId);
        if (previous && sameMembers(previous, bucket)) next.set(sessionId, previous);
      }

      pullRequestSource = pullRequests;
      associationSource = associations;
      groups = next;
      return next;
    },
    reset() {
      pullRequestSource = null;
      associationSource = null;
      groups = new Map();
    },
  };
}
