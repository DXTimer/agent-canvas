import { BaseBoxShapeUtil, HTMLContainer, T, type TLShape } from "tldraw";
import { HStack, VStack } from "@astryxdesign/core/Stack";
import { StatusDot } from "@astryxdesign/core/StatusDot";
import { Text } from "@astryxdesign/core/Text";

// Canvas coordinates, shared by the shape geometry and connector router.
export const WORKFLOW_NODE_WIDTH = 240;
export const WORKFLOW_NODE_HEIGHT = 104;
export const WORKFLOW_NODE_TYPE = "workflow-step";

declare module "@tldraw/tlschema" {
  interface TLGlobalShapePropsMap {
    [WORKFLOW_NODE_TYPE]: { w: number; h: number; title: string; kind: string; setupState: string };
  }
}

type WorkflowNodeShape = TLShape<typeof WORKFLOW_NODE_TYPE>;

export function workflowGraphKindLabel(kind: string) {
  const label = kind.replaceAll("_", " ");
  return label.charAt(0).toUpperCase() + label.slice(1);
}

export class WorkflowGraphNodeShapeUtil extends BaseBoxShapeUtil<WorkflowNodeShape> {
  static override type = WORKFLOW_NODE_TYPE;
  static override props = {
    w: T.number,
    h: T.number,
    title: T.string,
    kind: T.string,
    setupState: T.string,
  };

  override getDefaultProps(): WorkflowNodeShape["props"] {
    return { w: WORKFLOW_NODE_WIDTH, h: WORKFLOW_NODE_HEIGHT, title: "", kind: "", setupState: "" };
  }

  override canResize() {
    return false;
  }

  override canEdit() {
    return false;
  }

  override hideRotateHandle() {
    return true;
  }

  override getText(shape: WorkflowNodeShape) {
    return shape.props.title;
  }

  override getAriaDescriptor(shape: WorkflowNodeShape) {
    return `${workflowGraphKindLabel(shape.props.kind)}: ${shape.props.title}`;
  }

  override component(shape: WorkflowNodeShape) {
    return (
      <HTMLContainer
        id={shape.id}
        data-workflow-step
        style={{
          width: shape.props.w,
          height: shape.props.h,
          background: "var(--color-background-surface)",
          border: "var(--spacing-0-5) solid var(--color-border-emphasized)",
          borderRadius: "var(--radius-container)",
          overflow: "hidden",
          pointerEvents: "none",
        }}
      >
        <VStack
          height="100%"
          padding={shape.props.setupState ? 2 : 3}
          gap={shape.props.setupState ? 1 : 2}
          vAlign="center"
        >
          <Text type="supporting" color="secondary" maxLines={1} hasTruncateTooltip={false}>
            {workflowGraphKindLabel(shape.props.kind)}
          </Text>
          <Text type="label" maxLines={2} hasTruncateTooltip={false}>
            {shape.props.title}
          </Text>
          {shape.props.setupState && (
            <HStack gap={1} vAlign="center">
              <StatusDot
                variant={shape.props.setupState === "ready" ? "success" : "warning"}
                label={shape.props.setupState === "ready" ? "Setup ready" : "Setup needed"}
              />
              <Text type="supporting">
                {shape.props.setupState === "ready" ? "Setup ready" : "Setup needed"}
              </Text>
            </HStack>
          )}
        </VStack>
      </HTMLContainer>
    );
  }

  override getIndicatorPath(shape: WorkflowNodeShape) {
    const path = new Path2D();
    path.rect(0, 0, shape.props.w, shape.props.h);
    return path;
  }
}
