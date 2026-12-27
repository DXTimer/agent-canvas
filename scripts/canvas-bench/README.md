# Canvas perf bench (scratch)

Reproduces the numbers in the canvas slowness investigation.

    cp scripts/canvas-bench/bench.html packages/control/bench.html
    mkdir -p packages/control/src/bench && cp scripts/canvas-bench/main.tsx packages/control/src/bench/main.tsx
    AGENT_CANVAS_CONTROL_PORT=5199 npx vite --host 127.0.0.1 packages/control
    open 'http://127.0.0.1:5199/bench.html?n=300'   # or ?n=600

Results print to the page (top-right) and to the console prefixed with [BENCH].
Delete packages/control/bench.html and packages/control/src/bench when done.

The recorded numbers PREDATE the Phase 6 card-props shrink, which deleted the ~1.4KB richJson
string from shape props and therefore gutted the deep-equality cost the reconcile benchmark
measured — they must be re-baselined before being used for any decision. The harness is
deliberately outside the build and typecheck graph; nothing in packages/ imports it.

## Accuracy note on previously recorded numbers

Two separate reasons the historical figures in this repo's commit messages must be
re-baselined before being quoted:

1. **Phase 6 deleted `richJson` from card shape props** (~1.4KB per card), which was the
   bulk of what reconcile's deep equality compared. Any reconcile number recorded before
   that measures code that no longer exists.
2. **This harness double-wrapped `richCard`** until it was fixed. `buildCanvasCardModels`
   began attaching the back-pointer itself in Phase 1; the harness kept re-wrapping, so
   from Phase 1 until the fix it built `richCard.richCard` and inflated the stringified
   payload. Numbers recorded in that window are too high. The original pre-Phase-1
   measurements are unaffected — the re-wrap matched production at the time.
