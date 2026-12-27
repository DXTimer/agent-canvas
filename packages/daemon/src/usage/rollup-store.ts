import type { SessionStoreDatabase } from "../sessions/store";

export type UsageRollupBucket = {
  sessionId: string;
  bucketDay: string;
};

const ROLLUP_COLUMNS = `
  bucket_day,
  session_id,
  host_id,
  runtime_adapter,
  session_title,
  session_status,
  model,
  usage_relation,
  records,
  cost_records,
  input_tokens,
  cached_input_tokens,
  cache_creation_input_tokens,
  cache_read_input_tokens,
  cache_write_input_tokens,
  output_tokens,
  reasoning_output_tokens,
  total_tokens,
  total_cost_usd
`;

const ROLLUP_SELECT = `
  substr(candidate.timestamp, 1, 10) AS bucket_day,
  candidate.session_id,
  COALESCE(candidate.host_id, 'unknown') AS host_id,
  COALESCE(candidate.runtime_adapter, 'unknown') AS runtime_adapter,
  COALESCE(candidate.session_title, candidate.session_id) AS session_title,
  COALESCE(candidate.session_status, 'archived') AS session_status,
  COALESCE(candidate.model, 'unknown') AS model,
  candidate.usage_relation,
  COUNT(*) AS records,
  SUM(CASE WHEN candidate.total_cost_usd IS NOT NULL THEN 1 ELSE 0 END) AS cost_records,
  COALESCE(SUM(candidate.input_tokens), 0) AS input_tokens,
  COALESCE(SUM(candidate.cached_input_tokens), 0) AS cached_input_tokens,
  COALESCE(SUM(candidate.cache_creation_input_tokens), 0) AS cache_creation_input_tokens,
  COALESCE(SUM(candidate.cache_read_input_tokens), 0) AS cache_read_input_tokens,
  COALESCE(SUM(candidate.cache_write_input_tokens), 0) AS cache_write_input_tokens,
  COALESCE(SUM(candidate.output_tokens), 0) AS output_tokens,
  COALESCE(SUM(candidate.reasoning_output_tokens), 0) AS reasoning_output_tokens,
  COALESCE(SUM(candidate.total_tokens), 0) AS total_tokens,
  COALESCE(SUM(candidate.total_cost_usd), 0) AS total_cost_usd
`;

const ELIGIBLE_PREDICATE = `
  NOT (
    (
      candidate.usage_kind = 'child_aggregate'
      OR (
        candidate.usage_relation = 'child'
        AND candidate.scope = 'run'
        AND json_valid(candidate.metadata_json)
        AND json_type(candidate.metadata_json, '$.totalToolUseCount') IN ('integer', 'real')
      )
    )
    AND candidate.child_session_id IS NOT NULL
    AND EXISTS (
      SELECT 1
      FROM session_usage detailed
      WHERE detailed.session_id = candidate.session_id
        AND detailed.child_session_id = candidate.child_session_id
        AND detailed.usage_kind = 'child_request'
    )
  )
`;

const ROLLUP_GROUPING = `
  substr(candidate.timestamp, 1, 10),
  candidate.session_id,
  COALESCE(candidate.host_id, 'unknown'),
  COALESCE(candidate.runtime_adapter, 'unknown'),
  COALESCE(candidate.session_title, candidate.session_id),
  COALESCE(candidate.session_status, 'archived'),
  COALESCE(candidate.model, 'unknown'),
  candidate.usage_relation
`;

export function usageRollupBucketForRecord(record: {
  sessionId: string;
  timestamp: string;
}): UsageRollupBucket {
  return {
    sessionId: record.sessionId,
    bucketDay: record.timestamp.slice(0, 10),
  };
}

export function rebuildUsageRollupBuckets(db: SessionStoreDatabase, buckets: UsageRollupBucket[]) {
  const uniqueBuckets = new Map(
    buckets.map((bucket) => [`${bucket.sessionId}\u0000${bucket.bucketDay}`, bucket]),
  );
  const remove = db.prepare(
    "DELETE FROM session_usage_daily_rollups WHERE session_id = ? AND bucket_day = ?",
  );
  // The day is matched as a half-open RANGE rather than `substr(timestamp, 1,
  // 10) = ?`. The two select exactly the same rows -- an ISO timestamp is in
  // [day, day+1) precisely when its first ten characters are that day -- but a
  // function wrapped around the column is unindexable, so the substr form made
  // SQLite seek on `session_id` alone and then evaluate substr, and the
  // correlated EXISTS below, against every usage row the session had ever
  // written. This runs on every usage insert, so its cost grew with the
  // session's whole history rather than with the day being rebuilt: 33k rows
  // scanned to rebuild a bucket of 7k, logged at 820-902ms on the thread that
  // also serves the terminal WebSockets.
  //
  // As a range it seeks `idx_session_usage_session_timestamp` directly to the
  // day. `date(?, '+1 day')` is a constant expression over a parameter, so it
  // is evaluated once and still bounds the scan -- keeping the day arithmetic
  // in SQL rather than reimplementing calendar rollover in JS.
  const rebuild = db.prepare(`
    INSERT INTO session_usage_daily_rollups (${ROLLUP_COLUMNS})
    SELECT ${ROLLUP_SELECT}
    FROM session_usage candidate
    WHERE candidate.session_id = ?
      AND candidate.timestamp >= ?
      AND candidate.timestamp < date(?, '+1 day')
      AND ${ELIGIBLE_PREDICATE}
    GROUP BY ${ROLLUP_GROUPING}
  `);

  for (const bucket of uniqueBuckets.values()) {
    remove.run(bucket.sessionId, bucket.bucketDay);
    rebuild.run(bucket.sessionId, bucket.bucketDay, bucket.bucketDay);
  }
}

export function rebuildUsageRollups(db: SessionStoreDatabase) {
  db.prepare("DELETE FROM session_usage_daily_rollups").run();
  db.prepare(
    `
      INSERT INTO session_usage_daily_rollups (${ROLLUP_COLUMNS})
      SELECT ${ROLLUP_SELECT}
      FROM session_usage candidate
      WHERE ${ELIGIBLE_PREDICATE}
      GROUP BY ${ROLLUP_GROUPING}
    `,
  ).run();
}
