import "@astryxdesign/core/reset.css";
import "@astryxdesign/core/astryx.css";
import "@astryxdesign/theme-neutral/theme.css";
import { useLayoutEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import { Button } from "@astryxdesign/core/Button";
import { VStack } from "@astryxdesign/core/Stack";
import { Text } from "@astryxdesign/core/Text";
import { Theme } from "@astryxdesign/core/theme";
import { neutralTheme } from "@astryxdesign/theme-neutral/built";
import { WorkspaceErrorBoundary } from "./WorkspaceErrorBoundary";

function Workspace() {
  const [crash, setCrash] = useState("");
  useLayoutEffect(() => {
    if (crash === "effect") throw new Error("Fixture layout effect failed");
  }, [crash]);
  if (crash === "render") throw new Error("Fixture render failed");
  return (
    <Theme theme={neutralTheme}>
      <VStack gap={3}>
        <Text>Workspace is running</Text>
        <Button label="Fail render" onClick={() => setCrash("render")} />
        <Button label="Fail effect" onClick={() => setCrash("effect")} />
      </VStack>
    </Theme>
  );
}

createRoot(document.getElementById("root")!).render(
  <WorkspaceErrorBoundary>
    <Workspace />
  </WorkspaceErrorBoundary>,
);
