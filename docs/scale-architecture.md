# Fleet data-plane scaling

## Invariants

- Browser initialization must not load history-sized collections.
- A slow or offline remote daemon must not delay the first usable local view.
- Historical records stay on the owning daemon and are read with keyset pagination.
- Fleet responses are bounded by a per-host limit and carry explicit partial/failure metadata.
- Aggregate queries operate on durable projections, not the complete raw fact stream.

## Read paths

### Initial application load

`GET /api/bootstrap?scope=fleet` reads the local operational state and the durable
last-known-good projection for each paired host. It does not make a remote network call.
The control client paints that response, then starts
`GET /api/bootstrap?scope=fleet&refresh=wait` in the background.

Each local bootstrap includes:

- at most 200 active and 25 recent terminal sessions;
- at most five recent events for each included session;
- bounded contexts, projects, deployments, attention items, and canvases;
- no usage history, secrets, canvas document graph, or Library snapshot.

Secrets, Library state, and a canvas document graph are loaded only when their owning view
is opened.

### Historical sessions and usage

`GET /api/sessions/page` and `GET /api/usage/page` use descending
`(timestamp, id)`-style keyset cursors. Offset pagination is intentionally avoided because
its cost and consistency degrade as history grows.

`GET /api/usage/summary` reads `session_usage_daily_rollups`. Exact partial-day boundaries
are read from the indexed raw facts and combined with full-day rollups. The raw
`session_usage` table remains the source of truth for drill-down and rebuilding projections.

Usage inserts synchronously rebuild only the affected session/day buckets. Backup import
rebuilds the derived rollups before commit. Schema migration performs a one-time rollup
backfill for existing databases.

## Fleet consistency and failures

Remote bootstrap refreshes run in parallel with a 2.5-second per-host timeout. Successful
responses replace that host's durable projection. A failure records its host, address, and
message while retaining the last-known-good data. Responses distinguish `fresh`, `stale`,
and `missing` hosts and set `partial` whenever the fleet view is incomplete.

Insights are lazy and may query paired hosts when opened. Each host returns a bounded
server-side summary or page; the controller merges those bounded responses and reports
per-host failures.

## Compatibility endpoints

`/api/snapshot`, `/api/sessions`, and `/api/usage` remain compatibility surfaces. They are
not part of browser initialization. New UI work must use bootstrap, summary, and page
endpoints so client memory and transfer size remain bounded.

## Acceptance

Run:

```sh
bun run verify:scale
```

The harness starts ten real Agent Canvas daemon processes, seeds one million raw usage
records, refreshes the fleet projection, queries all-time and date-filtered summaries,
walks bounded session/usage pages, and stops one remote daemon to verify stale-data failure
isolation. It fails when a bounded read exceeds one second, a parallel fleet refresh exceeds
four seconds, a payload exceeds its budget, or a response loses its truncation/failure
metadata.
