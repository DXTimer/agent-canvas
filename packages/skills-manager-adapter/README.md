# Skills Manager in Agent Canvas

Agent Canvas embeds the original Skills Manager UI and executes its original Rust skill logic on the selected host. The imported repository is a Git subtree at `third_party/skills-manager`, currently version 1.42.1, commit `8949627f9020c010f4141bdb74350b5b1ee4267e`. Its Git tree is unchanged. The MIT license and copyright ship with the UI and runtime.

## Boundaries

- `third_party/skills-manager`: upstream repository, never edited for integration.
- `packages/skills-manager-adapter`: isolated UI build, Tauri SDK compatibility transport, routing, API inventory and upstream update commands.
- `packages/skills-manager-host`: Rust build adapter. It copies upstream core/commands into Cargo output, substitutes the desktop runtime facade and host data/config paths, then generates a JSON dispatcher from the command signatures. New state types fail compilation. It builds the upstream agent CLI against the same core.
- `packages/daemon/src/skills-manager`: native process lifetime, authenticated selected-host HTTP forwarding, host filesystem browsing, canonical Library projection and context mapping.
- `SkillsManagerView.tsx`: Agent Canvas host selector, browser/native-dialog boundary, disconnect recovery and explicit migration review. The upstream UI stays inside its own iframe and stylesheet scope.

All 123 frontend commands are inventoried. Quit, restart, tray and application updates belong to Agent Canvas; those actions never run the standalone updater against Agent Canvas. Native filesystem dialogs browse the selected host. Log archives are generated under that host's data directory and downloaded through the browser. The management skill uses a host-scoped, version-verified CLI under the host data directory; only its CLI discovery path is adapted. Its source template remains in the subtree and updates with the packaged source.

Each daemon owns `<dataDir>/library/skills-manager`, including SQLite, configuration, canonical files, logs, bridge and recovery metadata. Config-driven repository relocation, upstream startup recovery, watchers, auto-updater and auto-backup run in the native service. Graceful shutdown drains requests and commits the exit backup. Global agent paths continue to refer to that host's real home, as upstream intends.

Paired remote hosts receive Ed25519-signed requests addressed to their host ID. The receiving daemon verifies identity and pairing permissions before dispatch. A failed/disconnected peer never falls back to local operations. A timeout reports an unknown outcome. Retry refreshes observed data and retains the embedded search state; it does not replay a write. Browser access uses Agent Canvas's existing allowed-origin and daemon access rules.

## Canonical Library and projects

The upstream store is the source of truth. Agent Canvas session/bundle assets point to its canonical directories through `skills-manager-assets.json`; a second editable copy is not created. Projection IDs include the owning host so backup replicas with the same upstream UUID remain independently addressable. Session overlays read these bytes and retain pinned revision/digest checks. Missing/added files and conflicting same-name selections are rejected before launch. Legacy canonical write endpoints direct imports to Skills Manager.

Existing Agent Canvas managed assets require an explicit review and import. The review shows source directories, same-name differences and file previews. The selected-host import checks the preview revision, saves a metadata backup, verifies whole-directory bytes, retains stable ID aliases, and leaves original files available for recovery. Changed pre-migration content does not retain an old pinned revision. Unmanaged agent files are adopted only through upstream's explicit flows.

Eligible local Agent Canvas contexts are registered as upstream project records without creating agent directories. `skills-manager-contexts.json` records the context ID to upstream project ID mapping. Removing an upstream workspace leaves its files and Agent Canvas context intact, and the adapter does not silently re-add it. Upstream Presets are deployment sets; Agent Canvas Bundles continue to assemble skill/MCP session configurations.

A failed migration can leave verified earlier imports in place. Reopen its review to inspect remaining assets. Original managed files plus `skills-manager-migration-*.json` retain recovery evidence. Stop the daemon and back up both stores before any manual rollback; reverting application code does not reverse database or Git migrations.

## Build and upstream updates

From the repository root:

```sh
bun run build:skills-manager
bun run skills-manager:verify
bun run build:control
bun run build:daemon
```

The UI build installs upstream's locked npm dependencies with install scripts disabled. The UI receives its own TypeScript check against the actual adapter aliases. Root TypeScript/lint/format commands exclude the vendored tree and generated Rust output. Development startup builds the native service before starting the daemon. Desktop and remote daemon release artifacts include the native service, upstream CLI and license.

For another OS/architecture, configure the matching Rust target and native cross toolchain, or build on that architecture. `scripts/build-skills-manager.mjs` maps Bun release targets to Rust targets and fails rather than shipping a binary for the wrong host. Older hosts without this runtime report an actionable unavailable state until their Agent Canvas runtime is updated.

To import a reviewed upstream tag or commit, commit tracked local changes first, then run:

```sh
bun run skills-manager:update <reviewed-tag-or-commit>
bun run skills-manager:verify
bun run build:control
bun run build:daemon
```

The update uses `git subtree pull --prefix=third_party/skills-manager --squash`. It records the resulting commit/version separately. Changes in frontend commands or native imports fail verification until reviewed; update the adapter inventory and permissions deliberately. UI signatures are checked against adapter exports and the generated native bridge compiles all included command handlers. Review upstream Rust dependencies, database migrations, the generated-source substitutions and platform packaging too. Re-run real provider/harness checks before shipping. No background upstream update is scheduled.

## Acceptance evidence for this change

The approved design and tradeoff are recorded in `.evaluation-artifacts/upstream-skills-manager/integration-handoff.json`. The selected-host model was explicitly approved for local, remote and browser use. A disposable real subtree update test preserved the outside adapter and produced a vendor tree identical to the fetched upstream commit.

Functional evidence: production daemon dispatcher plus real Rust processes and Ed25519 TCP requests verified selected-peer confinement, read-only/identity/signature rejection, disconnect handling, full frontend command coverage, source diff/reimport, project export, presets, Git snapshots, real Git smart-HTTP conflict resolution, CLI operations, log export, migration and session revision checks. The daemon and UI compile successfully.

Rendered evidence: production Library/host components and the built upstream UI were exercised in Chrome at 1600 and 1000 pixels against real native services. Remote deployment, host-scoped file import, reload, forced browser transport loss, retained search and refreshed reconnect state passed. Synthetic owned sample files and an isolated shell inventory were used. Screenshots and reports are under `.evaluation-artifacts/skills-manager-acceptance`.

Provider/harness evidence: an actual GitHub public repository install succeeded. An authenticated OpenAI Codex CLI run discovered the canonical skill through the production session overlay, read its supporting file and returned its marker. Backup conflict acceptance used actual Git smart HTTP against an owned loopback repository, not GitHub credentials.

Limits: no unaided human usability walkthrough was observed. Two independent host services were tested on macOS over TCP; a physical remote Linux/Windows host and their native cross builds were not exercised. Private GitHub backup authorization, device-flow OAuth and OS-specific credential stores were not tested with live accounts. No live Agent Canvas installation or user's skills were migrated by this task.
