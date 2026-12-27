# Agent Canvas internal team preview

Apple Silicon Macs, macOS 26 only. This is a signed, notarized team test build.
It has not completed clean-Mac/provider-onboarding, login/reboot or every feature
acceptance check. Read the release's remaining checks before testing. Keep this
build inside the team; the production tldraw license is intentionally deferred.
Canvas displays the upstream license notice. No license checks are bypassed.

## Download and install

1. Sign in to GitHub with an account that can access the private
   `DXTimer/agent-canvas-releases` repository and download the DMG and
   `SHA256SUMS` from the same internal prerelease.
2. In the download directory, run `shasum -a 256 -c SHA256SUMS`.
3. Open the DMG and copy `Agent Canvas.app` into Applications. Open it from
   Applications. Do not run the app from the disk image or a symlinked folder.
4. Choose **Set up and open workspace**. The app contains its daemon, Host
   supervisor, CLI, frontend and terminal runtime; Bun, Node and a checkout are
   not required to run those bundled components.
5. In Settings → Providers, follow the relevant Claude Code/Codex standalone
   installation and account sign-in guide if you do not already have the tools.
   First-time provider setup is one of the deferred checks for this team build.

The app does not yet adopt a live legacy supervisor. If you already use Agent
Canvas Host, finish local work, disable **Launch at Login** in the old Host and
quit it before initializing the desktop app. Preserve the old installation and
its backup. For an older LaunchAgent installation, use the migration instructions
in the source repository's `packages/desktop/README.md`. Do not run two owners
for the same daemon. The app preserves identity, settings and credentials and
keeps writable data outside the application bundle.

Closing/quitting the main window leaves Host supervising the daemon. Enable
login startup only when you are ready to test it; a login/reboot is not needed
for the other checks.

## Updates for team previews

Download subsequent signed DMGs manually from the same private repository.
The public Sparkle feed has not been published. **Check for Updates…** may report
that the feed is unavailable; this does not mean the private preview is current.
Do not put a GitHub token in the app, feed URL or a release asset.

Before manually replacing the app, finish local sessions/workflows and quit the
interface and its embedded Host. Keep the previous DMG. The next launch checks
runtime compatibility and activates the bundled runtime with a data backup.
If startup fails, keep the error and logs and use recovery instructions rather
than deleting the data directory or forcing a downgrade.

## Record the deferred clean-machine checks

Use a Mac without developer tooling or an appropriate clean test account.
Record macOS/CPU, app version and DMG hash, each provider's actual version and
harness, and the observed result for:

- Installation, Gatekeeper and first launch without Bun/Node/source checkout.
- Provider install, account sign-in, launch and continuation of real sessions.
- Existing-install adoption and retained sessions/settings/credentials.
- Login startup, one supervisor, reopening after closing the window, recovery.
- Native/browser navigation, drafts, terminal input, uploads/previews and Canvas.
- Browser Touch ID handoff, approval completion refresh and remote-host operation.
- Normal installed-app update/relaunch and rollback with retained data.

Keep failure notes and logs private. Do not include access tokens, private keys,
credential databases or provider auth files in bug reports. A passing mock/unit
test does not establish real provider or installation acceptance.
