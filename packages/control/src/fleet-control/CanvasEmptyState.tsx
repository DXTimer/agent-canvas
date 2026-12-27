import { Database, ImagePlus, StickyNote } from "lucide-react";
import { Button } from "@astryxdesign/core/Button";
import { Center } from "@astryxdesign/core/Center";
import { EmptyState } from "@astryxdesign/core/EmptyState";
import { Icon } from "@astryxdesign/core/Icon";
import { HStack } from "@astryxdesign/core/Stack";

/* eslint-disable @typescript-eslint/no-explicit-any */

type CanvasEmptyStateOptions = {
  c: any;
  stop: (event: any) => void;
};

export function CanvasEmptyState({ c, stop }: CanvasEmptyStateOptions) {
  return (
    <Center className="canvas-empty-state-astryx">
      <EmptyState
        title="This canvas is empty"
        description="Add a note, bring in a source, or sketch an image. Connect cards to share context between them."
        actions={
          <HStack className="canvas-empty-state-actions" gap={2} wrap="wrap" hAlign="center">
            <Button
              label="Add a note"
              variant="secondary"
              icon={<Icon icon={StickyNote} size="sm" />}
              onMouseDown={stop}
              onClick={() => c.addChat()}
            />
            <Button
              label="Browse sources"
              variant="secondary"
              icon={<Icon icon={Database} size="sm" />}
              onMouseDown={stop}
              onClick={() => c.manageSources()}
            />
            <Button
              label="Sketch an image"
              variant="secondary"
              icon={<Icon icon={ImagePlus} size="sm" />}
              onMouseDown={stop}
              onClick={() => c.addImage()}
            />
          </HStack>
        }
      />
    </Center>
  );
}
