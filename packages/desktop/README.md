# Agent Canvas desktop

Tauri 2 workspace for Apple Silicon and macOS 26+. The web interface remains in
`packages/control`. The desktop contains a bundled startup page, then opens the
compiled interface served by the local daemon. Installed users do not run Vite.

## Logo and app icons

`icon.png` is the original selected violet Orbit artwork. The desktop bundle,
web favicon, navigation, and startup screen use derivatives of this same source.
Regenerate the checked-in assets from the repository root:

```sh
rtk proxy bun --no-env-file run icons:generate
```

This uses the installed Tauri icon generator; it does not regenerate or redraw
the artwork. Rebuild the desktop app to include the updated Dock and Finder icon.

The Host's macOS menu-bar label uses the monochrome vector in
`macos/AgentCanvasHost/Sources/AgentCanvasHost/Views/OrbitMenuBarIcon.swift`
(relative to the repository root). It renders at 18 points as a template image,
so macOS handles light and dark appearances. The running state uses Orbit;
other states retain their existing progress, stopped, external-owner, and error
symbols. Rebuild the bundled Host to include this menu-bar change.

## Development and verification

Development prerequisites: Bun, Node, Rust and the Xcode toolchain. Packaging
the managed runtime also requires Xcode 26, XcodeGen, SwiftLint and an arm64
`rmux` binary. These are build-machine requirements.

```sh
rtk proxy bun install
# Terminal 1: daemon and live frontend
rtk proxy bun run dev
# Terminal 2: desktop window connected to the same workspace
rtk proxy bun run dev:desktop
```

`dev:desktop` is an attach-only debug app. Both commands resolve ports from the
same development environment, including `.agent-canvas/local/development.env`.
Defaults are daemon 43187 and Vite 5173; the desktop startup page uses 1420.
The desktop connects to Vite with hot reload and shares the running daemon's
sessions, projects and data with the browser. No runtime build or second
installation is needed. Start the commands in either order; the startup page
waits for the daemon and Vite. Closing the desktop leaves both running in their
own terminal. Stopping `bun run dev` stops the services it owns.

If a development daemon is already running on its own, start `bun run
dev:control` and then `bun run dev:desktop`. A second `bun run dev` reports the
port conflict before opening the database; it does not stop or take over the
existing daemon. Vite refuses an occupied port instead of silently moving to
another one. After pulling changes to the startup/configuration code, restart
the dev commands once. Ordinary frontend changes then hot reload.

The debug app accepts only its exact configured loopback control origin and
verifies Vite's development contract and proxied daemon identity. Login startup,
runtime installation and Sparkle updates are disabled in attach mode. Native
notifications require an installed .app bundle; the unbundled debug executable
reports this instead of invoking the unsupported macOS notification API.
Release builds ignore the development-origin override and retain the packaged
version and origin checks.

Stopping `bun run dev` stops both development services and waits for them to
exit before releasing its launcher. Closing the terminal or killing the
launcher also stops its children; this does not change installed Host ownership.
Startup failures clean up any service already launched.

If an older launcher left a daemon running but port 5173 is unavailable, use
`bun run dev:control` to restore the interface against that daemon. An occupied
port is never automatically killed or taken over. Restarting the full stack
requires stopping the existing daemon through its owner first.

To test bundled installation and supervisor behavior separately:

```sh
rtk proxy bun run build:desktop:runtime
rtk proxy env AGENT_CANVAS_INSTALL_DIR="$HOME/.agent-canvas/desktop-runtime-test" \
  AGENT_CANVAS_DAEMON_PORT=4201 bun run dev:desktop:runtime
rtk proxy bun run verify:desktop
```

`dev:desktop:runtime` keeps the previous managed-runtime startup flow. Its
isolated installation is for runtime acceptance, not ordinary development.

Use `AGENT_CANVAS_INSTALL_DIR` and `AGENT_CANVAS_DAEMON_PORT` for isolated local
acceptance installations. Never stop a working supervisor to make a test pass.
An isolated override is not a login-startup test: login startup must be tested
in an installed app with its ordinary persisted configuration.

## Runtime ownership

- The embedded `Agent Canvas Host.app` owns daemon processes and recovery.
  Closing or quitting the workspace does not stop Host.
- Immutable runtimes live in `~/.agent-canvas/daemon/releases/desktop-<version>`.
  `current` and `previous` are atomically switched symlinks. The existing
  `daemon.env`, `secrets.env`, identity, and data directory are preserved.
- A pre-update transaction records a stopped-daemon data backup and its prior
  runtime. A failed activation restores that pair while new work is blocked.
- The supervisor control channel uses private, fixed-path request and
  acknowledgement files. A new helper ignores acknowledged requests.
- A live legacy supervisor must be stopped through its own controls before
  adoption. Its old login registration must also be disabled. Automated removal
  of arbitrary legacy registrations is not implemented.
- No shell or filesystem command is exposed to the webview. Native commands
  only handle startup, logs, presentation, login registration, notifications,
  and updates. Session execution and files remain daemon APIs.
- Touch ID and credential approvals open the same localhost control origin in
  the user's browser. Only bounded request identifiers enter the handoff URL.

The bundle contains the daemon, Agent Canvas CLI, control assets, Keychain
library, rmux, Host, and Sparkle. Settings and Providers include a Mac setup
guide for Claude Code and Codex: official standalone installers, browser
account sign-in, status checks, and a first-session check. A workspace without
either local provider shows a setup prompt. Installation is user-driven in
Terminal; Agent Canvas does not run downloaded installers or collect provider
credentials. Existing installations and account stores continue to work.

## Local speech

Desktop **Apple voices** use `AVSpeechSynthesizer` directly through a bounded
native bridge. Voice discovery, start/completion events, pause, resume and stop
use Apple's APIs. Seeking restarts at a sentence boundary. Browser system
voices continue using Web Speech. Apple speech does not load Kokoro models.

**Kokoro** downloads only on demand (preview, playback, or **Download model now**).
The desktop stores the selected ONNX weights, tokenizer and voice vectors in:

```text
~/Library/Application Support/com.simplyq.agentcanvas/speech/kokoro/<model-revision>/
```

The pinned revision and SHA-256/size of each allowed file are in
`src-tauri/kokoro-manifest.json`. Downloads use temporary files and atomic
replacement after verification; damaged/interrupted downloads are retried.
Files survive app replacement and are independent of browser storage eviction.
Selecting another voice downloads its small vector file when first needed.
WebGPU uses fp32 weights (~326 MB); WASM uses q8 (~92 MB).

The frontend ships the matching ONNX WebAssembly runtime, and desktop model
loading forbids remote fallback. A dedicated native scheme exposes only the
pinned files to the main window at its exact configured local control origin.
There is no generic file-read, URL-download, or shell command. Kokoro inference
still runs in the WebView using WebGPU/WASM; only Apple's system-voice option
uses native synthesis. Browser Kokoro retains its browser-cache model store.
The stream-iteration compatibility method must run before importing kokoro-js:
phonemizer 1.2.1 otherwise stalls on WKWebView versions without that method.

Kokoro text stays local. **Rewrite replies for listening** is a separate,
opt-in provider operation and may consume subscription budget. Model assets
are reconstructible downloads, outside the daemon's user-data backup and
runtime rollback transaction. Each app version pins its model revision, so an
older app can continue using its retained compatible files.

## Adopting an existing installation

Finish local sessions and workflows. In the standalone Agent Canvas Host,
disable **Launch at Login**, then quit Host. Start the desktop app and choose
**Set up and open workspace**. The desktop preserves the configuration, host
identity, credentials, and data, and backs up data before changing the runtime.
Enable desktop login startup only after the adopted workspace is healthy.

Adoption refuses a recorded enabled or pending legacy Host login registration.
It also refuses the older `~/Library/LaunchAgents/com.agent-canvas.daemon.plist`
registration for the standard installation. For that older installer, after
finishing local work, unload the exact service and preserve its plist outside
LaunchAgents before retrying:

```sh
launchctl bootout "gui/$(id -u)/com.agent-canvas.daemon"
mkdir -p "$HOME/.agent-canvas/retired-login-items"
mv -n "$HOME/Library/LaunchAgents/com.agent-canvas.daemon.plist" "$HOME/.agent-canvas/retired-login-items/"
```

If `bootout` reports that the service does not exist, it is already unloaded;
still move the plist so it cannot return at the next login. Do not proceed
past other errors. No unrelated login items are removed.
Standard-install login-registration cleanup and login/reboot acceptance remain
required.

## Signing and release

Use one product version in `package.json`, `src-tauri/Cargo.toml`, and
`src-tauri/tauri.conf.json`. Never replace the contents of a published version.

```sh
export AGENT_CANVAS_SIGNING_IDENTITY='Developer ID Application: … (TEAMID)'
export AGENT_CANVAS_NOTARY_PROFILE='notarytool-profile'
# For external distribution, set the licensed Canvas key through the build environment.
# Internal team previews leave this unset and retain the notice.
export VITE_TLDRAW_LICENSE_KEY='…'
rtk proxy bun run desktop:keys   # Once: creates a Keychain-held Ed25519 key.
rtk proxy bun run build:desktop:signed
rtk proxy bun run release:desktop
```

Do not regenerate an existing Sparkle key. `SPARKLE_PUBLIC_ED_KEY` can supply
the public key to a build machine; signing uses the Keychain account
`com.simplyq.agentcanvas`. Never export the private key into the repository.

`release:desktop` notarizes and staples the app, creates and signs the DMG,
notarizes and staples it, checks Gatekeeper, generates the signed appcast, and
verifies the final DMG Ed25519 signature against the bundled public key, and
writes checksums and `artifact-verification.json`. Versioned notes in
`release-notes/<version>.html` are served from the release repository’s Pages
site. The verifier checks exact download/note URLs, target, version, size, and
feed digest; the publisher repeats these checks before any upload. Outputs are under
`packages/desktop/release/<version>`. It does not publish anything.

Sparkle appcast signing may request local macOS Keychain authorization. Approve
that system prompt on the build Mac. Artifact verification records appcast
signing as pending until it succeeds; the publisher rejects a pending feed.
The private signing key is never exported to a file.

Public publication requires version- and artifact-hash-matched live acceptance JSON
(see `acceptance.example.json`) and admin access to the dedicated public
repository. All gates must have passed; unit fixtures do not establish live
provider, installation, or update acceptance.

```sh
export AGENT_CANVAS_ACCEPTANCE_EVIDENCE=/absolute/path/accepted-release.json
export AGENT_CANVAS_GITHUB_USER=your-authenticated-gh-account
rtk proxy bun run publish:desktop
# For the first release only, append --create-repository if it does not exist.
```

The publisher restricts its destination to `DXTimer/agent-canvas-releases`,
uploads the signed download and checksum, maintains the appcast on `gh-pages`,
and configures GitHub Pages. Source code and signing material stay private.
Keep previous published versions available for update and rollback testing.

### Private internal team previews

The current distribution target is the **private**
`DXTimer/agent-canvas-releases` repository. Use manual DMG downloads; no
public Pages or Sparkle feed is published. See [TEAM-TESTING.md](./TEAM-TESTING.md)
for installation, existing Host migration precautions and the clean-machine
handoff checklist.

Start with [internal-acceptance.example.json](./internal-acceptance.example.json).
Internal evidence uses `channel: "internal"` and requires passed `buildChecks`
and `nativeSmoke` entries with evidence matching the version and DMG hash.
Every remaining public gate must record its actual passed/pending result.
Only the explicitly deferred `canvasLicense`, `freshInstall` and `loginStartup`
gates may use `deferred`. These limits remain visible in the prerelease notes.
This is not public-release acceptance.

```sh
# Set the evidence/account environment variables shown above first.
rtk proxy bun run publish:desktop --internal --dry-run
rtk proxy bun run publish:desktop --internal
# Append --create-repository only if missing, never with --dry-run.
```

The publisher verifies repository privacy, uploads a `v<version>-internal`
prerelease containing only the DMG, checksum, acceptance record and testing
guide, and refuses to replace an existing version. It does not upload source,
credentials, signing material or local test databases.

## Live acceptance still required

Test a signed
version-to-version Sparkle update, active-work deferral, signature/download
failure, and failed-runtime activation against retained data. A notarized DMG
alone is not proof of those behaviors.
