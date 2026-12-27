# Ghostty in Agent Canvas

The browser terminal uses `libghostty-vt` WebAssembly and a Canvas 2D adapter.
It does not embed the desktop Ghostty application or its GPU renderer.

`vendor/VERSION` pins the Ghostty revision. The deployed app includes the
adapter, engine and font licenses in `/ghostty/THIRD-PARTY-NOTICES.txt`.

- `runtime.ts` loads one WASM instance and its PTY callback trampoline lazily.
- `core.ts` owns terminal handles, parsing, key/mouse encoding and snapshots.
- `surface.ts` owns browser input, IME, selection, scrolling, sizing and painting.
- `renderer.ts` paints Canvas 2D frames without React in the rendering loop.
- `blockElements.ts` paints solid Unicode block elements as pixel-aligned cell
  geometry, independent of font bearings and line spacing.
- `appearance.ts` defines the default dark and light terminal colors.
- `contrast.ts` preserves the foreground-only contrast floor for Claude prompts.
- `../terminalPaneCache.ts` owns asynchronous startup, retry, cached sessions,
  zoom, focus, connection recovery and acknowledgements after parsing.

Canvas adaptations also preserve 5,000 rows of scrollback, fractional zoom steps,
Shift+Enter, F6/Shift+Escape, and multiline bracketed paste when an rmux snapshot
has not restored mode 2004. Hidden panes retain state and answer terminal queries
while painting pauses. A failed engine load exposes Retry without opening a
terminal socket. Binary output remains bytes across split UTF-8 sequences.

At 100% zoom the terminal uses a 13px platform monospace font with bundled
Nerd Font symbol fallbacks, 4px padding, roughly 1.35 line height, 400/700
font weights and a 500ms cursor blink. ANSI colors use libghostty-vt defaults.
Canvas keeps its foreground-only 4.5 contrast floor for otherwise unreadable
CLI text. Solid block artwork preserves its emitted colors, including inverse
and dim styles. Saved zoom preferences still apply to the new base size.

The browser adapter is maintained here separately from the pinned Ghostty
engine. An upstream bump requires checking the C ABI and browser behavior; an
active upstream community alone is not evidence of better performance. This
adapter does not implement the desktop application's full feature set (for
example, its GPU renderer or inline graphics).

## Rebuilding the engine

Run `rtk proxy bash scripts/build-libghostty-wasm.sh` at the repository root.
The script checks out the exact revision and builds with Zig 0.15.2. Override
`GHOSTTY_SOURCE_DIR` / `GHOSTTY_ZIG` to use local tools. Update the notices when
updating upstream code, fonts or artifacts. The ABI test checks the revision
embedded in the binary against `vendor/VERSION`.

## Verification

```
rtk bun test packages/control/src/components/terminal/ghostty
rtk bun test packages/control/src/components/terminal/ghostty.browser.test.ts
rtk bun run typecheck
rtk bun run build:control
```

Core/ABI tests instantiate the real vendored WASM. The browser test runs the
actual React pane and production WebSocket handler against two isolated rmux
shells in Chrome. It covers load failure/retry, initial focus, keyboard input,
session switching, reconnect, zoom, multiline paste, resize, themes and replay.
It requires rmux and Chrome (`PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH` can override
the path). Shell tests are terminal acceptance, not provider acceptance.

For provider acceptance, run:

```
rtk proxy env AGENT_CANVAS_GHOSTTY_LIVE_CLAUDE=1 bun test packages/control/src/components/terminal/ghostty.browser.test.ts --test-name-pattern 'real Claude Code'
```

`AGENT_CANVAS_GHOSTTY_CLAUDE_BIN` can select the native CLI executable. This test
uses existing authentication, makes real model requests, disables tools/hooks
and MCP servers for the test session, and closes its isolated rmux sessions.
Acceptance on 2026-09-20 passed with native Claude Code 2.1.278: an initial reply
and a follow-up after switching away and back, through the real React pane,
production WebSocket handler and rmux. Other provider CLIs have not been
accepted through this renderer yet.

Input acceptance on 2026-10-11 passed with **Claude Code 2.1.296 / Opus 5.5 /
Claude Max** in both Chromium and WebKit. Three Shift+Enter events kept separate
lines in the live composer; a synthetic IME confirmation committed Japanese
text once without sending another newline. Plain Enter submitted the prompt,
and the real provider returned `JS_SHIFT_ENTER_OK`, also checked in rmux's own
capture. The regression covers `isComposing`, active composition, Safari's
keyCode 229, a release after composition ends and duplicate commit events.
Composition is checked before terminal shortcuts and owns both the press and
release. These tests control browser IME events; they do not certify physical
interaction with every operating-system input method.

Run the focused provider check in each browser with:

```sh
rtk proxy env AGENT_CANVAS_GHOSTTY_LIVE_CLAUDE=1 bun test ./packages/control/src/components/terminal/ghostty.browser.test.ts --test-name-pattern 'real Claude Code keeps Shift'
rtk proxy env AGENT_CANVAS_GHOSTTY_BROWSER=webkit AGENT_CANVAS_GHOSTTY_LIVE_CLAUDE=1 bun test ./packages/control/src/components/terminal/ghostty.browser.test.ts --test-name-pattern 'real Claude Code keeps Shift'
```

Resize regression acceptance also passed with Claude Code 2.1.273: a 40-line
response during rapid pane resizing, every numbered row checked in real rmux
scrollback, and a follow-up after remount. Backend captures are read-only and
delayed snapshots resolve the current shared grid, so an older viewer size
cannot resize the PTY underneath a newer CLI redraw.

Shared terminal sizing follows the most recently focused visible viewer. The
browser and desktop report visibility and window focus with their fitted grid,
including when the grid itself has not changed. Hidden/cached panes release
size ownership while keeping their sockets, parser and scrollback warm. A
background reconnect does not take ownership from a focused viewer. With no
visible viewers, the daemon retains the last usable grid. Output envelopes
carry the shared PTY geometry so background viewers parse at the same size;
legacy clients receiving raw output still impose their safe grid bounds.

The dev-only `/headroom.html?session=<id>&seconds=20` replays a real session log
for profiling. No performance improvement over xterm is claimed without a
controlled comparison.

## Rendering measurements, 2026-10-09

The renderer now resolves hot WASM exports outside cell loops and reuses memory
views until an allocation can grow memory. The pinned row/cell getters only copy
into caller-owned buffers and completely overwrite the style struct. Actual WASM
tests cover shared-memory growth, adjacent styles/colors, selection and Unicode.
Text assembly avoids temporary slice/map arrays. A socket message containing many
synchronized redraws paints only its last completion before parsing an unfinished
successor; twenty completed frames in one message now paint once. Parsing and
transport acknowledgements remain synchronous.

The existing opt-in real-rmux latency test used a 2000×1200 browser viewport and
30 samples each of echo and dense synchronized redraws. The following medians
compare the same workload before and after this change on this machine. They
are measurements of our adapter, not a comparison with other terminal products.

| Browser | Dense paint before → after | Dense key-to-paint before → after |
| ------- | -------------------------- | --------------------------------- |
| Chrome  | 7.3 → 3.7 ms               | 10.1 → 7.2 ms                     |
| WebKit  | 13 → 7 ms                  | 25 → 13 ms                        |

Both runs performed zero fit calls during the measured workloads. Reproduce with
`AGENT_CANVAS_GHOSTTY_LATENCY_PROFILE=1` and the browser test name
`real rmux measures key-to-paint`; add `AGENT_CANVAS_GHOSTTY_BROWSER=webkit` for
WebKit. `AGENT_CANVAS_GHOSTTY_LATENCY_RESULT` saves timings and the Chrome CPU
profile. Echo paint medians remained 0.2 ms in Chrome and below WebKit's timer
resolution. Measurements can vary with browser and machine load.
The saved summary is [performance-2026-10-09.json](./performance-2026-10-09.json).

Real Claude Code 2.1.294 passed the long-response/resize/remount/follow-up test
and the dense fullscreen scroll acceptance through the optimized Chrome path.
Synchronized-output, open-successor and burst tests passed in Chrome and WebKit.
Typecheck passed. The complete browser suite is not green: desktop suspension,
cached-session/replay and shared-grid lifecycle failures also reproduce with
the unchanged renderer. One synchronized-output test timed out in the broad
run but passed on isolated runs in both engines. WebKit's provider resize test
uses a Chromium-only CDP focus helper, so that provider test is not accepted in
WebKit. These limitations must not be reported as passing acceptance.
The latest broad Ghostty run reported 56 passes, 5 opt-in skips and 6 browser
failures, including additional Chrome startup/timeout failures. All 43 unit/ABI
tests passed. The broad browser harness needs separate stabilization.

The separate [macOS prototype](../../../../../desktop/NATIVE-TERMINAL.md) embeds
GhosttyKit's native Metal view. Browser clients retain this shared renderer.

## Block artwork and truecolor, 2026-10-10

Remote sessions in the desktop app use this browser renderer. Drawing block
characters through the font left bearings between columns and line-height gaps
between rows. Solid blocks, fractional blocks and quadrants now fill the Unicode
cell geometry; foregrounds, row backgrounds, selection and block cursors share
rounded backing-store boundaries at fractional zoom and device pixel ratios.

Claude Code also clamps its UI to 256 colors when rmux supplies `TMUX`, even with
`FORCE_COLOR=3` and `COLORTERM=truecolor`. Live Claude Code 2.1.296 emitted palette
index 174 (RGB 215,135,135) for its mascot. Its
`CLAUDE_CODE_TMUX_TRUECOLOR=1` override restored RGB 215,119,87. The daemon now
defaults that setting for interactive Claude launches while retaining explicit
preferences. Existing processes must restart after the daemon update.

Chrome and WebKit passed actual Claude startup/color/pixel checks through the
production pane, WebSocket handler, vendored WASM and real rmux. This acceptance
covers the startup mascot, with no model turn submitted. A real rmux shell also
passed pixel checks at 100/110/120% zoom, DPR 1/1.5/2 and both themes, including
partial row repainting. Native Metal rendering and a remote SSH connection were
not exercised by these checks.
