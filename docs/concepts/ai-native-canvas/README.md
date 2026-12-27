# AI-Native Canvas Concept

Status: exploratory design  
Related specs:
[Canvas Work Graph](../../specs/canvas-work-graph-spec.md),
[Future AI Canvas](../../specs/future-ai-canvas-spec.md),
[Persistence And Sync](../../specs/persistence-sync-spec.md),
[Standalone Workflows](../../specs/standalone-workflows-spec.md)

## Summary

The canvas should be a visible, durable representation of messy work. It should
let a human throw material into space, organize it visually, gradually turn it
into structured work, and invite agents to help maintain, transform, and extend
that work.

The canvas is not only a diagram and not only an operations dashboard. It is a
work surface where ideation, source capture, agent execution, provenance,
artifacts, decisions, and generated interfaces can coexist.

## Core Model

Use three cooperating layers:

1. **Objects**: what exists.
2. **Relations**: how those things are connected.
3. **Presentations**: how those things are shown and manipulated.

These layers are not exclusive node categories. A visible canvas thing can
participate in more than one layer.

Examples:

- A captured web page is a durable object, can be linked as a source, and can
  appear as a card on the canvas.
- A frame can be a visual grouping only, or it can be promoted into a durable
  workspace object with an objective and assigned agents.
- A Kanban can be a rendered interface and a durable saved view over underlying
  task objects.
- A generated image is an artifact object, can have provenance links to prompts
  and sources, and can appear as a card, gallery item, or selected candidate.

## Design Principles

- **Preserve the mess, add structure gradually.** The canvas should accept
  loose captures and rough ideas without forcing premature schema decisions.
- **Do not overwrite meaningful work history.** Transformations should usually
  produce new objects and relations instead of mutating old outputs in place.
- **Separate identity from layout.** Moving a card should not be the only way to
  define meaning, scope, ownership, or provenance.
- **Make provenance visible and queryable.** The product should know what
  produced an artifact, which sources informed it, what was selected, and what
  was rejected.
- **Agents operate on scopes, not pixels.** Spatial layout helps the human, but
  agents need explicit objects, relations, permissions, and objectives.
- **Generated interfaces should be durable lenses.** A Kanban, table, gallery,
  dashboard, or timeline should preserve its query/configuration separately
  from the objects it renders.
- **The graph should support weak and strong structure.** Some relationships are
  authoritative, while others are inferred, proposed, visual, or temporary.

## Concept Map

- [Decisions](./decisions.md): resolved design decisions. When another doc
  conflicts with a decision, the decision wins.
- [Object Model](./object-model.md): the three-layer model in more detail.
- [Object Taxonomy](./object-taxonomy.md): durable object families, including
  capture, work, runtime, artifact, workspace, view, and instruction objects.
- [Relations And Provenance](./relations-and-provenance.md): semantic links,
  provenance chains, weak ties, and branch histories.
- [Presentations And Views](./presentations-and-views.md): cards, frames,
  generated interfaces, view nodes, and visual grouping.
- [External Protocols And Design Systems](./external-protocols-and-design-systems.md):
  how A2UI and Astryx may fit as generated-interface and component-rendering
  layers.
- [Contextual Agent Invocation](./contextual-agent-invocation.md): bringing an
  agent to a selected node, chain, branch, or workspace with scoped context.
- [Agent Collaboration](./agent-collaboration.md): MCP/CLI/API shape, agent
  assignments, permissions, and continuous workspace attention.
- [Reusable Workflows](./reusable-workflows.md): turning successful graph
  explorations into reusable workflows with inputs, outputs, and intermediate
  artifacts. The exploratory canvas concept is refined by the standalone
  Workflows spec for the current product direction.
- [Workflows](./workflows.md): concrete flows such as image generation,
  research, coding, planning, and cleanup.
- [Implementation Path](./implementation-path.md): how this could layer onto
  the current Agent Canvas architecture.
- [Implementation Plan](./implementation-plan.md): layer-by-layer plan for the
  first disciplined vertical slice.
- [Open Questions](./open-questions.md): unresolved product and technical
  decisions.

## Relationship To Current Product

The current product already has the right wedge: sessions, hosts, filesystem
contexts, attention, artifacts, and automatic session nodes. The AI-native
canvas should grow from that foundation rather than replacing it.

The new graph primitives replace the current canvas records through a one-time
migration rather than coexisting with them (see [Decisions](./decisions.md)
D1). The set of visual renderers can stay modest while durable objects,
relations, view configuration, and agent-facing APIs carry the semantics.
