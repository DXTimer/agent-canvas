# Reusable Workflows

> This is an exploratory canvas concept. For the accepted current product
> direction, see [Standalone Workflows](../../specs/standalone-workflows-spec.md).
> Workflows have their own app section and executable model; a canvas may be a
> source for extraction or a presentation, but is not a required execution
> substrate.

## Summary

Some successful canvas explorations should become reusable workflows. The user
may start with a messy graph, discover a useful process, then ask an agent to
turn that process into a repeatable workflow with inputs, outputs, optional
intermediate artifacts, tests, and a generated interface.

This turns the canvas from a record of one-off work into a place where small
apps and automations can emerge naturally from actual practice.

## From Exploration To Workflow

An exploratory graph often contains extra branches:

- failed attempts
- rejected variants
- redundant prompts
- detours
- manual notes
- agent critiques
- selected candidates
- final outputs

When extracting a workflow, the goal is not to preserve every exploratory step
as required execution. The goal is to identify the reusable path.

The user and agent can decide:

- which steps are essential
- which steps were exploratory noise
- which steps are optional
- which inputs should be exposed
- which outputs should be returned
- which intermediate artifacts are worth keeping
- how success should be evaluated

## Workflow Object

A reusable workflow should be a durable object.

Possible fields:

- title
- description
- source graph or source branch
- input schema
- output schema
- step graph
- required tools or agents
- optional intermediate artifacts
- default generated interface
- tests or evaluation cases
- version
- owner
- permissions

The workflow can render visually as a compact node, expanded step graph, or
generated mini-app. In the current direction, that presentation may live in
the standalone Workflows workspace rather than on the canvas.

## Inputs And Outputs

Reusable workflows need explicit input and output boundaries.

Example image workflow:

```text
Inputs:
- product description
- visual direction
- reference images
- brand style guide

Outputs:
- final image candidates
- selected prompt
- critique summary

Optional intermediate artifacts:
- prompt drafts
- rejected variants
- scoring table
- source mood board
```

Some users will only care about final outputs. Others will want the
intermediate artifacts because they are part of how trust and iteration happen.

## Workflow Extraction Agent

The user should be able to select a successful chain or branch and invoke an
agent with a goal like:

```text
Turn this into a reusable workflow. Keep the source-image analysis, prompt
critique, and final gallery. Remove the failed branch where we tried a studio
lighting style. Propose inputs and outputs, then run a test case.
```

The agent can produce:

- proposed workflow steps
- input/output schema
- trimmed graph
- optional steps
- test cases
- evaluation rubric
- generated workflow interface

This should usually be a proposal first, because workflow extraction requires
judgment.

## Testing A Workflow

A reusable workflow should be testable.

Possible tests:

- run with a new input
- compare expected vs actual output shape
- inspect intermediate artifacts
- score output against a rubric
- ask an evaluation agent to critique results
- compare against the original successful branch

The workflow does not need to become perfect automation immediately. It can
start as a guided agent procedure and become more deterministic over time.

## Workflow As Mini-App

A workflow can be presented as a small generated interface.

Examples:

- form for inputs
- gallery for outputs
- step progress view
- artifact inspector
- prompt editor
- evaluation table
- rerun controls

This is similar to automation tools, but can still connect to canvas work when
the user chooses. The executable workflow is not required to be built from
canvas objects, relations, or layout; the standalone workflow model owns its
behavior and versioning.

## Versioning

Workflows should be versioned.

Reasons:

- extraction may improve
- renderer may improve
- prompts may change
- tools may change
- user may refine steps
- tests may reveal regressions

Older workflow runs should remain traceable to the workflow version that
produced them.

## Relationship To Views

A workflow is not the same as a view.

- A view renders existing objects.
- A workflow produces or transforms objects.

However, a workflow can have a default view or mini-app presentation. For
example, an image-generation workflow may render as an input form plus output
gallery.
