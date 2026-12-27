# Agent Canvas backup contract

Agent Canvas backups are portable service-state archives. They are not machine images and they do
not replace source control or a filesystem backup.

The selection policy and the serialized bundle schema are versioned independently. Every exported
bundle embeds the complete policy that produced it. A database table added during development must
be classified explicitly before the backup policy tests will pass; it cannot silently fall through.

## Included

- Canvas and workspace state: canvases, objects, relations, presentations, workspaces, context
  packages, agent tasks, and proposals.
- Portable session history: filesystem-context metadata, sessions, normalized events, retained
  canonical runtime events, usage, and attention history.

Restores use merge semantics. Existing record IDs win. Sessions that were active at export become
stopped history, and open attention items become resolved. No process is automatically resumed.

Policy version 42 corrects exclusion metadata for conversation tables that the
exporter already included. Final-reply storage references are expanded into
ordinary `assistantTextSnapshot` values in portable bundles and compacted again
after import. Routine progress history is discarded under the lean-history
policy; meaningful messages, reasoning, tools, completions and interaction
receipts remain readable. Restore never turns imported history into native
execution authority.

Policy version 43 adds `conversation_tool_output_chunks` to portable history.
Large tool results keep a preview/reference in the canonical item and their exact
retained text or JSON in separate chunks. Export includes those chunks; import
validates their identity, sequence and byte count in the same transaction, and
rolls back if any are missing. Older inline results are compacted on import.
These retained results are included even though external raw diagnostic files
remain excluded. No new history expiry is introduced.

## Excluded

- Credentials and trust: secrets, provider configuration, daemon private identity, pairing tokens,
  and trusted-host policy.
- Live runtime state: provider resume bindings, PTYs, rmux processes, child processes, locks, and
  stream cursors. This includes Herald source/route activation, exact-Q poller ownership, inbox
  payload/assertion evidence, poison quarantines, settlement handles, and reserved trigger dispatches.
- Reconstructible or machine-local inventory: hosts, projects, deployments, discovered skills, and
  MCP inventory/configuration. MCP records may contain environment credentials and headers.
- External files: repositories, worktrees, generated artifact files, raw diagnostic event files,
  and previous backup archives.

Rows that contain `raw_ref` retain the normalized record but the reference is cleared during export
because raw diagnostic files are not included.

Portable import cannot activate an external trigger: executable Herald tables are omitted, and a
clean portable replacement clears any same-host Herald source, route, poller, inbox, settlement,
receipt, delivery, poison quarantine, and dispatch state before importing workflow history. A whole-machine or raw
database restore on the same host is different: it can restore live-looking owner epochs, leases,
credentials, and `ack_pending` evidence. Operators must fence the old consumer, reconcile the exact
Q and authorization, and intentionally resume it before polling after such a restore.

## Evolution rules

1. Classify every new database table or external state source as included or excluded.
2. Increment the policy version when the data-selection boundary changes.
3. Increment the bundle schema version only for incompatible serialization changes.
4. Preserve readers for supported older bundle versions or provide an explicit migration.
5. Never introduce credentials, trust material, or live-process state through an implicit table
   addition.
