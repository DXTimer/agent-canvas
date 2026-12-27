# Object Taxonomy

## Summary

The canvas should support many kinds of work without forcing every distinction
into the visual node enum. Use a small set of visual node renderers and a richer
set of durable object families underneath.

## Capture Objects

Capture objects represent material pulled into the workspace.

Examples:

- web page
- X post or social post
- article
- pasted text
- screenshot
- uploaded file
- local file reference
- image
- data sample
- transcript
- email or message excerpt

Important fields:

- source type
- original source reference
- captured timestamp
- raw content or raw pointer
- extracted text or metadata
- generated summary
- source author or origin
- trust/provenance metadata
- license or reuse notes, when relevant

Capture objects should be cheap to create. The product should allow the user to
drop something onto the canvas before deciding what it means.

## Work Objects

Work objects represent thinking and coordination.

Examples:

- task
- question
- decision
- hypothesis
- requirement
- risk
- bug
- review item
- follow-up
- objective
- critique
- evaluation result

Work objects are where loose captures start turning into execution and
decisions.

## Runtime Objects

Runtime objects represent executing systems and environments.

Examples:

- session
- agent
- terminal run
- tool call
- host
- repo
- worktree
- filesystem context
- runtime adapter
- automation loop

Runtime objects are essential because Agent Canvas is not just a thinking tool.
It coordinates real work across machines and agents.

## Artifact Objects

Artifact objects represent produced outputs.

Examples:

- generated image
- report
- diff
- document
- chart
- dataset
- pull request
- commit
- exported file
- screenshot
- prototype
- rendered UI

Artifacts should preserve how they were produced and what they were produced
from.

## Workspace Objects

Workspace objects represent scoped areas of work.

Examples:

- objective-bearing frame
- project area
- research area
- image exploration
- launch plan
- coding initiative
- investigation

A workspace object can render as a frame, but it is more than a visual frame.
It can have an objective, members, assigned agents, status, policy, and review
cadence.

## View Objects

View objects are durable generated or configured interfaces over a scope.

Examples:

- Kanban
- table
- gallery
- timeline
- matrix
- dashboard
- report layout
- provenance view
- task board

The view object should store configuration, not own the underlying work.

Example durable view fields:

- renderer type
- renderer version
- scope
- query or filter
- grouping rule
- sort rule
- display preferences
- editable fields
- refresh behavior

## Instruction Objects

Instruction objects represent reusable guidance.

Examples:

- prompt
- style guide
- rubric
- agent policy
- checklist
- acceptance criteria
- brand rules
- workflow rule
- evaluation criteria

Instruction objects can be attached to workspaces, agents, sessions, generated
views, or artifact production chains.

## Current Visual Node Types

The current node types remain a reasonable starting set of presentation
renderer kinds:

- `session`
- `text`
- `image`
- `data`
- `report`
- `task`
- `host`
- `context`

In the new model these are renderer kinds on presentations, not a table of
their own (see [Decisions](./decisions.md) D1). The long-term object taxonomy
does not require immediately expanding this set. For example, a `text`
renderer may present a question, decision, prompt, source excerpt, or
instruction object. The durable object record carries the semantics.
