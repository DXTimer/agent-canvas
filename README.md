<img align="right" src="packages/control/src/assets/agent-canvas-logo.png" width="104" height="104" alt="Agent Canvas logo">

# Agent Canvas

Agent Canvas is an agentic development environment (ADE) for macOS. Start
coding sessions on different machines, connect their work on a shared canvas,
and review changes without switching between terminals.

> **Project status — preserved for reference**
>
> I’m keeping this snapshot here for anyone who wants to explore it or fork
> it. I’m no longer maintaining it or accepting pull requests. Issues are
> open for sharing known problems and workarounds.

![Six Claude Code and Codex sessions connected on a checkout redesign canvas](docs/media/session-canvas.png)

*The screenshots and GIFs show the Agent Canvas interface with sample projects,
hosts, and conversations.*

## Why I built Agent Canvas

I started building Agent Canvas in June 2026. I wanted to see what my coding
agents were doing across machines, pass work from one session to another,
and pick up on my desktop where I’d left off on my laptop. Some of that
was missing from the tools I tried. Other parts were there, but I couldn’t
rely on them day to day. So I built my own.

Back then, the models needed so much supervision that steering
agents and fixing their mistakes became a job in itself. Agent Canvas
was a side project, and I couldn’t keep up with that work on my own. Once
some of the ADEs that are popular today caught up with what I needed,
I decided to stop.

I still have a long list of things I want from an agentic system. I’ll
probably build something new. Next time, I want to make it open source
from day one, at a pace I can sustain.

## Features

### Coordinate sessions across machines

- **Maestro.** Describe a goal by text or voice, delegate work to multiple
  agents, and follow up in one conversation. See which tasks need your input,
  which are running, and which are done.
- **Multiple agents and hosts.** Run Claude Code and Codex in separate
  worktrees on local or remote machines. Check host capacity and see which
  preview services are running for each worktree.
- **Session discovery and forking.** Bring an existing Claude Code session
  into Canvas from the current host. Fork a supported conversation to try a
  different approach while keeping the original thread.
- **Profile switching.** Continue a conversation under another compatible
  profile for the same provider, keeping its native history and your draft.
- **Session teleportation.** Move a coding session and its GitHub-backed
  workspace to another host, including unpushed commits and local edits.

### Give agents context

- **Session canvas.** Connect sessions, notes, files, and images on a board.
  Inspect the context an agent received and accept or reject its proposed
  changes to cards and connections.
- **Versioned sources.** Add files, folders, or snapshots from connected
  services to a canvas. Refresh a source and inspect earlier versions.
- **Image annotation.** Mark up a screenshot with arrows, highlights, and
  text to point out exactly what needs to change.
- **Skills and tools.** Organize reusable skills and Model Context Protocol
  (MCP) servers into presets for different projects.

### Review and automate work

- **Conversations and terminals.** Follow tool calls, inspect command output,
  answer questions, and approve or deny requests from the session view.
- **Code review and pull requests.** Attach line comments from a diff to an
  agent follow-up, stage and commit changes, and open a draft pull request.
  Link an existing pull request to a session or post a review comment.
- **Workflows and automations.** Connect scripts, agent steps, and human
  decisions in a graph. Schedule a new job or a recurring check-in on an
  existing conversation.
- **Workflow evaluation and recovery.** Compare a proposed workflow with a
  baseline on the same evaluation case. Inspect a paused step, retry it when
  available, and review the recovery history.
- **Usage insights.** Filter token usage and reported costs by model, machine,
  or time range. See how much usage came from child workflows.

## Walkthroughs

### Coordinate parallel work with Maestro

Press **Ctrl+I** to open Maestro. In this checkout example, two agents can
keep working while you decide how to handle payment timeouts. Select a task
under **Needs you** to inspect it and follow up in the same conversation.

![Maestro discussing payment retries while the cart and accessibility tasks run](docs/media/maestro.png)

### Move a session from a laptop to a build server

Open the session menu and choose **Continue on another host…**. Select an
online, paired host with write access, confirm the workspace path, and choose
**Start relocation**. The destination needs its own credentials to clone the
repository from GitHub.

![Continue on another host dialog with Build server selected and the destination path set to /work/storefront](docs/media/session-relocation.png)

Agent Canvas keeps the same session ID. It resumes the agent’s native session
when compatible. Otherwise, it replays conversation context in a new native
session. Staged and unstaged edits and eligible untracked files travel with
the workspace. Ignored files, login credentials, and running processes stay
on the original machine.

### Review a change with an agent

Select a line number in a diff and add a comment to the next message. The
comment stays tied to the file, line, and revision you reviewed.

![Adding a request for an empty-cart test to a follow-up message from a cart subtotal diff](docs/media/review.gif)

### Trace a release workflow

Drag a step to see how it connects to the rest of the release. Dashed lines
show dependencies. Solid lines show where data flows between steps.

![Moving the step that collects merged pull requests while the release workflow connections reroute](docs/media/workflow-graph.gif)

<details>
<summary>Inspect host capacity and preview environments</summary>

See which agents each machine can run, how busy it is, and which worktrees
have preview services running.

![Fleet view with three machines and three isolated preview environments](docs/media/fleet.png)

</details>

<details>
<summary>Answer a question during a session</summary>

Check the agent’s progress and choose whether a regression test should cover
both browser and API sessions.

![Session timeline with tool calls and a question about test coverage](docs/media/session-question.png)

</details>

## License

The original Agent Canvas code is available under the [MIT License](LICENSE).
Third-party code, fonts, models, and tools retain their own licenses.
See the [third-party notices](THIRD_PARTY_NOTICES.md).

Before deploying or distributing a build, review the [tldraw production
license](https://tldraw.dev/community/license), [Anthropic’s terms for bundled
Claude Code](https://code.claude.com/docs/en/legal-and-compliance), and the
[GPL terms for eSpeak NG](https://github.com/espeak-ng/espeak-ng/blob/master/COPYING)
included through Kokoro speech synthesis.

## Development

This snapshot does not include a hosted desktop update feed or Codex runtime
manifest. If you distribute a build, configure your own release repository
and feed URLs first.

This repo uses Bun as its package manager and script runner.

```sh
bun install
bun --no-env-file run dev
bun run typecheck
bun run test:fleet-control
bun run build:control
bun run lint
```

Workspace file search uses the pinned ripgrep binary from `@vscode/ripgrep-universal`.
Source runs resolve it from the installed dependency; compiled daemon, desktop,
and fleet releases embed only the recipient platform's binary and its notices.
No system `rg` installation or runtime download is required. Operators can set
`AGENT_CANVAS_RIPGREP_EXECUTABLE` to an explicit executable path when needed.

### Project environments

Personal onboarding is clone-local. After reviewing the checkout's specification,
run `agent-canvas env enable` (or **Enable for this local clone** in its Secrets
view). `agent-canvas env status` reports the choice without retrieving values.
This sets only `agentCanvas.environmentProvider=infisical` in local Git config:
linked worktrees share it, separate clones and other hosts do not. It grants no
Infisical permissions, renders no files, and does not edit `AGENTS.md`, `CLAUDE.md`,
or shared provisioning hooks. A committed specification alone does not opt in.

New Agent Canvas sessions in an opted-in clone receive the private
`agent-canvas-environments` skill through the existing session Library mechanism.
The task prompt remains unchanged; detailed guidance is loaded only for relevant
environment work. The skill discovers checkout-specific mappings and override
paths rather than embedding machine credentials or assuming write permission.
Agents launched outside Agent Canvas do not receive this private session skill.
Team-wide instructions/tooling adoption is a separate explicit repository change.
Do not bypass managed-resolution failures by unsetting the local provider: existing
generated files do not become legitimate upstream sources when enrollment changes.

`.agent-canvas/environments.json` is the checkout's source of truth. It contains
references and ordinary configuration, never credential values. `wt` prepares
each checkout's private `.env`; it no longer symlinks another checkout's
development or production files.

Keep machine-local application settings in the ignored
`.agent-canvas/local/development.env`, then run `bun --no-env-file run env:prepare`
when a dotenv output is needed. Do not edit generated `.env` as an upstream
source. `bun --no-env-file run dev` resolves once and gives the same environment
to daemon and control; `dev:daemon` and `dev:control` also resolve explicitly when
run separately. The outer `--no-env-file` prevents Bun's script runner from
loading a stale generated file before preparation.

Add only the keys needed by a target to its `secrets` mapping. Use separate
Infisical projects for development and production when access grants cover
the entire project.

`agent-canvas secrets setup --initialize-projects` creates or reuses the
Agent Canvas credentials, development and production projects. Rerunning it
replaces the local catalog with those three entries. It leaves other cloud
projects and their grants untouched. If you use other production projects,
check their production classification before enrolling another host.

Production is always explicit, with no local/development overrides:

```sh
bun --no-env-file run agent-canvas env inspect production
bun --no-env-file run agent-canvas env run production --target app -- <command>
bun --no-env-file run build:control:production
```

Any selected production references require fresh cloud reads. An empty
production target has no secrets to fetch; it does not prove provider access.
The retired empty `.production.env` is not a fallback. This repository's
existing build commands remain available; use the explicit production build
when production values are required.

Infisical operator and per-host runtime identities live separately under
`~/.config/agent-canvas/infisical`, outside repositories. Never add their
bootstrap credentials to application keys or local overrides. For another
checkout still containing the original operator pair, the one-time
`bun --no-env-file scripts/migrate-infisical-bootstrap.ts <exact-file> --retire`
removes it only after matching the protected copy and authenticating against
Infisical; other local values remain untouched. Ordinary resolution uses the
runtime identity and requires no Keychain approval.

Authentication uses the stored machine identity through the Infisical API;
the CLI's interactive account is never required. The native CLI proxy is an
optional cache: if its binary is missing, it cannot start, or it cannot serve a
read, resolution tries the cloud API with the same machine identity. Provider
authorization denials are not bypassed, and interrupted writes are not replayed.

Development can use the native proxy's warm cache during a cloud outage only
while its existing authentication remains valid. Cold caches, expired
authentication, and production cloud reads fail rather than use old local files.
Already-running processes retain the environment they were launched with.
The proxy's refresh and token-check intervals are both 60 seconds. This is not a
60-second freshness guarantee: the pinned native CLI checks cache age on each
tick, so automatic refresh can take two ticks plus provider/network time.
Use explicit refresh when a newly changed value is needed immediately; production
always bypasses this cache.

In the updated control UI, open a project's **Secrets** tab and explicitly select
its local checkout, logical environment, and output target. Save source mappings
before publishing a new value or importing selected keys. Saving mappings edits
`.agent-canvas/environments.json` in that checkout; it never commits or publishes
values. Publication is a separate reviewed human-control action. Use the setup
operator checkbox only for an explicit administrative write when the host's
runtime identity is read-only. Render updates private generated files; it does
not upload edits. **Refresh and verify** renews the selected connections, clears
their native proxy cache, and checks fresh cloud values.

MCP configuration accepts named placeholders inside environment values and HTTP
headers, for example `Authorization=Bearer {{agent-canvas-secret:token}}`.
Bind `token` to an Infisical reference in the MCP's Configuration section. This
changes references only, preserves harness templates, and grants no host access.
Running sessions keep their existing prepared configuration. Local-file inventory
and Git warnings remain; canonical-machine selection and secret-file copying are
retired. These controls require the updated daemon and control build together.

In Infisical settings, **Check project permissions** explicitly reads current
provider-reported memberships for enrolled hosts; opening settings does not load
the operator credential. Include individual environment/folder/key references
when reviewing a project grant. The receiving host's environment and MCP editors
can **Load shared references** and select one without retrieving its value.
This replaces the delivered reference list for that project, not saved mappings.
On the free plan the permission grant remains project-wide: selecting a few
references is a configuration convenience, not a key-level access restriction.

To repeat standalone delivery and isolated daemon/control startup checks without
deploying or stopping the existing daemon, build the CLI and run
`bun --no-env-file scripts/verify-project-environment-live.ts --live`. This uses
temporary daemon data and prints only redacted evidence; it is not acceptance
of the live fleet's background integrations.

For the full deferred-roadmap verification suite, run:

```sh
bun run verify:deferred-roadmap
```
