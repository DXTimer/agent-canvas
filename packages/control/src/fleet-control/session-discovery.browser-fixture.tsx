import { useState } from "react";
import { createRoot } from "react-dom/client";
import { Theme } from "@astryxdesign/core/theme";
import { neutralTheme } from "@astryxdesign/theme-neutral/built";
import { VStack } from "@astryxdesign/core/Stack";
import { Text } from "@astryxdesign/core/Text";
import "@astryxdesign/core/reset.css";
import "@astryxdesign/core/astryx.css";
import "@astryxdesign/theme-neutral/theme.css";
import { SessionDiscoveryButton } from "./SessionDiscoveryButton";

function Fixture() {
  const [selected, setSelected] = useState("");
  return (
    <Theme theme={neutralTheme}>
      <VStack padding={4} gap={3}>
        <SessionDiscoveryButton onOpenSession={setSelected} />
        <VStack data-testid="selected-session">
          <Text>{selected}</Text>
        </VStack>
      </VStack>
    </Theme>
  );
}
createRoot(document.getElementById("root")!).render(<Fixture />);
