import { useCallback, type ReactNode } from "react";
import { Dialog, DialogHeader } from "@astryxdesign/core/Dialog";
import { Layout, LayoutContent } from "@astryxdesign/core/Layout";
import { useFocusTrap } from "@astryxdesign/core/hooks";

export function WorkHeaderDialog({
  title,
  isOpen,
  onOpenChange,
  children,
}: {
  title: string;
  isOpen: boolean;
  onOpenChange: (open: boolean) => void;
  children: ReactNode;
}) {
  const close = useCallback(() => onOpenChange(false), [onOpenChange]);
  const { containerRef } = useFocusTrap({ isActive: isOpen, onEscape: close });
  return (
    <Dialog
      ref={(node) => {
        containerRef.current = node;
      }}
      aria-label={title}
      isOpen={isOpen}
      inert={!isOpen}
      onOpenChange={onOpenChange}
      purpose="form"
      width="min(90vw, calc(var(--spacing-10) * 14))"
      maxHeight="90dvh"
      padding={4}
    >
      <Layout
        header={<DialogHeader title={title} onOpenChange={onOpenChange} />}
        content={<LayoutContent padding={4}>{children}</LayoutContent>}
      />
    </Dialog>
  );
}
