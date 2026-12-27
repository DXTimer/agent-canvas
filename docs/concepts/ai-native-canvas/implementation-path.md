# Implementation Path

## Summary

This concept should grow from the current Agent Canvas architecture. The first
implementation should avoid overbuilding the full ontology while establishing
the right seams: durable object identity, semantic relations, presentation
records, and agent-facing graph access.

For the first concrete build sequence, use
[Implementation Plan](./implementation-plan.md). This file describes the broader
phasing; the plan describes the disciplined first slice.

## Current Foundation

The current product direction already includes:

- sessions
- hosts
- filesystem contexts
- runtime adapters
- attention items
- artifacts
- automatic session nodes
- canvas nodes, links, frames, and multiple canvases
- SQLite plus files for persistence

This is a strong base for the AI-native canvas.

## Recommended Phases

### Phase 1: Preserve Current Work Graph

Goals:

- keep automatic session nodes
- persist nodes, links, frames, and canvases
- preserve session-to-node lineage
- keep visual interaction simple

This is mostly aligned with the existing canvas work graph plan.

### Phase 2: Add Durable Object Identity

Introduce the new object records and migrate existing canvas nodes onto them.
The new primitives replace the current canvas records; they do not coexist
with them (see [Decisions](./decisions.md) D1).

Early object families:

- capture
- task
- decision
- question
- artifact
- workspace
- view
- instruction

Do not force every detail into the `CanvasNodeType` enum. Use stable object
records and node content/presentation metadata.

### Phase 3: Strengthen Relations

Add relation metadata beyond simple visual links:

- relation kind
- source object
- target object
- created by
- status and origin as separate fields (D6)
- timestamp
- optional rationale

Support proposed and inferred relations separately from confirmed relations.

### Phase 4: Add Workspace-Backed Frames

Add workspace objects and allow a visual frame presentation to represent one.
The workspace is the durable semantic scope; the frame is one possible canvas
presentation of that workspace.

Workspace fields:

- objective
- members
- status
- assigned agents
- default view
- operating instructions
- permissions
- review cadence

Moving nodes into a workspace frame can suggest semantic containment, but agents
should operate from explicit workspace membership.

### Phase 5: Add View Nodes

Create durable generated interfaces over scopes.

Initial view nodes:

- Kanban
- table
- gallery
- timeline
- provenance chain

Each view should store renderer type, renderer version, scope, filters, grouping,
sort, and display preferences.

### Phase 6: Expose Agent Access

Expose the work graph to agents through MCP, backed by the canonical app/daemon
API.

Initial tools:

- list canvases/workspaces
- read scoped graph
- search objects
- create objects
- link objects
- propose changes
- create artifacts
- summarize subgraph
- start session from scope

Add CLI and HTTP surfaces for debugging and automation.

### Phase 7: Continuous Workspace Agents

Support persistent agent assignments to workspaces.

Capabilities:

- watch scoped changes
- summarize progress
- propose organization
- create follow-ups
- maintain generated views
- ask questions
- start sessions with permission

This is where the canvas becomes an active working environment rather than only
a passive graph.

## Data Shape Direction

The long-term model separates:

- `objects`
- `relations`
- `presentations`
- `canvases`
- `agent_tasks`
- `context_packages`
- `proposals`
- `view_configs`

Workspace membership, provenance, and agent assignments are relations, not
separate tables (D4). The exact schema can evolve. The important design
decision is to avoid making canvas layout the only source of truth.

The canonical graph store has exactly one owner: the main node (D2). Worker
daemons own host-local process truth only and report upward.

## Migration From Existing Canvas Records

Existing canvas records are inputs to a one-time migration, not a parallel
source of truth (D1):

- canvas node becomes a durable object plus one presentation
- `referencedRecordId` becomes a bridge object row for the referenced
  session, host, or context (D3)
- canvas link becomes a relation using the D5 kind mapping
- canvas frame becomes a visual-only frame presentation

After migration, the old records are retired. The new model is authoritative.
