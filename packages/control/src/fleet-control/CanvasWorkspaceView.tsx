import { lazy, Suspense } from "react";
import { Center } from "@astryxdesign/core/Center";
import { Text } from "@astryxdesign/core/Text";
import { HStack } from "@astryxdesign/core/Stack";
import { CanvasFileImportSurface } from "./CanvasFileImportSurface";

const TldrawCanvasView = lazy(() =>
  import("./TldrawCanvasView").then((module) => ({
    default: module.TldrawCanvasView,
  })),
);

/* eslint-disable @typescript-eslint/no-explicit-any */

type CanvasWorkspaceViewProps = {
  v: any;
  renderDetail: (v: any) => any;
};

export function renderCanvasWorkspaceView({ v, renderDetail }: CanvasWorkspaceViewProps) {
  return (
    <HStack
      className="canvas-workspace-astryx"
      gap={0}
      aria-label="Canvas workspace"
      data-detail-open={v.canvas.detailOpen ? "true" : "false"}
    >
      <CanvasFileImportSurface
        canvasId={v.canvas.canvasId}
        canvasRevision={v.canvas.canvasRevision}
        controlsHidden={v.canvas.detailOpen}
        key={v.canvas.canvasId}
        renderCanvas={({ fileImportControls, onFileImportCanvasControl }) => (
          <Suspense
            fallback={
              <Center className="canvas-workspace-loading">
                <Text type="supporting" color="secondary">
                  Loading the canvas engine…
                </Text>
              </Center>
            }
          >
            <TldrawCanvasView
              advanced={v.canvas.advanced}
              canvasId={v.canvas.canvasId}
              canvasRevision={v.canvas.canvasRevision}
              controls={v.canvas}
              frames={v.canvas.frameRecords}
              fileImportControls={fileImportControls}
              links={v.tldrawLinks}
              nodes={v.canvas.nodes}
              onFileImportCanvasControl={onFileImportCanvasControl}
              onNodeDetailClose={v.canvas.closeDetail}
              onNodeOpen={v.canvas.openDetail}
              storeLoaded={v.canvas.storeLoaded}
            />
          </Suspense>
        )}
      />
      {v.canvas.detailOpen && renderDetail(v)}
    </HStack>
  );
}
