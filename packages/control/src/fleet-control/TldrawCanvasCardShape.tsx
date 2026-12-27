// @refresh reset
import { createContext, useContext, useEffect, useMemo } from "react";
import {
  atom,
  react,
  BaseBoxShapeUtil,
  createShapeId,
  createShapePropsMigrationIds,
  createShapePropsMigrationSequence,
  FrameShapeUtil,
  getDisplayValues,
  HTMLContainer,
  NoteShapeUtil,
  Rectangle2d,
  renderHtmlFromRichTextForMeasurement,
  StateNode,
  T,
  useEditor,
  useValue,
  type Atom,
  type Editor,
  type TLArrowShape,
  type TLComponents,
  type TLNoteShape,
  type TLPointerEventInfo,
  type TLShape,
  type TLShapeId,
} from "tldraw";

import { CanvasContentPresentation } from "./CanvasContentPresentation";
import type { CanvasImagePreviewVariant } from "./adaptive-image-preview";
import { CanvasNodeCardBody } from "./CanvasNodeCardBody";
import {
  contentPresentationLocksAspectRatio,
  contentPresentationSize,
} from "./content-presentation-size";
import { imagePresentationSize } from "./image-presentation";
import {
  managedImageEditorTarget,
  type ManagedImageEditorTarget,
} from "../image-editor/managed-image-editor-target";
import {
  tldrawCanvasCardPorts,
  tldrawCanvasInputPortCursor,
  tldrawCanvasPortAnchor,
  type TldrawCanvasPort,
} from "./tldraw-canvas-ports";
import {
  POST_IT_HEIGHT,
  POST_IT_LABEL_PADDING,
  POST_IT_WIDTH,
  tldrawPostItBorder,
  tldrawPostItFontSizeAdjustment,
  tldrawPostItInk,
  tldrawPostItSwatch,
} from "./tldraw-post-it";
import {
  canvasContentFamily,
  hasRichCardBody,
  shapeIsVisualFirst,
} from "./tldraw-canvas-shape-identity";
import { useCanvasCardContent } from "./canvas-card-content-signal";
import {
  canvasCardPortCapabilities,
  canvasCardPresentation,
  useCanvasCardPresentation,
} from "./canvas-card-presentation-signal";

export const CANVAS_CARD_TYPE = "agent-canvas-card";
const CANVAS_PORT_RADIUS = 8;
export const canvasCardShapeVersions = createShapePropsMigrationIds(CANVAS_CARD_TYPE, {
  InitialVersionedProps: 1,
  ContentPresentation: 2,
  PerClientPresentation: 3,
});

/**
 * The props v2 carried that v3 drops, with the defaults a v2 card would have been created
 * with — these are the exact values the shape's `getDefaultProps` returned for them.
 *
 * The `down` migration cannot recover the values a card actually had (v3 does not keep them
 * anywhere in the record), so it reinstates these. That is enough for what `down` governs:
 * serializing a card for clipboard, duplicate, or an older peer, all of which re-derive the
 * live values from their own daemon connection the moment the card is on a canvas.
 */
const CANVAS_CARD_V2_RETIRED_PROP_DEFAULTS = {
  glyph: "◆",
  kindLabel: "Note",
  accent: "#d8a9c4",
  accentSoft: "rgba(224,138,167,.12)",
  tool: "agent",
  toolDot: "#667085",
  runLabel: "",
  runFg: "#475467",
  runBg: "#f2f4f7",
  showRunState: false,
  imageDataUrl: "",
  inCount: 0,
  outCount: 0,
  inputColor: "#667085",
  hasGreenOutput: false,
  hasBlueOutput: false,
  richJson: "{}",
} as const;

export const canvasCardShapeMigrations = createShapePropsMigrationSequence({
  sequence: [
    {
      id: canvasCardShapeVersions.InitialVersionedProps,
      up: (props) => {
        props.description ??= "No preview available.";
        props.kindLabel ??= "Card";
        props.showRunState ??= false;
        props.isImage ??= false;
        props.imageDataUrl ??= "";
        props.inCount ??= 0;
        props.outCount ??= 0;
        props.inputColor ??= "#5a5a63";
        props.hasGreenOutput ??= false;
        props.hasBlueOutput ??= false;
        props.richJson ??= "{}";
      },
      down: "retired" as const,
    },
    {
      id: canvasCardShapeVersions.ContentPresentation,
      up: (props) => {
        props.presentationFamily ??= props.isImage ? "image" : "";
        props.isVisualFirst ??= Boolean(props.isImage);
      },
      down: (props) => {
        delete props.presentationFamily;
        delete props.isVisualFirst;
      },
    },
    {
      // Everything derived, styled, or live leaves the record and travels through the
      // per-editor presentation and content signals instead. What stays is document fact:
      // geometry, identity, the text the non-reactive readers need, and the three facts that
      // decide port layout.
      id: canvasCardShapeVersions.PerClientPresentation,
      up: (props) => {
        for (const key of Object.keys(CANVAS_CARD_V2_RETIRED_PROP_DEFAULTS)) delete props[key];
      },
      down: (props) => {
        Object.assign(props, CANVAS_CARD_V2_RETIRED_PROP_DEFAULTS);
      },
    },
  ],
});

declare module "@tldraw/tlschema" {
  interface TLGlobalShapePropsMap {
    [CANVAS_CARD_TYPE]: {
      w: number;
      h: number;
      nodeId: string;
      title: string;
      description: string;
      isImage: boolean;
      presentationFamily: string;
      isVisualFirst: boolean;
    };
  }
}

export type CanvasCardShape = TLShape<typeof CANVAS_CARD_TYPE>;

export type CanvasPortGestureContextValue = {
  active: { shapeId: TLShapeId; portId: TldrawCanvasPort["id"] } | null;
  begin: (shapeId: TLShapeId, port: TldrawCanvasPort) => void;
};

export const CanvasPortGestureContext = createContext<CanvasPortGestureContextValue | null>(null);

type PointingCanvasPortInfo = {
  shapeId: TLShapeId;
  port: TldrawCanvasPort;
};

/**
 * This follows tldraw's official workflow-starter port pattern: a port enters a
 * child state of the native select tool, then hands the gesture to tldraw's
 * native arrow shape, arrow binding, and dragging-handle state.
 */
export class PointingCanvasPort extends StateNode {
  static override id = "pointing_canvas_port";

  private info?: PointingCanvasPortInfo;

  override onEnter(info: PointingCanvasPortInfo) {
    this.info = info;
  }

  override onPointerMove(event: TLPointerEventInfo) {
    if (!this.info || !this.editor.inputs.getIsDragging()) return;

    const sourceShape = this.editor.getShape<CanvasCardShape>(this.info.shapeId);
    if (!sourceShape || sourceShape.type !== CANVAS_CARD_TYPE) {
      this.parent.transition("idle", event);
      return;
    }

    if (this.info.port.terminal === "end") {
      const incoming = this.editor
        .getBindingsToShape(sourceShape.id, "arrow")
        .filter((binding) => binding.props.terminal === "end");
      if (incoming.length !== 1) {
        this.parent.transition("idle", event);
        return;
      }
      const arrow = this.editor.getShape<TLArrowShape>(incoming[0].fromId);
      const handle = arrow
        ? this.editor.getShapeHandles(arrow)?.find((candidate) => candidate.id === "end")
        : undefined;
      if (!arrow || !handle) {
        this.parent.transition("idle", event);
        return;
      }
      this.parent.transition("dragging_handle", {
        ...event,
        target: "handle",
        shape: arrow,
        handle,
        onInteractionEnd: "select",
      });
      return;
    }

    const pagePoint = this.editor.getShapePageTransform(sourceShape).applyToPoint(this.info.port);
    const arrowId = createShapeId();
    const creatingMarkId = this.editor.markHistoryStoppingPoint(`creating_arrow:${arrowId}`);
    this.editor.createShape({
      id: arrowId,
      type: "arrow",
      x: pagePoint.x,
      y: pagePoint.y,
      props: {
        color: this.info.port.semantic,
        start: { x: 0, y: 0 },
        end: { x: 0, y: 0 },
      },
    });
    this.editor.createBinding({
      type: "arrow",
      fromId: arrowId,
      toId: sourceShape.id,
      props: {
        terminal: "start",
        normalizedAnchor: tldrawCanvasPortAnchor(
          this.info.port,
          sourceShape.props.w,
          sourceShape.props.h,
        ),
        isExact: false,
        isPrecise: true,
        snap: "none",
      },
    });

    const arrow = this.editor.getShape<TLArrowShape>(arrowId);
    const handle = arrow
      ? this.editor.getShapeHandles(arrow)?.find((candidate) => candidate.id === "end")
      : undefined;
    if (!arrow || !handle) {
      this.editor.bailToMark(creatingMarkId);
      this.parent.transition("idle", event);
      return;
    }

    this.editor.select(arrow.id);
    this.parent.transition("dragging_handle", {
      ...event,
      target: "handle",
      shape: arrow,
      handle,
      creatingMarkId,
      isCreating: true,
      onInteractionEnd: "select",
    });
  }

  override onPointerUp(event: TLPointerEventInfo) {
    if (this.info) this.editor.select(this.info.shapeId);
    this.parent.transition("idle", event);
  }

  override onCancel() {
    this.parent.transition("idle");
  }

  override onInterrupt() {
    this.parent.transition("idle");
  }
}

export class CanvasCardShapeUtil extends BaseBoxShapeUtil<CanvasCardShape> {
  static override type = CANVAS_CARD_TYPE;
  static override migrations = canvasCardShapeMigrations;
  static override props = {
    w: T.number,
    h: T.number,
    nodeId: T.string,
    title: T.string,
    description: T.string,
    isImage: T.boolean,
    presentationFamily: T.string,
    isVisualFirst: T.boolean,
  };

  override getDefaultProps(): CanvasCardShape["props"] {
    return {
      w: 252,
      h: 166,
      nodeId: "",
      title: "Untitled card",
      description: "No preview available.",
      isImage: false,
      presentationFamily: "",
      isVisualFirst: false,
    };
  }

  override canResize() {
    return true;
  }

  override isAspectRatioLocked(shape: CanvasCardShape) {
    const family = canvasContentFamily(shape.props.presentationFamily);
    return shape.props.isImage || Boolean(family && contentPresentationLocksAspectRatio(family));
  }

  override hideResizeHandles() {
    return false;
  }

  override hideRotateHandle() {
    return true;
  }

  override hideSelectionBoundsBg() {
    return true;
  }

  override hideSelectionBoundsFg() {
    return true;
  }

  override canEdit() {
    return false;
  }

  override canBind() {
    return true;
  }

  override getAriaDescriptor(shape: CanvasCardShape) {
    const { kindLabel } = canvasCardPresentation(this.editor, shape.props.nodeId);
    return kindLabel ? `${kindLabel}: ${shape.props.title}` : shape.props.title;
  }

  override getText(shape: CanvasCardShape) {
    return `${shape.props.title}\n${shape.props.description}`;
  }

  override getGeometry(shape: CanvasCardShape) {
    return new Rectangle2d({
      width: shape.props.w,
      height: shape.props.h,
      isFilled: true,
    });
  }

  component(shape: CanvasCardShape) {
    const props = shape.props;
    const visualFirst = shapeIsVisualFirst(shape);
    return (
      <HTMLContainer
        id={shape.id}
        data-canvas-node-id={props.nodeId}
        data-testid="tldraw-canvas-card"
        style={{
          width: props.w,
          height: props.h,
          overflow: "visible",
          color: "light-dark(#182230, #f2f4f7)",
          fontFamily: "'Hanken Grotesk', -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif",
          pointerEvents: "none",
          userSelect: "none",
        }}
      >
        {visualFirst ? (
          <CanvasContentPresentationShape shape={shape} />
        ) : (
          <CanvasCardChrome shape={shape} />
        )}
        <CanvasCardPortsAtDetail shape={shape} visualFirst={visualFirst} />
      </HTMLContainer>
    );
  }

  override getIndicatorPath(shape: CanvasCardShape) {
    const path = new Path2D();
    // Ports are unmounted below the detail threshold (see CanvasCardPortsAtDetail), so drawing
    // their circles here would ring a selected card with markers that have no elements behind
    // them. Read the same signal the components read so the indicator agrees with what is
    // actually rendered. The indicator is recomputed through a tldraw `computed`, so it tracks
    // this atom like any other reactive read.
    if (!canvasCardDetailSignal(this.editor).get()) return path;
    for (const port of tldrawCanvasCardPorts({
      width: shape.props.w,
      height: shape.props.h,
      ...canvasCardPortCapabilities(this.editor, shape.props.nodeId),
      visualFirst: shapeIsVisualFirst(shape),
    })) {
      path.moveTo(port.x + CANVAS_PORT_RADIUS, port.y);
      path.arc(port.x, port.y, CANVAS_PORT_RADIUS, 0, Math.PI * 2);
    }
    return path;
  }
}

function Description({ text, lines }: { text: string; lines: number }) {
  return (
    <div
      style={{
        display: "-webkit-box",
        overflow: "hidden",
        color: "light-dark(#475467, #b9c0cc)",
        fontSize: 12,
        lineHeight: 1.5,
        WebkitBoxOrient: "vertical",
        WebkitLineClamp: lines,
        whiteSpace: "pre-wrap",
      }}
    >
      {text}
    </div>
  );
}

function CanvasContentPresentationShape({ shape }: { shape: CanvasCardShape }) {
  const richCard = useCanvasCardContent(shape);
  const presentation = useCanvasCardPresentation(shape);
  const editor = useEditor();
  const openImageEditor = useContext(ManagedImageEditorContext);
  const active = useValue(
    "content presentation chrome",
    () =>
      editor.getHoveredShapeId() === shape.id || editor.getSelectedShapeIds().includes(shape.id),
    [editor, shape.id],
  );
  const zoom = useValue("adaptive image preview zoom", () => editor.getEfficientZoomLevel(), [
    editor,
  ]);
  const family = canvasContentFamily(shape.props.presentationFamily) ?? "image";
  const imageEditorTarget = useMemo(
    () => managedImageEditorTarget(richCard, shape.props.nodeId, shape.props.title),
    [richCard, shape.props.nodeId, shape.props.title],
  );
  const shouldAdoptLegacySize =
    richCard.isSource === true &&
    ((Math.abs(shape.props.w - 300) < 0.5 && Math.abs(shape.props.h - 180) < 0.5) ||
      (Math.abs(shape.props.w - 280) < 0.5 && Math.abs(shape.props.h - 128) < 0.5));

  useEffect(() => {
    if (!shouldAdoptLegacySize || family === "image") return;
    const next = contentPresentationSize(family);
    editor.run(
      () => {
        editor.updateShape({
          id: shape.id,
          type: CANVAS_CARD_TYPE,
          props: { w: next.width, h: next.height },
        });
      },
      { history: "ignore" },
    );
  }, [editor, family, shape.id, shouldAdoptLegacySize]);

  return (
    <CanvasContentPresentation
      active={active}
      family={family}
      height={shape.props.h}
      imageAlt={
        typeof richCard.imageAltText === "string" ? richCard.imageAltText : shape.props.title
      }
      imagePreviewVariants={
        Array.isArray(richCard.imagePreviewVariants)
          ? (richCard.imagePreviewVariants as CanvasImagePreviewVariant[])
          : undefined
      }
      onNaturalSize={
        shouldAdoptLegacySize && family === "image"
          ? (width, height) => {
              const next = imagePresentationSize(width, height);
              if (next.width === shape.props.w && next.height === shape.props.h) return;
              editor.run(
                () => {
                  editor.updateShape({
                    id: shape.id,
                    type: CANVAS_CARD_TYPE,
                    props: { w: next.width, h: next.height },
                  });
                },
                { history: "ignore" },
              );
            }
          : undefined
      }
      onImageEdit={
        imageEditorTarget && openImageEditor ? () => openImageEditor(imageEditorTarget) : undefined
      }
      previewMediaType={
        typeof richCard.previewMediaType === "string" ? richCard.previewMediaType : ""
      }
      previewUrl={
        typeof richCard.previewDataUrl === "string"
          ? richCard.previewDataUrl
          : presentation.imageDataUrl
      }
      primaryMediaType={
        typeof richCard.primaryMediaType === "string" ? richCard.primaryMediaType : ""
      }
      primaryUrl={typeof richCard.primaryDataUrl === "string" ? richCard.primaryDataUrl : ""}
      title={shape.props.title}
      width={shape.props.w}
      zoom={zoom}
    />
  );
}

export const ManagedImageEditorContext = createContext<
  ((target: ManagedImageEditorTarget) => void) | null
>(null);

/**
 * Cards drop to a cheap variant below `CANVAS_CARD_DETAIL_ZOOM_ENTER` and only return to full
 * detail above `CANVAS_CARD_DETAIL_ZOOM_EXIT`.
 *
 * Tuning: at 35% zoom a 252x166 card renders at 91x46 CSS px, putting the 13.5px title at 4.7px
 * and the 12px body at 4.2px — illegible, so there is nothing to lose by dropping to the cheap
 * variant, and a full card there is pure paint cost. Full detail returns by 60%, where the title
 * is back to ~8px. These are the two knobs to turn if cards should stay detailed further out.
 *
 * The two thresholds are a deliberate hysteresis band, NOT redundancy. `getEfficientZoomLevel`
 * is not meaningfully quantized here: it returns the raw camera zoom unless the page holds more
 * than `debouncedZoomThreshold` (500) shapes, and even above that it falls back to the raw zoom
 * whenever the camera state is idle. So a single threshold would be compared against a
 * continuous value, and a camera settling on the boundary (trackpad inertia, a `zoomToFit`
 * landing there) would flip every card between two structurally different subtrees — remounting
 * the whole card DOM on each flip, which is the exact cost this gate exists to avoid.
 */
export const CANVAS_CARD_DETAIL_ZOOM_ENTER = 0.5;
export const CANVAS_CARD_DETAIL_ZOOM_EXIT = 0.6;

/**
 * One shared detail signal per editor, rather than one derivation per card.
 *
 * Hysteresis needs to remember the previous answer, and a `useValue` computation that writes
 * that memory is impure — signals may evaluate it more than once, and the result would then
 * depend on how often it ran. So the state lives in an `atom` that a single `react` effect
 * drives (effects are the place side effects belong), and every card just reads the atom. That
 * also collapses N per-card zoom subscriptions into one.
 */
const canvasCardDetailByEditor = new WeakMap<Editor, Atom<boolean>>();

export function canvasCardDetailSignal(editor: Editor): Atom<boolean> {
  const existing = canvasCardDetailByEditor.get(editor);
  if (existing) return existing;
  const detailed = atom(
    "canvas card level of detail",
    editor.getZoomLevel() >= CANVAS_CARD_DETAIL_ZOOM_ENTER,
  );
  canvasCardDetailByEditor.set(editor, detailed);
  // Not disposed: the atom's lifetime is the editor's, and the WeakMap releases both together.
  react("canvas card level of detail hysteresis", () => {
    // Only switch detail level once the camera has come to rest.
    //
    // The two variants are structurally different subtrees, so every switch unmounts and
    // remounts every visible card: measured at 120 DOM mutations for 15 cards, and it scales
    // linearly. Doing that mid-gesture puts the whole remount inside one frame of an
    // in-progress zoom, which is exactly where it is most visible — it showed up as a thick
    // scripting band when zooming in from a zoomed-out cluster. Waiting for idle moves the
    // cost to after the gesture, where a single frame of work reads as settling rather than
    // as stutter. Camera state is reactive, so this effect re-runs when it becomes idle.
    if (editor.getCameraState() !== "idle") return;
    const zoom = editor.getEfficientZoomLevel();
    // Read without capturing so this effect depends on the camera only, never on its own atom.
    const isDetailed = detailed.__unsafe__getWithoutCapture();
    if (isDetailed && zoom < CANVAS_CARD_DETAIL_ZOOM_ENTER) detailed.set(false);
    else if (!isDetailed && zoom >= CANVAS_CARD_DETAIL_ZOOM_EXIT) detailed.set(true);
  });
  return detailed;
}

/** True while the camera is close enough for cards to be worth rendering in full. */
function useCanvasCardDetail() {
  const editor = useEditor();
  const detailed = useMemo(() => canvasCardDetailSignal(editor), [editor]);
  return useValue(detailed);
}

/**
 * Ports are unusable (and invisible) at far-out zoom, and each mounted port group holds three
 * live subscriptions. Gating the mount here — never inside CanvasCardPorts — drops those
 * subscriptions entirely while keeping hook order stable in both components.
 */
function CanvasCardPortsAtDetail({
  shape,
  visualFirst,
}: {
  shape: CanvasCardShape;
  visualFirst: boolean;
}) {
  const detailed = useCanvasCardDetail();
  if (!detailed) return null;
  return <CanvasCardPorts shape={shape} visualFirst={visualFirst} />;
}

function CanvasCardChrome({ shape }: { shape: CanvasCardShape }) {
  const props = shape.props;
  const richCard = useCanvasCardContent(shape);
  const presentation = useCanvasCardPresentation(shape);
  const detailed = useCanvasCardDetail();
  if (!detailed) return <CanvasCardChromeLowDetail shape={shape} />;
  return (
    <div
      style={{
        position: "absolute",
        inset: 0,
        overflow: "hidden",
        border: "1px solid light-dark(rgba(15,23,42,.12), rgba(255,255,255,.14))",
        borderRadius: 13,
        background:
          "linear-gradient(155deg, light-dark(#ffffff, #24272e), light-dark(#f8fafc, #1d2027) 62%, light-dark(#f2f4f7, #181b21))",
        boxShadow: "0 10px 30px light-dark(rgba(15,23,42,.12), rgba(0,0,0,.34))",
      }}
    >
      <span
        style={{
          position: "absolute",
          left: 0,
          top: 11,
          bottom: 11,
          width: 3,
          borderRadius: "0 4px 4px 0",
          background: presentation.accent,
          opacity: 0.72,
        }}
      />
      <div
        style={{
          minHeight: 34,
          display: "flex",
          alignItems: "center",
          gap: 9,
          padding: "10px 11px 9px 14px",
          borderBottom: "1px solid light-dark(rgba(15,23,42,.09), rgba(255,255,255,.1))",
        }}
      >
        <span
          style={{
            width: 25,
            height: 25,
            display: "flex",
            flex: "none",
            alignItems: "center",
            justifyContent: "center",
            border: `1px solid ${presentation.accent}33`,
            borderRadius: 7,
            background: presentation.accentSoft,
            color: presentation.accent,
            fontFamily: "'JetBrains Mono', ui-monospace, monospace",
            fontSize: 13,
            lineHeight: 1,
          }}
        >
          {presentation.glyph}
        </span>
        <div style={{ minWidth: 0, flex: 1 }}>
          <div
            style={{
              overflow: "hidden",
              color: "light-dark(#182230, #f2f4f7)",
              fontSize: 13.5,
              fontWeight: 650,
              letterSpacing: "-.1px",
              textOverflow: "ellipsis",
              whiteSpace: "nowrap",
            }}
          >
            {props.title}
          </div>
          <div
            style={{
              marginTop: 2,
              color: presentation.accent,
              fontSize: 9.5,
              letterSpacing: ".2px",
              opacity: 0.9,
            }}
          >
            {presentation.kindLabel}
          </div>
        </div>
        <span
          aria-hidden="true"
          style={{
            width: 24,
            height: 24,
            display: "flex",
            flex: "none",
            alignItems: "center",
            justifyContent: "center",
            border: "1px solid light-dark(rgba(15,23,42,.1), rgba(255,255,255,.12))",
            borderRadius: 7,
            background: "light-dark(#f2f4f7, #2c3038)",
            color: "light-dark(#667085, #b9c0cc)",
            fontSize: 12,
          }}
        >
          ↗
        </span>
      </div>
      <div
        style={{
          minHeight: 70,
          boxSizing: "border-box",
        }}
      >
        {hasRichCardBody(richCard) ? (
          <CanvasNodeCardBody n={richCard} stop={() => undefined} />
        ) : (
          <div style={{ padding: "10px 12px" }}>
            <Description text={props.description} lines={3} />
          </div>
        )}
      </div>
      <div
        style={{
          height: 35,
          display: "flex",
          alignItems: "center",
          gap: 8,
          boxSizing: "border-box",
          padding: "7px 11px 8px 14px",
          borderTop: "1px solid light-dark(rgba(15,23,42,.08), rgba(255,255,255,.09))",
          borderRadius: "0 0 13px 13px",
          background: "light-dark(rgba(248,250,252,.88), rgba(17,19,24,.72))",
        }}
      >
        <span
          style={{
            display: "flex",
            alignItems: "center",
            gap: 5,
            color: "light-dark(#475467, #b9c0cc)",
            fontFamily: "'JetBrains Mono', ui-monospace, monospace",
            fontSize: 10,
          }}
        >
          <span
            style={{
              width: 7,
              height: 7,
              borderRadius: "50%",
              background: presentation.toolDot,
            }}
          />
          {presentation.tool}
        </span>
        {presentation.showRunState && (
          <span
            style={{
              padding: "2px 7px",
              border: `1px solid ${presentation.runFg}22`,
              borderRadius: 999,
              background: presentation.runBg,
              color: presentation.runFg,
              fontSize: 9.5,
            }}
          >
            {presentation.runLabel}
          </span>
        )}
        <span style={{ flex: 1 }} />
        <span
          title="Existing canvas connections"
          style={{
            color: "light-dark(#667085, #98a2b3)",
            fontFamily: "'JetBrains Mono', ui-monospace, monospace",
            fontSize: 9.5,
          }}
        >
          {presentation.inCount} in · {presentation.outCount} out
        </span>
      </div>
    </div>
  );
}

/** Far-out zoom variant: border, accent stripe and title only — no body, footer or shadow. */
function CanvasCardChromeLowDetail({ shape }: { shape: CanvasCardShape }) {
  const props = shape.props;
  const presentation = useCanvasCardPresentation(shape);
  return (
    <div
      style={{
        position: "absolute",
        inset: 0,
        overflow: "hidden",
        border: "1px solid light-dark(rgba(15,23,42,.12), rgba(255,255,255,.14))",
        borderRadius: 13,
        background: "light-dark(#ffffff, #24272e)",
      }}
    >
      <span
        style={{
          position: "absolute",
          left: 0,
          top: 11,
          bottom: 11,
          width: 3,
          borderRadius: "0 4px 4px 0",
          background: presentation.accent,
          opacity: 0.72,
        }}
      />
      <div
        style={{
          overflow: "hidden",
          padding: "12px 11px 0 14px",
          color: "light-dark(#182230, #f2f4f7)",
          fontSize: 13.5,
          fontWeight: 650,
          letterSpacing: "-.1px",
          textOverflow: "ellipsis",
          whiteSpace: "nowrap",
        }}
      >
        {props.title}
      </div>
    </div>
  );
}

function CanvasCardPorts({ shape, visualFirst }: { shape: CanvasCardShape; visualFirst: boolean }) {
  const editor = useEditor();
  const { inputColor, hasGreenOutput, hasBlueOutput } = useCanvasCardPresentation(shape);
  const gesture = useContext(CanvasPortGestureContext);
  const interactive = useValue("canvas ports interactive", () => editor.isIn("select.idle"), [
    editor,
  ]);
  const incomingConnectionCount = useValue(
    "canvas input port arrow bindings",
    () =>
      editor
        .getBindingsToShape(shape.id, "arrow")
        .filter((binding) => binding.props.terminal === "end").length,
    [editor, shape.id],
  );
  const emphasized = useValue(
    "canvas ports emphasized",
    () =>
      editor.getHoveredShapeId() === shape.id || editor.getSelectedShapeIds().includes(shape.id),
    [editor, shape.id],
  );
  const ports = tldrawCanvasCardPorts({
    width: shape.props.w,
    height: shape.props.h,
    inputColor,
    hasGreenOutput,
    hasBlueOutput,
    visualFirst,
  });

  return (
    <>
      {ports.map((port) => {
        const isInput = port.terminal === "end";
        const isActive = gesture?.active?.shapeId === shape.id && gesture.active.portId === port.id;
        const inputCursor = tldrawCanvasInputPortCursor(incomingConnectionCount, isActive);
        const occupiedInput = isInput && incomingConnectionCount > 0;

        return (
          <div
            aria-label={port.label}
            data-canvas-port={port.id}
            data-canvas-port-terminal={port.terminal}
            key={port.id}
            onPointerDown={(event) => {
              if (!interactive || event.button !== 0) return;
              gesture?.begin(shape.id, port);
              editor.setCurrentTool("select.pointing_canvas_port", {
                shapeId: shape.id,
                port,
              });
            }}
            role="button"
            style={{
              position: "absolute",
              left: port.x,
              top: port.y,
              zIndex: 2,
              width: 28,
              height: 28,
              boxSizing: "border-box",
              borderRadius: "50%",
              background: "transparent",
              cursor: port.terminal === "start" ? "crosshair" : inputCursor,
              opacity: visualFirst && !emphasized && !occupiedInput ? 0.58 : 1,
              pointerEvents: interactive || isActive ? "all" : "none",
              transform: "translate(-50%, -50%)",
              transition: "opacity 100ms ease",
            }}
            title={
              isInput && incomingConnectionCount > 1
                ? `${port.label} · ${incomingConnectionCount} incoming connections`
                : isInput && incomingConnectionCount === 1
                  ? `${port.label} · drag to reroute`
                  : port.label
            }
          >
            <span
              style={{
                position: "absolute",
                left: "50%",
                top: "50%",
                width: CANVAS_PORT_RADIUS * 2,
                height: CANVAS_PORT_RADIUS * 2,
                boxSizing: "border-box",
                border: `${port.terminal === "start" ? 3 : 2}px solid ${
                  port.terminal === "start" ? "light-dark(#ffffff, #1d2027)" : port.color
                }`,
                borderRadius: "50%",
                background:
                  port.terminal === "start" || occupiedInput
                    ? port.color
                    : "light-dark(#ffffff, #1d2027)",
                boxShadow:
                  emphasized || occupiedInput || isActive
                    ? `0 0 9px ${port.color}88`
                    : "0 1px 4px rgba(15,23,42,.24)",
                transform: `translate(-50%, -50%) scale(${
                  visualFirst && !emphasized && !occupiedInput ? 0.72 : 1
                })`,
                transition: "transform 100ms ease, box-shadow 100ms ease",
              }}
            />
          </div>
        );
      })}
    </>
  );
}

export const AgentCanvasFrameShapeUtil = FrameShapeUtil.configure({
  showColors: true,
  getCustomDisplayValues(editor, shape) {
    const color =
      typeof shape.meta.agentCanvasColor === "string" ? shape.meta.agentCanvasColor : undefined;
    const neutral = !color || color === "black" || color === "grey";
    const dark = editor.user.getIsDarkMode();
    return {
      showColorsFillColor: dark ? "#1d2027" : "#ffffff",
      showColorsStrokeColor: neutral ? (dark ? "#667085" : "#98a2b3") : color,
      showColorsHeadingFillColor: dark ? "#1d2027" : "#ffffff",
      showColorsHeadingStrokeColor: neutral ? (dark ? "#667085" : "#98a2b3") : color,
      showColorsHeadingTextColor: neutral ? (dark ? "#d0d5dd" : "#344054") : color,
    };
  },
});

const ConfiguredAgentCanvasNoteShapeUtil = NoteShapeUtil.configure({
  resizeMode: "scale",
  getCustomDisplayValues(_editor, shape, _theme, colorMode) {
    return {
      noteWidth: POST_IT_WIDTH,
      noteHeight: POST_IT_HEIGHT,
      noteBackgroundColor: tldrawPostItSwatch(shape.props.color, colorMode),
      labelColor: tldrawPostItInk(shape.props.color, colorMode),
      borderColor: tldrawPostItBorder(colorMode),
      borderWidth: 1,
      labelPadding: POST_IT_LABEL_PADDING,
    };
  },
});

export class AgentCanvasNoteShapeUtil extends ConfiguredAgentCanvasNoteShapeUtil {
  private fitTextToPaper(shape: TLNoteShape) {
    const display = getDisplayValues(this, shape);
    let fontSizeAdjustment = tldrawPostItFontSizeAdjustment(
      shape.props.fontSizeAdjustment,
      shape.props.growY,
    );
    if (shape.props.growY > 0 && fontSizeAdjustment > 0.1) {
      const availableTextHeight = display.noteHeight - display.labelPadding * 2;
      const html = renderHtmlFromRichTextForMeasurement(this.editor, shape.props.richText);
      const measured = this.editor.textMeasure.measureHtml(html, {
        fontFamily: display.labelFontFamily,
        fontSize: display.labelFontSize * fontSizeAdjustment,
        fontStyle: display.labelFontStyle,
        fontWeight: display.labelFontWeight,
        lineHeight: display.labelLineHeight,
        maxWidth: display.noteWidth - display.labelPadding * 2 - 1,
        padding: "0px",
      });
      if (measured.h > availableTextHeight) {
        fontSizeAdjustment = Math.max(0.1, fontSizeAdjustment * (availableTextHeight / measured.h));
      }
    }

    return {
      ...shape,
      props: {
        ...shape.props,
        growY: 0,
        fontSizeAdjustment,
      },
    };
  }

  override onBeforeCreate(next: TLNoteShape) {
    return this.fitTextToPaper(super.onBeforeCreate(next) ?? next);
  }

  override onBeforeUpdate(prev: TLNoteShape, next: TLNoteShape) {
    const adjusted = super.onBeforeUpdate(prev, next);
    if (!adjusted) {
      return next.props.growY === 0 ? undefined : this.fitTextToPaper(next);
    }
    return this.fitTextToPaper(adjusted);
  }
}

export const shapeUtils = [
  CanvasCardShapeUtil,
  AgentCanvasFrameShapeUtil,
  AgentCanvasNoteShapeUtil,
];
export const projectionComponents: TLComponents = {
  MainMenu: null,
  StylePanel: null,
  Toolbar: null,
};
