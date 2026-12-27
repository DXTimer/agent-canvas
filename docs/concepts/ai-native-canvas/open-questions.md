# Open Questions

Questions resolved during design review have been removed; their answers live
in [Decisions](./decisions.md) and the
[Implementation Plan](./implementation-plan.md).

## Product Model

- What is the difference between a note, source excerpt, prompt, and
  instruction in the first UI?

## Relations

- How should proposed, inferred, and layout-origin relations be displayed
  without cluttering the canvas?
- Should rejected branches be hidden by default or shown as collapsed?

## Agents

- Should agents be assignable to canvases, views, and sessions in addition to
  workspaces?
- What is the minimum useful MCP surface?
- What are the right default context scopes per object kind when invoking AI
  from a single node?
- How should the UI show exactly what context an invoked agent will receive?
- How should continuous agents avoid noisy canvas mutation?
- How should agent permissions be shown and changed?

## Workflows

- When should a successful branch become a reusable workflow?
- What is the minimum viable workflow object shape?
- How should users trim exploratory steps during workflow extraction?
- How should workflow inputs, outputs, and intermediate artifacts be represented?
- What tests are required before a workflow is considered reusable?
- How should workflow versions and workflow runs appear on the canvas?

## Views

- What should the first generated view be: Kanban, table, gallery, timeline, or
  provenance chain?
- How should view renderer versions be stored and upgraded?
- Can users edit objects directly inside generated views?
- How should view-specific state differ from object state?
- Should generated views be authored by agents, users, or both?
- Should A2UI become a supported payload format for generated views and proposal
  panels?
- What subset of components and actions would our first A2UI catalog allow?
- Should A2UI payloads be stored as durable view/proposal payloads or treated as
  ephemeral render output?
- Should Astryx be evaluated as the trusted React component implementation for
  generated views and operational panels?
- Would adopting Astryx improve consistency enough to justify dependency and
  migration cost?

## Persistence

- What is the retention policy for raw agent/session outputs?

## UX

- How much structure should be visible by default?
- How does the user inspect provenance without visual overload?
- How should collapsed branches be represented?
- How should a representative node communicate that it hides a chain or branch?
- How should the UI distinguish visual-only frames from workspace frames?
