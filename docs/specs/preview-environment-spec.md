# Preview Environment Spec

## Summary

A session that runs in a worktree usually runs against a **preview
environment**: an isolated database, cache index, message topic, and set of
ports, plus the processes that serve them. Agent Canvas creates most of these
today — `wt` runs the repo's `setup-worktree`, which provisions the env — and
then forgets they exist.

This spec makes the preview environment a first-class thing Agent Canvas can
see: what a worktree allocated, which of its services are up, what it can be
clicked through to, and what leaked.

Scope boundary: **Agent Canvas observes; it never provisions.** The engine
(`penv`) owns ids, allocation, the ledger, locking, and teardown ordering. The
repo owns its lifecycle scripts. Agent Canvas reads what they produce and shows
it. Merging worktree or preview provisioning into Agent Canvas is explicitly out
of scope.

## Motivation

Measured on one development machine:

- **22 preview environments** exist across two ledgers. 20 have live worktrees;
  2 are orphaned.
- **11 are named `agent_canvas_*`** — Agent Canvas created them and has no
  record of them.
- Those 20 live envs hold 20 Postgres databases, 20 ClickHouse databases,
  **20 of 62 redis index slots**, and 100 allocated ports.
- 4 Overmind supervisor sockets exist; 2 have been stale for over a week, and
  one has no live daemon behind it at all.
- One env has its api, web, and renderer listening while its gateway is down —
  a partial stack, invisible to everything.

None of this is reachable from the UI, and the agent working in the worktree
can only discover it by shelling around.

## Concepts

- **Preview environment** — the isolated resources and services belonging to one
  worktree. Anchored to the worktree path, not the branch, so a rename never
  orphans it.
- **Resource** — an allocation the env owns: a database, a cache index, a topic,
  a port, a data directory.
- **Service** — a process the env runs. Named by the repo's Procfile. It may or
  may not hold a port.
- **Orphan** — a ledger record whose worktree is gone, or whose supervisor
  socket has no daemon behind it. Its resources are still allocated.

## Model

The unit is the **filesystem context**, not the session. Multiple sessions on one
worktree share one environment. Only `repo_worktree` contexts can have one; a
`repo_main` context has no environment at all — absent, not a status.

Join on `realpath(context.path) === record.repo_root`. Never join on branch, and
never on raw `context.path` — on macOS `/tmp` and `/private/tmp` will silently
miss.

```ts
// packages/shared/src/preview.ts
type PreviewEnvironment = {
  penvId: string;
  contextId?: string;
  hostId: string;
  repoRoot: string;
  branch: string | null;
  status: "provisioned" | "not_provisioned" | "orphaned";
  resources: PreviewResource[];
  services: PreviewService[];
  up: number;
  total: number;
  envFilePath: string;
  createdAt: string;
  updatedAt: string;
};

type PreviewResource = {
  kind: "postgres" | "redis" | "mongodb" | "sqlite" | "port" | "url" | "path" | "value";
  key: string; // env var name, or ledger allocation name
  label: string; // display-safe: credentials masked
  value: string; // full value, for copy
};

type PreviewService = {
  name: string; // from the Procfile
  status: "running" | "dead" | "not_started" | "unknown";
  port?: number;
  url?: string;
  checkedAt: string;
};
```

`not_provisioned` means a worktree context whose repo has `.preview/provision.sh`
but no ledger record.

The type is persisted nowhere. It is derived on read from three inputs, and that
is what keeps it from drifting.

## Where state comes from

### Existence and allocation — the ledger

`~/.penv/<id>.json`, one small JSON file per env, written atomically. It is
authoritative for **whether an env exists**: `penv destroy` deletes the record,
so a stray `.env.preview` without a record is not an environment.

Read the directory on demand behind a 2–3s TTL cache. Do not watch it: it only
changes when `penv up`/`get`/`destroy` runs, which is rare, and the thing that
changes often — service liveness — is not in it.

### Resources — the ledger, then `.env.preview`

Both sources contribute, because neither is complete. The env file is richer for
URLs; **indexes and names live only in the ledger.** DNSimple never writes a
`REDIS_URL` — its isolation exists as `APPLICATION_REDIS_DB=6`, an anonymous
integer in the env file and an authoritative `indexes: {redis-app: 6}` in the
ledger. Reading it from the ledger beats inferring redis-ness from key names.

- **Ledger `indexes`** → `redis` resources. penv has exactly one index pool and
  it is the redis one; add a kind if it ever grows another.
- **Ledger `names`** → `value` resources.
- **Ledger `ports`** → _not_ resources. They are already the service rows, whose
  name is the allocation name and whose URL is built from the port. Emitting them
  here shows the same service twice — three times for a repo that also writes
  `PORT=` into its env file. This is the one dedupe, and it is structural rather
  than heuristic.
- **`.env.preview`** → classify by URL scheme: `postgresql://` → a database,
  `redis://host/7` → an index, `PORT`/`*_PORT` holding an integer → a port, an
  absolute path that exists on disk → a path. Everything else is `value`.

Ledger rows sort before env rows. That ordering _is_ the provenance signal, which
is why there is no `source` field.

Keep the classifier small. It is not supposed to be clever, and it never needs to
be: whatever it cannot place confidently becomes `value`, which renders fine.

**These files carry plaintext credentials.** Masking is a **separate pass keyed
on the variable name**, run after classification — not part of the classifier,
which stays purely value-shaped. It has to be name-based: `DATABASE_PASSWORD=hunter2`
has nothing in its value's shape to distinguish it from any other short string,
and URL masking alone lets it through. `label` (masked) is what the UI renders;
`value` carries the real string and reaches the clipboard only through an
explicit copy.

### Services — the supervisor, then ports

In order:

1. **Supervisor.** If `.env.preview` defines `OVERMIND_SOCKET` and
   `OVERMIND_PROCFILE`, parse the Procfile for service names and run
   `overmind status` against the socket. This covers processes with no port —
   workers, schedulers, consumers — which no port probe can see.
2. **Procfile, supervisor down.** If the Procfile is declared but nothing is
   listening on the socket, it is still the roster: the environment _has_ those
   processes and they are all stopped. A port that is nonetheless listening
   reads as `running`, so a process started by hand outside the supervisor is
   not misreported. Falling straight through to a port probe here would report
   "0/5" for an 11-process stack and hide the portless half entirely.
3. **Ports.** With no Procfile at all, TCP-connect `127.0.0.1:<port>` for each
   port in the ledger. Service name = the port's allocation name; URL =
   `http://localhost:<port>`.

`OVERMIND_SOCKET` and `OVERMIND_PROCFILE` are Overmind's own native variables, so
`provision.sh` needs them anyway and `penv session` injects them into the harness
for free. The daemon never recomputes the socket path.

`not_started` is required, not cosmetic. `overmind status` lists only processes
that were launched, so a stack started with `-l lean` omits the async group
entirely rather than reporting it dead. Without that state, "web and api up,
workers not" renders as all-green.

Constraints: gate on `commandExists("overmind")`; one exec per env per tick under
the global cap; 2s timeout with kill, so a wedged socket cannot stall the tick.

## Leaks

Three classes, two of them free:

| Leak                             | Detection                                                           | Action                   |
| -------------------------------- | ------------------------------------------------------------------- | ------------------------ |
| Worktree gone, record remains    | `repo_root` missing, or `git rev-parse --is-inside-work-tree` fails | Destroy (see limitation) |
| Supervisor socket with no daemon | socket file exists, connection refused                              | Show; user cleans up     |
| Record gone, resources remain    | not detectable from the ledger                                      | Say so in the UI copy    |

The third is what `penv destroy --force` leaves behind. Naming it honestly beats
pretending to track it.

**Orphan destroy.** `penv destroy` resolves the id from `cwd` and runs the
repo's `teardown.sh` from the worktree, so with the directory gone neither
exists. penv 1.1 closes this: it records `common_dir` (the main checkout's git
dir) on every env and adds `destroy --id`, which runs the main checkout's
committed copy of the same script. The daemon picks the path by whether the
worktree is present — from inside it when it is, `--id` from a stable cwd when
it is not.

A record written before `common_dir` existed can only have its slots released,
which would remove the one record naming resources that survive. That is
refused with an explanation rather than reported as a clean destroy.

**Closing the leak at the source.** In `removeWorkspaceContext`
(`packages/daemon/src/contexts/cleanup-actions.ts:87`), run `penv destroy --json`
with `cwd = context.path` before `wt remove`, gated on: penv present,
`.preview/provision.sh` exists, ledger has a record for that root. **If destroy
fails, fail the cleanup step and leave the worktree.** A loud retryable failure
beats a silent database leak — the current `|| true` in the repo's
`teardown-worktree` is exactly why the 2 orphans exist without anyone noticing.

## Reads and probes

Two probe sites, and the distinction between them matters:

1. `GET /api/contexts/:id/preview` probes fresh, bounded by that context's port
   count, hard cap 32. **It is pure** — it never emits and never persists. A read
   API that writes as a side effect is a shape this codebase has been bitten by
   three times.
2. One **shared 15s tick** over contexts bound to running sessions, with a global
   cap on ports per tick — one timer, not one per context. Only the tick emits
   `preview.changed`.

`preview.changed` goes into the session's existing event stream when derived
state flips: provisioned/destroyed, or the up-count changes. The control UI needs
that push to update anyway, and it doubles as the timeline history. No episode
entity, no generation table, no migration. History dies with the daemon until
cross-restart event persistence lands for everything else; this feature does not
get a special case.

## Interface

**Right panel: an `Env` tab.** Service rows first — status dot, name, clickable
URL — then resource rows with copy. The `up/total` count sits in the tab header.

Named `Env`, not `Preview`: `right-panel-store.ts` already reserves "PREVIEW" for
the desktop browser-preview surface.

**Fleet: a "Preview environments" list.** Every env on the host, orphans
included, with the destroy action. This is the only home for leaks.

No session-card badge — the session rows are name-only on purpose. No canvas node
in v1.

The only write action in v1 is **destroy**. Provisioning stays with the harness
and the CLI; the user asked for visibility and leak control, not a launch button.

## Deliberately excluded

- **A `.preview/services.json` manifest, and `penv ps`.** The Procfile plus the
  supervisor already are the manifest. Inventing a parallel one repeats the
  mistake this spec exists to undo.
- **`start`/`stop`/`logs` in penv.** `CONTRACT.md` says the run mechanism is
  detected, not imposed, and `down.sh` is already the stop hook.
- **A `PreviewBackend` provider abstraction.** See Ordering.
- **`fs.watch` on the ledger**, probe back-off, and open-panel probe gating —
  machinery for costs that are not real. A refused localhost connect is
  sub-millisecond.
- **Remote hosts.** Local host only in v1, matching the existing wt limit.
