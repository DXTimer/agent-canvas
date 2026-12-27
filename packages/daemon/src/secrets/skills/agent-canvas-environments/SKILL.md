---
name: agent-canvas-environments
description: Manage application secrets and local environment values in an opted-in Agent Canvas clone. Use when adding or changing secrets, fixing missing environment configuration, or preparing development/preview environments; not for unrelated application edits.
---

# Managed project environments

This skill is supplied privately to this session. It is not a team-wide repository
requirement. Do not add it to AGENTS.md, install tools for teammates, change
shared provisioning policy, or enable other clones without being asked.

## Discover before changing values

Run `agent-canvas env status` from the task's checkout. The clone-local provider
must be `infisical`; merely having an environment specification is not enrollment.
Read `.agent-canvas/environments.json` in this checkout, then run
`agent-canvas env inspect <environment>` to see references, generated outputs,
local override paths, and preview-owned keys without revealing values. In a
mise-managed repository, prefix commands with `mise exec --`.

Choose the environment explicitly. A provisioned preview uses its preview
environment, not development; never infer production from the branch. Preserve
the repository's wt/penv resource lifecycle. If the checkout lacks its committed
specification, fix that missing input; do not borrow another checkout's dotenv.

## Where to put a value

- **Checkout-only development value:** write it to the target's declared
  `localOverrides` file, Git-ignored and mode 0600. Create its directory privately.
  If no override is declared, add a checkout-relative override mapping first.
  Generate salts/keys with a cryptographic random generator; never print values
  into chat, logs, command arguments, or Git. Do not rotate an existing key unless
  requested. Local values stay local and are not automatically copied to worktrees.
- **Shared development value:** publish only when the task authorizes sharing.
  Add/update references in the applicable targets (including preview when needed).
  With runtime write access, `agent-canvas env import` accepts JSON on stdin:
  `{"file":".agent-canvas/local/import.env","keys":["NEW_KEY"],"destination":{"connection":"default","projectId":"<from-spec>","environment":"<from-spec>","path":"<from-spec>"}}`.
  Store the input in a private, ignored file; import verifies remote read-back but
  does not add mappings or render outputs. Remove a temporary input only after
  verification; retain an intended local override. Never use generated outputs or
  `.env.preview` as import sources. With read-only access, request publication or
  an appropriate grant; do not load the operator credential or grant yourself access.
- **Production:** only on an explicit production task and an authorized host.
  Use the production references, never development/local/preview overrides.
  Resolution requires a fresh cloud read. Validation does not authorize deployment.

Shared references are not branch-specific. Changing a shared value affects every
consumer of that reference on its next preparation. Mapping edits are ordinary
Git changes; other worktrees need those changes to consume newly mapped keys.

## Deliver and verify

Generated `.env` files are outputs. Edit sources/overrides, then run
`agent-canvas env render <environment> [--target <target>]`, or use
`agent-canvas env run <environment> --target <target> -- <command>` for process
injection. Rerender preview, not development, after preview allocation; penv owns
its addresses, ports, and URLs. Local overrides beat shared values, and explicitly
mapped preview values beat both. A missing required shared key still fails before
local overrides are applied: remove an inappropriate shared mapping rather than
inventing a fallback.

For a just-updated cloud value, run `agent-canvas secrets refresh` before rendering
to require a new fetch instead of waiting for the development cache. Rendering
does not update running processes: restart only the affected service when allowed.
Use benign presence/behavior checks rather than dumping environments. Report
changed key names, destinations, and verification, never values.

Permission, authentication, missing-key, or resolver failures are actionable
errors. Do not silently switch stores, disable enrollment, overwrite unmanaged
files with `--adopt`, or copy another host's secrets to make the command pass.
