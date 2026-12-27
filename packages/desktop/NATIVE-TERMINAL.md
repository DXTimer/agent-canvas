# macOS session terminals

macOS desktop builds include the pinned GhosttyKit by default. The regular
session content area uses native AppKit/Metal for writable, live local rmux
sessions admitted by the daemon. Browsers, other platforms, remote sessions,
read-only sessions and archived logs retain the JavaScript renderer. There is
no separate terminal demonstration destination or extra Ghostty header row.

Ghostty owns VT parsing, shaping, PTY input and Metal rendering. React reserves
the content rectangle beneath the app's top bar and beside its sidebars. An
AppKit view overlays that rectangle within the same window; Tao's root view and
the full-size WKWebView remain intact. The native child command attaches a
viewer to an existing `agent-canvas-<id>` rmux session. Closing or navigating
away releases that viewer without stopping the agent.

Native rmux clients use `ignore-size`. Their actual Ghostty grid, visibility
and focus are reported through a geometry-only WebSocket to the daemon's shared
viewport arbiter. The arbiter owns PTY resizing and browser output dimensions,
including resize snapshots for other viewers. Native clients receive their
screen through rmux, without a duplicate JavaScript output stream. Geometry
events are scoped to their app window. The native surface waits for both its
event listener and the daemon's acknowledgment before attaching; connection
loss releases the surface while the geometry connection retries.

Native admission verifies the daemon's local host identity, permissions, live
session status, attached rmux backend and authoritative placement, then checks
the actual rmux session. Web IPC supplies validated session IDs and presentation
values, never executable paths or commands. Admission records are capped at 32.
Daemons advertise `nativeTerminalViewport: 1` in health. Older daemons select
the JavaScript renderer until their runtime is updated.

## Appearance and input

The terminal follows the app's resolved Light, Dark or System appearance and
the persisted per-session terminal zoom. Appearance changes update the live
surface without reconnecting the agent or stealing focus. Command/Control +,
− and 0 adjust/reset zoom. Command-C/V/A and the macOS Edit menu copy, paste
and select terminal text through Ghostty's bindings.
F6 or Shift-Escape returns to session navigation. App shortcuts such as
Command-K continue through Tauri's menu while the terminal has focus.

The view implements AppKit text input and Ghostty preedit/candidate placement,
Shift-Enter encoding, mouse buttons, dragging and scroll momentum. User paste
is supported; application-requested clipboard reads are declined. The native
configuration contains only application-owned values, with no Ghostty user
configuration or arbitrary command keybindings loaded.

IME cancellation preserves composition state from before the key event, so
clearing the final preedit character does not also delete preceding prompt
text. Committed preedit is sent separately from its confirming key, without
paste wrappers. Modifier events report presses and releases for the affected
left or right key, including when the other side remains held.

## Lifecycle and overlays

Each window owns one Ghostty runtime. Session switching discards the previous
surface and attach client before creating the selected surface. Route cleanup
and full document navigation release the surface; window close frees the runtime
and observers. Queued
close events from discarded views cannot close a replacement session. Layout
requests retain one in-flight operation and one latest pending operation, so
resize bursts do not accumulate an unbounded queue.

CSS coordinates are converted through the actual WKWebView, including page zoom
and backing scale. Sidebar and divider changes resize the native viewport.
Dialogs, menus and the command palette temporarily hide the surface while
keeping its viewer warm. Tooltips exclude only their rounded footprint from
the native layer and hit testing. Accessibility reads the actual Ghostty
viewport, with output-change notifications limited to four per second.

## Build and verification

Normal `bun run dev:desktop` and `bun run build:desktop` include Ghostty; no
prototype launch flags or selected-session environment variables are needed.
Cargo and the desktop packager share a cache pinned to the browser VT library's
`vendor/VERSION`, currently `9f62873bf195e4d8a762d768a1405a5f2f7b1697`.
The first build needs Xcode's Metal toolchain and Zig **0.15.2**. Cached builds
do not need Zig. Ghostty resources are copied into the app's runtime resources;
installed apps do not depend on a developer cache or external Ghostty install.

```sh
rtk proxy env GHOSTTY_ZIG=/path/to/zig-0.15.2 bash scripts/build-ghostty-native.sh --ensure
rtk proxy bun run build:desktop
rtk proxy bun run verify:terminal:native -- /tmp/native-performance.json
rtk proxy bun run verify:terminal:native -- --input-only /tmp/native-input.json
rtk proxy bun run verify:terminal:native -- --viewport-only /tmp/native-viewport.json
```

The source cache defaults to `~/.cache/agent-canvas/ghostty-native-9f62873b`.
`GHOSTTY_SOURCE_DIR` can relocate it. An explicit `AGENT_CANVAS_GHOSTTY_KIT`
build override must include the matching `agent-canvas-revision` manifest and
adjacent resources. Development can select an absolute rmux executable with
`AGENT_CANVAS_RMUX_BINARY`; packaged apps use the installed runtime's rmux.
The existing desktop packager supports Apple Silicon. The native source builder
builds the host architecture only.

If needed, install Apple's Metal component with
`rtk proxy xcodebuild -downloadComponent MetalToolchain`. Zig 0.15.2 can fail
against newer SDK stubs; `GHOSTTY_MACOS_SDK` may select an installed SDK without
changing global Xcode settings. This machine used the macOS 15 SDK.

## Acceptance on 2026-10-09

The normal desktop packaging pipeline passed, including the production frontend,
daemon/runtime, Ghostty resources, Swift host helper, Sparkle, app assembly and
ad-hoc signature verification. The complete packaged app ran using only the
normal development frontend/daemon connection settings. It still started with
the build-cache resources temporarily unavailable, proving it used its bundled
resources. Release signing/notarization was not performed.

Computer use selected two actual Claude Code `claude-pty` sessions through the
running daemon and switched between them 20 times. Each displayed its own native
viewport inside the regular session content area. Only the selected session
retained a native viewer; the previous session retained its daemon control
client. Desktop process RSS was approximately 95 MiB after the run, below its
initial sample. No prompts were submitted to these existing user agents.
Light/System and Dark appearance, keyboard zoom, F6 navigation and Command-K
palette hide/restore were checked in the actual app. The separate native row and
prototype sidebar destination were absent.
Reload Interface in the final packaged app also restored the actual Claude
transcript with one native viewer attached after document navigation cleanup.

Earlier input acceptance used **real Claude Code 2.1.294**, reporting
**Opus 5.5 / Claude Max**, through the actual native view and rmux. Native
paste/key input produced completed responses ending in `NATIVE_CLAUDE_OK`,
`NATIVE_FOLLOWUP_OK`, `NATIVE_CONTENT_OK`, `NATIVE_CONTENT_REATTACH_OK` and
`NATIVE_TOOLTIP_OK`. Reattach preserved the agent transcript. Control-C,
Command-V, Japanese/combining text and wheel input were also observed. Tools,
hooks and MCP servers were disabled for those isolated provider turns. These
observations do not certify every IME composition or mouse-reporting mode.

The repeatable native acceptance executable includes the production native
implementation, actual GhosttyKit, a visible AppKit window and Metal frames.
It creates eight isolated real rmux sessions and performs 220 switches, including
200 measured switches after warmup. It asserts runtime reuse, at most one native
view, visible Metal output, theme/zoom updates, dialog warm hiding, surface
release, full document navigation, no stale close events and zero remaining
attached viewers after cleanup.
Its workload is an isolated shell, not a provider substitute. Results are saved
in [native-performance-2026-10-09.json](native-performance-2026-10-09.json):

| Measurement                                            | Result                           |
| ------------------------------------------------------ | -------------------------------- |
| Attach to actual viewport and first Metal frame        | 70.2 ms median; 85.8 ms p95      |
| Warm-run RSS                                           | 108.6–113.3 MiB; final 108.9 MiB |
| RSS after surface release                              | 93.6 MiB                         |
| Physical footprint after surface release               | 37.2 MiB                         |
| Visible idle native-process CPU                        | 0.53% of one CPU                 |
| Hidden idle native-process CPU                         | 0.04% of one CPU                 |
| 300 ANSI frames / 2.46 MB with a 60 Hz producer target | 6.80 s; 2.20% native-process CPU |
| Native runtimes / maximum native views / stale closes  | 1 / 1 / 0                        |

No memory growth was observed across this bounded run; this is not a guarantee
against all leaks or long-running workloads. CPU includes this native process's
threads, excluding GPU, WindowServer, rmux, workload and WebKit subprocesses.
The workload differs from the browser benchmark, so no native/JavaScript speed
multiplier is claimed.

Chromium and WebKit presentation checks each passed 33 assertions against the
actual React/Astryx layout with an IPC recorder. They cover session admission,
geometry, tooltip masks, dialogs, theme/zoom, scoped close events and cleanup.
Those checks are contract coverage, not native or provider proof. Rust tests,
control typecheck, production build and scoped lint also passed.

Input regression acceptance passed seven IME cases and 36 modifier cases using
the production native handlers, actual GhosttyKit encoder and a raw child PTY.
The child enabled Kitty report-all/event types and bracketed paste; checks
compared the exact input bytes for cancellation, committed Japanese text and
left/right modifier events. Both old handlers failed their corresponding
regression assertions. IME callbacks are controlled in these tests; they do
not certify physical-key interaction with every macOS input method. The combined
run also passed 220 session switches with one runtime, one view, no stale close
events and zero remaining viewers. The desktop's 23 Rust tests and packaged
app build also passed after these fixes.

## Review fixes on 2026-10-10

Three native Edit menu actions passed through AppKit's responder chain. Select
All selected the actual Ghostty viewport, Copy returned its screen text, and
Paste sent the expected bracketed-paste bytes to the real child PTY. The test
restored the clipboard and also passed the existing seven IME and 36 modifier
checks.

[native-viewport-2026-10-10.json](native-viewport-2026-10-10.json) records a real
GhosttyKit/AppKit/Metal view, real rmux backend and the production daemon arbiter
sharing a session with a browser WebSocket protocol client. Native resize and
zoom updated the PTY grid and browser output metadata. Hiding the view and full
document navigation returned ownership to the browser's 80×24 grid. The native
rmux client reported `ignore-size`; no duplicate terminal output was sent to its
geometry lease, and no native viewer remained attached after cleanup. This
workload was an isolated shell; live provider acceptance was not rerun.

WebSocket contract checks covered native/browser focus ownership, background
resizes, hiding and disconnect cleanup. The native viewport link also passed
admission gating, reconnect with its newest geometry, and disposal. Chromium and WebKit
presentation checks passed with the geometry handshake enabled. The desktop's
23 Rust tests, control typecheck, scoped lint and complete desktop packaging
with the updated daemon and frontend passed.

The standalone renderer benchmark also passed 220 switches, all 46 input/menu
checks and cleanup with one runtime and one view. Its isolated harness applies
reported grids directly through rmux; shared arbitration is verified separately
by `--viewport-only`.
The rebuilt preview connected to the existing older daemon and selected the JS
renderer, confirming backward compatibility without restarting that daemon or
submitting prompts to existing agents.

## Shift+Enter fix on 2026-10-11

Native Shift+Enter now uses Ghostty's CSI binding action to write the complete
`ESC [ 13 ; 2 u` key sequence to the PTY. The previous text API sanitized the
Escape byte and applied bracketed-paste wrappers, inserting ` [13;2u` into the
Claude composer. The new raw-PTY regression reproduced that corruption before
the fix and passed afterward. `--input-only` passed three Shift+Enter/Enter
checks, seven IME checks, 36 modifier checks and three Edit menu checks with
the pinned GhosttyKit; cleanup left no attached viewers.

Live acceptance used **Claude Code 2.1.296**, reporting **Opus 5.5 / Claude Max**,
in an isolated real rmux session through the production AppKit native view.
Two Shift+Enter events inserted separate composer lines without submitting or
printing escape-sequence text. Plain Enter submitted the multiline prompt and
the actual provider returned `NATIVE_SHIFT_ENTER_OK`. Tools, hooks and MCP were
disabled. This check covered native input; the JavaScript renderer was unchanged.

Asynchronous `insertText` commits now follow the same UTF-8 keyboard path as
commits inside `keyDown`, without paste wrappers. Six new raw-PTY checks cover
Japanese preedit, attributed text, combining characters, emoji, empty commits
and isolated control-text cancellation. The final `--input-only` run passed all
55 checks: six asynchronous IME checks, seven existing IME checks, three
Shift+Enter/Enter checks, 36 modifier checks and three Edit-menu checks. Cleanup
left no attached viewers.

A separate live check used the same **Claude Code 2.1.296 / Opus 5.5 / Claude
Max** provider through the production native view and real rmux. Three text
commits outside a key event, including attributed and Japanese text, stayed in
the composer across three Shift+Enter events. Plain Enter submitted them and
the provider returned `NATIVE_SHIFT_ENTER_OK`. IME callbacks are controlled;
physical dictation and every installed macOS input method remain unverified.

## Remaining acceptance scope

Concurrent native/browser sizing acceptance is bounded to the test above; a
full app/browser pair with a real provider has not been reaccepted after the
coordination change. Remote/archive native rendering remains outside the macOS
local-session path.
