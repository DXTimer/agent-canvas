// UI acceptance entry only. Uses the real FleetControl/store/client and daemon;
// the injected browser identity exercises rendering, not Google authentication.
import "@astryxdesign/core/reset.css";
import "@astryxdesign/core/astryx.css";
import "@astryxdesign/theme-neutral/theme.css";
import "../styles.css";
import { createRoot } from "react-dom/client";
import { Theme } from "@astryxdesign/core/theme";
import { neutralTheme } from "@astryxdesign/theme-neutral/built";
import { FleetControl } from "../fleet-control";
import { setBrowserSession } from "../deployment/browser-access";

const desktop = new URL(location.href).searchParams.get("surface") === "desktop";
setBrowserSession({
  browser: true,
  authenticated: true,
  csrfToken: "ui-fixture-only",
  member: {
    id: "ui-fixture-admin",
    name: "UI acceptance",
    administrator: new URL(location.href).searchParams.get("role") !== "member",
  },
});
createRoot(document.getElementById("root")!).render(
  <Theme theme={neutralTheme} mode="light">
    <FleetControl
      browserMode={!desktop}
      startView="sessions"
      startSettings={desktop ? "providers" : undefined}
    />
  </Theme>,
);
