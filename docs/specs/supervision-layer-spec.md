# Supervision Layer Spec

Status: proposed
Related specs:
[Session Lifecycle](./session-lifecycle-spec.md),
[Attention And Review](./attention-review-spec.md),
[Runtime Adapter](./runtime-adapter-spec.md),
[Context-Enabled Work](./context-enabled-work-spec.md),
[External Data And Context Distribution](./external-data-context-spec.md), and
[Durable Workflow Overseer](./durable-workflow-overseer-spec.md)

## Summary

Today the human is the clock. Sessions advance only when a person types the next
prompt, even when that prompt is "continue". Findings an agent surfaces at the
end of a turn get buried under fatigue. Running several initiatives at once
means the human personally holds the routing table.

This spec adds a **supervision layer** between the human and the sessions. It is
an ordinary supervision tree: a supervisor owns a set of children, prods them,
restarts them, and escalates what it cannot resolve. Nothing here is novel and
it should not be built as if it were.

```text
human
  -> root conductor            one supervisor instance, human-facing
     -> child conductors       supervise bounded sets of work
        -> work runs           existing ContextWorkRunRecord
           -> sessions         existing harness sessions
```

"Conductor" is the name of the supervisor role. It is not a special object, not
a singleton, and not a long-lived reasoning process. A conductor is itself a
harness session, so in the normal case one Claude Code session supervises
another — which is fine, provided the deterministic parts stay in the daemon.

This spec is deliberately smaller than the
[Durable Workflow Overseer](./durable-workflow-overseer-spec.md). That spec makes
versioned procedures primary. Authoring a procedure graph up front is the same
busy work this layer exists to remove, so the supervision layer runs loops
conversationally first. When a loop proves stable and repetitive it graduates
into the existing procedure kernel. Nothing built here is thrown away.

## Relationship To The Existing Workflow Kernel

The durable kernel is already implemented and mounted:

- `packages/shared/src/workflow-domain.ts`: typed procedure, step, signal, and
  evidence model plus the reducer.
- `packages/shared/src/workflow-pr-readiness.ts`: the first procedure.
- `packages/daemon/src/workflow/store.ts`: signal journal, leased outbox
  effects, replay audit.
- `packages/daemon/src/workflow/http-routes.ts`: manual-control surface.

Its two ends are unplugged. `claimEffects` has no production caller — only
tests, and `workflow/actions.test.ts` asserts the action layer deliberately does
not expose it. Nothing feeds signals in from real sources.

The supervision layer supplies both ends. The native supervisor kernel becomes
the outbox drain, and normalized turn boundaries become the first real signal
source.

## Principles

1. **The tree is the structure.** Instance lifecycle, capacity, hard limits,
   and restart of supervisor instances are deterministic native code. This is
   standard supervision, not an agent pattern.
2. **Native code owns time. The harness owns judgment.** The daemon decides
   _when_ a supervisor turn happens; the harness decides _what_ it says. The
   corollary: the kernel supplies facts and enforces limits, and it never
   chooses a course of action for a session.
3. **Supervise at turn boundaries, not continuously.** The conductor is not a
   monitor. It looks when a turn ends, and otherwise stays out of the way.
4. **Ask before acting.** The session is the best-informed party about its own
   state. The first response to uncertainty is to prompt it, not to restart it.
   This is guidance carried by the conductor skill, not machinery enforced by
   the kernel.
5. **Supervisor instances are disposable.** Any instance can be killed at any
   time. A fresh instance resumes from durable state without loss.
6. **Context does not accumulate.** A supervisor turn receives a budgeted
   context. Exceeding the budget is a signal to split the tree, not to raise the
   budget.
7. **The root reads data, not transcripts.** The root conductor answers about
   any initiative through typed queries over durable state. It never inherits a
   child's conversation.
8. **The harness session is controlled.** The daemon owns the working directory,
   configuration, and MCP set of every conductor session. The human can edit
   those from the UI.
9. **Findings go where issues already live.** Surfaced work becomes a Linear
   issue through MCP. This layer does not build an issue tracker.
10. **A claim is an input, not proof.** An agent saying it is done does not close
    a definition-of-done item; recorded evidence does.
11. **Escalation is rare and it teaches.** When the supervisor asks the human,
    the answer is recorded as a reusable directive.

## The Keystone: The Turn Boundary Is The Trigger

Supervision happens when a turn ends. That is the whole trigger model. There is
no polling loop, no output-quiescence heuristic, and no attempt to watch a
session mid-flight.

This is already available as a normalized event. Every structured adapter emits
`turn_started` / `turn_finished`:

| Adapter           | Source                                                    |
| ----------------- | --------------------------------------------------------- |
| Claude Code hooks | `Stop` → `turn_finished` (`runtime-event-mappers.ts:114`) |
| Claude SDK        | `result` → `turn_finished` (`claude-sdk-mappers.ts:676`)  |
| Codex app-server  | `turn.completed` (`codex-notification-mappers.ts:91`)     |
| Codex JSON        | `turn.completed` (`runtime-event-mappers.ts:348`)         |
| ACP               | explicit emit (`acp-provider.ts:249`)                     |

The Claude PTY path receives hooks through its `hookLog`, so it is covered too.
The only path without a turn boundary is raw PTY text (`mapPtyText`), which
emits `notice` and `approval_request` only. That is a terminal path, not a
supervised-agent path, so no heuristic fallback is needed: **an adapter must
emit an authoritative turn boundary to be supervised**, and in practice every
adapter already does.

#### A boundary marks when a turn ended, not when its content arrived

The boundary is authoritative about _timing_ and says nothing about
_completeness_. On the claude-pty path — the one real sessions run on — the two
travel independently: `turn_finished` comes from the `Stop` hook in the hook
log, while the turn's closing assistant text comes from the JSONL transcript,
and **Claude Code runs `Stop` before that final entry is guaranteed to be
visible** (stated in `pty-terminal-registration.ts`, which already compensates
for the terminal with a 100ms debounced transcript re-read _after_ the
boundary).

Anything that samples the event stream at `turn_finished` therefore reads it at
a moment the closing text may be missing. The turn report builder consequently
holds a turn open for a short settle window past its boundary
(`TURN_REPORT_SETTLE_MS`) before assembling the report; a `turn_started` inside
that window flushes it immediately, since a new turn is proof the previous one
is closed. The kernel's `turn_finished` wake is dispatched from the persisted
report rather than from the raw event, because the wake must be able to read the
report it was woken for.

**That window is defensive, and has never been shown to be load-bearing.** The
live probe (`bun run verify:supervision-pty-turn-report`) passes on a healthy
claude-pty session both with it and with `settleMs: 0`. Do not cite it as the
explanation for an empty `finalMessage`.

The confirmed cause of empty final messages is different, and worth knowing
before diagnosing anything else here: **Claude Code disables transcript saving
when it inherits session-identity markers** such as `CLAUDE_CODE_CHILD_SESSION`
— which happens whenever the daemon is launched from inside a Claude Code
session. No transcript is written, so no assistant text ever reaches the stream,
while tool calls and turn boundaries keep arriving from the hook log. Every turn
report then reads `toolCalls: N, finalMessage: ""`, indefinitely, and the
failure presents as "the session said nothing" rather than as a fault. The
daemon strips those markers on launch
(`CLAUDE_CODE_SESSION_IDENTITY_ENV_KEYS`, `terminal/runtime-args.ts`).

The Claude SDK path has no boundary/text split at all — `mapResultMessage`
emits the boundary after the text deltas on one ordered stream — which is also
why the main acceptance gate, whose work sessions run on `claude-sdk`, cannot
observe any of this. The PTY probe exists precisely to cover that blind spot.

### The Turn Report Is Derived, Not Declared

The kernel builds the turn's report from what already exists — the normalized
event stream for the turn plus the turn's final assistant message. Sessions are
**not** required to register a structured result.

```ts
type DerivedTurnReport = {
  runId: string;
  turnId: string;
  stopReason: string;
  // From the event stream: tool calls, file_changed, artifacts, child_work_status.
  activity: RuntimeEventSummary;
  // The turn's closing message, verbatim. The conductor reads this.
  finalMessage: string;
};
```

Two reasons this is enough for v1:

1. Agents are generally honest in prose. A session that skipped verification but
   claims completion usually says so. Reading the closing message is a real
   signal, not a workaround.
2. **The conductor can prompt the session.** It exists to move the session
   forward and has the tools to do so. Ambiguity is resolved by asking a
   question, not by demanding a structured schema up front.

A declared structured report remains available later via the existing
run-scoped orchestration capability
(`packages/daemon/src/sessions/agent-session-orchestration-capabilities.ts`).
Add it only if derivation proves too lossy in practice — specifically, if the
conductor is spending significant effort investigating what a turn actually did.
That is a measurable trigger, not a matter of taste.

### Wave Turns Are Not Special

A turn that ends having spawned sub-agents or kicked off a workflow is not a
distinct category and must not be classified as one. If the agent's main loop
reported something, the conductor looks at it. That is the entire rule.

The distinction that does matter is different: a turn that ends **waiting on
something outside the session** — a monitor, an external process, a long-running
job it set up. The conductor does not track that thing and should not try. It
simply does nothing until the session has been quiet for a while, and then asks:

> Status update — is this still running? What's the current state?

That single question distinguishes "working as intended" from "its monitor died
and nobody noticed". It is the cheapest possible check and it needs no model of
the external process.

## Vocabulary

### Initiative

The durable unit of human intent. Fields:

- objective
- definition of done, as an explicit checklist with per-item evidence
- policy reference (see Authority)
- state: `shaping` | `running` | `waiting_human` | `blocked` | `done`
- linked work runs and Linear issues

An initiative is what the human asks about. "Where is the auth refactor?" is a
read of one initiative.

### Supervisor Instance

A running conductor. Fields:

- `id`, `parentId` (nullable — the tree is modelled from day one)
- `charter`: the bounded objective this instance supervises
- `scope`: the work runs it owns
- `generation`: incremented on every restart
- `heartbeatAt`, `state`

An instance holds no durable knowledge of its own. Killing it and starting
generation N+1 must be a no-op from the initiative's point of view.

**Fan-out cap in v1: three children per supervisor.** This is not the real
limit. It is set low deliberately so the tree exists and is exercised from the
first week, rather than shipping flat and discovering baked-in assumptions
later. The real limit is an observation to be made afterward.

### Directive

A decision the human made, plus rationale and scope
(`initiative` | `repo` | `global`). Recorded whenever an escalation is answered.
This is the minimum viable version of "it learns". Promotion of a directive to a
formal organisational principle is a separate, explicitly human action.

Directives live in the database **and** are materialised into a repo-visible
file, so work sessions read them for free and humans can review them in a diff.
Drift is the known risk, and it is resolved by direction of authority:

- the database is authoritative
- the file is generated and overwritten by the daemon
- an out-of-band edit to the file is detected and surfaced as a _proposed_
  directive change for human confirmation — never silently honoured, never
  silently clobbered

### Finding Disposition

The only local record of a surfaced finding: a row linking
`(work run, turn, excerpt)` to `(action, linear issue id, rationale)`. The issue
itself lives in Linear. The row exists as an audit trail and as the data behind
later "these five findings are the same architectural problem" views.

## Architecture

### Native Supervisor Kernel

Deterministic daemon code. Responsibilities:

- **Wake.** Run a supervisor turn on `turn_finished` for any supervised run, on
  a human message, on a decision response, or on a quiet-period timer.
- **Liveness.** Track whether a run is alive: a turn is open, or the event
  stream has shown activity within the quiet period. Liveness is a fact read
  from the event stream, not an inference.
- **Account.** Keep the supervision facts per run and per initiative: how long
  a run has been quiet, which prompts the conductor sent it and what it
  answered each time, how many sessions an objective has consumed, and how
  much of its wall-clock and token budget the initiative has spent. The kernel
  writes these rows as events flow through it and hands them to every
  supervisor turn.
- **Limit.** Enforce the hard limits: per-initiative wall-clock and token/cost
  budgets, the fan-out cap, and the authority gates. A limit breach is never
  interpreted — it suspends the initiative and tells the human (see below).
- **Restart.** Kill and respawn supervisor instances, incrementing generation.
- **Drain the outbox.** Become the missing `claimEffects` caller.

The kernel never calls a model, and it never authors a prompt to one. When a
run has been quiet past its period, the timer wakes the conductor with the
liveness facts; the conductor decides whether to ask and what to say.

### No Escalation Ladder

An earlier draft had the kernel enforce a fixed escalation ladder: ask the
session, ask again with failure context, restart the child with evidence, ask
the human. It is deleted, deliberately, because it sits on the wrong side of
Principle 2. Deciding when to give up on a session is judgment, not time. A
ladder in the kernel has to decide what counts as a failed answer, whether
"still running" is progress or stonewalling, and when a restart is cheaper
than another question — none of which deterministic code can do without
exactly the heuristics this spec forbids elsewhere. It also splits supervision
of one child between two actors: a kernel climbing rungs while the conductor
emits `prompt_session` is two supervisors with no shared plan.

The replacement is a division that keeps both sides honest:

- **The kernel supplies facts.** Every supervisor turn receives the accounting
  above: this run has been quiet for eight minutes, you have asked it twice,
  here is what it said each time, this is the third session on this objective,
  the initiative has spent forty minutes of its two-hour budget. Facts, not
  advice.
- **The conductor decides.** Ask again, stop the run and start a fresh session
  with the evidence, or escalate to the human. The ladder's old rungs survive
  as typed actions available in any order, not as a mandated sequence, and the
  conductor skill carries "ask before acting" as guidance.
- **One deterministic backstop remains.** A conductor is a model, and a model
  can be strung along — a session confidently answering "almost done" for the
  fifteenth time may never trip its suspicion. So every initiative carries a
  **conductor-turn budget**, set at creation with a default. When it is
  exhausted the kernel suspends the initiative — no further model turns, no new
  work runs, state `waiting_human` — and raises a human attention item stating
  the facts. The attention item and the human's answer stay live while the
  initiative is suspended, and the answer — extend, redirect, or stop — is
  recorded as a directive like any other escalation answer.

  A **wall-clock budget is optional and defaults to none**, deliberately. It is
  the one budget the conductor cannot spend deliberately: it drains while the
  supervised session works, so the conductor watches a number it does not
  control shrink toward a cutoff, and reads urgency into it — steering a session
  toward a close because _its_ clock is running out, which inverts the point of
  the layer. The conductor-turn budget has no such failure mode, because every
  turn spent is a turn the conductor chose to spend. When a human does set a
  wall clock it is presented as a stop condition they own, not a pace to meet;
  when there is none, elapsed time is not mentioned in the conductor's context
  at all, since an unbounded elapsed-time number is still time pressure.

The backstop is the minimum that cannot be left to judgment, precisely because
it exists for the case where judgment has failed. It bounds the worst case of
a conductor looping forever, it guarantees the human is eventually told, and
it requires no interpretation — only counting. No prod counter or answer
ceiling is kept: any such threshold requires classifying a session's answers,
which is judgment, and the budget already bounds the loop without it.

### Supervising The Supervisor

A conductor turn is short and bounded, so its failure modes are simple and its
remedy is cheap. The kernel kills and respawns the instance at generation N+1
when a conductor turn exceeds its wall-clock budget, ends without emitting typed
actions and without explicitly declaring nothing to do, or repeatedly emits
actions the kernel rejects.

No judgment is needed here: every remedy is restart. That is the entire point
of instances being disposable, and the kernel can supervise the supervisor
precisely because the kernel is not an agent.

### Controlled Conductor Session

A harness session the daemon fully specifies:

| Dimension         | v1 default                                         | UI-editable |
| ----------------- | -------------------------------------------------- | ----------- |
| working directory | dedicated conductor workspace, not a repo checkout | yes         |
| harness + config  | pinned model and settings                          | yes         |
| skill             | `conductor`                                        | yes         |
| MCP set           | agent-canvas orchestration + Linear, nothing else  | yes         |

A conductor session must not be handed a repo checkout by default. It supervises
work; it does not do the work.

### Supervisor Turn

```text
turn_finished (or human message, or quiet-period timer)
  -> kernel wakes instance
  -> budgeted context: charter, state of scoped runs, derived turn report,
     supervision facts (quiet durations, prompt history, session counts,
     budget spend), open dispositions, in-scope directives
  -> conductor emits typed actions
  -> kernel applies them under policy
  -> kernel records results and sleeps
```

Typed actions:

- `prompt_session(runId, prompt)` — continue, clarify, or request a status
  update. The default action, and the default response to ambiguity.
- `start_work(objective, context, harness, skill?)` — including parallel splits
- `stop_work(runId, reason)` — end a run the conductor has judged wedged or
  superseded, typically before starting a fresh session with the evidence
- `triage(findingRef, action)` where action is `fold` | `defer` | `escalate` | `drop`
- `ask_human(question, options, recommendation)`
- `update_initiative(state, notes)`
- `complete_item(dodItemId, evidenceRefs)`
- `expect_quiet(runId, duration)` — the run is legitimately waiting on
  something slow, so push its next quiet-period wake out. The kernel caps the
  duration: a run can be deferred, never silenced.
- `nothing_to_do(rationale)` — explicit, so silence is always a kernel fault

The conductor cannot mark an initiative done directly. It closes
definition-of-done items with evidence; the kernel completes the initiative when
every item is closed.

### Finding Triage

When a turn surfaces something, the conductor triages it:

- **fold** — it blocks or materially affects the current objective. Prompt the
  running session with the amended objective and note why.
- **defer** — search Linear via MCP for an existing match. Comment on the
  existing issue, or create a new one. Record the disposition row.
- **escalate** — the disposition is a judgment the human owns.
- **drop** — with recorded rationale.

Deduplication and clustering are Linear MCP searches performed by the harness.
The daemon implements none of that logic. Note that
`packages/daemon/src/external-data/linear.ts` is a read-only connector for
pinned context capture; issue writes go through the Linear MCP in the
conductor's controlled MCP set, not through that connector.

### Root Conductor Bandwidth

The human-facing conductor must stay responsive across many concurrent
initiatives, which rules out inheriting child context. It gets read-only typed
queries instead:

- `initiative.list(filter)`
- `initiative.get(id)` — objective, DoD progress, blockers, linked issues
- `supervisor.tree(initiativeId)` — instance states and heartbeats
- `run.latest_turn(runId)` — the derived report for the most recent turn

This is the hybrid: a conversational front end over indexed durable state.

The root conductor has **no memory of its own**. Every fact it knows is
attributable to an initiative record or a scoped directive, so a cold start from
the database always reconstructs it and the kill-and-resume guarantee holds
without qualification. A cross-cutting observation that belongs to no single
initiative has exactly one home: a `repo`- or `global`-scoped directive, which
is a deliberate, recorded act rather than accumulated context.

## Authority

A per-initiative allowlist, evaluated by the kernel and not by the conductor.

Permitted without asking:

- start, prompt, and stop work runs within the initiative's scope
- run repository-declared verification commands
- create and comment on Linear issues
- record finding dispositions

Requires a human gate:

- push, open a PR, merge
- deploy, install software, change credentials
- materially widen initiative scope
- drop or defer a `blocking` finding
- act outside the initiative's declared filesystem context

The UI must show which policy permitted each action.

## First Vertical

One repo, one host, real Claude Code: take a stated objective to a verified
branch with follow-ups filed.

Build order — each step is useless without the one before it:

1. Derived turn reports: subscribe to `turn_finished`, assemble activity plus
   final message, persist per turn.
2. Native supervisor kernel: wake, liveness, supervision-fact accounting,
   budgets and hard limits, instance restart, outbox drain.
3. Controlled conductor session: pinned cwd, config, skill, and MCP set.
4. Finding triage to Linear via MCP.
5. Initiative record, definition-of-done evidence, directive materialisation,
   and root conductor read queries.

### Acceptance

Per [AGENTS.md](../../AGENTS.md), mock coverage is not acceptance. The vertical
is accepted when, with a real harness and a real Linear workspace:

- the human sends exactly two messages: the objective, and one answer to a
  genuine escalation
- the initiative reaches `done` with every definition-of-done item closed by
  recorded evidence
- at least one surfaced finding became a Linear issue or a comment on an
  existing one
- at least one directive was recorded from the escalation and materialised to
  the repo file
- a session that ended a turn claiming completion without adequate evidence was
  caught and prompted, rather than accepted
- a session left waiting on an external process was prompted for a status
  update by the conductor after the quiet-period timer woke it
- in a separate check outside the two-message run: an initiative given a
  deliberately small budget exhausted it, was suspended by the kernel, and
  surfaced as a human attention item, with no further model turns until the
  human answered
- the supervisor instance was killed mid-run and a fresh generation resumed
  without human intervention

The kill-and-resume check is not optional. If it does not hold, the state is
living in the harness context and the layer has failed its central principle.

## Deliberately Out Of Scope For v1

- declared structured turn reports (derivation first; add only on measured loss)
- procedure authoring, versioned definitions, and the authoring harness
- GitHub webhooks and external review waits
- evidence freshness invalidation across revisions
- fleet campaigns and catalog or standards binding
- rate-limit compensation and cross-host capacity scheduling
- subprocedures
- canvas rendering of the supervision tree

## Resolved Decisions

- **Conductor placement.** A controlled harness session, not daemon-native model
  code. It reuses a harness that already works; the daemon supplies the
  determinism it lacks.
- **Trigger model.** Turn boundaries only. No polling, no quiescence heuristics.
- **Turn report.** Derived by the kernel. Declared reports deferred.
- **Wave turns.** Not a category. Not classified.
- **Adapter floor.** Authoritative turn boundary required; every structured
  adapter already emits one.
- **Findings.** Linear via MCP. No local issue tracker.
- **Root memory.** None independent of initiatives and scoped directives.
- **Directives.** Database authoritative, materialised to a repo file, external
  edits surfaced as proposals.
- **Escalation.** No kernel-enforced ladder. The kernel supplies supervision
  facts and enforces hard limits — budgets, fan-out, authority gates; the
  conductor decides when to re-ask, replace a session, or escalate. Budget
  exhaustion is the one deterministic backstop: suspend the initiative and
  tell the human.
- **Prodding.** The quiet-period timer wakes the conductor with liveness
  facts; the kernel never authors prompts to sessions. The conductor can defer
  a run's next quiet wake with `expect_quiet`, capped by the kernel.
- **Fan-out cap.** Three, as a forcing function.
- **Tree shape in v1.** Flat, with `parentId` modelled from day one.
- **Supervising the supervisor.** The kernel does it, by restart.

## Open Questions

- What are the v1 constants: the default quiet period before the timer wakes
  the conductor about a silent run, the per-initiative wall-clock and
  token/cost budget defaults, and the cap on an `expect_quiet` deferral? These
  are numbers to pick, not designs to make. Adaptivity beyond `expect_quiet`
  is deliberately not designed — cadence judgment lives in the conductor, so
  err small: a value that is too tight asks the human early, which is the
  cheap direction to be wrong in.
- Where does the materialised directive file live: `AGENTS.md`, a dedicated
  file, or per-repo configuration? It must be somewhere every harness reads by
  default without a tool call.
- What is the supervisor turn's context budget in concrete terms, and what does
  the kernel do when a turn would exceed it before the tree has been split?
- Does a conductor supervise runs across more than one initiative, or is a
  supervisor instance always bound to exactly one?
