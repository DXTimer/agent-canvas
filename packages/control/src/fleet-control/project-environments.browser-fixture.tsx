import { useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import type { LibraryMcpDefinition } from "@agent-canvas/shared";
import { Theme } from "@astryxdesign/core/theme";
import { neutralTheme } from "@astryxdesign/theme-neutral/built";
import { VStack } from "@astryxdesign/core/Stack";
import { SecretsView } from "./SecretsView";
import { McpSecretReferences } from "./McpSecretReferences";
import "@astryxdesign/theme-neutral/theme.css";
import "@astryxdesign/core/reset.css";
import "@astryxdesign/core/astryx.css";
function Fixture() {
  const [definition, setDefinition] = useState<LibraryMcpDefinition>();
  useEffect(() => {
    void fetch("/fixture-definition")
      .then((response) => response.json())
      .then(setDefinition);
  }, []);
  return (
    <VStack padding={4} gap={4}>
      <SecretsView projectId="project" />
      {definition && (
        <McpSecretReferences
          definition={definition}
          onSaved={(library) => setDefinition(library.mcps[0].definition)}
        />
      )}
    </VStack>
  );
}
createRoot(document.getElementById("root")!).render(
  <Theme theme={neutralTheme} mode="light">
    <Fixture />
  </Theme>,
);
