# Decisions

Status: accepted. This file records resolved design decisions for the
AI-native canvas. When another concept doc conflicts with this file, this file
wins and the other doc should be updated.

## D1: New Primitives Replace The Current Canvas Records

`objects`, `relations`, `presentations`, and `canvases` are the core records.
The existing `canvas_nodes`, `canvas_links`, and `canvas_frames` records are
migrated into the new model and retired. There is no long-lived compatibility
layer and no parallel graph.

Migration mapping:

- canvas node -> durable object plus one presentation
- canvas link -> relation, using the kind mapping in D5
- canvas frame -> visual-only frame presentation

Rationale: the new primitives are the model we deliberately designed. Forcing
them to coexist with the current records would compromise both. Existing
models are taken over and reworked, not preserved as a second source of truth.

## D2: One Canonical Graph Owner

The fleet has one main node; other daemons register with it. The canonical
work graph lives in exactly one store, owned by the main node (today, the main
daemon's SQLite database). Worker daemons own host-local process truth only
and report upward. The control UI, MCP, CLI, and HTTP surfaces are all clients
of the graph manager API on the main node.

Multi-main replication, leader election, and offline merge are explicitly out
of scope for now. What matters is unambiguous ownership.

## D3: Single Object Identity Space

Everything that participates in relations has a row in `objects`: stable id,
object kind, timestamps, and attribution. Runtime domains with heavy typed
records (sessions, hosts, filesystem contexts) keep their typed tables and are
bridged into the graph with object rows that reference the typed record.

Relations reference object ids only. "Relation creation rejects dangling
references" means object-id integrity, never polymorphic references into
multiple id spaces.

An object may have any number of presentations, including several on the same
canvas.

## D4: Relations Are The Only Edge Concept

Anything that connects two durable things is a relation. A competing or
adjacent concept is introduced only when:

- it is not an edge (objects, presentations, canvases, agent tasks, context
  packages, proposals), or
- relations could only serve it through genuinely awkward hacks, documented at
  the time the new concept is introduced.

Consequences:

- Workspace membership is `contains` relations. There is no
  `workspace_memberships` table.
- Provenance is relations plus attribution fields on objects and relations.
  There is no `provenance_events` table. The escape hatch: introduce an event
  log only if a real need appears that relations demonstrably cannot serve,
  such as high-volume runtime telemetry that would bloat the graph.
- Agent assignments are `assigned_to` relations; assignment policy lives on
  the relation or a linked instruction object, not in a hidden runtime table.

## D5: First-Slice Relation Vocabulary

The first slice supports exactly these kinds:

```text
contains
references
produced
uses
derived_from
depends_on
blocks
runs_on
assigned_to
```

Legacy canvas link kinds migrate as:

```text
depends_on -> depends_on
spawned    -> produced
follows_up -> derived_from
produced   -> produced
blocks     -> blocks
references -> references
belongs_to -> contains, direction reversed
runs_on    -> runs_on
uses       -> uses
```

Later kinds (`variant_of`, `summarizes`, `implements`, `evaluates`, `answers`,
`supersedes`, `selected_for`, `rejected_for`) extend this vocabulary without
schema changes. Semantic selection is named `selected_for`/`rejected_for` so
it cannot be confused with visual selection state on presentations.

## D6: Relation Status And Origin Are Separate Fields

```text
status: proposed | confirmed | rejected | archived
origin: user | agent | inference | layout
```

"User-confirmed", "agent-proposed", "inferred", and "visual-only" are
combinations of these two fields, not a single enum. Relations carry an
optional rationale; agent-created relations should include one.

## D7: Workspace Promotion And Membership Are Explicit

Frames are visual-only until the user promotes them to represent a workspace.
The UI may suggest promotion; nothing is promoted silently.

Dragging a presentation into a workspace frame creates at most a proposed
`contains` relation, which requires confirmation before it becomes semantic
membership. Dragging out proposes removing the membership the same way.

## D8: Proposal Commit Semantics

Proposals are validated against the current graph at commit time. Each patch
commits or fails individually; partial acceptance is per patch. Stale or
conflicting patches fail with a reported reason and are never force-applied.

There is no hard undo. Reverting committed work uses archive plus
`supersedes` relations so history is preserved.

## D9: Context Builder Consumes Stored Summaries

The context package builder is deterministic and never calls a model.
Summaries included in packages are stored content, written earlier by agent
tasks or maintenance work. When a summary is missing, the builder degrades to
raw content within budget or lists the object as retrievable. Summary
generation is a separate concern from package assembly.

## D10: Agent Tasks And Sessions

The agent task is the durable graph-facing record of an invocation. A real
runtime executes it through the provider/session adapter boundary, and the task
is linked to its session with explicit relations. Mock agents remain test-only:
they can exercise lifecycle infrastructure but never count as product
acceptance or proof that a feature works.

## D11: Artifacts And Raw Content

There is no artifacts table today. An explicit normalized
`artifact_produced` event may create a generic artifact object. A file-change
event is evidence of a changed path, not evidence that the harness created an
artifact, and must never be promoted to one.

Harness-owned outputs such as a Claude Artifact publication use the durable
`harness_output` bridge defined in D14. For artifact and capture objects alike,
indexed metadata and extracted text live in SQLite while large raw payloads
live in files referenced from the object, consistent with the persistence
spec.

## D12: Naming

"Workspace" means the durable semantic scope. The legacy code usage of
workspace-as-worktree (for example, workspace cleanup) is renamed toward
worktree/context cleanup as that code is touched.

## D13: Performance Fixture

Benchmark against a graph shaped like natural growth, not synthetic uniform
noise: on the order of 20k relations over roughly 8k objects, several
canvases, and at least one canvas with 500+ presentations. Canvas interaction
and common traversals must remain responsive at that scale.

## D14: Harness-Owned Session Outputs

Plans, task systems, and artifacts are not one provider-neutral semantic.
Adapters emit exact harness-owned runtime variants, and the graph bridges them
through a shared `harness_output` object kind without rewriting their payloads.
Each schema owns its identity, revision behavior, canvas card, and detail
reader.

The initial schema vocabulary is:

```text
claude.todo-list@1
claude.plan-document@1
claude.artifact@1
claude.task@1
codex.turn-plan@1
codex.plan-item@1
acp.session-plan@1
```

Adapters may add schemas only from an explicit provider or protocol contract.
Filename patterns, message text, generic tool names, and result-shape guessing
are not valid detection mechanisms. The legacy generic `plan` runtime event is
read-only compatibility for old persisted sessions and never creates a
`harness_output`.

Every harness output has a stable native identity, bounded revision history,
and a confirmed `produced` relation from its session. A provider-specific
reader renders the exact payload; the common graph owns only persistence,
placement, revision mechanics, and provenance.
