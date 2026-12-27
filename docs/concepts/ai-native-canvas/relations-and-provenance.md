# Relations And Provenance

## Summary

Relations make the canvas useful to agents and durable over time. Layout shows
what the human is thinking spatially, but relations encode what the system can
reason about.

## Relation Types

Candidate relation types:

- `contains`: workspace or collection includes object
- `references`: object cites, quotes, or uses another object
- `produced`: session, agent, or tool produced an object
- `uses`: task or agent invocation consumes an object as scoped input
- `derived_from`: object was transformed from another object
- `variant_of`: object is an alternative candidate
- `selected_for`: human or agent selected this object for a purpose
- `rejected_for`: human or agent rejected this object for a purpose
- `blocks`: object prevents progress on another object
- `depends_on`: object requires another object
- `assigned_to`: human or agent owns attention
- `runs_on`: session runs on host or context
- `summarizes`: object summarizes a source or subgraph
- `implements`: artifact implements a task, decision, or requirement
- `evaluates`: critique or rubric evaluates an artifact
- `answers`: response answers a question
- `supersedes`: object replaces an older object

The first implementation supports exactly nine kinds (see
[Decisions](./decisions.md) D5): `contains`, `references`, `produced`,
`uses`, `derived_from`, `depends_on`, `blocks`, `runs_on`, and `assigned_to`.

Legacy canvas link kinds migrate into that vocabulary: `belongs_to` becomes
`contains` with direction reversed, `spawned` becomes `produced`, and
`follows_up` becomes `derived_from`; the rest map one to one.

The broader relation taxonomy can evolve without forcing all relation types
into the first implementation. `selected_for` and `rejected_for` are named to
avoid collision with visual selection state, which is presentation state and
never a relation.

## Provenance Chains

The product should preserve chains of work instead of overwriting meaningful
history.

Provenance is carried by relations plus attribution fields on objects and
relations. There is no separate provenance event log (D4); one is introduced
only if a need appears that relations demonstrably cannot serve.

Example image generation chain:

```text
Captured references
  -> prompt draft
  -> generated image batch
  -> selected image
  -> refinement prompt
  -> refined variants
  -> critique
  -> final candidate
  -> exported artifact
```

Each step is an object. Each arrow is a relation. Rejected branches remain
available but can be collapsed.

## Weak And Strong Relations

Not every relationship has the same authority. Relations carry status and
origin as separate fields (D6):

```text
status: proposed | confirmed | rejected | archived
origin: user | agent | inference | layout
```

"User-confirmed", "agent-proposed", "inferred", and "visual-only" are
combinations of these fields, not a single enum. Relations also carry an
optional rationale; agent-created relations should include one.

This matters because a continuously looping agent may propose many links. Those
links should be useful without silently rewriting the user's understanding of
the workspace.

## Disjoint And Loosely Connected Graphs

The canvas will naturally contain many small graphs:

- a source capture cluster
- a generated image branch
- a coding session and its artifacts
- a research thread
- a planning workspace
- a set of unrelated notes

This is expected. The product should not force everything into one clean
hierarchy. Instead, it should support:

- explicit workspace scopes
- weak visual grouping
- proposed semantic links
- search across disjoint clusters
- summaries of selected subgraphs
- collapse/expand of provenance branches

## Lineage

Generated nodes should preserve lineage.

Lineage should answer:

- what created this?
- what sources informed it?
- what prompt or instruction was used?
- what session, tool, or agent produced it?
- what version or variant did it come from?
- who selected or rejected it?
- what later work depends on it?

This is especially important for generated images, reports, transformed
documents, code changes, and data visualizations.

## Relation Direction

Relations should have clear direction.

Examples:

- source `references` article
- report `summarizes` source cluster
- session `produced` artifact
- artifact `derived_from` prompt
- task `depends_on` decision
- workspace `contains` task

The UI may render these relations in a friendly way, but the underlying graph
should keep direction explicit.
