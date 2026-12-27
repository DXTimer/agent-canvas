import type {
  BootstrapHostRequest,
  DaemonReleaseMetadata,
  UpdateHostDaemonRequest,
} from "@agent-canvas/shared";

function shellQuote(value: string) {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

export function remoteInstallDir(path?: string) {
  const trimmed = path?.trim();
  if (!trimmed || trimmed === "~" || trimmed === "~/.agent-canvas/daemon") {
    return "~/.agent-canvas/daemon";
  }
  return trimmed;
}

export function remoteInstallDirAssignment(path?: string) {
  const dir = remoteInstallDir(path);
  if (dir === "~") return '"$HOME"';
  if (dir.startsWith("~/")) return `"$HOME/${dir.slice(2).replace(/"/g, '\\"')}"`;
  return shellQuote(dir);
}

export function remoteServiceScript(
  release: DaemonReleaseMetadata,
  request: BootstrapHostRequest | UpdateHostDaemonRequest,
  rollbackTo = "",
  options: { macOSHostApp?: boolean } = {},
) {
  const installDir = remoteInstallDirAssignment(request.installDir);
  const daemonPort = request.daemonPort ?? 43187;
  const roots = request.trust?.approvedRoots;
  const rootsSetting =
    roots === undefined ? undefined : `AGENT_CANVAS_ALLOWED_ROOTS=${shellQuote(roots.join(":"))}`;
  const macOSHostApp = options.macOSHostApp ? "1" : "0";
  return `
set -eu
install_dir=${installDir}
release_id=${shellQuote(release.id)}
daemon_port=${shellQuote(String(daemonPort))}
approved_roots_setting=${shellQuote(rootsSetting ?? "")}
preserve_approved_roots=${shellQuote(rootsSetting === undefined ? "1" : "0")}
rollback_to=${shellQuote(rollbackTo)}
has_macos_host_app=${shellQuote(macOSHostApp)}
PATH="$HOME/.local/bin:$HOME/.cargo/bin:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin:$PATH"
export PATH
mkdir -p "$install_dir/releases/$release_id" "$install_dir/data" "$install_dir/logs" "$install_dir/tmp"
ensure_rmux() {
  if command -v rmux >/dev/null 2>&1; then
    rmux capabilities --json >/dev/null
    return
  fi
  os="$(uname -s)"
  if [ "$os" = "Darwin" ] && command -v brew >/dev/null 2>&1; then
    brew install rmux || true
  fi
  if ! command -v rmux >/dev/null 2>&1 && command -v apt-get >/dev/null 2>&1; then
    if command -v sudo >/dev/null 2>&1; then
      sudo apt-get update && sudo apt-get install -y rmux || true
    else
      apt-get update && apt-get install -y rmux || true
    fi
  fi
  if ! command -v rmux >/dev/null 2>&1 && command -v dnf >/dev/null 2>&1; then
    if command -v sudo >/dev/null 2>&1; then
      sudo dnf install -y rmux || true
    else
      dnf install -y rmux || true
    fi
  fi
  if ! command -v rmux >/dev/null 2>&1 && command -v cargo >/dev/null 2>&1; then
    cargo install rmux --locked || true
  fi
  if ! command -v rmux >/dev/null 2>&1 && command -v curl >/dev/null 2>&1; then
    curl -fsSL https://rmux.io/install.sh | sh || true
  fi
  if ! command -v rmux >/dev/null 2>&1; then
    echo "rmux is required for Agent Canvas terminal sessions; install rmux with Homebrew, apt/dnf, Cargo, or https://rmux.io/install.sh" >&2
    exit 127
  fi
  rmux capabilities --json >/dev/null
}
ensure_rmux
tar -xzf "$install_dir/tmp/agent-canvas-daemon.tgz" -C "$install_dir/releases/$release_id"
cd "$install_dir/releases/$release_id"
if [ ! -x "./bin/agent-canvas-daemon" ]; then
  echo "Agent Canvas daemon release is missing bin/agent-canvas-daemon." >&2
  exit 1
fi
if [ ! -x "./bin/agent-canvas" ]; then
  echo "Agent Canvas release is missing the standalone environment CLI." >&2
  exit 1
fi
for required in agent-canvas-skills-host skills-manager-cli; do
  if [ ! -x "./bin/$required" ]; then
    echo "Agent Canvas release is missing the Skills Manager runtime: $required" >&2
    exit 1
  fi
done
./bin/agent-canvas secrets setup --install-cli
os="$(uname -s)"
claude_config_setting="CLAUDE_CONFIG_DIR=$install_dir/claude-config"
claude_auth_mode=""
if [ "$os" = "Darwin" ]; then
  # The menu app owns the daemon in the logged-in GUI session, so Claude can use
  # the user's normal configuration and stored CLI login. Leave the credential
  # directory unset: explicitly naming ~/.claude selects a different, hashed
  # Keychain entry and can resurrect a stale login that SSH cannot read.
  claude_config_setting=""
  claude_auth_mode="AGENT_CANVAS_CLAUDE_AUTH_MODE=default"
fi
# An omitted update setting must preserve the existing launch ceiling, including
# the distinction between an absent variable and an explicitly empty value.
if [ "$preserve_approved_roots" = "1" ] && [ -f "$install_dir/daemon.env" ]; then
  approved_roots_setting="$(awk '/^AGENT_CANVAS_ALLOWED_ROOTS=/ { print; exit }' "$install_dir/daemon.env")"
fi
cat > "$install_dir/daemon.env" <<ENV
PATH=$PATH
AGENT_CANVAS_DAEMON_HOST=0.0.0.0
AGENT_CANVAS_DAEMON_PORT=$daemon_port
AGENT_CANVAS_DATA_DIR=$install_dir/data
$approved_roots_setting
AGENT_CANVAS_TERMINAL_BACKEND=rmux
$claude_config_setting
$claude_auth_mode
ENV
if [ "$os" != "Darwin" ]; then
  claude_config="$install_dir/claude-config"
  mkdir -p "$claude_config"
  chmod 700 "$claude_config"
  if [ ! -f "$claude_config/.claude.json" ] && [ -f "$HOME/.claude.json" ]; then
    cp -p "$HOME/.claude.json" "$claude_config/.claude.json"
    chmod 600 "$claude_config/.claude.json"
  fi
  if [ ! -f "$claude_config/settings.json" ] && [ -f "$HOME/.claude/settings.json" ]; then
    cp -p "$HOME/.claude/settings.json" "$claude_config/settings.json"
    chmod 600 "$claude_config/settings.json"
  fi
  if [ ! -f "$claude_config/CLAUDE.md" ] && [ -f "$HOME/.claude/CLAUDE.md" ]; then
    cp -p "$HOME/.claude/CLAUDE.md" "$claude_config/CLAUDE.md"
  fi
  if [ ! -e "$claude_config/projects" ] && [ -d "$HOME/.claude/projects" ]; then
    ln -s "$HOME/.claude/projects" "$claude_config/projects"
  elif [ -d "$claude_config/projects" ] && [ ! -L "$claude_config/projects" ] && [ -d "$HOME/.claude/projects" ]; then
    cp -R "$HOME/.claude/projects/." "$claude_config/projects/"
  fi
else
  # Sessions created before macOS switched back to Claude's default profile
  # live under the retired daemon config. Merge only missing histories so
  # promptless resume can find them without overwriting newer user data.
  legacy_claude_projects="$install_dir/claude-config/projects"
  if [ -d "$legacy_claude_projects" ]; then
    mkdir -p "$HOME/.claude/projects"
    /usr/bin/rsync -a --ignore-existing "$legacy_claude_projects/" "$HOME/.claude/projects/"
  fi
fi
secrets_env="$install_dir/secrets.env"
if [ ! -e "$secrets_env" ]; then
  install -m 600 /dev/null "$secrets_env"
else
  chmod 600 "$secrets_env"
fi
if [ "$os" = "Darwin" ]; then
  filtered_secrets="$install_dir/tmp/secrets.env.default-claude-auth"
  awk '!/^[[:space:]]*(export[[:space:]]+)?(ANTHROPIC_API_KEY|ANTHROPIC_AUTH_TOKEN|CLAUDE_CODE_OAUTH_TOKEN)[[:space:]]*=/' \
    "$secrets_env" > "$filtered_secrets"
  chmod 600 "$filtered_secrets"
  mv -f "$filtered_secrets" "$secrets_env"
fi
previous=""
if [ -L "$install_dir/current" ]; then previous="$(readlink "$install_dir/current" || true)"; fi
mkdir -p "$HOME/.local/bin"
if { [ -e "$HOME/.local/bin/agent-canvas" ] || [ -L "$HOME/.local/bin/agent-canvas" ]; } && [ "$(readlink "$HOME/.local/bin/agent-canvas" || true)" != "$install_dir/current/bin/agent-canvas" ]; then
  echo "Refusing to replace an unmanaged agent-canvas command in ~/.local/bin." >&2
  exit 1
fi
ln -sfn "$install_dir/releases/$release_id" "$install_dir/current"
ln -sfn "$install_dir/current/bin/agent-canvas" "$HOME/.local/bin/agent-canvas"
cat > "$install_dir/run-daemon.sh" <<RUNNER
#!/bin/sh
set -eu
cd "$install_dir/current"
set -a
. "$install_dir/daemon.env"
if [ -f "$install_dir/secrets.env" ]; then
  . "$install_dir/secrets.env"
fi
set +a
if [ ! -x "$install_dir/current/bin/agent-canvas-daemon" ]; then
  echo "Agent Canvas daemon executable is missing: $install_dir/current/bin/agent-canvas-daemon" >&2
  exit 1
fi
# Foundation's Process inherits private launch metadata from the menu app.
# Do not let command-line providers inherit the host app's bundle/XPC identity:
# Claude uses that identity when choosing macOS credential storage.
unset __CFBundleIdentifier XPC_SERVICE_NAME XPC_FLAGS
exec "$install_dir/current/bin/agent-canvas-daemon"
RUNNER
chmod +x "$install_dir/run-daemon.sh"
if [ "$os" = "Darwin" ]; then
  if [ "$has_macos_host_app" != "1" ]; then
    echo "The Agent Canvas macOS host app artifact is required for Darwin installations." >&2
    exit 1
  fi

  # Retire the legacy LaunchAgent. It launched Claude outside the interactive
  # login context and could also compete with the menu app for daemon ownership.
  plist="$HOME/Library/LaunchAgents/com.agent-canvas.daemon.plist"
  launchctl bootout "gui/$(id -u)" "$plist" >/dev/null 2>&1 || true
  launchctl unload "$plist" >/dev/null 2>&1 || true
  if [ -f "$plist" ]; then
    mv -f "$plist" "$plist.disabled"
  fi

  # Stop an installed supervisor before replacing its bundle. Its termination
  # path stops the daemon it owns.
  osascript -e 'tell application id "com.simplyq.agentcanvas.host" to quit' \
    >/dev/null 2>&1 || true
  sleep 1
  killall "Agent Canvas Host" >/dev/null 2>&1 || true

  # A daemon from a manual or legacy launch may still be alive. Ask that exact
  # daemon to exit and require the health endpoint to disappear before the app
  # is started, avoiding two concurrent owners.
  if curl -fsS "http://127.0.0.1:$daemon_port/health" >/dev/null 2>&1; then
    curl -fsS -X POST "http://127.0.0.1:$daemon_port/api/host/restart-daemon" \
      >/dev/null 2>&1 || true
  fi
  attempts=0
  while curl -fsS "http://127.0.0.1:$daemon_port/health" >/dev/null 2>&1; do
    attempts=$((attempts + 1))
    if [ "$attempts" -ge 40 ]; then
      echo "The existing Agent Canvas daemon did not stop; refusing ambiguous ownership." >&2
      exit 1
    fi
    sleep 0.25
  done

  applications_dir="$HOME/Applications"
  host_app="$applications_dir/Agent Canvas Host.app"
  previous_host_app="$applications_dir/.Agent Canvas Host.previous.app"
  host_stage="$install_dir/tmp/agent-canvas-host-$release_id"
  rm -rf "$host_stage"
  mkdir -p "$host_stage" "$applications_dir"
  ditto -x -k "$install_dir/tmp/agent-canvas-host.zip" "$host_stage"
  if [ ! -x "$host_stage/Agent Canvas Host.app/Contents/MacOS/Agent Canvas Host" ]; then
    echo "Agent Canvas Host artifact did not contain an executable app bundle." >&2
    exit 1
  fi
  rm -rf "$previous_host_app"
  if [ -d "$host_app" ]; then
    mv "$host_app" "$previous_host_app"
  fi
  mv "$host_stage/Agent Canvas Host.app" "$host_app"
  rm -rf "$host_stage"
  open -gj "$host_app" --args --register-login-item --take-ownership
elif command -v systemctl >/dev/null 2>&1 && systemctl --user status >/dev/null 2>&1; then
  mkdir -p "$HOME/.config/systemd/user"
  service="$HOME/.config/systemd/user/agent-canvas-daemon.service"
  cat > "$service" <<SERVICE
[Unit]
Description=Agent Canvas daemon
[Service]
WorkingDirectory=$install_dir/current
EnvironmentFile=$install_dir/daemon.env
ExecStart=/bin/sh -lc "$install_dir/run-daemon.sh"
Restart=always
StandardOutput=append:$install_dir/logs/daemon.log
StandardError=append:$install_dir/logs/daemon.err.log
[Install]
WantedBy=default.target
SERVICE
  systemctl --user daemon-reload
  systemctl --user enable --now agent-canvas-daemon.service
  systemctl --user restart agent-canvas-daemon.service
else
  if [ -f "$install_dir/daemon.pid" ]; then kill "$(cat "$install_dir/daemon.pid")" >/dev/null 2>&1 || true; fi
  (nohup "$install_dir/run-daemon.sh" >> "$install_dir/logs/daemon.log" 2>> "$install_dir/logs/daemon.err.log" & echo $! > "$install_dir/daemon.pid")
fi
printf '%s' "$previous" > "$install_dir/previous-release"
`;
}

export function remoteRollbackScript(installDir?: string) {
  const dir = remoteInstallDirAssignment(installDir);
  return `
set -eu
install_dir=${dir}
if [ -s "$install_dir/previous-release" ]; then
  previous="$(cat "$install_dir/previous-release")"
  if [ -n "$previous" ] && [ -d "$previous" ]; then
    ln -sfn "$previous" "$install_dir/current"
  fi
fi
if [ "$(uname -s)" = "Darwin" ]; then
  osascript -e 'tell application id "com.simplyq.agentcanvas.host" to quit' \
    >/dev/null 2>&1 || true
  sleep 1
  killall "Agent Canvas Host" >/dev/null 2>&1 || true
  open -gj "$HOME/Applications/Agent Canvas Host.app"
elif command -v systemctl >/dev/null 2>&1 && systemctl --user status >/dev/null 2>&1; then
  systemctl --user restart agent-canvas-daemon.service >/dev/null 2>&1 || true
else
  if [ -f "$install_dir/daemon.pid" ]; then kill "$(cat "$install_dir/daemon.pid")" >/dev/null 2>&1 || true; fi
  (nohup "$install_dir/run-daemon.sh" >> "$install_dir/logs/daemon.log" 2>> "$install_dir/logs/daemon.err.log" & echo $! > "$install_dir/daemon.pid")
fi
`;
}
