#!/bin/sh
set -eu

export XDG_RUNTIME_DIR=/tmp/agent-canvas-keyring-runtime
mkdir -p "$XDG_RUNTIME_DIR"
chmod 0700 "$XDG_RUNTIME_DIR"

keyring_password="$(od -An -N32 -tx1 /dev/urandom | tr -d ' \n')"
printf '%s' "$keyring_password" \
  | gnome-keyring-daemon --unlock --components=secrets \
  > /tmp/agent-canvas-keyring.env
keyring_password=""
set -a
. /tmp/agent-canvas-keyring.env
set +a
rm -f /tmp/agent-canvas-keyring.env

acceptance_evidence="$(
  AGENT_CANVAS_LINUX_ACCEPTANCE_SECRET=must-not-reach-secret-tool \
    /workspace/dist/agent-canvas-daemon --verify-keychain-broker
)"
printf '%s\n' "$acceptance_evidence"

if secret-tool search --all service com.simplyq.agent-canvas.integrations.compiled-daemon-canary \
  > /tmp/agent-canvas-keyring-search 2>/dev/null; then
  if [ -s /tmp/agent-canvas-keyring-search ]; then
    echo "Linux Secret Service acceptance left a credential behind." >&2
    exit 1
  fi
fi
rm -f /tmp/agent-canvas-keyring-search

package_versions="$(
  dpkg-query -W -f='${Package}=${Version}\n' \
    dbus-daemon gnome-keyring libsecret-tools \
    | LC_ALL=C sort \
    | tr '\n' ',' \
    | sed 's/,$//'
)"
secret_tool_sha256="$(sha256sum /usr/bin/secret-tool | cut -d ' ' -f 1)"
printf 'LINUX_SECRET_SERVICE_METADATA packages=%s secret_tool_sha256=%s\n' \
  "$package_versions" "$secret_tool_sha256"
