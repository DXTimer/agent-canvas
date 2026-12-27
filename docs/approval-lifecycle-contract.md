# Exact approval lifecycle: source-backed design gate

Transport update (2026-10-01): ACP execution and ACP-only drivers are retired.
ACP results below are historical evidence. Current supported transports and
acceptance limits are recorded in [transport retirement](plans/transport-retirement.md).

Status: design only; approval lifecycle implementation is not complete. No provider calls were made.

Baseline: `8eebe127a22b40115e26a680a5b7d72ac2a63d4a`. Composer correction
`2f141af2a3184ada825eaeeba0992cae604247ed` is independent of this proposal.
The accepted activation correction is also separate.

## Why adding only an event is insufficient

1. The timeline is a retained window, not a durable approval ledger.
   `packages/daemon/src/sessions/runtime-event-buffer.ts` sets the default cap to
   2,000. `createPersistentRuntimeEventBuffer.append` in
   `packages/daemon/src/sessions/runtime-event-persistence.ts` passes that cap to
   the database write, and `replay` returns only the retained window.
   `pruneRuntimeEvents` in `packages/daemon/src/sessions/store.ts` deletes older
   rows without exempting unresolved requests. A pending approval can disappear
   from both SQLite and replay while another concurrent tool keeps streaming.
2. An approval action cannot currently distinguish acceptance from a no-op.
   `ProviderRuntime.respondToApproval` and the service method return `void`.
   Codex app-server, Claude SDK, and ACP connection implementations silently
   return for an unknown request ID; their outer wrappers can also do nothing
   when no live connection exists. A successful HTTP response therefore is not
   evidence that this exact provider request was accepted.
3. `createSessionApprovalActions` in
   `packages/daemon/src/sessions/approval-actions.ts` calls that void boundary,
   marks the session running, and resolves all session attention. This cannot
   represent two independent outstanding requests safely.
4. `deriveSessionTimeline` in
   `packages/control/src/data/session-timeline-model.ts` has no exact resolution
   event. Its resolved-ID overlay is client-only. Generic `notice` text lacks
   request identity, and `AttentionItemRecord` has no request/source-event link.
   Neither is a safe substitute for an authoritative resolution.
5. `FLEET_STATUS_RUNTIME_EVENT_TYPES` in
   `packages/shared/src/api-routes-events.ts` does not exempt approvals from
   runtime filtering. `FleetStore.seedRuntimeEvents` normally registers the
   selected session and resubscribes, but a `none`/not-yet-covering filter omits
   approval events. This identifies a subscription exposure, not a proven
   reconstruction of the reported live incident; no incident stream capture
   was available.

### Executed persistence check

Used the real SQLite schema, `createLoopbackDbClient`, and
`createPersistentRuntimeEventBuffer` with cap 3. Appended one unresolved
`approval_request` (`requestId: still-pending`), followed by three message
chunks. Created a fresh buffer on the same database and replayed the session.
Result:

```json
{
  "pendingRequestBeforePruning": "still-pending",
  "retainedTypes": ["message_chunk", "message_chunk", "message_chunk"],
  "pendingRequestSurvives": false
}
```

No provider, live fixture, or external database was involved. This is evidence
of the storage limit, not acceptance evidence for a new lifecycle.

## Minimum additional server/runtime work

### 1. Retained lifecycle projection and exact identity

Add a migrated approval lifecycle table, retained for the session's lifetime
independently of the token-event cap. Give each request occurrence an opaque
`approvalId`, bound to session ID, provider instance, binding/incarnation, native
request ID, and request event sequence. Native JSON-RPC IDs alone are not a
durable occurrence key across provider reconnections. Two outstanding requests
must occupy different rows, even within one turn.

Persist each request and its lifecycle projection atomically before making it
actionable or broadcasting it. Extend the existing runtime replay response
with a sequence-consistent approval snapshot (including unresolved rows older
than the retained timeline) and watermark. Avoid an independently fetched
pending list that can race its resolution stream. Event retention may remain
bounded; lifecycle retention and idempotency cannot rely on that window.

### 2. Truthful provider acceptance and action idempotency

The existing approval action remains the sole UI mutation route. Extend its
request with the exact `approvalId` and stable action/idempotency ID. Validate
session ownership, binding/incarnation, occurrence, and current state before
dispatch. A stale/missing occurrence must fail without changing any current
request or session attention.

Change the provider boundary to return an explicit accepted receipt or a typed
failure, including unknown request and disconnected binding. Emit acceptance
only after the particular pending provider callback/transport response has
been accepted by that adapter boundary. This is not a claim of a remote model
acknowledgement where the protocol offers none. Do not delete the pending map
entry before a synchronous dispatch failure can be recovered.

Serialize competing actions per occurrence. Persist action intent before
dispatch; an identical completed retry returns its receipt without another
provider call, and a different decision against a completed occurrence fails
with conflict. Define an explicit `delivery_unknown` state for a crash between
provider acceptance and durable completion: do not silently resend or present
it as resolved. Recovery requires provider reconciliation where supported or
explicit operator action. Exactly-once delivery across that crash window
cannot be manufactured by an HTTP idempotency key alone.

### 3. Durable resolution event and live delivery

Add a shared `approval_resolved` runtime event carrying session ID, native
request ID, `approvalId`, action ID, exact allow/deny resolution, and
`resolvedAt` (plus the normal provider envelope). Commit its receipt and
lifecycle row atomically with its durable sequenced event, then broadcast via
the existing stream. Failed dispatches must not produce this event.

Link attention to the exact approval occurrence. Resolving one request must
not resolve siblings. Derive session attention/running status from remaining
pending requests rather than unconditionally marking it running. Forward the
same identity and action ID to the owning remote host; only that owner commits
the resolution.

Exempt approval lifecycle events from the optional high-volume runtime-event
filter, or provide an equivalent always-on lightweight lifecycle subscription.
Preserve existing selected-session replay, cursor merging, duplicate sequence
handling, and owner fencing. This change must be verified through actual HTTP
SSE and replay, not only direct calls to the client store.

### 4. UI reduction and action safety

Reduce the authoritative snapshot and newer sequenced events by
`sessionId + approvalId`. Replays and duplicate resolution events are no-ops;
resolving A does not remove B. Display known resolved history as resolved and
only confirmed pending occurrences as actionable. Do not infer resolution
from message text, tool activity, generic status, or globally resolved attention.

Return/await the actual action promise through the render-model/controller.
Keep per-occurrence submitting/error state. Do not optimistically erase a
request on a failed POST; fence late success/error callbacks across selection,
request replacement, and unmount. Revalidate current identity at click/dispatch
time, not only when the panel was first rendered.

Legacy history has no exact resolution receipts and cannot be repaired by
guessing. Present unverifiable legacy requests read-only with an explicit
unavailable/reconciliation state; do not automatically reactivate them after
reload. Confirm this migration behavior before shipping.

## Required acceptance matrix

- Real server action + SQLite + durable replay + HTTP SSE boundary, with
  recording adapter tests but no external provider calls in this source gate.
- Two outstanding requests: resolving A leaves B actionable, independently of
  generic running/tool/status events and regardless of event order at the UI.
- Request and resolution survive daemon restart and replay-window pruning;
  duplicate events and identical action retries do not redeliver to the adapter.
- Unknown/stale request, wrong session/incarnation, conflicting action,
  disconnected adapter, and rejected dispatch do not clear current requests.
- Inject persistence failures before and after dispatch and restart between
  stages; uncertain delivery stays explicitly non-actionable, never fabricated
  as accepted or automatically retried.
- Mounted browser observes live arrival without reload, then reloads with only
  authoritative pending occurrences actionable. Include `none` filter,
  resubscription overlap, late replay, multiple approvals, and navigation races.
- A later separately authorized real-provider run is still required before
  claiming provider/harness operational acceptance.

## Stop decision

The current retained event store cannot alone provide the requested exact
durable lifecycle and idempotency. The minimum expansion is a lifecycle
projection/migration, sequence-consistent replay, and an explicit adapter
acceptance/failure contract with crash-window semantics. Per the task's
conditional stop instruction, this change is a design gate, not a partial
`approval_resolved` implementation or a claim that approvals are fixed.
