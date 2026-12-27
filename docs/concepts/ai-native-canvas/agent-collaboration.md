# Agent Collaboration

## Summary

Agents should be able to read, maintain, and extend the canvas. They should work
with durable objects, semantic relations, and scoped workspaces rather than raw
pixels.

The canonical work graph has exactly one owner: the main node of the fleet
(see [Decisions](./decisions.md) D2). MCP, CLI, and HTTP APIs, and the control
UI itself, are access surfaces over that graph, not separate sources of truth.

## Agent Assignments

An agent assignment should connect an agent to a scope, an objective, a cadence,
and permissions.

Example:

```text
Agent: Hermes
Scope: Workspace frame "Image direction exploration"
Objective: Keep this exploration organized and moving
Cadence: on change
Permissions: propose links, create notes, create tasks, summarize, no sessions
```

The assignment is an `assigned_to` relation between the agent and its scope,
with objective, cadence, and permissions stored on the relation or a linked
instruction object (D4). It is durable graph state, not a hidden runtime
setting.

## Scope

Possible agent scopes:

- workspace object
- selected node
- selected nodes
- provenance chain
- branch of variants
- selected subgraph
- canvas
- project
- session
- artifact branch
- view node
- source cluster

Agents should use explicit scope records and relations. Visual containment can
help define scope, but should not be the only truth.

## Invocation From Nodes

Every substantial node should support bringing in an agent. This does not mean
every node needs the same action set. It means the user should be able to select
work and ask for help in place.

Examples:

- ask an image prompt expert to review an image-generation chain
- ask a research agent to synthesize a source cluster
- ask a coding agent to continue from a task and repo context
- ask an organizer agent to clean up a messy workspace frame
- ask a workflow extractor to turn a successful branch into a reusable workflow

The invocation should create an agent task with scoped context. The agent should
receive enough context to understand the selected work, but not the entire
workspace by default.

For detailed context design, see
[Contextual Agent Invocation](./contextual-agent-invocation.md).

## Permissions

Possible permission levels:

- read only
- propose changes
- create nodes
- edit relations
- edit workspace metadata
- start sessions
- run tools
- mutate files through approved sessions
- archive or resolve items

Permissions should be visible because background agents can otherwise make the
canvas hard to trust.

## Cadence

Possible cadences:

- manual
- on change
- continuous
- every N minutes
- daily review
- when attention appears
- when a session finishes

Cadence should be part of the assignment, not just an implementation detail.

## Agent Outputs

Agents should leave visible traces.

Possible outputs:

- proposed links
- created objects
- summaries
- follow-up tasks
- critiques
- questions
- attention items
- generated artifacts
- session starts
- view updates

Silent mutation should be limited. The user should be able to inspect what an
agent changed and why.

## MCP Surface

MCP is likely the best first-class agent interface, especially for agents that
run inside sessions. The MCP server should expose semantic graph operations.

Candidate tools:

- `canvas.list`
- `canvas.get_graph`
- `canvas.get_subgraph`
- `canvas.search`
- `canvas.read_object`
- `canvas.create_object`
- `canvas.update_object`
- `canvas.link_objects`
- `canvas.propose_changes`
- `canvas.create_artifact`
- `canvas.attach_source`
- `canvas.create_view`
- `canvas.assign_agent`
- `canvas.summarize_subgraph`
- `canvas.start_session_from_scope`
- `canvas.record_attention`
- `canvas.create_agent_task`
- `canvas.get_context_package`
- `canvas.extract_workflow`

Agents should not need to understand the exact canvas renderer to be useful.

## CLI And HTTP

The same graph should also be available through CLI and HTTP for:

- debugging
- scripts
- non-MCP runtimes
- bulk imports
- tests
- automation

MCP can be a user-friendly agent adapter over the canonical app/daemon API.

## Continuous Workspace Attention

A looping agent assigned to a workspace could:

- notice stale questions
- identify unlinked artifacts
- summarize progress
- propose cleanup
- cluster related captures
- identify contradictions
- create follow-up tasks
- maintain a generated dashboard
- watch for finished sessions
- ask the human for decisions

This makes the workspace frame more than a visual grouping. It becomes an
active work area with an objective and an agentic maintenance loop.

## Trust Requirements

Agent activity needs provenance:

- which agent made the change
- when it happened
- what scope it was operating under
- which instruction or objective it followed
- whether the change was proposed or applied
- what source objects it used

This should apply to links, generated objects, summaries, view updates, and
session starts.
