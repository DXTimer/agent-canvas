# External Protocols And Design Systems

## Summary

A2UI and Astryx are relevant to the AI-native canvas, but they should sit behind
adapter boundaries. They should not define the core graph, workspace, context,
agent-task, provenance, or proposal model.

Recommended roles:

```text
Agent Canvas graph model
  owns objects, relations, workspaces, context packages, agent tasks,
  proposals, provenance, and persistence

A2UI
  optional protocol for agent-generated presentation payloads

Astryx
  possible trusted React component catalog/design system used to render
  structured UI surfaces
```

## A2UI

[A2UI](https://github.com/a2ui-project/a2ui) is an agent-to-user-interface
protocol. Its core value is that agents can return declarative UI descriptions
instead of executable UI code. The client renders those descriptions with a
trusted component catalog.

This maps well to the canvas concept of generated interfaces and view nodes.

Possible uses:

- proposal review UI returned by an agent
- workflow input form
- workflow output gallery
- image candidate scoring table
- research source matrix
- workspace dashboard
- agent task status panel
- artifact inspector

The Agent Canvas graph should still own the durable state. A2UI should describe
how to present or collect interaction for that state.

Example mapping:

```text
agent task output
  -> proposed view object
  -> A2UI payload attached to that view/proposal
  -> rendered in canvas node, side panel, or review panel
  -> actions dispatch graph manager commands
```

## A2UI Boundaries

A2UI should not be:

- the durable object model
- the semantic relation model
- the workspace model
- the provenance model
- the context package format
- the primary persistence format

It should be:

- an optional generated-interface payload format
- a transportable view description
- a safe data format for agent-authored UI
- one renderer path for view nodes or proposal panels

This boundary matters because A2UI is about UI surfaces, while Agent Canvas is
about durable work graphs.

## A2UI Actions

Actions emitted from an A2UI-rendered surface should map to graph manager
commands.

Examples:

```text
A2UI action: accept_proposal
Graph command: commit_proposal

A2UI action: reject_relation
Graph command: reject_relation

A2UI action: add_selected_output_to_workspace
Graph command: add_to_workspace

A2UI action: run_workflow
Graph command: create_agent_task
```

The rendered UI should not mutate durable graph state directly.

## Astryx

[Astryx](https://github.com/facebook/astryx) is a React design system with
accessible components, theming, templates, and CLI/API tooling. Its strongest
fit is as a possible implementation layer for structured UI around the canvas.

Possible uses:

- generated view renderer component catalog
- proposal review panels
- context package inspector
- agent task detail panels
- workspace settings
- workflow mini-app presentations
- operational dashboards around the canvas

Astryx should be evaluated as a design-system choice, not as a graph or agent
architecture choice.

## Astryx Boundaries

Astryx should not be:

- the canvas engine
- the work graph model
- the generated UI protocol
- the agent runtime
- the persistence layer

It may be:

- a trusted component catalog for generated views
- the React implementation behind an A2UI catalog
- a design system for panels, dialogs, forms, tables, and operational surfaces
- a source of agent-readable component documentation through its CLI/API

## Combined Architecture

If both are adopted, the likely shape is:

```text
Agent produces proposal and optional generated UI
  -> proposal stored in Agent Canvas
  -> optional A2UI payload stored on proposal or view object
  -> Agent Canvas validates payload against allowed catalog
  -> renderer maps A2UI components to Astryx components
  -> user actions dispatch graph manager commands
```

This gives agents expressive UI output while keeping state mutation, trust, and
provenance inside Agent Canvas.

## Evaluation Plan

Do not adopt either dependency in the first graph-manager slice.

Recommended sequence:

1. Build the workspace-backed contextual agent task slice through a real
   provider/session adapter and verify it with an actual harness.
2. Build proposal review using native app components.
3. Define a small internal generated-view adapter boundary.
4. Spike A2UI as one payload format for proposal or view rendering.
5. Spike Astryx as one renderer/component catalog for structured panels.
6. Decide whether A2UI and/or Astryx should become dependencies.

## Adoption Criteria

A2UI is worth adopting if it:

- cleanly represents generated views needed by agent tasks and workflows
- supports safe action routing into graph manager commands
- allows incremental updates without making persistence awkward
- can be validated and versioned as part of proposal/view objects
- does not force the work graph to mirror its component model

Astryx is worth adopting if it:

- improves consistency and accessibility of structured app surfaces
- works well in the existing Vite/React app
- can render dense operational UI without fighting the canvas experience
- provides useful agent-readable component documentation
- does not require a broad rewrite of the existing control UI

## Risks

- A2UI may evolve while its v1.0 spec stabilizes.
- A2UI payloads may tempt us to persist UI instead of durable work state.
- Astryx may add dependency and styling complexity to an already specialized
  canvas app.
- Adopting both too early could distract from the core graph and context layers.

The correct posture is to design adapter seams now and defer dependency
commitment until the core graph/proposal flow exists.
