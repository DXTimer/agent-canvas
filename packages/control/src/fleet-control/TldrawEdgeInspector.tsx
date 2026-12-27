import { X, Trash2 } from "lucide-react";
import { Button } from "@astryxdesign/core/Button";
import { Icon } from "@astryxdesign/core/Icon";
import { IconButton } from "@astryxdesign/core/IconButton";
import { SegmentedControl, SegmentedControlItem } from "@astryxdesign/core/SegmentedControl";
import { HStack, StackItem, VStack } from "@astryxdesign/core/Stack";
import { Heading, Text } from "@astryxdesign/core/Text";

import type { TldrawCanvasLinkSnapshot } from "./tldraw-canvas-model";

export function TldrawEdgeInspector({
  link,
  onChange,
  onClose,
  onDelete,
}: {
  link: TldrawCanvasLinkSnapshot;
  onChange: (appearance: Partial<Pick<TldrawCanvasLinkSnapshot, "style" | "routing">>) => void;
  onClose: () => void;
  onDelete: () => void;
}) {
  const options = <T extends string>(
    label: string,
    values: { value: T; label: string }[],
    current: T,
    select: (value: T) => void,
  ) => (
    <SegmentedControl label={label} value={current} onChange={(value) => select(value as T)}>
      {values.map((option) => (
        <SegmentedControlItem key={option.value} value={option.value} label={option.label} />
      ))}
    </SegmentedControl>
  );
  return (
    <aside
      aria-label="Connection controls"
      className="tldraw-edge-inspector-astryx"
      onMouseDown={(event) => event.stopPropagation()}
      onPointerDown={(event) => event.stopPropagation()}
    >
      <VStack gap={3}>
        <HStack gap={2} vAlign="start">
          <VStack gap={0.5}>
            <Heading level={4}>Connection</Heading>
            <Text
              className="tldraw-edge-inspector-label-astryx"
              color="secondary"
              type="supporting"
            >
              {link.label}
            </Text>
          </VStack>
          <StackItem size="fill" />
          <IconButton
            icon={<Icon icon={X} size="sm" />}
            label="Close connection controls"
            onClick={onClose}
            size="sm"
            tooltip="Close"
            variant="ghost"
          />
        </HStack>
        {options(
          "Routing",
          [
            { value: "arc", label: "Arc" },
            { value: "straight", label: "Straight" },
            { value: "elbow", label: "Elbow" },
          ],
          link.routing,
          (routing) => onChange({ routing }),
        )}
        {options(
          "Line style",
          [
            { value: "solid", label: "Solid" },
            { value: "dashed", label: "Dashed" },
            { value: "dotted", label: "Dotted" },
          ],
          link.style,
          (style) => onChange({ style }),
        )}
        <Button
          icon={<Icon icon={Trash2} size="sm" />}
          label="Delete connection"
          onClick={onDelete}
          variant="destructive"
        />
      </VStack>
    </aside>
  );
}
