# Implementation Plan

## Summary

The implementation should use a narrow product slice, but each layer in that
slice should be built carefully enough to keep.

The target is not to speed-run the whole AI-native canvas. The target is to
prove the core architecture with a disciplined path:

```text
workspace-backed contextual agent task, executed through a real harness adapter
```

This proves the important model:

- workspaces are durable semantic scopes
- canvas frames can present workspaces
- objects and relations are managed by a graph layer
- context packages are deterministic and inspectable
- agent outputs are reviewable before they become committed graph state
- presentations remain separate from durable objects

Resolved architecture decisions for this plan live in
[Decisions](./decisions.md). Layer descriptions below reference them as D1,
D2, and so on.

## Product Slice

The first slice should support this flow:

1. Create a workspace.
2. Show the workspace as a frame on a canvas.
3. Add objects to the workspace explicitly.
4. Create relations among those objects.
5. Select one object or a small set of objects.
6. Invoke "Ask AI" with an objective.
7. Build an inspectable context package.
8. Start a real third-party provider or agentic harness against that context package.
9. Receive arbitrary proposed objects, proposed relations, and a work summary.
10. Review the proposed changes.
11. Accept or reject the changes.
12. Commit accepted changes to the graph with provenance back to the agent task.

This slice is intentionally narrow. It does not require image generation,
continuous agents, reusable workflow extraction, or full MCP support.

## Core Vocabulary

```text
Canvas
  visual surface/document

Presentation
  visual instance on a canvas, such as a card, frame, view, or collapsed stack

Workspace
  durable semantic scope with objective, membership, instructions, context
  policy, permissions, and optional agent policy

Object
  durable unit of work, source, task, prompt, artifact, session, decision,
  instruction, view, or workspace

Relation
  semantic edge between durable objects

Agent task
  scoped request for an agent to help with selected work

Context package
  deterministic bundle of selected content, summaries, explicit omission
  reasons, policy, and permissions passed to an agent

Proposal
  uncommitted graph changes returned by an agent for user review
```

## Layer 1: Durable Graph Model

Goal: represent durable work independently from canvas layout.

Initial records:

```text
objects
relations
canvases
presentations
workspaces
```

These records replace the existing `canvas_nodes`, `canvas_links`, and
`canvas_frames` records through a one-time migration (D1). Workspace
membership is `contains` relations, not a separate table (D4). Everything
that participates in relations gets a row in `objects`; existing typed
records such as sessions, hosts, and filesystem contexts are bridged into
that identity space (D3).

The graph model should support:

- stable object identity in a single id space (D3)
- relation direction and kind, from the enumerated slice vocabulary (D5)
- created by and timestamps
- relation status and origin as separate fields (D6)
- archive/delete semantics
- references from presentations to objects
- workspace membership as `contains` relations (D4)

Acceptance criteria:

- object creation and update are unit tested
- relation creation rejects dangling references
- deleting a presentation does not delete its object
- archiving an object does not leave invalid visible presentations
- the same object can appear in more than one presentation

## Layer 2: Workspace Model

Goal: make workspace a first-class semantic scope, not a synonym for canvas or
frame.

Workspace fields:

```text
id
title
objective
status
instructions
context_policy
permissions
default_agent_policy
created_at
updated_at
```

Workspace membership is a `contains` relation, not a separate record (D4):

```text
kind: contains
source: workspace object id
target: member object id
status: proposed | confirmed | rejected | archived
origin: user | agent | inference | layout
created_by, created_at, optional rationale
```

The membership kinds discussed elsewhere (explicit, visual, inferred,
proposed) are combinations of relation status and origin (D6).

Rules:

- a canvas can contain many workspace presentations
- a workspace can appear on multiple canvases
- a visual frame may or may not represent a workspace
- agents operate on workspace membership, not frame geometry
- visual containment can suggest membership, but should not be the only source
  of truth

Acceptance criteria:

- workspace creation is tested
- explicit membership is tested
- visual-only frames are distinct from workspace frames
- moving a presentation into a workspace frame does not silently create
  confirmed semantic membership without a deliberate rule
- context scope resolution can find the selected object's containing workspace

## Layer 3: Graph Manager

Goal: centralize graph mutations and enforce invariants.

The UI, agents, and future MCP tools should not write directly to low-level
tables. They should call command-style graph manager operations.

Candidate operations:

```text
create_object
update_object
archive_object
create_relation
propose_relation
confirm_relation
reject_relation
add_to_workspace
remove_from_workspace
create_presentation
update_presentation
delete_presentation
collapse_branch
create_agent_task
attach_agent_output
commit_proposal
reject_proposal
```

`add_to_workspace` and `remove_from_workspace` are conveniences over
`contains` relations (D4). Valid relation kinds are the enumerated slice
vocabulary (D5).

The graph manager should enforce:

- no dangling object references
- valid relation kinds
- provenance on mutations
- proposed and confirmed changes remain distinct
- workspace membership is explicit
- presentation deletion does not delete durable objects
- agent-created changes are attributable

Acceptance criteria:

- command handlers have unit tests
- invalid mutations fail predictably
- graph snapshots are deterministic
- mutation events are emitted for UI refresh

## Layer 4: Context Scope Resolver

Goal: decide what scope an agent invocation should use before building context.

Inputs:

```text
selected object or objects
invocation intent
workspace membership
relations
presentation context
user-selected extra context
context policy
```

Outputs:

```text
scope kind
scope root
selected objects
candidate related objects
workspace context
explicit extra context
excluded context
```

Possible scope kinds:

- selected object only
- selected object plus direct neighbors
- provenance chain
- branch
- workspace
- selected subgraph
- whole canvas

Acceptance criteria:

- resolver has fixture tests for common selections
- default scope is deterministic
- workspace is discovered from explicit membership
- extra linked or selected context is included deliberately
- whole-canvas scope is never the accidental default

## Layer 5: Context Package Builder

Goal: build an inspectable context package for the agent.

Inputs:

```text
resolved scope
user objective
token budget
retrieval policy
workspace instructions
permissions
relation traversal rules
```

Output:

```text
context_package
  selected objects
  included object summaries
  full included object content where appropriate
  relation/provenance summary
  workspace objective and instructions
  retrieval handles for related objects only when the active harness can
  actually resolve them; otherwise explicit omission reasons
  excluded-but-related objects
  permissions
  token estimate
```

The context builder should be deterministic infrastructure, not prompt glue.
It never calls a model: summaries in packages are stored content written
earlier by agent tasks or maintenance work. Content beyond the budget degrades
to stored summaries plus explicit omission reasons. Retrieval handles may be
emitted only after a resolver is exposed to the active harness (D9).

Acceptance criteria:

- golden fixture tests cover selected node, chain, branch, and workspace cases
- package output is stable for the same graph and policy
- package clearly separates included content from omitted content, and never
  advertises a retrieval handle the active harness cannot consume
- package records what was excluded and why when useful
- UI can display what the agent will see

## Layer 6: Agent Task Lifecycle

Goal: represent an agent invocation as durable work.

Agent task fields:

```text
id
workspace_id, optional
scope
objective
status
context_package_id
agent_kind
permissions
created_by
created_at
updated_at
```

Task statuses:

```text
created
building_context
ready
running
needs_attention
completed
failed
cancelled
archived
```

Production execution starts through the same provider/session adapter boundary
used by normal harness sessions. Test doubles may exercise that boundary, but
mock output is never exposed as product behavior and does not satisfy feature
acceptance. A feature is complete only after it is verified with an actual
third-party provider or agentic harness.

Batch harness completion is the canonical `turn_finished` runtime event. Its
assistant output must be a JSON proposal envelope containing `summary`,
`objectPatches`, `relationPatches`, and `membershipPatches`. Relations may use
`$ref` values to address objects created in the same envelope. Invalid output
leaves the task in `needs_attention`; it is never treated as completion proof
or converted into graph changes.

The agent task is the durable graph-facing record. When real runtimes land, a
task links to its executing session with explicit relations; the lifecycle
does not change shape (D10).

Acceptance criteria:

- task lifecycle is tested
- task references the exact context package used
- task can complete with no graph changes, one proposal, or many proposals
- failures preserve enough diagnostic information
- cancelling a task does not corrupt graph state

## Layer 7: Agent Output And Proposal Model

Goal: avoid predicting the path an agent takes. Store what it actually proposes
or produces.

Agent outputs can include:

- work summary
- reasoning/work trace summary
- proposed objects
- proposed relations
- proposed workspace membership changes
- artifacts
- attention items
- questions

Outputs should be reviewable before commit unless the task has permission to
apply directly.

Proposal fields:

```text
id
agent_task_id
status: proposed | accepted | rejected | partially_accepted
summary
object_patches
relation_patches
membership_patches
presentation_hints
created_at
reviewed_at
```

Commit semantics (D8): proposals are validated against the current graph at
commit time; each patch commits or fails individually, so partial acceptance
is per patch; stale or conflicting patches fail with a reported reason and are
never force-applied.

Acceptance criteria:

- proposal can represent arbitrary object/relation changes
- accepting a proposal commits through the graph manager
- a stale patch fails individually without blocking the rest of the proposal
- rejecting a proposal preserves review history
- accepted objects and relations link back to the agent task
- UI can highlight primary proposed output without requiring one fixed schema

## Layer 8: Review And Presentation UI

Goal: make agent results useful from the user's perspective.

The user mostly cares about:

- what is being proposed
- why it was proposed
- what context the agent used
- what graph changes will happen if accepted
- how to inspect the agent's work without cluttering the canvas

The first UI should support:

- invoke AI from selected object
- inspect context package before run
- show agent task status
- show work summary
- show proposed changes
- accept/reject proposal
- render accepted objects as presentations
- link accepted outputs back to the agent task

It should not require predicting that the agent will create a critique node,
prompt node, or image variant. Those are examples, not infrastructure contracts.

Acceptance criteria:

- user can run the full contextual-agent slice through a configured real harness
- the provider-backed path is verified with at least one actual third-party
  provider or agentic harness before the slice is declared complete
- accepted outputs appear on the canvas
- rejected outputs do not mutate the durable graph
- agent task and context remain inspectable after completion
- canvas presentation remains responsive on a realistic graph fixture

## Later Layers

After this slice is solid:

1. Add real runtime-backed agents.
2. Expose semantic graph access through MCP.
3. Add continuous workspace agents.
4. Add reusable workflow extraction.
5. Add richer generated views.
6. Spike A2UI as an optional generated-interface payload format.
7. Spike Astryx as a possible trusted component catalog/design system for
   structured surfaces.
8. Add domain-specific skills such as image prompt experts and research
   synthesizers.

## Non-Goals For The First Slice

- full ontology of every possible object type
- real image generation
- continuous background agents
- reusable workflow extraction
- fully dynamic generated mini-apps
- A2UI adoption as a first-slice dependency
- Astryx adoption or a design-system rewrite
- whole-canvas context loading by default
- direct agent mutation of graph state without review

## Engineering Standards

The slice should be narrow, but the layers should be durable.

Required standards:

- graph manager invariants are unit tested
- workspace membership behavior is unit tested
- context builder has golden fixture tests
- agent task lifecycle is unit tested
- proposal commit/reject behavior is unit tested
- UI uses graph manager APIs rather than table-shaped shortcuts
- context package inspection is available before real agents are enabled
- performance is checked against the D13 fixture: a naturally-grown graph
  shape on the order of 20k relations over roughly 8k objects, with at least
  one canvas rendering 500+ presentations
