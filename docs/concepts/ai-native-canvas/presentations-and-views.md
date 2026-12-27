# Presentations And Views

## Summary

Presentations are how durable objects and relations appear to the user. A
presentation can be a simple canvas card, a visual frame, or a generated
interface such as a Kanban, table, gallery, timeline, or dashboard.

The key principle: a presentation should not destroy or duplicate the underlying
work identity.

## Cards

Cards are the default presentation for objects.

Examples:

- source card
- task card
- session card
- image card
- data card
- report card
- host/context card
- prompt card
- decision card

Cards can have canvas layout metadata:

- x/y position
- width/height
- collapsed or expanded state
- selected state
- visual style
- visible fields
- preview mode

## Frames

There should be two frame modes.

### Visual Frame

A visual frame is a layout primitive. It organizes the board spatially but does
not necessarily create durable semantic scope.

Use cases:

- quick grouping
- rough work areas
- visual emphasis
- temporary organization

### Workspace Frame

A workspace frame is a frame presentation that represents a durable workspace
object.

Potential fields:

- title
- objective
- status
- contained objects
- assigned agents
- default view
- operating instructions
- review cadence
- summary
- open questions
- permissions

Workspace frames let the user say: this area has a purpose, an owner, an agent,
and a durable scope.

The mapping should be explicit:

```text
canvas frame presentation
  canvas id
  position and size
  represented workspace id, optional

workspace object
  title
  objective
  members
  instructions
  agent and context policy
```

If `represented workspace id` is absent, the frame is visual-only. If present,
the frame is showing a semantic workspace.

## View Nodes

View nodes are durable generated or configured interfaces over objects.

Examples:

- Kanban over tasks
- gallery over image candidates
- table over captured sources
- timeline over sessions and artifacts
- dashboard over active workspaces
- provenance chain for an artifact
- report view over research material

A view node should store:

- renderer type
- renderer version
- scope
- query/filter
- grouping rule
- sort rule
- display preferences
- editable fields
- refresh behavior

The view does not own the underlying objects. It renders them.

## Generated Interfaces

Generated interfaces should be reusable and inspectable.

Example:

```text
View: Image Candidate Gallery
Renderer: gallery@2
Scope: workspace "Image direction exploration"
Query: artifact.kind = generated_image
Group by: generation batch
Show: thumbnail, prompt excerpt, selection state, critique score
```

If a better gallery renderer exists later, the product can upgrade the renderer
or offer a migration without losing the image artifacts or provenance graph.

Generated interfaces may eventually use an external declarative UI protocol
such as [A2UI](./external-protocols-and-design-systems.md#a2ui), rendered
through a trusted component catalog. That protocol should remain a presentation
format. Durable objects, relations, workspaces, context packages, and proposals
remain Agent Canvas state.

If a design system such as
[Astryx](./external-protocols-and-design-systems.md#astryx) is adopted, it may
provide the React components behind generated views, proposal panels, workflow
forms, and operational side panels.

## Collapse And Expansion

Messy work creates branches. The canvas should support collapsing without
deleting.

Examples:

- collapse rejected image variants
- collapse old session logs
- collapse source material under a summary
- collapse completed tasks
- collapse a provenance chain into the selected path

Collapse state belongs to presentation. The objects remain queryable.

## Representative Nodes And Stacks

The user should be able to collapse a chain or branch behind a representative
node.

Example:

```text
Prompt v1 -> Image batch -> Selected image -> Refinement -> Final candidate
```

The user may choose `Final candidate` as the representative. The canvas keeps
that node visible and hides the rest of the chain behind it. The hidden nodes
remain available through expansion, search, provenance inspection, and agent
retrieval.

Possible visual treatments:

- a compact stack behind the representative node
- a small branch count badge
- a provenance indicator
- hover or inspector preview of hidden nodes
- expand button to restore the chain

This is presentation state, not deletion. It is a way to keep the canvas messy
enough to be honest but not so busy that it becomes unusable.

## Multiple Presentations For One Object

The same object may appear in multiple places:

- a task card on a planning canvas
- the same task in a Kanban
- the same task in an agent's attention queue
- the same task inside a report

This requires stable object identity separate from visual node instances.
