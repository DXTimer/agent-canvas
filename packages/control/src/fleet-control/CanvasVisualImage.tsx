import type { SyntheticEvent } from "react";
import { Button } from "@astryxdesign/core/Button";
import { Card } from "@astryxdesign/core/Card";
import { Center } from "@astryxdesign/core/Center";
import { HStack, StackItem } from "@astryxdesign/core/Stack";
import { Text } from "@astryxdesign/core/Text";

type CanvasVisualImageProps = {
  active: boolean;
  alt: string;
  height: number;
  onNaturalSize?: (width: number, height: number) => void;
  onEdit?: () => void;
  src: string;
  title: string;
  width: number;
};

export function CanvasVisualImage({
  active,
  alt,
  height,
  onNaturalSize,
  onEdit,
  src,
  title,
  width,
}: CanvasVisualImageProps) {
  const handleLoad = (event: SyntheticEvent<HTMLImageElement>) => {
    const image = event.currentTarget;
    if (image.naturalWidth > 0 && image.naturalHeight > 0) {
      onNaturalSize?.(image.naturalWidth, image.naturalHeight);
    }
  };

  return (
    <Card
      className={`canvas-visual-image-astryx${active ? " canvas-media-active-astryx" : ""}`}
      data-testid="canvas-visual-image"
      padding={0}
    >
      {src ? (
        <img
          alt={alt}
          draggable={false}
          height={height}
          onLoad={handleLoad}
          src={src}
          style={{
            width: "100%",
            height: "100%",
            display: "block",
            objectFit: "contain",
            background: "#09090b",
          }}
          width={width}
        />
      ) : (
        <Center className="canvas-media-empty-astryx">
          <Text type="supporting" color="secondary">
            Preview unavailable
          </Text>
        </Center>
      )}
      <HStack
        aria-hidden={!active}
        className="canvas-media-caption-astryx"
        gap={2}
        style={{ opacity: active ? 1 : 0 }}
        vAlign="center"
      >
        <Text className="canvas-media-title-astryx" type="supporting" weight="semibold">
          {title}
        </Text>
        <StackItem size="fill" />
        {active && onEdit ? (
          <Button
            aria-label={`Edit ${title}`}
            data-testid="canvas-visual-image-edit"
            label="Edit"
            onClick={(event) => {
              event.stopPropagation();
              onEdit();
            }}
            onMouseDown={(event) => event.stopPropagation()}
            onPointerDown={(event) => event.stopPropagation()}
            size="sm"
            variant="secondary"
          />
        ) : null}
      </HStack>
    </Card>
  );
}
