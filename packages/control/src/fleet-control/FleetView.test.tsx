import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";

import { renderFleetView } from "./FleetView";

const daemonPill = {
  status: "live",
  label: "daemon connected",
};

test("renders the Astryx fleet onboarding state", () => {
  const markup = renderToStaticMarkup(
    renderFleetView({
      fleetSummary: "0 machines · 0 live · 0 awaiting setup",
      daemonPill,
      machines: [],
      openRegister: () => undefined,
    }),
  );

  expect(markup).toContain("No machines registered");
  expect(markup).toContain("Register machine");
  expect(markup).toContain("astryx-empty-state");
});

test("renders machine status, diagnostics, trust, and preserved actions", () => {
  const markup = renderToStaticMarkup(
    renderFleetView({
      fleetSummary: "1 machines · 1 live · 0 awaiting setup",
      daemonPill,
      openRegister: () => undefined,
      machines: [
        {
          id: "host-1",
          name: "studio-mac",
          addr: "127.0.0.1:47821",
          os: "macOS",
          status: "live",
          statusLabel: "LIVE",
          local: false,
          releaseText: "release-1",
          releaseTitle: "daemon release-1",
          showUpdate: true,
          tools: [
            { name: "codex", enabled: true, on: true },
            { name: "claude", enabled: false, on: false },
          ],
          trustBadges: [{ label: "read-only" }, { label: "2 approved roots" }],
          showLoad: true,
          load: 0.42,
          sessText: "2 sessions",
          diagnosticText: "CPU 12% · RAM 31%",
          showHint: false,
          showEdit: true,
          showPair: true,
          showRestartDaemon: true,
          updateLabel: "Update now",
          btnLabel: "Connect",
          edit: () => undefined,
          manualPair: () => undefined,
          update: () => undefined,
          restartDaemon: () => undefined,
          action: () => undefined,
        },
      ],
    }),
  );

  expect(markup).toContain("studio-mac");
  expect(markup).toContain("CPU 12% · RAM 31%");
  expect(markup).toContain("read-only");
  expect(markup).toContain("Update available");
  expect(markup).toContain("Edit");
  expect(markup).toContain("Pair");
  expect(markup).toContain("Update now");
  expect(markup).toContain("Restart daemon");
  expect(markup).toContain("Connect");
});
