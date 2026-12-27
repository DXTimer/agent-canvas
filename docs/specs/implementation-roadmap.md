# Implementation Roadmap

## Phase 0: Prior Art

Already proven in the PoC:

- tldraw can host durable custom nodes
- node ports can create native bound connectors
- browser terminal nodes can run through a PTY bridge
- terminal nodes can avoid blocking canvas interaction by default
- OpenHands/Claude ACP can be driven programmatically enough to prove the
  concept of agent session nodes

## Phase 1: Local Control App + Local Daemon

Goal: prove the daemon boundary on one machine.

- Extract the PoC into a cleaner app/runtime split.
- Build a local host daemon.
- Let the control app discover the local daemon.
- Expose allowed directories and repos.
- Start a direct Claude Code session through the daemon.
- Stream normalized session events.
- Show session node status, attention, and follow-up.
- Automatically create a session node for every started session.
- Add a first operational session list grouped by host and repo/context.
- Persist canvas and session history locally.

## Phase 2: Mac Mini Worker

Goal: prove distributed work across two hosts.

- Install daemon on Mac mini.
- Connect MacBook Pro control app to Mac mini daemon over Tailscale.
- List Mac mini contexts from the control app.
- Start sessions on Mac mini.
- Show host/session ownership on canvas nodes.
- Handle host offline/reconnect states.
- Add global attention queue across hosts.

## Phase 3: Filesystem Contexts And Worktrees

Goal: make repo/worktree/session context safe and visible.

- Support repo main vs new worktree vs existing worktree.
- Show branch/worktree metadata on session nodes.
- Add controlled scratch workspaces.
- Track context lineage from generated worktrees and outputs.
- Add review points with changed files and artifacts.

## Phase 4: Runtime Adapter Layer

Goal: support multiple subscription-backed runtimes cleanly.

- Define stable adapter contract.
- Harden direct Claude Code adapter and hooks.
- Add direct Codex CLI adapter.
- Add Antigravity / Gemini CLI adapter if useful.
- Keep OpenHands as optional adapter only if it proves useful.
- Normalize questions, approvals, progress, finish, and failure.
- Add adapter capability detection per host.

## Phase 5: Work Graph Expansion

Goal: make the canvas more than a session monitor.

- Add task nodes.
- Add artifact nodes.
- Add host/context nodes.
- Add semantic connector labels.
- Allow sessions to produce child nodes.
- Add review/follow-up branching flows.

## Phase 6: Hardening

Goal: make the product trustworthy for daily use.

- Host pairing and trust controls.
- Allowed root management.
- Daemon restart recovery.
- Session process cleanup.
- Event retention policy.
- Terminal safety controls.
- Backup/export/import for canvas and session history.

## Phase 7: External Data And Portable Context

Goal: let sessions use exact, inspectable data from files and external systems
on any trusted execution host.

- Add data connections independently from runtime provider instances.
- Add stable source items, immutable revisions, and content-addressed blobs.
- Capture managed files and images into the durable object graph.
- Pin source revisions and resources in context packages.
- Transfer verified blobs to worker caches and materialize leased session
  context.
- Add bounded read-only PostgreSQL query snapshots.
- Add one real SaaS connector, then PostHog and Better Stack query snapshots.
- Add deterministic metadata/full-text search before semantic retrieval.
- Verify every connector with the real provider and a real supported harness.

## Phase 8: Context-Enabled Work And Agentic Integration Setup

Goal: let agents prepare integrations and perform general work with pinned and
live context while humans remain the authority boundary.

- Add integration definitions, configured instances, capability profiles, and
  structured provider forms with advanced JSON fallback.
- Add agent-proposed setup plans and durable human authorization requests.
- Move static, OAuth, MCP, and CLI authorization behind a host-local credential
  broker with lifecycle, reauthentication, audit, and containment verification.
- Unify daemon-native, portable MCP, and managed CLI access routes without
  merging Sources, Library, runtimes, or sessions.
- Activate one MCP definition across Claude and Codex using compatible
  host-local bindings.
- Add managed CLI detection, approved installation, credential injection, and
  bounded output capture.
- Add run-scoped capability grants and pinned, live, and hybrid work modes.
- Generalize work identity and provenance across conversations, decisions,
  code/files, canvas artifacts, visualizations, and reports.
- Make continuation context updates, refresh, rerun, and exact reproduction
  explicit operations.
- Verify the permutation matrix and mandatory vertical scenarios in the
  [acceptance plan](./context-enabled-work-acceptance-plan.md), including real
  providers, Claude and Codex, an actual MCP and CLI, OAuth reauthentication,
  secret containment, and physical multi-host delivery.

Current delivery evidence (2026-07-18): generalized Work runs, explicit runtime
placement, continuation context updates, rerun/reproduction, output promotion,
authenticated session work MCP, and V7/V8 pass with a compiled daemon and the
actual Codex app-server. The phase remains open for actual Linear OAuth/refresh,
Better Stack Uptime execution, real Touch ID/harness-shell containment, a
physical paired-host delivery. Joined Claude/Codex live integration-grant use
and compatible binding reuse, static credential rotation/revocation,
backup/restore reauthorization, and recursive secret-canary containment now
pass with real PostgreSQL and macOS Keychain. The Linux worker backend passes
contracts and an actual D-Bus/GNOME Keyring/libsecret boundary with a
Linux-compiled daemon in a pinned container; this is not physical multi-host
evidence.

## Phase 9: Durable Workflow Overseer

Goal: make durable outcomes and procedures, rather than sessions, the primary
unit of supervision.

- Add versioned procedure definitions and long-lived workstreams above Work
  runs and sessions.
- Normalize and correlate GitHub, CI, deployment, timer, runtime, and human
  signals through an append-only inbox.
- Add a deterministic coordinator with durable waits, leases, idempotent
  outbox effects, retries, capacity limits, and circuit breakers.
- Dispatch bounded agent and independent-review steps through existing Work
  runs, with structured results and fresh-session context packages.
- Derive readiness from exact, fresh evidence and invalidate evidence when its
  subject revision changes.
- Surface decisions, waiting state, progress, evidence, and linked sessions in
  a workstream-first operational view.
- Prove the first vertical with a real GitHub PR, a real supported harness, an
  external review loop, and the project's real preview-stack mechanism.
- Extend the same foundation to release planning, canary deployment, health
  observation, rollout, rollback, and completion evidence.
- Bind workstreams to stable catalog entities, owners, dependencies,
  architectural decisions, and reusable organizational standards.
- Add fleet campaigns as parent workstreams that select applicable components,
  dispatch deterministic or agentic child remediations, run PR-readiness for
  each result, and roll outcomes back into compliance evidence.

Detailed design: [Durable Workflow Overseer](./durable-workflow-overseer-spec.md).
