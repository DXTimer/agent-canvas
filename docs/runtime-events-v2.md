# Canonical runtime events v2

`RuntimeEvent` is the authority for new provider facts. The daemon and control client cut over together through `coding.runtime-events.v2`. Historical normalized records remain readable, and human commands and domain audit records retain their separate recorder. Retired JSON and ACP execution paths remain retired.

## Producer and consumer inventory

| Boundary                   | Producer / authority                                                                                                   | Committed consumers                                                                                                   |
| -------------------------- | ---------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------- |
| Claude Agent SDK           | `claude-sdk-provider` connection and native message mappers; native session, message, permission and result identities | Conversation, approval ledger, lifecycle, usage, activity, workflow and supervision                                   |
| Codex app-server           | Owned connection, native notifications and response lifecycle; thread/turn/item and RPC IDs                            | Same canonical projections; exact approval/input responses retain delivery receipts                                   |
| OpenCode SDK               | Native SDK session/event stream, permission/question lifecycle and owned server cleanup                                | Same canonical projections; real model acceptance is qualified in the acceptance report                               |
| Claude/Codex PTY runners   | `EmitRuntimeFact` port for startup/connect diagnostics; no normalized recorder or status callback                      | Canonical diagnostics and attachment evidence                                                                         |
| PTY registration           | Terminal bytes remain on the terminal channel; observations and confirmed process exit enter the CLI provider          | Terminal viewers separately; provider facts only after SQLite commit                                                  |
| Claude hooks               | `UserPromptSubmit`, tool and stop hooks; occurrence ID from durable file/inode/byte cursor                             | Canonical turn/tool facts; hook cursor advances after commits                                                         |
| Claude transcripts         | Native item snapshots, prompt IDs, ancestry and explicit interruption metadata; source cursor for occurrence identity  | Conversation snapshots and canonical cumulative usage; known transcript keeps polling even without another hook       |
| Claude discovery           | Verified registry/agents observations scoped to profile and native process                                             | Runtime observations, activity and availability; discovery never guesses process completion from a missing attachment |
| Startup / recovery         | Reattach rmux or resume a retained structured transport; native readiness/status is emitted as a canonical fact        | Durable session state and readiness notifications after commit                                                        |
| Human stop                 | Human command may write `stopping`; acknowledged native cleanup emits `stopped`                                        | Existing human/domain audit plus the canonical terminal outcome                                                       |
| Usage repair / backfill    | Explicit historical repair operation with current usage IDs and cumulative replacement                                 | Usage rows and rollups; never live provider lifecycle or action delivery                                              |
| Raw provider subscriptions | One ingestion subscription in daemon wiring; adapters retain native control-request memory                             | No raw supervision, conductor or readiness subscription                                                               |
| Committed stream           | `publishCommittedRuntimeEvent` after worker commit                                                                     | Supervision reports, conductor/root listeners, readiness, conversation scheduler, canvas and workflow observers       |
| Historical reads / rebuild | Conversation snapshots/checkpoints first; read-only normalized fallback where canonical data does not exist            | Review, canvas output, fleet activity and report repair; no replayed prompts/messages/actions                         |

Binding persistence retains native resume identity and control metadata. It is not a second session lifecycle reducer. The existing `runtime-event-session-state` reducer runs inside the append transaction. New provider observations do not call the general normalized recorder. Human/domain records such as stop commands, review checkpoints and workflow audit remain separate. Root-conductor cleanup awaits buffered commits and acknowledged provider stop before committing its terminal outcome; it consumes the committed stream for provider activity.

## Occurrence identity, order and atomicity

New producers supply an occurrence ID and runtime generation. The receipt key is `(sessionId, providerInstanceId, runtimeGenerationId, eventId)`. Native thread, turn, item, stream and parent identities stay on the canonical fact. Sources without an occurrence ID use a durable file cursor when available, or a unique observation ID; matching text is never a receipt. Native Claude `prompt_id` / transcript `promptId` correlate turns. Older hooks without that field use a labeled derived cursor identity and bounded timestamp correlation, without claiming it is native.

Provider timestamps are preserved. Per-session durable sequences determine delivery order and are allocated only after occurrence admission. The worker uses one `IMMEDIATE` append transaction for:

- Canonical event and constituent receipts.
- Conversation snapshots and exact approval/input state.
- Runtime observations and session lifecycle through the existing reducer.
- Generic attention, cumulative usage and usage rollups.
- `SessionRecord.runtimeSummary`, plus durable active-tool/child indexes.
- Durable sequence heads, independent of the transient replay cache.

Duplicates and stale generations return without a new sequence, projection, broadcast or action. A failure before commit rolls everything back. Hook/transcript cursors await canonical commits, so replay after a crash cannot skip uncommitted source records. A downstream failure after commit cannot make a retry publish or dispatch the occurrence again. Workflow attempts, approval actions and delivery receipts retain their existing fences; rebuilding is a read/projection operation, not live delivery.

The compact summary contains sequence/generation, last activity, root turn/message/error, terminal outcome, pending count/attention IDs and active tool/child previews. Text previews are UTF-8 bounded to 512 bytes; attention ID previews are bounded to 128 and active-work previews to 32 per kind. Full interactions and active work remain durable even when a preview is truncated. Late output repairs the appropriate conversation/report without replacing a newer root turn's preview or waking supervision again.

## Lifecycle contract

- Completing or interrupting a turn leaves an interactive session available for continuation.
- A confirmed managed exit `0` finishes the session. Nonzero, signal (including a reported code `0` with signal), and unexplained null exits fail it.
- An acknowledged human-stop cleanup owns the stopped outcome. Failed cleanup cannot claim a confirmed stop.
- rmux records the managed command's exit code in a private owned receipt directory. Losing its control client without such evidence yields `unavailable`, not a fabricated worker exit. Graceful daemon shutdown leaves rmux workers alive.
- Nonfatal errors are diagnostics. Fatal errors and terminal status facts produce one terminal outcome per runtime generation.
- Child boundaries cannot finish the parent or resolve its interactions. Exact approval/input occurrences resolve through their authoritative response lifecycle. Process loss can make native controls unavailable without manufacturing a successful response.
- Closed generations can retain late output in readable history, but cannot reopen work or dispatch live actions. Superseded generations cannot mutate the current session.
- A literal interruption-looking user message has no lifecycle authority. Claude's native `interruptedMessageId` metadata supplies the interruption proof, scoped to its native prompt; child transcript markers cannot end the root turn.

## Upstream text batching

The coalescer runs before queue submission. Eligible events are explicitly identified assistant/thought **deltas**. Compatibility requires equal provider instance/kind, generation, session, thread/parent thread/turn/item ancestry, turn, item/native item, stream, role and delta mode. Snapshots, user messages, tool output, unidentified text and every incompatible event flush preceding text for that session before admission.

The first eligible delta after idle is immediate. The trailing deadline is fixed and cannot slide on arrivals. Production constants are **10ms and 2KiB**, with at most **64 constituents** and the existing **64KiB serialized-event bound**. A batch persists concatenated text and ordered constituent IDs, native timestamps and UTF-8 byte lengths. The worker removes already-received constituents before folding text and allocates one sequence for an accepted batch, including partially overlapping replay. UTF-8 boundaries are validated transactionally.

Requests, lifecycle/tool transitions, errors and interruption flush through the same incompatibility rule. Stop, relocation/export and graceful shutdown explicitly flush and drain. The database closes after pending canonical commits and supervision settlement. Abrupt daemon termination may lose only uncommitted, unbroadcast buffered text. Native history or retained cursors recover supported sources; unavailable/incomplete evidence remains explicit when recovery cannot prove missing output.

Incremental replay is now transient: **2,000 events / 4 MiB per session**, **32 MiB total**, and **50 cached sessions**, evicted by least recent use. Live publication still follows durable admission. Restart, a missing sequence or eviction returns an explicit reset with the newest **100 visible conversation snapshots** and the durable head and approvals; older retained items remain available through history pagination. A read-only history worker serves these transactional snapshots independently of the writer queue. Client cache/session bounds and **33ms notification batching** remain unchanged. `session_activity` broadcasts compact checkpoints to unopened sessions without subscribing them to transcript payloads. The client fences checkpoint sequence and host/placement ownership. Older hosts receive an explicit update-required state, and the remote bridge refuses a v1 stream.

Retained history keeps messages (including reasoning), tool inputs/results, turn metadata, questions/approvals, errors, warnings, plans, changes and usage facts. Routine `starting`, `running`, `stopping` and `needs_attention` status history, informational notices without a response or resolution receipt, and raw runtime observations are no longer accumulated in `conversation_items`. Their state reducers and live delivery still run. Stopped/failed/finished outcomes, provider response receipts and native request-resolution notices remain retained. Deduplication receipts have no new expiry or cap.

When a completion exactly matches an already stored assistant message in the same provider/generation/thread/turn scope, storage retains a message reference instead of a second reply body. Page queries resolve it to the unchanged public `assistantTextSnapshot`. If that message later changes, copy on write preserves the original final answer. Different or explicitly empty final snapshots remain inline. No age or total-item limit is imposed on meaningful conversation history.

Tool output uses a separate, lossless storage path. Output stays inline only when both its UTF-8 body and serialized JSON fit **16 KiB**. Larger output becomes a bounded head/tail preview plus `outputRef`; the full body is stored in UTF-8-safe **16 KiB chunks**, atomically with the canonical item and receipt. Streaming output appends newly arrived chunks rather than rewriting the assembled body on every delta. A replacement snapshot creates a new version; an empty replacement removes the old output. Structured results retain their JSON representation. The admission limiter still bounds tool metadata/input and other event fields, but no longer truncates admitted tool output. This cannot restore bytes a provider or an earlier daemon already discarded.

History HTTP requests run on the read worker. The session-scoped tool-output endpoint checks the item's current version and rewind visibility, then returns at most four chunks (**64 KiB**) plus the next chunk cursor. Expanding a tool shows its preview; the user explicitly loads output pages, and the browser displays one page at a time. Output has no new age or total-size expiry. Large output remains in the same SQLite file as history for now; this is a payload/worker change, not the proposed physical database split.

Claude hook/transcript and Codex rollout JSONL reads and JSON decoding run on the read worker in pages of **128 records / 256 KiB**. One complete record larger than the byte budget is allowed to preserve native evidence. Ingestors await canonical/usage commits before advancing source cursors, and yield between pages. Codex PTY identity and rollout-path discovery also run on the worker; output forwarding does not await discovery. Concurrent discovery is coalesced and stale terminal/generation results are rejected. This leaves some synchronous control/read-model operations on main; it does not establish that the whole daemon is free of blocking work.

## Migration, backup and relocation

Migration `0098` is idempotent: add nullable `runtime_summary_json`, occurrence receipts and durable active-work indexes; seed only IDs explicitly present in historical canonical events/batch constituents; invalidate the bootstrap cache. Existing events are preserved. Coarse normalized history does not acquire invented native identities or rich facts.

Migration `0105-lean-conversation-history` applies the retention policy to existing items, preserves sequence heads and receipts, and shares exact duplicate final replies. It deletes legacy SQL replay rows only when an explicit occurrence ID has a matching conversation projection receipt. Unproven legacy rows remain compatibility history. New canonical admission neither inserts nor prunes SQL replay rows. The boot migration is idempotent; its full-data scratch audit took about 20–30 seconds. Deletion reduces logical payload and makes pages reusable; it does not immediately shrink the SQLite file.

Migration `0106-conversation-tool-output` moves existing large tool bodies into chunks and keeps their exact retained content. It runs once at startup, before serving begins; its cost depends on existing bulk history. Source bytes previously truncated by old admission limits remain unavailable.

Whole database backups preserve the new fields/tables. Portable conversation backups retain summary/history and tool-output chunks but mark imported summary as history-only; they do not import live control receipts or dispatch actions. Export expands internal final-reply references; import compacts them after all message rows are present. Tool-output references and chunks remain portable; imports reject missing or inconsistent chunks atomically. Relocation transfers canonical history, bulk tool output, constituent receipts, active work and summary alongside existing continuation data, and validates references and the sequence head without requiring a SQL replay tail. Source runtimes are quiesced, buffered commits drain before export, and ownership/attempt fences continue to apply. Deletion clears session-owned receipt/work rows without deleting retained historical usage.

## Evidence and limits

See [current scoped acceptance](acceptance/runtime-events-2026-10-03.md), [original acceptance report](acceptance/runtime-events-2026-10-02.md), [primary benchmark](acceptance/runtime-events-benchmark-2026-10-02.json) and [rendered-content repeat](acceptance/runtime-events-benchmark-rendered-2026-10-02.json). The user excluded OpenCode from #31 acceptance on 2026-10-03; this does not turn its unverified real operations into accepted behavior. Benchmark sources are synthetic; they establish batching behavior through the actual daemon/SQLite/SSE/control-store/timeline path, not third-party provider acceptance. Broader work in #33–#37 is outside this change.
