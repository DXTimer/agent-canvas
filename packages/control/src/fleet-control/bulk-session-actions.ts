export type BulkSessionActionResult = {
  succeeded: string[];
  failed: Array<{ sessionId: string; message: string }>;
};

export type DeleteAndCleanupResult = {
  deletion: BulkSessionActionResult;
  cleanup: BulkSessionActionResult;
  cleanupSkippedAfterDeleteFailure: number;
};

export async function runBulkSessionAction(
  sessionIds: string[],
  action: (sessionId: string) => Promise<unknown>,
): Promise<BulkSessionActionResult> {
  const results = await Promise.allSettled(sessionIds.map((sessionId) => action(sessionId)));
  return results.reduce<BulkSessionActionResult>(
    (summary, result, index) => {
      const sessionId = sessionIds[index];
      if (result.status === "fulfilled") {
        summary.succeeded.push(sessionId);
      } else {
        summary.failed.push({
          sessionId,
          message: result.reason instanceof Error ? result.reason.message : String(result.reason),
        });
      }
      return summary;
    },
    { succeeded: [], failed: [] },
  );
}

export async function runDeleteAndCleanup({
  sessionIds,
  cleanupTargets,
  deleteSession,
  cleanupContext,
}: {
  sessionIds: string[];
  cleanupTargets: Array<{ contextId: string; referencingSessionIds: string[] }>;
  deleteSession: (sessionId: string) => Promise<unknown>;
  cleanupContext: (contextId: string) => Promise<unknown>;
}): Promise<DeleteAndCleanupResult> {
  const cleanup = await runBulkSessionAction(
    cleanupTargets.map((target) => target.contextId),
    cleanupContext,
  );
  const queuedContextIds = new Set(cleanup.succeeded);
  const retainedSessionIds = sessionIds.filter((sessionId) =>
    cleanupTargets.some(
      (target) =>
        target.referencingSessionIds.includes(sessionId) && !queuedContextIds.has(target.contextId),
    ),
  );
  const retained = new Set(retainedSessionIds);
  const deletion = await runBulkSessionAction(
    sessionIds.filter((sessionId) => !retained.has(sessionId)),
    deleteSession,
  );
  deletion.failed.push(
    ...retainedSessionIds.map((sessionId) => ({
      sessionId,
      message: "Workspace cleanup inventory could not be queued; session was retained.",
    })),
  );

  return {
    deletion,
    cleanup,
    cleanupSkippedAfterDeleteFailure: 0,
  };
}
