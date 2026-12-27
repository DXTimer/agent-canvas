# Object Model

## Summary

The canvas model should distinguish durable work identity from semantic
relationships and visual layout.

The working model is:

```text
Objects: what exists
Relations: how things are connected
Presentations: how things are shown and manipulated
```

This is not a rule that every visible node belongs to exactly one layer. A
single visible thing can have durable identity, semantic relationships, and one
or more presentations.

## Objects

Objects are persistent units of work. They can exist independently from a
particular canvas layout.

Examples:

- captured source
- task
- question
- decision
- session
- agent
- host
- repo
- filesystem context
- prompt
- generated image
- report
- dataset
- workspace
- Kanban view
- style guide
- review rubric

An object should carry stable identity, timestamps, provenance metadata, and
enough type information for agents and UI renderers to understand it.

## Canvas, Frame, Workspace

These terms should stay distinct.

```text
Canvas = surface
Frame = visual region
Workspace = semantic scope of work
```

A canvas is the board or document where presentations are arranged. It answers:
where are things visually placed, and what view is the user looking at?

A frame is a visual region on a canvas. It answers: what visible area groups
these presentations?

A workspace is a durable semantic scope. It answers: what work belongs
together, what objective is being pursued, which objects are in scope, and what
agents, instructions, permissions, and context policy apply?

A workspace may be presented as a frame, but it is not the same as a frame. A
workspace can also be presented as a tab, list, dashboard, Kanban, collapsed
stack, or operational view.

This implies:

- one canvas can contain many workspaces
- one workspace can appear on more than one canvas
- a frame can be visual-only
- a frame can represent a workspace
- deleting or hiding a frame presentation should not necessarily delete the
  workspace
- agents should use workspace membership and policy, not raw frame geometry, as
  their source of truth

## Relations

Relations connect objects semantically. They tell the system why objects matter
to each other.

Examples:

- a prompt references a captured source
- a session produced a report
- an image is derived from a prior image
- a decision resolves a question
- an agent is assigned to a workspace
- a task blocks another task
- an artifact implements a task

Relations should be explicit, inspectable, and attributable. The system may
also infer or propose relations, but inferred relations should not have the same
authority as user-confirmed ones.

## Presentations

Presentations are visual or interactive renderings of objects and relations.

Examples:

- card on canvas
- visual frame
- collapsed stack
- provenance chain
- generated Kanban
- image gallery
- dashboard
- timeline
- table
- graph view
- session detail panel

A presentation can be created, moved, hidden, replaced, or deleted without
necessarily deleting the underlying objects.

## Why This Separation Matters

Without this separation, the canvas risks becoming visually expressive but
semantically brittle. Agents would have to infer meaning from pixels. Moving a
node could accidentally change scope. A generated Kanban could duplicate tasks
instead of showing them. A transformed image could overwrite provenance.

With this separation:

- humans get spatial thinking and loose organization
- agents get a readable work graph
- outputs remain traceable
- generated interfaces become durable and upgradeable
- the same object can appear in multiple canvases or views

## Visual Containment Vs Semantic Containment

Visual containment is when a node appears inside a frame. Semantic containment
is when the graph records that a workspace contains an object.

These should be related but not identical.

Decided behavior (see [Decisions](./decisions.md) D7):

- moving a node into a workspace frame creates at most a proposed `contains`
  relation, which requires confirmation
- moving a node out proposes removing that relation the same way
- workspace frames can show explicit membership controls
- agents should use semantic containment, not raw position, as their source of
  truth

This preserves the value of spatial work while avoiding accidental semantic
changes from casual layout edits.
