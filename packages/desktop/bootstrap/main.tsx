import "@astryxdesign/core/reset.css";
import "@astryxdesign/core/astryx.css";
import "@astryxdesign/theme-neutral/theme.css";
import { useEffect, useEffectEvent, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import { Theme } from "@astryxdesign/core/theme";
import { neutralTheme } from "@astryxdesign/theme-neutral/built";
import { AppShell } from "@astryxdesign/core/AppShell";
import { Banner } from "@astryxdesign/core/Banner";
import { Button } from "@astryxdesign/core/Button";
import { VStack, HStack } from "@astryxdesign/core/Stack";
import { Heading, Text } from "@astryxdesign/core/Text";
import { desktopInvoke, type DesktopRuntimeStatus } from "../../control/src/platform";
import { AgentCanvasLogo } from "../../control/src/ui/AgentCanvasLogo";
import { WorkspaceErrorBoundary } from "../../control/src/WorkspaceErrorBoundary";

function Startup() {
  const [status, setStatus] = useState<DesktopRuntimeStatus>();
  const recovery = useRef(new URLSearchParams(window.location.search).has("displayRecovery"));
  const [error, setError] = useState(
    recovery.current
      ? "The workspace display stopped repeatedly. Retry the connection to reopen it. Your agents continue running."
      : "",
  );
  const [busy, setBusy] = useState(false);
  const working = useRef(false);
  const development = useRef(false);
  async function refresh(automatic = false) {
    if (working.current) return;
    if (!automatic) {
      recovery.current = false;
      setError("");
    }
    const value = await desktopInvoke<DesktopRuntimeStatus>("desktop_status");
    setStatus(value);
    development.current = value.development;
    if (automatic && recovery.current) return;
    if (value.phase === "ready") {
      // WebKit may discard a navigation requested before the bundled page has
      // finished loading, particularly when reopening a hidden workspace.
      if (document.readyState !== "complete")
        await new Promise<void>((resolve) =>
          window.addEventListener("load", () => resolve(), { once: true }),
        );
      await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
      await desktopInvoke("desktop_open_control");
    } else if (value.phase === "stopped" && value.runtimeVersion && value.canInitialize)
      await initialize();
  }
  const refreshFromEffect = useEffectEvent(() => {
    void refresh(true).catch((failure) => setError(String(failure)));
  });
  useEffect(() => {
    const reconnect = () => refreshFromEffect();
    reconnect();
    window.addEventListener("focus", reconnect);
    const timer = setInterval(() => {
      if (development.current) reconnect();
    }, 2000);
    return () => {
      clearInterval(timer);
      window.removeEventListener("focus", reconnect);
    };
  }, []);
  async function initialize() {
    if (working.current) return;
    working.current = true;
    setBusy(true);
    setError("");
    try {
      setStatus(await desktopInvoke<DesktopRuntimeStatus>("desktop_initialize"));
      working.current = false;
      await refresh();
    } catch (failure) {
      setError(String(failure));
    } finally {
      working.current = false;
      setBusy(false);
    }
  }
  return (
    <AppShell
      variant="surface"
      contentPadding={8}
      topNav={
        <HStack
          height="var(--spacing-12)"
          data-tauri-drag-region="deep"
          aria-label="Window title bar"
        />
      }
    >
      <VStack gap={6}>
        <VStack gap={2}>
          <AgentCanvasLogo size="large" decorative />
          <Heading level={1}>Agent Canvas</Heading>
          <Text color="secondary">Your projects, agents, and workspaces.</Text>
        </VStack>
        <Text>{status?.message ?? "Connecting to your local workspace…"}</Text>
        {status?.phase === "incompatible" && !status.canInitialize && !status.development && (
          <Text color="secondary">
            To adopt an older installation, finish local work, disable Launch at Login in the
            standalone Agent Canvas Host, and quit that Host. Then retry here. Existing
            configuration and credentials are preserved.
          </Text>
        )}
        {error && <Banner status="error" title="Workspace unavailable" description={error} />}
        <HStack gap={3}>
          {status?.canInitialize && (
            <Button
              label={busy ? "Starting…" : "Set up and open workspace"}
              isDisabled={busy}
              onClick={() => void initialize()}
            />
          )}
          <Button
            label="Retry connection"
            variant="secondary"
            isDisabled={busy}
            onClick={() => void refresh().catch((failure) => setError(String(failure)))}
          />
          {!status?.development && (
            <Button
              label="Open logs"
              variant="ghost"
              onClick={() =>
                void desktopInvoke("desktop_open_logs").catch((failure) =>
                  setError(String(failure)),
                )
              }
            />
          )}
        </HStack>
        <Text type="supporting" color="secondary">
          {status?.development
            ? "This window shares your development daemon and sessions. Keep bun run dev running; frontend changes reload automatically."
            : "Agent Canvas Host keeps your agents running when this window is closed."}
        </Text>
      </VStack>
    </AppShell>
  );
}

createRoot(document.getElementById("root")!).render(
  <WorkspaceErrorBoundary>
    <Theme theme={neutralTheme} mode="system">
      <Startup />
    </Theme>
  </WorkspaceErrorBoundary>,
);
