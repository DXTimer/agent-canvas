# Workflows

## Image Generation Exploration

The canvas should preserve the creative branch history.

Example flow:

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

Important behavior:

- source captures stay linked to prompts
- each generated image is an artifact object
- variants are related, not overwritten
- rejected branches can be collapsed
- selected candidates are explicit
- critiques can evaluate outputs against a rubric
- an agent can help refine prompts or organize branches

Useful view nodes:

- image gallery
- provenance chain
- prompt comparison table
- selected-candidate board
- critique matrix

Agent help should be easy to invoke from any meaningful point in this chain. If
the user selects a generated image or prompt and asks for help, the agent should
receive the selected node plus a chain summary and permission to retrieve exact
source, prompt, variant, and critique nodes as needed.

The agent's work should normally create a new branch. For example, an expert
prompt agent may produce a critique note, a new prompt, and a new batch of
variants while preserving the original chain.

## Research Workspace

Example flow:

```text
Captured sources
  -> extracted notes
  -> source clusters
  -> questions
  -> agent summaries
  -> draft report
  -> review comments
  -> final report artifact
```

Important behavior:

- sources preserve raw references
- summaries link back to source clusters
- claims can be tied to supporting sources
- unanswered questions remain visible
- generated reports are artifacts with provenance

Useful view nodes:

- source table
- question list
- claim/source matrix
- report outline
- timeline of source capture

## Coding Session Workspace

Example flow:

```text
Task
  -> repo/context
  -> agent session
  -> file changes
  -> review item
  -> follow-up task
  -> commit or PR
```

Important behavior:

- session nodes are automatically created
- sessions link to host and filesystem context
- file changes remain session event data; explicit artifacts and exact
  harness-owned outputs link back to sessions
- review items become attention
- follow-ups preserve lineage

Useful view nodes:

- active session dashboard
- review queue
- task dependency graph
- PR/commit summary

## Planning Workspace

Example flow:

```text
Loose notes
  -> questions
  -> decisions
  -> tasks
  -> Kanban
  -> sessions
  -> outputs
```

Important behavior:

- loose notes can be promoted into work objects
- decisions resolve questions
- tasks can be generated from selected notes
- Kanban is a view over tasks, not the owner of tasks
- agents can maintain stale tasks and open questions

Useful view nodes:

- Kanban
- decision log
- risk list
- dependency map
- weekly review dashboard

## Canvas Cleanup And Organization

Example flow:

```text
Messy canvas area
  -> agent reads selected subgraph
  -> proposes clusters
  -> proposes links
  -> creates summary nodes
  -> collapses old branches
```

Important behavior:

- cleanup should preserve history
- agent proposals should be reviewable
- visual organization can suggest semantic relations
- weak links can become confirmed links
- old branches can be hidden without deleting

Useful view nodes:

- proposed changes list
- cluster map
- unresolved item list
- summary card

## Workflow Extraction

Example flow:

```text
Successful exploration branch
  -> workflow extraction agent
  -> proposed reusable steps
  -> input/output schema
  -> test run
  -> workflow object
  -> mini-app presentation
```

Important behavior:

- extraction should identify essential steps and remove exploratory noise
- inputs and outputs should be explicit
- intermediate artifacts can be optional but visible
- tests should evaluate whether the workflow still works on new inputs
- workflow runs should preserve provenance back to the workflow version

Useful view nodes:

- workflow step graph
- input form
- output gallery
- test run report
- evaluation table
