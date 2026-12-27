import { createRoot } from "react-dom/client";
import { useCallback } from "react";
import { Tldraw, type Editor, type TLShapeId } from "tldraw";
import "tldraw/tldraw.css";

import { shapeUtils } from "../fleet-control/TldrawCanvasCardShape";
import { reconcileCanvasSnapshot } from "../fleet-control/tldraw-canvas-reconcile";
import { buildTldrawCanvasSnapshot } from "../fleet-control/tldraw-canvas-model";
import { buildCanvasCardModels } from "../fleet-control/canvas-card-model";
import { indexSessionsById, localCanvasModelFromRecords } from "../fleet-control/canvas-records";

const params = new URLSearchParams(location.search);
const N = Number(params.get("n") ?? 300);
const LINKS = Number(params.get("links") ?? Math.floor(N * 0.4));

const out = document.getElementById("out")!;
const log = (line: string) => {
  out.textContent += line + "\n";
  console.log("[BENCH] " + line);
};

const statusMeta = {
  progress: { glyph: "◐", color: "#4493f8" },
  idle: { glyph: "○", color: "#7a7a83" },
  review: { glyph: "◆", color: "#3fb950" },
  unknown: { glyph: "?", color: "#666" },
} as Parameters<typeof localCanvasModelFromRecords>[4];

const sessions = Array.from({ length: N }, (_, i) => ({
  id: `session-${i}`,
  name: `Fix the flaky integration test in package ${i}`,
  desc: `feature/branch-${i}`,
  host: `mac-studio-${i % 5}`,
  tool: "claude",
  status: i % 3 === 0 ? "progress" : "idle",
  project: `proj-${i % 7}`,
})) as Parameters<typeof indexSessionsById>[0];

const COLS = Math.ceil(Math.sqrt(N));
const nodeRecords = Array.from({ length: N }, (_, i) => ({
  id: `node-${i}`,
  canvasId: "canvas-1",
  nodeType: "session",
  referencedRecordId: `session-${i}`,
  x: (i % COLS) * 300,
  y: Math.floor(i / COLS) * 220,
  width: 252,
  height: 166,
  content: { title: `Session ${i}`, sub: "Session node", kind: "session" },
  metadata: {
    lastRunAt: "2026-08-22T00:00:00.000Z",
    aiRun: { state: i % 5 === 0 ? "running" : "finished" },
    liveSourceInstanceIds: [`inst-${i}`],
  },
  shapeType: "card",
})) as Parameters<typeof localCanvasModelFromRecords>[0];

const linkRecords = Array.from({ length: LINKS }, (_, i) => ({
  id: `link-${i}`,
  canvasId: "canvas-1",
  from: `node-${i}`,
  to: `node-${(i + 1) % N}`,
  port: i % 2 ? "green" : "blue",
  kind: "spawned",
  style: "solid",
  routing: "arc",
})) as Parameters<typeof localCanvasModelFromRecords>[1];

function buildSnapshot(titleSalt = "") {
  const model = localCanvasModelFromRecords(
    titleSalt
      ? nodeRecords.map((r, i) =>
          i === 0 ? { ...r, content: { ...r.content, title: `Session 0${titleSalt}` } } : r,
        )
      : nodeRecords,
    linkRecords,
    [],
    indexSessionsById(sessions),
    statusMeta,
  );
  const cards = buildCanvasCardModels({
    nodes: model.nodes,
    links: model.links,
    nodePositions: model.nodePos,
    nodeSizes: model.nodeSize,
    colors: {},
    advanced: true,
  });
  // buildCanvasCardModels already attaches the `richCard` back-pointer (see
  // canvas-card-model.ts). This harness used to re-wrap it here, mirroring a
  // `.map` that lived in CanvasWorkspaceView before Phase 1 moved the attachment
  // into the model builder. After that move the re-wrap produced
  // `richCard.richCard`, a shape production never makes — and while richJson was
  // still a shape prop, it doubled the string that reconcile's deep equality
  // walked. Pass the models straight through.
  return buildTldrawCanvasSnapshot(cards, model.links, []);
}

function measure(label: string, iterations: number, fn: (i: number) => void) {
  fn(-1);
  const t0 = performance.now();
  for (let i = 0; i < iterations; i++) fn(i);
  const per = (performance.now() - t0) / iterations;
  log(`${label.padEnd(46)} ${per.toFixed(2)} ms/op`);
  return per;
}

const EMPTY_SET = new Set<TLShapeId>();
const bench = globalThis as typeof globalThis & {
  __editor?: Editor;
  __snapshot?: ReturnType<typeof buildSnapshot>;
  __reconcile?: (snapshot?: ReturnType<typeof buildSnapshot>) => void;
  __buildSnapshot?: typeof buildSnapshot;
  __benchDone?: boolean;
};

function App() {
  const onMount = useCallback((editor: Editor) => {
    bench.__editor = editor;
    const run = async () => {
      log(`N=${N} cards, ${LINKS} links`);
      const snapshot = buildSnapshot();
      bench.__snapshot = snapshot;
      bench.__reconcile = (snap) =>
        reconcileCanvasSnapshot(
          editor,
          snap ?? snapshot,
          true,
          EMPTY_SET,
          EMPTY_SET,
          EMPTY_SET,
          false,
          EMPTY_SET,
        );
      bench.__buildSnapshot = buildSnapshot;

      const t0 = performance.now();
      reconcileCanvasSnapshot(
        editor,
        snapshot,
        true,
        EMPTY_SET,
        EMPTY_SET,
        EMPTY_SET,
        false,
        EMPTY_SET,
      );
      log(
        `initial reconcile (creates all shapes)          ${(performance.now() - t0).toFixed(1)} ms`,
      );
      await new Promise((r) => setTimeout(r, 800));

      editor.zoomToFit();
      await new Promise((r) => setTimeout(r, 800));
      const rendered = document.querySelectorAll('[data-testid="tldraw-canvas-card"]').length;
      const domNodes = document.querySelectorAll(".tl-container *").length;
      log(`cards in DOM after zoomToFit: ${rendered} / ${N}`);
      log(`total DOM nodes inside tl-container: ${domNodes}`);

      // How many store records does an unchanged reconcile actually rewrite?
      {
        const updatedByType: Record<string, number> = {};
        const unsub = editor.store.listen(
          (entry) => {
            for (const [, next] of Object.values(entry.changes.updated)) {
              const t = "type" in next ? next.type : next.typeName;
              updatedByType[t] = (updatedByType[t] ?? 0) + 1;
            }
          },
          { scope: "all" },
        );
        reconcileCanvasSnapshot(
          editor,
          snapshot,
          true,
          EMPTY_SET,
          EMPTY_SET,
          EMPTY_SET,
          false,
          EMPTY_SET,
        );
        unsub();
        log(`records REWRITTEN by an unchanged reconcile:   ${JSON.stringify(updatedByType)}`);
      }

      // Steady-state: identical snapshot, nothing changed. This is what every
      // SSE message_chunk triggers today.
      measure("reconcile, NOTHING changed (per SSE event)", 20, () => {
        reconcileCanvasSnapshot(
          editor,
          snapshot,
          true,
          EMPTY_SET,
          EMPTY_SET,
          EMPTY_SET,
          false,
          EMPTY_SET,
        );
      });

      // Full model rebuild + reconcile, as a React render does.
      measure("rebuild snapshot + reconcile (per render)", 10, () => {
        const s = buildSnapshot();
        reconcileCanvasSnapshot(editor, s, true, EMPTY_SET, EMPTY_SET, EMPTY_SET, false, EMPTY_SET);
      });

      // One card's title actually changed.
      measure("reconcile, ONE card changed", 10, (i) => {
        const s = buildSnapshot(`-${i}`);
        reconcileCanvasSnapshot(editor, s, true, EMPTY_SET, EMPTY_SET, EMPTY_SET, false, EMPTY_SET);
      });

      // Pan cost, measured synchronously (rAF is throttled in a background tab).
      const camera = editor.getCamera();
      const panStep = (i: number) => {
        editor.setCamera({ x: camera.x + ((i % 20) - 10) * 60, y: camera.y, z: camera.z });
        void document.body.offsetHeight; // force style + layout flush
      };
      const panMs = measure("camera pan step + layout flush", 30, panStep);
      log(`  -> implies ~${(1000 / Math.max(panMs, 0.001)).toFixed(0)} fps ceiling from pan alone`);

      const panWithReconcile = measure("pan step with a reconcile in the same frame", 15, (i) => {
        reconcileCanvasSnapshot(
          editor,
          snapshot,
          true,
          EMPTY_SET,
          EMPTY_SET,
          EMPTY_SET,
          false,
          EMPTY_SET,
        );
        panStep(i);
      });
      log(
        `  -> implies ~${(1000 / Math.max(panWithReconcile, 0.001)).toFixed(1)} fps while events stream`,
      );

      // How much of reconcile is the per-shape updateShape churn?
      const t1 = performance.now();
      let n = 0;
      for (const node of snapshot.nodes) {
        editor.updateShape({
          id: ("shape:canvas-" + node.id) as TLShapeId,
          type: "agent-canvas-card",
          props: { w: node.w },
        });
        n++;
      }
      log(
        `${String(n).padStart(3)} x editor.updateShape (no-op)                 ${(performance.now() - t1).toFixed(1)} ms total`,
      );

      const t2 = performance.now();
      editor.updateShapes(
        snapshot.nodes.map((node) => ({
          id: ("shape:canvas-" + node.id) as TLShapeId,
          type: "agent-canvas-card",
          props: { w: node.w },
        })),
      );
      log(
        `  same batched as ONE updateShapes call        ${(performance.now() - t2).toFixed(1)} ms total`,
      );

      const t3 = performance.now();
      for (const node of snapshot.nodes) editor.getShape(("shape:canvas-" + node.id) as TLShapeId);
      log(
        `${String(n).padStart(3)} x editor.getShape                            ${(performance.now() - t3).toFixed(1)} ms total`,
      );

      log("DONE");
      bench.__benchDone = true;
    };
    void run();
  }, []);

  return <Tldraw shapeUtils={shapeUtils} onMount={onMount} />;
}

createRoot(document.getElementById("root")!).render(<App />);
