import { createRoot } from "react-dom/client";
import { Theme } from "@astryxdesign/core/theme";
import { neutralTheme } from "@astryxdesign/theme-neutral/built";
import { VStack } from "@astryxdesign/core/Stack";
import { SecretAccessSection } from "./SecretAccessSection";
import "@astryxdesign/theme-neutral/theme.css";
import "@astryxdesign/core/reset.css";
import "@astryxdesign/core/astryx.css";

const params = new URLSearchParams(location.search);
createRoot(document.getElementById("root")!).render(
  <Theme theme={neutralTheme} mode={params.get("theme") === "dark" ? "dark" : "light"}>
    <VStack padding={4} gap={3}>
      <SecretAccessSection connection="default" canApprove={false} />
    </VStack>
  </Theme>,
);
