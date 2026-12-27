# Agent Canvas Host

Agent Canvas Host is the macOS menu-bar supervisor for the Agent Canvas daemon.
It owns the daemon process in the logged-in user application context, monitors
health, restarts crashes and intentional daemon restarts, and registers itself
as a login item.

## Development

Requirements:

- macOS 26
- Xcode 26
- XcodeGen
- SwiftLint

```sh
make generate
make verify
make run
```

The app supervises the existing installation at
`~/.agent-canvas/daemon`. It executes `run-daemon.sh` directly, so Swift code
never reads or logs `secrets.env`.

Darwin installation uses the logged-in user's default Claude configuration and
Keychain login. The installer removes inherited Claude token variables from the
daemon's persistent secrets file, and the runtime strips ambient Claude
credentials before launching built-in PTY, SDK, or ACP providers. Custom
provider profiles can still supply explicit credentials when needed.

## Release

The release pipeline follows PasteOrb's signed and notarized Xcode archive
workflow. Configure these environment variables before running `make release`:

- `AGENT_CANVAS_UPDATE_FEED_URL`
- `AGENT_CANVAS_SPARKLE_PUBLIC_ED_KEY`
- `NOTARYTOOL_PROFILE` (defaults to `notarytool-profile`)

The Sparkle private key remains outside the repository.
