#!/bin/sh
set -eu

# Cargo supplies the executable followed by application arguments. Exec keeps
# the app in Cargo's process tree so Tauri's Rust watcher can stop/restart it.
desktop_bundle_executable=$(bun --no-env-file "$(dirname "$0")/desktop-macos-bundle.mjs" "$1")
shift
exec "$desktop_bundle_executable" "$@"
