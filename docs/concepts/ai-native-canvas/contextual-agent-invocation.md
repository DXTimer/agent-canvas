# Contextual Agent Invocation

## Summary

Bringing an agent into canvas work should feel natural. Selecting a node, chain,
branch, view, or workspace should expose a simple way to ask an AI agent to help
with that specific thing.

The interaction should not feel like switching to a separate chat product. It
should feel like inviting help into the work graph.

## Core Interaction

The user selects something on the canvas and invokes AI.

Possible selections:

- one node
- multiple nodes
- a provenance chain
- a branch of variants
- a workspace frame
- a generated view
- a source cluster
- a session node
- an artifact

The user then explains intent:

```text
I am trying to get a more editorial, less stock-photo result. Review this image
generation chain, tell me what is going wrong, and propose the next prompt.
```

The system creates an agent task with a scoped context package. The agent can
read the relevant graph, inspect additional nodes if permitted, and produce
visible outputs.

## Context Package

The default context package should be deliberate and bounded.

It should usually include:

- the selected node or selection
- a summary of the relevant chain or branch
- nearby explicit relations
- key metadata and provenance
- current workspace objective, if any
- relevant instructions or rubrics linked into scope
- permissions for retrieval and mutation

It should not automatically include the entire canvas or workspace unless the
user asks for that scope.

## Chain-Aware Context

For a selected node inside a chain, the agent should get a chain summary first.

Example:

```text
Selected node: generated image v4
Chain summary:
- Sources: 3 mood references and 1 brand style note
- Prompt v1 produced 4 images, rejected as too generic
- Prompt v2 added lighting and composition constraints
- Image v4 was selected, then refined twice
- Current issue: output still feels like stock photography
Available nodes for retrieval:
- original sources
- prompt drafts
- rejected variants
- critique notes
- selected image
```

The agent can then retrieve exact node details as needed. This avoids sending
too much context by default while still making the full chain available.

Chain summaries are stored content maintained ahead of invocation; the context
package builder assembles them deterministically and never calls a model (see
[Decisions](./decisions.md) D9).

## Adding External Context

If the agent needs something outside the selected chain, the user should be able
to add it explicitly.

Possible gestures:

- draw a relation from another node into the selected chain
- drag a node into the invocation context tray
- select extra nodes before invoking AI
- choose a workspace instruction, style guide, or rubric
- attach another image, document, source, or prior result

The important point is that extra context becomes visible and inspectable. The
user should know what the agent saw.

## Scope Choices

When invoking AI, the UI can offer lightweight scope choices.

Possible scopes:

- selected node only
- selected node plus direct neighbors
- current provenance chain
- current branch
- selected frame/workspace
- selected nodes
- whole canvas

The default should depend on node type and graph structure. For example, an
image artifact in a generation chain should default to the current chain or
branch, while a workspace frame should default to that workspace.

## Agent Task As A New Branch

An agent invocation should usually create a new branch of work.

Example:

```text
Image v4
  -> expert critique task
  -> critique note
  -> proposed prompt v5
  -> generated variants
```

The original chain remains intact. The agent's work extends it. If the user
accepts a proposed direction, the graph can mark that branch as selected.

## Agent Outputs

Possible outputs from contextual invocation:

- critique
- explanation
- proposed prompt
- generated variants
- follow-up task
- relation cleanup
- source request
- reusable instruction
- refined view
- started session
- workflow extraction proposal

Outputs should appear as graph objects with provenance back to the invocation.

## Skills And Specialization

Repeated contextual invocations should teach the product which agent skills are
useful for which graph shapes.

Examples:

- image prompt expert for image-generation chains
- research synthesizer for source clusters
- code reviewer for session plus diff chains
- workflow extractor for successful exploration branches
- organizer for messy workspace frames

Over time, the UI can suggest appropriate skills based on selected object type,
chain shape, and user intent.

## Pushback

The product should avoid making every AI invocation a full workspace agent run.
That will be overkill for many tasks and will encourage excessive context
loading.

The default should be local, scoped, and inspectable. Whole-workspace agents
remain useful, but they should be explicit.
