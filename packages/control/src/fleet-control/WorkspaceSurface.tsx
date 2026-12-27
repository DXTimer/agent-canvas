import { Activity, memo, useState, type ReactNode } from "react";
import { VStack } from "@astryxdesign/core/Stack";

/** Retain drafts/scroll/selection; React suspends effects in hidden destinations. */
export const WorkspaceSurface = memo(
  function WorkspaceSurface({
    visible,
    children,
  }: {
    visible: boolean;
    children: ReactNode | (() => ReactNode);
  }) {
    const [visited, setVisited] = useState(visible);
    if (visible && !visited) setVisited(true);
    if (!visited && !visible) return null;
    return (
      <Activity mode={visible ? "visible" : "hidden"}>
        <VStack height="100%" gap={0}>
          {typeof children === "function" ? (
            <WorkspaceSurfaceContent render={children} />
          ) : (
            children
          )}
        </VStack>
      </Activity>
    );
  },
  (previous, next) => !previous.visible && !next.visible,
);

// Evaluate render factories inside Activity. Calling them in the parent builds
// hidden destinations on every fleet update, even before their first visit.
function WorkspaceSurfaceContent({ render }: { render: () => ReactNode }) {
  return render();
}
