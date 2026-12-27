import {
  Box,
  Frame,
  Hand,
  ImagePlus,
  LayoutGrid,
  Link2,
  MousePointer2,
  Plus,
  Sliders,
  StickyNote,
} from "lucide-react";
import { useState, type FocusEvent, type ReactNode } from "react";
import { createShapeId, type Editor } from "tldraw";
import { StatusNotice } from "../status/StatusCenter";
import { Button } from "@astryxdesign/core/Button";
import { Divider } from "@astryxdesign/core/Divider";
import { Icon } from "@astryxdesign/core/Icon";
import { IconButton } from "@astryxdesign/core/IconButton";
import { Selector } from "@astryxdesign/core/Selector";
import { HStack } from "@astryxdesign/core/Stack";
import { CanvasSourcePicker } from "./CanvasSourcePicker";
import { POST_IT_COLORS, type TldrawPostItColor } from "./tldraw-post-it";

export type TldrawCanvasControls = {
  advanced: boolean;
  canvasId: string;
  canvasOptions: { id: string; title: string }[];
  storeLoaded: boolean;
  saveError: string;
  placedSourceItemIds: string[];
  onCanvasChange: (event: { target: { value: string } }) => void;
  createCanvas: () => void;
  addWorkspace: (position?: { x: number; y: number }) => void;
  addImage: (position?: { x: number; y: number }) => void;
  placeSource: (sourceItemId: string, position?: { x: number; y: number }) => Promise<void>;
  manageSources: () => void;
  toggleAdvanced: () => void;
  reloadAfterSaveError: () => void;
};

type TldrawCanvasToolbarProps = {
  c: TldrawCanvasControls;
  editor: Editor | null;
  fileImportControls?: ReactNode;
  postItColor: TldrawPostItColor;
  tool: TldrawCanvasTool;
  onPostItColorChange: (color: TldrawPostItColor) => void;
  onToolChange: (tool: TldrawCanvasTool) => void;
};

export type TldrawCanvasTool = "select" | "hand" | "post-it" | "arrow-green" | "arrow-blue";

export function TldrawCanvasToolbar({
  c,
  editor,
  fileImportControls,
  postItColor,
  tool,
  onPostItColorChange,
  onToolChange,
}: TldrawCanvasToolbarProps) {
  const stop = (event: { stopPropagation: () => void }) => event.stopPropagation();
  const createFrame = () => {
    if (!editor) return;
    const center = editor.getViewportPageBounds().center;
    const id = createShapeId();
    editor.createShape({
      id,
      type: "frame",
      x: center.x - 180,
      y: center.y - 140,
      props: { w: 360, h: 280, name: "Frame", color: "grey" },
    });
    onToolChange("select");
    globalThis.requestAnimationFrame(() => editor.select(id));
  };
  return (
    <HStack
      aria-label="tldraw canvas controls"
      className="tldraw-toolbar-astryx"
      gap={1}
      padding={1}
      vAlign="center"
      wrap="wrap"
      onMouseDown={stop}
      onPointerDown={stop}
    >
      <HStack aria-label="Canvas navigation tools" gap={0.5} vAlign="center">
        <IconButton
          label="Select · V"
          tooltip="Select · V"
          variant={tool === "select" ? "primary" : "ghost"}
          icon={<Icon icon={MousePointer2} size="sm" />}
          onClick={() => onToolChange("select")}
          aria-pressed={tool === "select"}
        />
        <IconButton
          label="Hand · H"
          tooltip="Hand · H"
          variant={tool === "hand" ? "primary" : "ghost"}
          icon={<Icon icon={Hand} size="sm" />}
          onClick={() => onToolChange("hand")}
          aria-pressed={tool === "hand"}
        />
      </HStack>

      <Divider orientation="vertical" />
      <HStack aria-label="Canvas management" gap={1} vAlign="center">
        <Selector
          label="Active canvas"
          isLabelHidden
          value={c.canvasId}
          options={c.canvasOptions.map((canvas) => ({ value: canvas.id, label: canvas.title }))}
          onChange={(value) => c.onCanvasChange({ target: { value } })}
          isDisabled={!c.storeLoaded}
          variant="ghost"
          size="sm"
          width={180}
        />
        <IconButton
          label="New canvas"
          tooltip="New canvas"
          variant="ghost"
          icon={<Icon icon={Plus} size="sm" />}
          isDisabled={!c.storeLoaded}
          onClick={c.createCanvas}
        />
      </HStack>

      <Divider orientation="vertical" />
      <IconButton
        label="Fit to screen"
        tooltip="Fit to screen"
        variant="ghost"
        icon={<Icon icon={LayoutGrid} size="sm" />}
        onClick={() => editor?.zoomToFit()}
      />

      <Divider orientation="vertical" />
      <HStack aria-label="Add canvas content" gap={1} vAlign="center" wrap="wrap">
        <PostItControl
          color={postItColor}
          active={tool === "post-it"}
          onColorChange={onPostItColorChange}
          onCreate={() => onToolChange("post-it")}
        />
        <Button
          label="Frame"
          variant="secondary"
          size="sm"
          icon={<Icon icon={Frame} size="sm" />}
          onClick={createFrame}
        />
        <Button
          label="Output"
          tooltip="Connect output with a native tldraw arrow"
          variant={tool === "arrow-green" ? "primary" : "secondary"}
          size="sm"
          icon={<Icon icon={Link2} size="sm" />}
          onClick={() => onToolChange("arrow-green")}
        />
        <Button
          label="Context"
          tooltip="Connect full context with a native tldraw arrow"
          variant={tool === "arrow-blue" ? "primary" : "secondary"}
          size="sm"
          icon={<Icon icon={Link2} size="sm" />}
          onClick={() => onToolChange("arrow-blue")}
        />
        <Button
          label="Workspace"
          tooltip="New semantic workspace"
          variant="secondary"
          size="sm"
          icon={<Icon icon={Box} size="sm" />}
          onClick={() => {
            const center = editor?.getViewportPageBounds().center;
            c.addWorkspace(center ? { x: center.x - 210, y: center.y - 150 } : undefined);
          }}
        />
        <CanvasSourcePicker
          placedSourceItemIds={c.placedSourceItemIds}
          onPlace={(sourceItemId) => {
            const center = editor?.getViewportPageBounds().center;
            return c.placeSource(
              sourceItemId,
              center ? { x: center.x - 150, y: center.y - 66 } : undefined,
            );
          }}
          onManage={c.manageSources}
        />
        <Button
          label="Image"
          tooltip="New image prompt"
          variant="secondary"
          size="sm"
          icon={<Icon icon={ImagePlus} size="sm" />}
          onClick={() => {
            const center = editor?.getViewportPageBounds().center;
            c.addImage(center ? { x: center.x - 150, y: center.y - 100 } : undefined);
          }}
        />
        {fileImportControls}
      </HStack>

      <Divider orientation="vertical" />
      <Button
        label={c.advanced ? "Advanced" : "Simple"}
        tooltip={c.advanced ? "Switch to simple view" : "Show advanced connection details"}
        variant={c.advanced ? "primary" : "secondary"}
        size="sm"
        icon={<Icon icon={Sliders} size="sm" />}
        onClick={c.toggleAdvanced}
        aria-pressed={c.advanced}
      />

      {c.saveError && (
        <StatusNotice
          source="Canvas"
          status="error"
          title="Save paused"
          description={c.saveError}
          endContent={
            <Button
              label="Reload"
              variant="destructive"
              size="sm"
              onClick={c.reloadAfterSaveError}
            />
          }
        />
      )}
    </HStack>
  );
}

function PostItControl({
  active,
  color,
  onColorChange,
  onCreate,
}: {
  active: boolean;
  color: TldrawPostItColor;
  onColorChange: (color: TldrawPostItColor) => void;
  onCreate: () => void;
}) {
  const [open, setOpen] = useState(false);
  const selected = POST_IT_COLORS.find((item) => item.value === color) ?? POST_IT_COLORS[0];
  const closeOnBlur = (event: FocusEvent<HTMLElement>) => {
    if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setOpen(false);
  };
  return (
    <HStack className="tldraw-postit-control-astryx" gap={0.5} vAlign="center" onBlur={closeOnBlur}>
      <Button
        label="Post-it"
        tooltip="Add a post-it · click the canvas to place it"
        variant={active ? "primary" : "secondary"}
        size="sm"
        icon={<Icon icon={StickyNote} size="sm" />}
        onClick={onCreate}
        aria-pressed={active}
      />
      <IconButton
        aria-expanded={open}
        aria-haspopup="menu"
        label={`Post-it color: ${selected.label}`}
        tooltip="Choose post-it color"
        variant="secondary"
        icon={
          <span
            className="tldraw-postit-swatch-astryx"
            style={{ background: `light-dark(${selected.swatch}, ${selected.darkSwatch})` }}
          />
        }
        onClick={() => setOpen((value) => !value)}
      />
      {open && (
        <HStack
          aria-label="Post-it colors"
          className="tldraw-postit-menu-astryx"
          gap={1}
          padding={2}
          role="menu"
          wrap="wrap"
        >
          {POST_IT_COLORS.map((item) => (
            <IconButton
              aria-checked={item.value === color}
              key={item.value}
              label={item.label}
              tooltip={item.label}
              role="menuitemradio"
              variant={item.value === color ? "primary" : "secondary"}
              icon={
                <span
                  className="tldraw-postit-swatch-astryx"
                  style={{ background: `light-dark(${item.swatch}, ${item.darkSwatch})` }}
                />
              }
              onClick={() => {
                onColorChange(item.value);
                setOpen(false);
              }}
            />
          ))}
        </HStack>
      )}
    </HStack>
  );
}
