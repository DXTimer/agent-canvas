import { useEffect, useState, type ReactNode } from "react";
import { Dialog, DialogHeader } from "@astryxdesign/core/Dialog";
import { LayoutPanel } from "@astryxdesign/core/Layout";
import { ResizeHandle, useResizable } from "@astryxdesign/core/Resizable";
import { Button } from "@astryxdesign/core/Button";

/** Shared inspector geometry; narrow windows keep the workspace at its full width. */
export function WorkspaceInspector({
  id,
  title,
  onClose,
  children,
}: {
  id: string;
  title: string;
  onClose?: () => void;
  children: ReactNode;
}) {
  const [narrow, setNarrow] = useState(
    () => typeof window !== "undefined" && window.matchMedia("(max-width: 1023px)").matches,
  );
  const [overlayOpen, setOverlayOpen] = useState(Boolean(onClose));
  const panel = useResizable({
    defaultSize: 400,
    minSizePx: 320,
    maxSizePx: 640,
    collapsible: true,
    autoSaveId: `agent-canvas-inspector-${id}`,
  });
  useEffect(() => {
    const query = window.matchMedia("(max-width: 1023px)");
    const changed = () => setNarrow(query.matches);
    query.addEventListener("change", changed);
    return () => query.removeEventListener("change", changed);
  }, []);
  if (narrow)
    return (
      <>
        <Button
          label={`Show ${title.toLowerCase()}`}
          variant="secondary"
          onClick={() => setOverlayOpen(true)}
        />
        <Dialog
          isOpen={overlayOpen}
          width={400}
          maxHeight="90vh"
          onOpenChange={(open) => {
            setOverlayOpen(open);
            if (!open) onClose?.();
          }}
        >
          <DialogHeader
            title={title}
            onOpenChange={(open) => {
              setOverlayOpen(open);
              if (!open) onClose?.();
            }}
          />
          {children}
        </Dialog>
      </>
    );
  return (
    <>
      <ResizeHandle
        resizable={panel.props}
        isReversed
        hasDivider
        label={`Resize ${title.toLowerCase()}`}
      />
      <LayoutPanel
        width={panel.size}
        padding={0}
        label={title}
        inert={panel.isCollapsed}
        aria-hidden={panel.isCollapsed}
      >
        {children}
      </LayoutPanel>
      {panel.isCollapsed && (
        <Button label={`Show ${title.toLowerCase()}`} variant="ghost" onClick={panel.expand} />
      )}
    </>
  );
}
