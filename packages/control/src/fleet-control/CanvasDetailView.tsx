import { useRef, useState } from "react";

import { Dialog } from "@astryxdesign/core/Dialog";
import { WorkspaceInspector } from "./WorkspaceInspector";
import { VStack } from "@astryxdesign/core/Stack";
import { CanvasDetailContent } from "./CanvasDetailContent";
import { CanvasDetailFooter } from "./CanvasDetailFooter";
import { CanvasDetailHeader } from "./CanvasDetailHeader";

/* eslint-disable @typescript-eslint/no-explicit-any */

export function renderCanvasDetailView(v: any) {
  return <CanvasDetailView key={v.canvas.detail.title} v={v} />;
}

function CanvasDetailView({ v }: { v: any }) {
  const d = v.canvas.detail;
  const [focusMode, setFocusMode] = useState(false);
  const focusButtonRef = useRef<HTMLButtonElement>(null);
  const canFocus = Boolean(d.harnessOutput);

  const returnToPanel = () => {
    setFocusMode(false);
    requestAnimationFrame(() => focusButtonRef.current?.focus());
  };
  const closeDetail = () => {
    setFocusMode(false);
    v.canvas.closeDetail();
  };
  const content = (
    <>
      <CanvasDetailHeader
        detail={d}
        closeDetail={closeDetail}
        focusMode={focusMode}
        canFocus={canFocus}
        toggleFocus={focusMode ? returnToPanel : () => setFocusMode(true)}
        focusButtonRef={focusButtonRef}
      />
      <CanvasDetailContent detail={d} focusMode={focusMode} />
      <CanvasDetailFooter detail={d} focusMode={focusMode} />
    </>
  );

  if (focusMode) {
    return (
      <Dialog
        isOpen
        onOpenChange={(open) => !open && returnToPanel()}
        width={1120}
        maxHeight="90vh"
        purpose="form"
        aria-label={`${d.title} focused reader`}
      >
        <VStack
          className="canvas-detail-focus-astryx"
          data-canvas-wheel-boundary="detail"
          onMouseDown={v.stop}
        >
          {content}
        </VStack>
      </Dialog>
    );
  }

  return (
    <WorkspaceInspector id="canvas-object" title={`${d.title} details`} onClose={closeDetail}>
      <VStack height="100%" gap={0} data-canvas-wheel-boundary="detail" onMouseDown={v.stop}>
        {content}
      </VStack>
    </WorkspaceInspector>
  );
}
