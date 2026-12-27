# Collaboration Operational Model

Status: exploratory discussion notes, not a spec.

Scope: human-to-human collaboration. Agent-supervising-agent (the durable
workflow overseer) is a separate mechanism and out of scope here.

## What We Are Enabling

Concrete scenarios, in the order they matter:

1. Give a junior developer or product person access to one running session —
   read-only, or read and prompt.
2. Let them start their own work: ask a question, pull a report, prototype.
3. Let them trigger work on the fleet, including on a machine that is not
   theirs, if they are allowed to.
4. Let their own machine join the fleet, under their own subscriptions.
5. Let the senior person join a session someone else started and steer it
   toward a better result.

Everything below exists to serve those five.

## Shape

Three kinds of participant:

- **Relay**: one deployed server holding accounts, grants, the work graph,
  and session discovery.
- **Hosts**: everyone's machines, each running the daemon. They execute all
  work. The fleet is the union of the team's machines.
- **Clients**: the control app, connecting to the relay and, wherever
  possible, directly to hosts.

### The Relay Is A Role, Not A Machine

The open question "should the deployed server run sessions?" dissolves once
the relay is named as a role rather than a box. The relay role — accounts,
grants, graph, discovery, rendezvous — never runs sessions and therefore
never holds anyone's provider credentials. The device-bound credential design
(`ThisDeviceOnly` Keychain, Secret Service, fail closed, no plaintext
fallback) survives without exceptions: every subscription stays on a machine
that owns it.

If we later want always-on capacity, that is an ordinary host daemon that
happens to be installed on the same server, with its own credentials under
the existing rules. The relay role does not change; the box just also becomes
a host. So "pure relay vs. relay that runs sessions" is not an architectural
fork — it is a deployment choice we can defer indefinitely.

The cost of the role itself: no free always-on compute. If everyone's
machines are asleep, nothing runs, until someone co-locates a host daemon as
above.

### Local-First Is The Base Case, Not A Degraded Mode

Agent Canvas on a laptop is fully functional standalone: local daemon, local
sessions, local graph. That is true today and stays true.

The relay adds **visibility, not capability**. Disconnected, you lose the
ability to see others' work and for them to see yours, and to touch hosts you
reach only through the relay. You lose nothing on your own machines. On
reconnect, local activity flows up and becomes visible to everyone with
access.

Connected and disconnected should be the same code path: apply graph edits
locally, queue them, sync when reachable. Connectivity changes how fast the
queue drains, not how the app behaves. This is a much smaller problem than
"distributed system with offline tolerance," and the framing is worth holding
onto.

## Ownership — Amends D2

D2 states one canonical graph owner, with multi-main replication and offline
merge out of scope. The amendment needed is smaller than it first looks:
ownership splits by record class, and the single-owner principle survives in
every class.

| Tier                                                     | Owner                                            | Rule                                                                                   |
| -------------------------------------------------------- | ------------------------------------------------ | -------------------------------------------------------------------------------------- |
| Runtime truth: session events, process state, PTY output | The host currently executing the session         | One writer at a time. Replicate forward; never merge.                                  |
| Graph truth: objects, relations, layout, notes           | The relay — the main-node role of D2 moves there | One owner. Clients apply locally, queue, and commit late.                              |
| Policy truth: accounts, grants, host trust               | The relay, exclusively                           | Never local-first. Disconnected parties run under cached grants and cannot widen them. |

**Runtime truth never needs merging** — but not for the reason "a session has
exactly one executing host for its entire life." That is already false in
this codebase: session relocation exists, as a quiesce → snapshot → transfer
→ validate → commit pipeline. The property that actually holds, and that the
relocation design deliberately preserves, is one writer _at a time_ with an
explicit quiesced handoff. There is never a moment when two hosts append to
the same session. Syncing runtime truth is shipping a log forward, not
reconciling divergent state, and relocation does not change that.

**Graph truth stays single-owner.** The earlier framing — "multi-writer,
needs a merge policy" — overstated it. A disconnected client is not a second
owner; it is a writer whose patches arrive late. D8 already defines exactly
the commit semantics this needs: patches validated against the current graph
at commit time, each committing or failing individually, stale ones failing
with a reported reason, nothing force-applied. D6's `proposed` status gives
anything ambiguous somewhere to park. Offline graph editing is D8 proposals
arriving after a delay — no new merge machinery.

The one early choice that matters: client graph mutations should go through
the patch path rather than direct row writes, because patches are what make
queue-and-forward and late commit cheap. That is the choice that is expensive
to retrofit; nearly everything else here can be added later without a
rewrite.

**Policy truth has two roots, not one.** Accounts and grants live on the
relay and are never edited offline. But device pairing remains a full
authority root for machines you own: your paired laptop obeys you with or
without the relay, exactly as today. The relay governs authority _between
people_; it does not insert itself between you and your own hardware.

## Access

Two lists per person. Not two ceremonies — two lists.

**What you can see and touch.** Grants name graph objects and inherit down
`contains` relations. A grant on a session is the junior-developer case. A
grant on a workspace covers everything in it, including sessions created
there later — which is also what a "project-level default role" would be, so
no separate concept is needed.

Levels, kept deliberately small:

- `viewer`: read the session feed and the graph around it
- `prompter`: viewer, plus write into the session
- `operator`: start, stop, and dispatch work in the scope
- `owner`: everything, plus grant to others

Two consequences of inheritance that must be stated, because getting them
wrong is a security hole, not a style choice:

- Grant records live in the policy tier, not the graph, even though they
  reference graph objects. The tiers have different write rules: relations
  are client-editable, queueable offline, proposable. A grant must be none
  of those. Nobody widens access by queueing a graph edit.
- Scope-changing edits are policy-relevant. Moving an object into a granted
  workspace changes who can see it, so a `contains` edit landing an object
  inside a granted scope requires authority over the object being moved, not
  just the workspace it lands in. Otherwise a workspace grant plus an
  ordinary graph write equals privilege escalation. The relay enforces this
  where D8 already validates patches.

**Which machines you may spend.** A separate list of hosts a person may
dispatch to, edited by the host's owner — the account that paired the
machine. Joining the fleet publishes a machine; it does not surrender it.
Separate from content grants because it answers a different question —
seeing a session is not the same as spending someone's subscription on their
hardware — but the answer is a plain yes or no. If someone is allowed to run
on the Mac mini, they run on the Mac mini. No extra ritual.

One non-obvious interaction: `prompter` on a running session necessarily
spends whatever subscription that session already burns, on whatever host it
already runs. That is inherent in the grant, not a second decision to gate.
It covers the senior-steers-junior's-session case without ceremony in either
direction.

## The Session Is The Collaboration Surface

Sessions run in PTY mode. That simplifies the multi-human case enormously,
and it is worth being explicit about what it means.

**A session is a byte stream attached to one process.** Collaboration is
multiple people subscribed to that stream, and some subset of them able to
write to it. The access levels map on mechanically: `viewer` subscribes to
output; `prompter` also writes. One chokepoint, two capabilities.

### What The Harness Already Handles — Do Not Touch

Claude Code and Codex already deal with messages arriving while the agent is
working: queueing, interleaving, ordering. That is the harness's job and it
does it well. We do not build prompt queues, turn-taking, or floor control on
top. Layering our own scheduling over a harness that already schedules would
create two conflicting sources of order.

### Direct Input Has One Owner

The PTY is one stdin feeding one line editor. Two people typing into it at
once interleave keystrokes in the same buffer and produce garbage. That is
physics, not policy — and it is equally true of editing the prompt and of
raw terminal interaction (arrow keys, `ctrl-c`, a TUI the harness draws).
Those are not two cases needing two rules; prompt editing in a modern harness
_is_ TUI interaction.

So, one rule: direct PTY input has exactly one owner at a time. It is visible
who holds it, any prompter can take it, and the session owner can always
take it. No queues, no requests, no negotiation.

A useful property falls out free: the input owner's in-progress typing is
already broadcast to every subscriber through PTY echo. "Seeing what the
other person is writing" costs nothing for the person at the keyboard.

### The One Thing We Build: Compose And Submit

The person who does not hold input still needs to contribute. So: **compose
out of band, submit atomically, stream in band.**

- They draft in a local composer.
- Submitting writes the finished line to the PTY as one atomic write — a
  paste plus newline, never interleaved keystrokes. The harness treats it
  like any other message arriving mid-work.
- A small presence surface shows who holds direct input and who has a draft
  pending; showing draft contents is a nice-to-have on the same surface.
  This is the one genuinely new realtime piece, and it is shared-text-state,
  not distributed systems.

The PTY stays a dumb byte pipe. Everything clever happens above it.

A residual hazard, accepted rather than engineered away: an atomic submit
that lands while the input owner is mid-edit inserts into their draft line.
Both people can see it happen and fix it — the same social contract tmux
users live under. If practice shows it actually bites, the cheap remedy is
the host holding submits while direct input is actively in use; we do not
build that until it earns its place.

Attribution rides along cheaply: a composer submit passes through the daemon
and can carry its author; direct input attributes to whoever holds it. A
multi-person transcript then records who said what without any new event
model.

## Performance Is A Requirement, Not A Quality Bar

A shared terminal that lags is unusable. Echo has to feel local. This
constrains topology directly, and it is the reason to separate two planes:

- **Control plane (relay).** Accounts, grants, session registry, discovery,
  graph sync. Low frequency and latency-tolerant — doubly so because clients
  apply graph edits locally before syncing. Fine to route through a server
  anywhere.
- **Data plane (PTY bytes).** Takes the shortest path available: direct
  host-to-client on a LAN or over Tailscale/WireGuard, falling back through
  the relay only when direct is unreachable.

If every keystroke of every session round-trips through a relay in another
region, the product feels broken regardless of how good everything else is.
Splitting the planes also keeps the relay small: it brokers identity and
rendezvous rather than proxying terminal traffic in the common case.

Two further notes worth carrying:

- **Attach should behave like `tmux attach`.** The host keeps live terminal
  state; a joiner gets a screen snapshot plus subsequent deltas, not a
  replay of the entire scrollback.
- **This is well-trodden ground.** tmux, asciinema, ttyd, and VS Code's
  terminal reconnection all solved shared and resumable terminals. Steal the
  known answers rather than invent.

## What We Deliberately Do Not Build

Named here so they do not creep back in:

- Prompt queues, turn-taking, or floor control for message submission. The
  harness owns ordering; the input-owner rule is possession, not scheduling.
- A shared collaborative draft buffer. Drafts are per-person; two people
  co-editing one prompt Google-Docs-style is a feature the grain does not
  call for.
- Realtime multiplayer cursors on the canvas. Sessions run for minutes to
  hours; the grain does not call for that either.
- Multi-main graph replication with conflict resolution. One owner, plus
  queue-and-forward through D8.
- Ceremony around using someone else's machine. Allowed is allowed.

## Consequences To Accept

- **The security posture inverts.** `security-trust-spec.md` says the
  initial product can be permissive, which was written for a loopback,
  single-account, one-machine world. A relay other people connect to ends
  that assumption. Grants are enforced host-side; a client can never be
  trusted to scope itself. Enforcing at the host means the host must learn
  relay policy somehow — see open questions — and a host cut off from the
  relay honors cached grants without widening them, mirroring the client
  rule. The actor-boundary work becomes more relevant, not less: it already
  treats a session with shell access as an untrusted principal, and that
  principal may now run on someone else's machine.
- **Attention items need an addressee.** Today there is an implicit single
  recipient. The concrete case: someone's session hits an approval gate they
  are not permitted to approve, and it has to route to whoever can —
  visibly, without a side-channel message. Addressee, claim, escalation.
- **Accounts sit above device identity, not instead of it.** The WebAuthn
  work is not wasted; it remains the device and presence proof. Accounts
  become the person, `human_control` gains a user behind it, and a paired
  host gains an owning account. Device pairing keeps its authority over the
  machines you own; accounts carry everything between people.

## Open Questions

1. Is the relay self-hosted by us, or eventually a hosted service others
   sign into?
2. What is the sign-in mechanism? Passkeys against the relay fit the
   existing WebAuthn investment; the open part is binding several devices'
   credentials to one account.
3. Does joining the fleet make a machine visible to everyone on it, or is
   host visibility granted per person, like content?
4. How do hosts learn relay policy: short-lived relay-signed capabilities
   presented by clients, or grant state replicated to hosts? Both keep
   enforcement host-side; they differ in offline behavior and revocation
   lag.
5. When the data plane falls back through the relay, the relay can read PTY
   bytes. Accept that, or encrypt end-to-end between client and host at the
   cost of a more complex fallback path?
6. When a host goes offline mid-session, the session keeps running locally
   and viewers lose the feed. Is silent reattach on reconnect enough, or
   should that surface as attention?
