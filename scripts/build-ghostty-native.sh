#!/usr/bin/env bash
set -euo pipefail

# Full GhosttyKit (Metal/AppKit), distinct from the browser's libghostty-vt WASM.
repo_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
revision="$(tr -d '[:space:]' < "$repo_dir/packages/control/src/components/terminal/ghostty/vendor/VERSION")"
source_dir="${GHOSTTY_SOURCE_DIR:-$HOME/.cache/agent-canvas/ghostty-native-${revision:0:8}}"
zig_bin="${GHOSTTY_ZIG:-zig}"
[[ "$(uname -s)" == Darwin ]] || { echo 'GhosttyKit requires macOS' >&2; exit 1; }
kit_dir="$source_dir/macos/GhosttyKit.xcframework"
case "$(uname -m)" in
  arm64) slice_dir="$kit_dir/macos-arm64" ;;
  x86_64) slice_dir="$kit_dir/macos-x86_64" ;;
  *) echo 'Unsupported GhosttyKit architecture' >&2; exit 1 ;;
esac
# Cargo and the desktop packager share this pinned cache. Cached builds do not
# need Zig installed; a first build needs the pinned toolchain.
if [[ "${1:-}" == --ensure && -f "$kit_dir/agent-canvas-revision" &&
      "$(cat "$kit_dir/agent-canvas-revision")" == "$revision" &&
      -d "$source_dir/zig-out/share/ghostty/themes" &&
      -f "$slice_dir/Headers/ghostty.h" &&
      -f "$slice_dir/libghostty-internal-fat.a" ]]; then
  exit 0
fi
[[ "$("$zig_bin" version)" == 0.15.2 ]] || { echo 'GhosttyKit requires Zig 0.15.2 (set GHOSTTY_ZIG)' >&2; exit 1; }
if [[ ! -d "$source_dir/.git" ]]; then
  git clone --filter=blob:none --no-checkout https://github.com/ghostty-org/ghostty.git "$source_dir"
fi
if [[ "$(git -C "$source_dir" rev-parse HEAD 2>/dev/null || true)" != "$revision" ]]; then
  git -C "$source_dir" fetch --depth=1 origin "$revision"
  git -C "$source_dir" checkout --detach "$revision"
fi
[[ "$(git -C "$source_dir" rev-parse HEAD)" == "$revision" ]]

# Zig 0.15.2's build runner can fail to link newer macOS SDK stubs. An
# explicitly supplied installed SDK selects macOS queries only. All other
# xcrun operations still use Apple's toolchain. No global Xcode changes.
if [[ -n "${GHOSTTY_MACOS_SDK:-}" ]]; then
  [[ -f "$GHOSTTY_MACOS_SDK/usr/lib/libSystem.tbd" ]]
  shim_dir="$(mktemp -d)"
  trap 'rm -rf "$shim_dir"' EXIT
  cat > "$shim_dir/xcrun" <<'SHIM'
#!/bin/sh
case "$*" in
  *--show-sdk-path*) case "$*" in *iphone*|*appletv*|*watch*|*xros*) ;; *) echo "$GHOSTTY_MACOS_SDK"; exit 0 ;; esac ;;
esac
exec /usr/bin/xcrun "$@"
SHIM
  chmod +x "$shim_dir/xcrun"
  export GHOSTTY_MACOS_SDK
  export PATH="$shim_dir:$PATH"
fi
cd "$source_dir"
"$zig_bin" build -Doptimize=ReleaseFast -Demit-macos-app=false \
  -Demit-xcframework=true -Dxcframework-target=native -Demit-docs=false -Demit-exe=false
printf '%s\n' "$revision" > "$kit_dir/agent-canvas-revision"
printf '\nGhostty revision: %s\nAGENT_CANVAS_GHOSTTY_KIT=%s/macos/GhosttyKit.xcframework\nGHOSTTY_RESOURCES_DIR=%s/zig-out/share/ghostty\n' "$revision" "$source_dir" "$source_dir"
