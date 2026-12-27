// @refresh reset
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  ArrowRight,
  Check,
  Crop,
  Eraser,
  FlipHorizontal2,
  FlipVertical2,
  Highlighter,
  Maximize2,
  Minus,
  MousePointer2,
  Pencil,
  Redo2,
  RotateCcw,
  RotateCw,
  ScanLine,
  Shapes,
  Type,
  Undo2,
  ZoomIn,
  ZoomOut,
  type LucideIcon,
} from "lucide-react";
import { AlertDialog } from "@astryxdesign/core/AlertDialog";
import { Banner } from "@astryxdesign/core/Banner";
import { Button } from "@astryxdesign/core/Button";
import { Icon } from "@astryxdesign/core/Icon";
import { IconButton } from "@astryxdesign/core/IconButton";
import { Selector } from "@astryxdesign/core/Selector";
import { HStack, StackItem, VStack } from "@astryxdesign/core/Stack";
import { StatusDot } from "@astryxdesign/core/StatusDot";
import { Heading, Text } from "@astryxdesign/core/Text";
import { useTheme } from "@astryxdesign/core/theme";
import {
  Box,
  DefaultColorStyle,
  DefaultDashStyle,
  DefaultFillStyle,
  DefaultFontStyle,
  DefaultSizeStyle,
  DefaultTextAlignStyle,
  GeoShapeGeoStyle,
  Tldraw,
  type Editor,
  type TLAssetId,
  type TLArrowBinding,
  type TLComponents,
  type TLImageAsset,
  type TLImageShape,
  type TLShape,
  type TLShapeId,
} from "tldraw";
import "tldraw/tldraw.css";
import "./image-editor.css";

import {
  IMAGE_EDITOR_SOURCE_SHAPE_ID,
  IMAGE_EDITOR_REDACTION_STYLE,
  assertPngGeometry,
  buildImageEditorDocument,
  imageEditorSourceWarning,
  imageEditorDocumentToTldraw,
  imageEditorExportGeometry,
  imageEditorToolForShortcut,
  imageEditorToolFromTldraw,
  imageEditorVisibleStyleControls,
  isManagedImageEditorSourceShape,
  sanitizeImageEditorDocument,
  validateImageEditorSource,
  type ImageEditorDocument,
  type ImageEditorSaveResult,
  type ImageEditorSource,
  type ImageEditorTool,
} from "./image-editor-model";

const SOURCE_ASSET_ID = "asset:agent-canvas-image-editor-source" as TLAssetId;
const SOURCE_SHAPE_ID = IMAGE_EDITOR_SOURCE_SHAPE_ID as TLShapeId;
const ALLOWED_EDITOR_SHAPES = new Set(["arrow", "draw", "geo", "highlight", "line", "text"]);

const IMAGE_EDITOR_COMPONENTS: TLComponents = {
  ActionsMenu: null,
  ContextMenu: null,
  DebugMenu: null,
  DebugPanel: null,
  Dialogs: null,
  HelpMenu: null,
  HelperButtons: null,
  ImageToolbar: null,
  KeyboardShortcutsDialog: null,
  MainMenu: null,
  MenuPanel: null,
  Minimap: null,
  NavigationPanel: null,
  PageMenu: null,
  QuickActions: null,
  RichTextToolbar: null,
  SharePanel: null,
  StylePanel: null,
  Toolbar: null,
  TopPanel: null,
  VideoToolbar: null,
  ZoomMenu: null,
};

const EDITOR_TOOLS: readonly {
  value: ImageEditorTool;
  label: string;
  shortcut: string;
  Icon: LucideIcon;
}[] = [
  { value: "select", label: "Select", shortcut: "V", Icon: MousePointer2 },
  { value: "draw", label: "Draw", shortcut: "D", Icon: Pencil },
  { value: "highlight", label: "Highlight", shortcut: "H", Icon: Highlighter },
  { value: "arrow", label: "Arrow", shortcut: "A", Icon: ArrowRight },
  { value: "line", label: "Line", shortcut: "L", Icon: Minus },
  { value: "geo", label: "Shape", shortcut: "S", Icon: Shapes },
  { value: "text", label: "Text", shortcut: "T", Icon: Type },
  { value: "redact", label: "Visual redact", shortcut: "R", Icon: ScanLine },
  { value: "eraser", label: "Eraser", shortcut: "E", Icon: Eraser },
];

export type ImageEditorModalProps = {
  source: ImageEditorSource;
  initialDocument?: ImageEditorDocument | null;
  /** Called only after source-geometry PNG verification and strict document sanitization. */
  onSave: (result: ImageEditorSaveResult) => void | Promise<void>;
  /** Optional conflict fallback; shown only when the primary save rejects as a conflict. */
  onSaveAsCopy?: (result: ImageEditorSaveResult) => void | Promise<void>;
  isSaveConflict?: (error: unknown) => boolean;
  onDiscard: () => void;
  onError?: (error: Error) => void;
  title?: string;
  saveLabel?: string;
};

/**
 * An isolated, in-memory editor. Render conditionally; unmounting is the close operation.
 * It intentionally has no persistenceKey and accepts no external asset/content callbacks.
 */
export function ImageEditorModal({
  source,
  initialDocument,
  onSave,
  onSaveAsCopy,
  isSaveConflict = defaultIsSaveConflict,
  onDiscard,
  onError,
  title = "Edit image",
  saveLabel = "Save new version",
}: ImageEditorModalProps) {
  const { mode: appearanceMode } = useTheme();
  const dialogRef = useRef<HTMLDivElement>(null);
  const initialFocusRef = useRef<HTMLButtonElement>(null);
  const editorRef = useRef<Editor | null>(null);
  const allowSourceTransformRef = useRef(false);
  const pendingSaveResultRef = useRef<ImageEditorSaveResult | null>(null);
  const listenerCleanupRef = useRef<(() => void) | null>(null);
  const [sourceReady, setSourceReady] = useState(false);
  const [error, setError] = useState("");
  const [editor, setEditor] = useState<Editor | null>(null);
  const [tool, setTool] = useState<ImageEditorTool>("select");
  const [color, setColor] = useState<"black" | "red" | "blue" | "green" | "yellow" | "white">(
    "black",
  );
  const [size, setSize] = useState<"s" | "m" | "l" | "xl">("m");
  const [fill, setFill] = useState<"none" | "solid">("none");
  const [geo, setGeo] = useState<"rectangle" | "ellipse">("rectangle");
  const [dash, setDash] = useState<"solid" | "dashed" | "dotted">("solid");
  const [font, setFont] = useState<"sans" | "serif" | "mono">("sans");
  const [textAlign, setTextAlign] = useState<"start" | "middle" | "end">("start");
  const [dirty, setDirty] = useState(false);
  const [historyRevision, setHistoryRevision] = useState(0);
  const [saving, setSaving] = useState(false);
  const [saveConflict, setSaveConflict] = useState(false);
  const [confirmDiscard, setConfirmDiscard] = useState(false);
  const sourceError = useMemo(() => validateImageEditorSource(source), [source]);
  const warning = useMemo(() => imageEditorSourceWarning(source), [source]);
  const visibleStyleControls = useMemo(
    () => new Set(imageEditorVisibleStyleControls(tool)),
    [tool],
  );
  const tldrawLicenseKey = import.meta.env.VITE_TLDRAW_LICENSE_KEY?.trim();

  const reportError = useCallback(
    (value: unknown) => {
      const next = value instanceof Error ? value : new Error(String(value));
      setError(next.message);
      onError?.(next);
    },
    [onError],
  );

  useEffect(() => {
    if (sourceError) {
      setError(sourceError);
      return;
    }
    let cancelled = false;
    setSourceReady(false);
    void (async () => {
      try {
        await validateRasterContainer(source.blob, source.mimeType);
        const { width, height } = await decodeRasterGeometry(source.sourceUrl);
        if (cancelled) return;
        if (width !== source.width || height !== source.height) {
          reportError(
            new Error(
              `Managed image geometry mismatch: expected ${source.width}×${source.height}, decoded ${width}×${height}.`,
            ),
          );
          return;
        }
        setSourceReady(true);
      } catch (value) {
        if (!cancelled) reportError(value);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [reportError, source, sourceError]);

  useEffect(() => {
    const previousFocus =
      document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const previousOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    const focusTimer = globalThis.setTimeout(() => initialFocusRef.current?.focus(), 0);
    return () => {
      globalThis.clearTimeout(focusTimer);
      document.body.style.overflow = previousOverflow;
      previousFocus?.focus();
      listenerCleanupRef.current?.();
      listenerCleanupRef.current = null;
      editorRef.current = null;
    };
  }, []);

  const requestClose = useCallback(() => {
    if (saving) return;
    if (dirty) {
      setConfirmDiscard(true);
      return;
    }
    onDiscard();
  }, [dirty, onDiscard, saving]);

  const undo = useCallback(() => {
    if (!editorRef.current) return;
    allowSourceTransformRef.current = true;
    try {
      editorRef.current.undo();
    } finally {
      allowSourceTransformRef.current = false;
    }
    setDirty(editorRef.current.getCanUndo());
    setHistoryRevision((value) => value + 1);
  }, []);

  const redo = useCallback(() => {
    if (!editorRef.current) return;
    allowSourceTransformRef.current = true;
    try {
      editorRef.current.redo();
    } finally {
      allowSourceTransformRef.current = false;
    }
    setDirty(true);
    setHistoryRevision((value) => value + 1);
  }, []);

  const chooseTool = useCallback(
    (nextTool: ImageEditorTool) => {
      if (!editor) return;
      if (nextTool === "redact") {
        editor.setStyleForNextShapes(GeoShapeGeoStyle, IMAGE_EDITOR_REDACTION_STYLE.geo);
        editor.setStyleForNextShapes(DefaultFillStyle, IMAGE_EDITOR_REDACTION_STYLE.fill);
        editor.setStyleForNextShapes(DefaultColorStyle, IMAGE_EDITOR_REDACTION_STYLE.color);
        editor.setOpacityForNextShapes(1);
        editor.setCurrentTool("geo");
      } else {
        if (["draw", "highlight", "arrow", "line", "geo", "text"].includes(nextTool)) {
          editor.setStyleForNextShapes(DefaultColorStyle, color);
          editor.setStyleForNextShapes(DefaultSizeStyle, size);
          editor.setOpacityForNextShapes(1);
        }
        if (nextTool === "arrow" || nextTool === "line" || nextTool === "geo") {
          editor.setStyleForNextShapes(DefaultDashStyle, dash);
        }
        if (nextTool === "geo") {
          editor.setStyleForNextShapes(GeoShapeGeoStyle, geo);
          editor.setStyleForNextShapes(DefaultFillStyle, fill);
        }
        if (nextTool === "text") {
          editor.setStyleForNextShapes(DefaultFontStyle, font);
          editor.setStyleForNextShapes(DefaultTextAlignStyle, textAlign);
        }
        editor.setCurrentTool(nextTool);
      }
      setTool(nextTool);
    },
    [color, dash, editor, fill, font, geo, size, textAlign],
  );

  const onKeyDownCapture = useCallback(
    (event: React.KeyboardEvent<HTMLDivElement>) => {
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        if (confirmDiscard) setConfirmDiscard(false);
        else requestClose();
        return;
      }
      if (event.key === "Tab") {
        if (!confirmDiscard) trapDialogFocus(event, dialogRef.current);
        return;
      }
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "z") {
        event.preventDefault();
        event.stopPropagation();
        if (event.shiftKey) redo();
        else undo();
        return;
      }
      if (
        (event.metaKey || event.ctrlKey) &&
        ["c", "d", "v", "x"].includes(event.key.toLowerCase())
      ) {
        event.preventDefault();
        event.stopPropagation();
        return;
      }
      const target = event.target as HTMLElement;
      if (target.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(target.tagName)) return;
      const shortcutTool =
        !event.metaKey && !event.ctrlKey && !event.altKey
          ? imageEditorToolForShortcut(event.key)
          : null;
      if (shortcutTool) {
        event.preventDefault();
        event.stopPropagation();
        chooseTool(shortcutTool);
        return;
      }
      // Block tldraw's remaining tool/import shortcuts outside editable fields.
      if (!event.metaKey && !event.ctrlKey && !event.altKey && event.key.length === 1) {
        event.preventDefault();
        event.stopPropagation();
      }
    },
    [chooseTool, confirmDiscard, redo, requestClose, undo],
  );

  const blockExternalContent = useCallback((event: React.SyntheticEvent) => {
    event.preventDefault();
    event.stopPropagation();
  }, []);

  const onPasteCapture = useCallback((event: React.ClipboardEvent<HTMLDivElement>) => {
    const target = event.target as HTMLElement;
    const hasFiles = event.clipboardData.files.length > 0;
    const plainText = event.clipboardData.getData("text/plain");
    // Plain text is safe only while the native text editor owns the contenteditable target.
    if (target.isContentEditable && !hasFiles && plainText) return;
    event.preventDefault();
    event.stopPropagation();
  }, []);

  const mountEditor = useCallback(
    (mountedEditor: Editor) => {
      editorRef.current = mountedEditor;
      setEditor(mountedEditor);
      try {
        const sanitizedInitial = initialDocument
          ? sanitizeImageEditorDocument(initialDocument, source)
          : null;
        if (initialDocument && !sanitizedInitial) {
          throw new Error("The saved image edit document is invalid or belongs to another source.");
        }
        const asset: TLImageAsset = {
          id: SOURCE_ASSET_ID,
          typeName: "asset",
          type: "image",
          meta: {},
          props: {
            w: source.width,
            h: source.height,
            name: source.name.slice(0, 512),
            isAnimated: source.isAnimated,
            mimeType: source.mimeType,
            src: source.sourceUrl,
            fileSize: source.blob.size,
            pixelRatio: 1,
          },
        };
        mountedEditor.createAssets([asset]);
        replaceEditorDocument(mountedEditor, source, sanitizedInitial);
        const removeDeleteGuard = mountedEditor.sideEffects.registerBeforeDeleteHandler(
          "shape",
          (shape, changeSource) =>
            changeSource === "user" && isManagedImageEditorSourceShape(shape.id)
              ? false
              : undefined,
        );
        const removeChangeGuard = mountedEditor.sideEffects.registerBeforeChangeHandler(
          "shape",
          (previous, next, changeSource) => {
            if (
              changeSource !== "user" ||
              previous.id !== SOURCE_SHAPE_ID ||
              allowSourceTransformRef.current ||
              mountedEditor.getCroppingShapeId() === SOURCE_SHAPE_ID
            ) {
              return next;
            }
            return previous;
          },
        );
        const removeUnsupportedShape = mountedEditor.sideEffects.registerAfterCreateHandler(
          "shape",
          (shape, changeSource) => {
            if (
              changeSource === "user" &&
              (shape.type === "image" || !ALLOWED_EDITOR_SHAPES.has(shape.type))
            ) {
              mountedEditor.deleteShape(shape.id);
            }
          },
        );
        for (const contentType of [
          "embed",
          "excalidraw",
          "files",
          "file-replace",
          "svg-text",
          "text",
          "tldraw",
          "url",
        ] as const) {
          mountedEditor.registerExternalContentHandler(contentType, null);
        }
        mountedEditor.clearHistory();
        mountedEditor.setCurrentTool("select");
        mountedEditor.zoomToBounds(
          new Box(
            0,
            0,
            sanitizedInitial?.canvas.width ?? source.width,
            sanitizedInitial?.canvas.height ?? source.height,
          ),
          {
            immediate: true,
            inset: 48,
          },
        );
        listenerCleanupRef.current?.();
        let toolSyncTimer: ReturnType<typeof globalThis.setTimeout> | null = null;
        const removeStoreListener = mountedEditor.store.listen(
          () => {
            setDirty(true);
            pendingSaveResultRef.current = null;
            setSaveConflict(false);
            setHistoryRevision((value) => value + 1);
            if (toolSyncTimer !== null) globalThis.clearTimeout(toolSyncTimer);
            toolSyncTimer = globalThis.setTimeout(() => {
              setTool((currentTool) =>
                imageEditorToolFromTldraw(mountedEditor.getCurrentToolId(), currentTool),
              );
              toolSyncTimer = null;
            }, 0);
          },
          { scope: "document", source: "user" },
        );
        listenerCleanupRef.current = () => {
          if (toolSyncTimer !== null) globalThis.clearTimeout(toolSyncTimer);
          removeStoreListener();
          removeDeleteGuard();
          removeChangeGuard();
          removeUnsupportedShape();
        };
      } catch (mountError) {
        reportError(mountError);
      }
    },
    [initialDocument, reportError, source],
  );

  const transformSource = useCallback(
    (operation: "crop" | "rotate" | "flip-horizontal" | "flip-vertical") => {
      if (!editor) return;
      editor.select(SOURCE_SHAPE_ID);
      if (operation === "crop") {
        if (editor.canCropShape(SOURCE_SHAPE_ID)) editor.setCroppingShape(SOURCE_SHAPE_ID);
      } else if (operation === "rotate") {
        allowSourceTransformRef.current = true;
        try {
          editor.rotateShapesBy([SOURCE_SHAPE_ID], Math.PI / 2);
        } finally {
          allowSourceTransformRef.current = false;
        }
      } else {
        allowSourceTransformRef.current = true;
        try {
          editor.flipShapes(
            [SOURCE_SHAPE_ID],
            operation === "flip-horizontal" ? "horizontal" : "vertical",
          );
        } finally {
          allowSourceTransformRef.current = false;
        }
      }
      setTool("select");
      editor.setCurrentTool("select");
    },
    [editor],
  );

  const reset = useCallback(() => {
    if (!editor) return;
    const sanitizedInitial = initialDocument
      ? sanitizeImageEditorDocument(initialDocument, source)
      : null;
    replaceEditorDocument(editor, source, sanitizedInitial);
    editor.clearHistory();
    editor.setCurrentTool("select");
    editor.zoomToBounds(
      new Box(
        0,
        0,
        sanitizedInitial?.canvas.width ?? source.width,
        sanitizedInitial?.canvas.height ?? source.height,
      ),
      { immediate: true, inset: 48 },
    );
    setTool("select");
    setDirty(false);
    pendingSaveResultRef.current = null;
    setSaveConflict(false);
    setHistoryRevision((value) => value + 1);
  }, [editor, initialDocument, source]);

  const renderSaveResult = useCallback(async () => {
    if (!editor) throw new Error("The image editor is not ready.");
    if (pendingSaveResultRef.current) return pendingSaveResultRef.current;
    editor.complete();
    const shapes = editor.getCurrentPageShapes();
    const sourceShape = editor.getShape<TLImageShape>(SOURCE_SHAPE_ID);
    if (!sourceShape) throw new Error("The managed source image is missing.");
    const geometry = imageEditorExportGeometry({
      x: sourceShape.x,
      y: sourceShape.y,
      width: sourceShape.props.w,
      height: sourceShape.props.h,
      rotation: sourceShape.rotation,
    });
    const exported = await editor.toImage(shapes, {
      bounds: new Box(
        geometry.bounds.x,
        geometry.bounds.y,
        geometry.bounds.width,
        geometry.bounds.height,
      ),
      padding: 0,
      pixelRatio: 1,
      format: "png",
      background: false,
      darkMode: false,
    });
    if (exported.width !== geometry.width || exported.height !== geometry.height) {
      throw new Error(
        `Export geometry mismatch: expected ${geometry.width}×${geometry.height}, received ${exported.width}×${exported.height}.`,
      );
    }
    await assertPngGeometry(exported.blob, geometry.width, geometry.height);
    const arrowBindings = shapes.flatMap((shape) =>
      shape.type === "arrow" ? editor.getBindingsFromShape<TLArrowBinding>(shape, "arrow") : [],
    );
    const document = buildImageEditorDocument(source, editor, shapes, arrowBindings, geometry);
    const result = {
      blob: exported.blob,
      width: exported.width,
      height: exported.height,
      document,
    };
    pendingSaveResultRef.current = result;
    return result;
  }, [editor, source]);

  const save = useCallback(async () => {
    if (!editor || saving) return;
    setSaving(true);
    setError("");
    setSaveConflict(false);
    try {
      const result = await renderSaveResult();
      await onSave(result);
      setDirty(false);
    } catch (saveError) {
      setSaveConflict(Boolean(onSaveAsCopy && isSaveConflict(saveError)));
      reportError(saveError);
    } finally {
      setSaving(false);
    }
  }, [editor, isSaveConflict, onSave, onSaveAsCopy, renderSaveResult, reportError, saving]);

  const saveAsCopy = useCallback(async () => {
    if (!onSaveAsCopy || saving) return;
    setSaving(true);
    setError("");
    try {
      const result = await renderSaveResult();
      await onSaveAsCopy(result);
      setDirty(false);
      setSaveConflict(false);
    } catch (saveError) {
      reportError(saveError);
    } finally {
      setSaving(false);
    }
  }, [onSaveAsCopy, renderSaveResult, reportError, saving]);

  const canUndo = Boolean(editor?.getCanUndo());
  const canRedo = Boolean(editor?.getCanRedo());
  void historyRevision;

  return (
    <VStack
      ref={dialogRef}
      className="image-editor-modal"
      gap={0}
      role="dialog"
      aria-modal="true"
      aria-labelledby="image-editor-title"
      onKeyDownCapture={onKeyDownCapture}
      onDropCapture={blockExternalContent}
      onDragOverCapture={blockExternalContent}
      onPasteCapture={onPasteCapture}
    >
      <HStack as="header" className="image-editor-header" gap={3} vAlign="center">
        <VStack gap={1}>
          <Heading id="image-editor-title" level={2}>
            {title}
          </Heading>
          <HStack aria-live="polite" gap={1} vAlign="center">
            <StatusDot
              label={dirty ? "Unsaved changes" : "No unsaved changes"}
              variant={dirty ? "warning" : "success"}
            />
            <Text type="supporting" color="secondary">
              {dirty ? "Unsaved changes" : "All changes saved"}
            </Text>
          </HStack>
        </VStack>
        <StackItem size="fill" />
        <HStack gap={2} wrap="wrap">
          <Button
            ref={initialFocusRef}
            label="Close"
            onClick={requestClose}
            isDisabled={saving}
            variant="secondary"
          />
          <Button
            label={saving ? "Saving…" : saveLabel}
            onClick={() => void save()}
            isDisabled={!editor || saving}
            isLoading={saving}
            variant="primary"
          />
          {saveConflict ? (
            <Button
              label="Save edited copy"
              onClick={() => void saveAsCopy()}
              isDisabled={saving}
              variant="secondary"
            />
          ) : null}
        </HStack>
      </HStack>

      <VStack className="image-editor-notices-astryx" gap={2}>
        {warning.message ? (
          <Banner status="warning" title="Source warning" description={warning.message} />
        ) : null}
        <Banner
          status="info"
          title="Visual redaction"
          description="Redaction hides pixels in the saved image; managed originals and edit history remain available."
        />
        {error ? <Banner status="error" title="Image editor error" description={error} /> : null}
      </VStack>

      <HStack
        className="image-editor-toolbar"
        role="toolbar"
        aria-label="Image editing tools"
        gap={2}
        vAlign="center"
      >
        <HStack className="image-editor-toolbar-group" gap={1} vAlign="center">
          {EDITOR_TOOLS.map(({ value, label, shortcut, Icon: ToolIcon }) => (
            <IconButton
              key={value}
              aria-pressed={tool === value}
              icon={<Icon icon={ToolIcon} size="sm" />}
              isDisabled={!editor || saving}
              label={`${label} tool (${shortcut})`}
              onClick={() => chooseTool(value)}
              tooltip={`${label} (${shortcut})`}
              variant={tool === value ? "primary" : "ghost"}
            />
          ))}
        </HStack>
        {visibleStyleControls.size > 0 ? (
          <HStack
            className="image-editor-toolbar-group image-editor-style-controls"
            aria-label="Tool options"
            gap={2}
            vAlign="end"
          >
            {visibleStyleControls.has("color") ? (
              <VStack className="image-editor-color-control" gap={1}>
                <Text type="supporting" color="secondary">
                  Color
                </Text>
                <HStack className="image-editor-swatches" gap={1} vAlign="center">
                  {(["black", "red", "blue", "green", "yellow", "white"] as const).map((value) => (
                    <IconButton
                      key={value}
                      className={`image-editor-swatch image-editor-swatch-${value}`}
                      aria-pressed={color === value}
                      icon={color === value ? <Icon icon={Check} size="sm" /> : <span />}
                      isDisabled={!editor || saving}
                      label={`${value} color`}
                      onClick={() => {
                        setColor(value);
                        editor?.setStyleForNextShapes(DefaultColorStyle, value);
                        editor?.setStyleForSelectedShapes(DefaultColorStyle, value);
                      }}
                      tooltip={value[0].toUpperCase() + value.slice(1)}
                      variant="ghost"
                    />
                  ))}
                </HStack>
              </VStack>
            ) : null}
            {visibleStyleControls.has("size") ? (
              <Selector
                label="Size"
                value={size}
                isDisabled={!editor || saving}
                options={[
                  { value: "s", label: "Small" },
                  { value: "m", label: "Medium" },
                  { value: "l", label: "Large" },
                  { value: "xl", label: "Extra large" },
                ]}
                onChange={(nextValue) => {
                  const value = nextValue as typeof size;
                  setSize(value);
                  editor?.setStyleForNextShapes(DefaultSizeStyle, value);
                  editor?.setStyleForSelectedShapes(DefaultSizeStyle, value);
                }}
                width={132}
              />
            ) : null}
            {visibleStyleControls.has("geo") ? (
              <Selector
                label="Shape"
                value={geo}
                isDisabled={!editor || saving}
                options={[
                  { value: "rectangle", label: "Rectangle" },
                  { value: "ellipse", label: "Ellipse" },
                ]}
                onChange={(nextValue) => {
                  const value = nextValue as typeof geo;
                  setGeo(value);
                  editor?.setStyleForNextShapes(GeoShapeGeoStyle, value);
                  editor?.setStyleForSelectedShapes(GeoShapeGeoStyle, value);
                }}
                width={132}
              />
            ) : null}
            {visibleStyleControls.has("fill") ? (
              <Selector
                label="Fill"
                value={fill}
                isDisabled={!editor || saving}
                options={[
                  { value: "none", label: "None" },
                  { value: "solid", label: "Solid" },
                ]}
                onChange={(nextValue) => {
                  const value = nextValue as typeof fill;
                  setFill(value);
                  editor?.setStyleForNextShapes(DefaultFillStyle, value);
                  editor?.setStyleForSelectedShapes(DefaultFillStyle, value);
                }}
                width={116}
              />
            ) : null}
            {visibleStyleControls.has("dash") ? (
              <Selector
                label="Line"
                value={dash}
                isDisabled={!editor || saving}
                options={[
                  { value: "solid", label: "Solid" },
                  { value: "dashed", label: "Dashed" },
                  { value: "dotted", label: "Dotted" },
                ]}
                onChange={(nextValue) => {
                  const value = nextValue as typeof dash;
                  setDash(value);
                  editor?.setStyleForNextShapes(DefaultDashStyle, value);
                  editor?.setStyleForSelectedShapes(DefaultDashStyle, value);
                }}
                width={116}
              />
            ) : null}
            {visibleStyleControls.has("font") ? (
              <Selector
                label="Font"
                value={font}
                isDisabled={!editor || saving}
                options={[
                  { value: "sans", label: "Sans" },
                  { value: "serif", label: "Serif" },
                  { value: "mono", label: "Mono" },
                ]}
                onChange={(nextValue) => {
                  const value = nextValue as typeof font;
                  setFont(value);
                  editor?.setStyleForNextShapes(DefaultFontStyle, value);
                  editor?.setStyleForSelectedShapes(DefaultFontStyle, value);
                }}
                width={116}
              />
            ) : null}
            {visibleStyleControls.has("align") ? (
              <Selector
                label="Align"
                value={textAlign}
                isDisabled={!editor || saving}
                options={[
                  { value: "start", label: "Left" },
                  { value: "middle", label: "Center" },
                  { value: "end", label: "Right" },
                ]}
                onChange={(nextValue) => {
                  const value = nextValue as typeof textAlign;
                  setTextAlign(value);
                  editor?.setStyleForNextShapes(DefaultTextAlignStyle, value);
                  editor?.setStyleForSelectedShapes(DefaultTextAlignStyle, value);
                }}
                width={116}
              />
            ) : null}
          </HStack>
        ) : null}
        <HStack className="image-editor-toolbar-group" aria-label="Image transforms" gap={1}>
          <IconButton
            icon={<Icon icon={Crop} size="sm" />}
            isDisabled={!editor || saving}
            label="Crop image"
            onClick={() => transformSource("crop")}
            tooltip="Crop image"
            variant="ghost"
          />
          <IconButton
            icon={<Icon icon={RotateCw} size="sm" />}
            isDisabled={!editor || saving}
            label="Rotate image 90 degrees"
            onClick={() => transformSource("rotate")}
            tooltip="Rotate image 90°"
            variant="ghost"
          />
          <IconButton
            icon={<Icon icon={FlipHorizontal2} size="sm" />}
            isDisabled={!editor || saving}
            label="Flip image horizontally"
            onClick={() => transformSource("flip-horizontal")}
            tooltip="Flip image horizontally"
            variant="ghost"
          />
          <IconButton
            icon={<Icon icon={FlipVertical2} size="sm" />}
            isDisabled={!editor || saving}
            label="Flip image vertically"
            onClick={() => transformSource("flip-vertical")}
            tooltip="Flip image vertically"
            variant="ghost"
          />
        </HStack>
        <HStack className="image-editor-toolbar-group" aria-label="Edit history" gap={1}>
          <IconButton
            icon={<Icon icon={Undo2} size="sm" />}
            isDisabled={!canUndo || saving}
            label="Undo"
            onClick={undo}
            tooltip="Undo (⌘Z)"
            variant="ghost"
          />
          <IconButton
            icon={<Icon icon={Redo2} size="sm" />}
            isDisabled={!canRedo || saving}
            label="Redo"
            onClick={redo}
            tooltip="Redo (⇧⌘Z)"
            variant="ghost"
          />
          <IconButton
            icon={<Icon icon={RotateCcw} size="sm" />}
            isDisabled={!editor || !dirty || saving}
            label="Reset all edits"
            onClick={reset}
            tooltip="Reset all edits"
            variant="ghost"
          />
        </HStack>
        <HStack className="image-editor-toolbar-group" aria-label="Zoom controls" gap={1}>
          <IconButton
            icon={<Icon icon={ZoomOut} size="sm" />}
            isDisabled={!editor}
            label="Zoom out"
            onClick={() => editor?.zoomOut()}
            tooltip="Zoom out"
            variant="ghost"
          />
          <IconButton
            icon={<Icon icon={ZoomIn} size="sm" />}
            isDisabled={!editor}
            label="Zoom in"
            onClick={() => editor?.zoomIn()}
            tooltip="Zoom in"
            variant="ghost"
          />
          <IconButton
            icon={<Icon icon={Maximize2} size="sm" />}
            isDisabled={!editor}
            label="Fit image to view"
            onClick={() => {
              const sourceShape = editor?.getShape<TLImageShape>(SOURCE_SHAPE_ID);
              const bounds = sourceShape ? editor?.getShapePageBounds(sourceShape) : undefined;
              if (bounds) editor?.zoomToBounds(bounds, { inset: 48 });
            }}
            tooltip="Fit image to view"
            variant="ghost"
          />
        </HStack>
      </HStack>

      <main className="image-editor-stage" aria-label="Image canvas">
        {sourceReady && !sourceError ? (
          <Tldraw
            key={source.sourceUrl}
            licenseKey={tldrawLicenseKey}
            components={IMAGE_EDITOR_COMPONENTS}
            onMount={mountEditor}
            colorScheme={appearanceMode}
            autoFocus={false}
          />
        ) : (
          <VStack className="image-editor-loading" gap={2} hAlign="center" role="status">
            <StatusDot label="Loading managed image" variant="accent" isPulsing />
            <Text type="body" color="secondary">
              {error || "Loading managed image…"}
            </Text>
          </VStack>
        )}
      </main>

      <AlertDialog
        actionLabel="Discard"
        actionVariant="destructive"
        cancelLabel="Keep editing"
        description="Your unsaved changes will be lost."
        isOpen={confirmDiscard}
        onAction={onDiscard}
        onOpenChange={setConfirmDiscard}
        title="Discard image edits?"
      />
    </VStack>
  );
}

function replaceEditorDocument(
  editor: Editor,
  source: Pick<ImageEditorSource, "width" | "height">,
  document: ImageEditorDocument | null,
) {
  editor.store.mergeRemoteChanges(() => {
    editor.deleteShapes(editor.getCurrentPageShapes());
    if (document) {
      const pageId = editor.getCurrentPageId();
      const nativeDocument = imageEditorDocumentToTldraw(document, source);
      editor.createShapes(
        nativeDocument.shapes.map((shape) => ({
          ...shape,
          id: shape.id as TLShapeId,
          parentId: pageId,
          isLocked: false,
          meta: {},
          props:
            shape.type === "image"
              ? { ...(shape.props as object), assetId: SOURCE_ASSET_ID }
              : shape.props,
        })) as unknown as TLShape[],
      );
      editor.createBindings(
        nativeDocument.bindings.map((binding) => ({
          ...binding,
          id: binding.id as TLArrowBinding["id"],
          fromId: binding.fromId as TLShapeId,
          toId: binding.toId as TLShapeId,
          meta: {},
        })) as Parameters<Editor["createBindings"]>[0],
      );
      return;
    }
    editor.createShape<TLImageShape>({
      id: SOURCE_SHAPE_ID,
      type: "image",
      x: 0,
      y: 0,
      rotation: 0,
      opacity: 1,
      props: {
        w: source.width,
        h: source.height,
        assetId: SOURCE_ASSET_ID,
        playing: false,
        url: "",
        crop: null,
        flipX: false,
        flipY: false,
        altText: "Managed source image",
      },
    });
  });
}

function defaultIsSaveConflict(error: unknown) {
  return (
    error instanceof Error &&
    (error.name === "ImageEditConflictError" ||
      ("status" in error && (error as Error & { status?: unknown }).status === 409))
  );
}

function decodeRasterGeometry(url: string): Promise<{ width: number; height: number }> {
  return new Promise((resolve, reject) => {
    const image = new Image();
    image.decoding = "async";
    image.onload = () => resolve({ width: image.naturalWidth, height: image.naturalHeight });
    image.onerror = () => reject(new Error("The managed raster image could not be decoded."));
    image.src = url;
  });
}

async function validateRasterContainer(blob: Blob, mimeType: string) {
  if (mimeType.toLowerCase() !== "image/webp") return;
  const bytes = new Uint8Array(await blob.slice(0, 16).arrayBuffer());
  const chunk = String.fromCharCode(...bytes.slice(12, 16));
  if (!new Set(["VP8 ", "VP8L", "VP8X"]).has(chunk)) {
    throw new Error("This WebP encoding is not supported by saved image edits.");
  }
}

function trapDialogFocus(event: React.KeyboardEvent, root: HTMLElement | null) {
  if (!root) return;
  const focusable = Array.from(
    root.querySelectorAll<HTMLElement>(
      'button:not([disabled]), [href], input:not([disabled]), textarea:not([disabled]), select:not([disabled]), [tabindex]:not([tabindex="-1"])',
    ),
  ).filter((element) => element.offsetParent !== null);
  if (focusable.length === 0) return;
  const first = focusable[0];
  const last = focusable[focusable.length - 1];
  if (event.shiftKey && document.activeElement === first) {
    event.preventDefault();
    last.focus();
  } else if (!event.shiftKey && document.activeElement === last) {
    event.preventDefault();
    first.focus();
  }
}
