import React from "react";
import { createRoot } from "react-dom/client";
import { Theme } from "@astryxdesign/core/theme";
import { neutralTheme } from "@astryxdesign/theme-neutral/built";
import { AppShell } from "@astryxdesign/core/AppShell";
import { SideNav, SideNavItem } from "@astryxdesign/core/SideNav";
import { HStack, StackItem, VStack } from "@astryxdesign/core/Stack";
import { Button } from "@astryxdesign/core/Button";
import { Dialog } from "@astryxdesign/core/Dialog";
import { Text } from "@astryxdesign/core/Text";
import { Tooltip } from "@astryxdesign/core/Tooltip";
import { MessageSquare, Terminal } from "lucide-react";
import { writeSessionTerminalZoom } from "./terminalAppearance";
import { SessionTerminalPane } from "./SessionTerminalPaneLazy";
import type { NativeTerminalEvent } from "../../platform";
import "@astryxdesign/core/reset.css";
import "@astryxdesign/core/astryx.css";
import "@astryxdesign/theme-neutral/theme.css";
import "../../styles.css";

export type PresentationEvidence = {
  sessionId: string;
  appearance?: { colorScheme: "light" | "dark"; fontSize: number };
  release: boolean;
  bounds: {
    x: number;
    y: number;
    width: number;
    height: number;
    viewportWidth: number;
    viewportHeight: number;
  } | null;
  focus: boolean;
  exclusions: { x: number; y: number; width: number; height: number; cornerRadius: number }[];
};
declare global {
  interface Window {
    nativePresentationEvidence: PresentationEvidence[];
    emitNativeTerminalEvent: (sessionId: string, action: string) => void;
    emitNativeTerminalGeometry: (event: NativeTerminalEvent) => void;
    nativePreparationEvidence: { sessionId: string; hostId: string }[];
  }
}
window.nativePresentationEvidence = [];
window.nativePreparationEvidence = [];
// Presentation-contract double only. Actual AppKit/Metal and real Claude
// acceptance are recorded separately in desktop/NATIVE-TERMINAL.md.
Object.assign(window, {
  __TAURI__: {
    core: {
      invoke: async (command: string, request: PresentationEvidence & { hostId: string }) => {
        if (command === "desktop_native_terminal_status") return { available: true };
        if (command === "desktop_native_terminal_prepare") {
          window.nativePreparationEvidence.push(request);
          return request.hostId === "local-fixture";
        }
        window.nativePresentationEvidence.push(request);
      },
    },
    event: {
      listen: async (name: string, handler: (event: { payload: NativeTerminalEvent }) => void) => {
        if (name === "desktop:native-terminal-event") {
          window.emitNativeTerminalEvent = (sessionId, action) =>
            handler({ payload: { sessionId, action } as NativeTerminalEvent });
          window.emitNativeTerminalGeometry = (payload) => handler({ payload });
        }
        return () => {};
      },
    },
  },
});
function Fixture() {
  const [mode, setMode] = React.useState<"light" | "dark">("light");
  const [shown, setShown] = React.useState(true);
  const [collapsed, setCollapsed] = React.useState(false);
  const [dialog, setDialog] = React.useState(false);
  const [sessionId, setSessionId] = React.useState("session-one");
  return (
    <Theme theme={neutralTheme} mode={mode}>
      <AppShell
        height="fill"
        variant="section"
        contentPadding={0}
        topNav={
          <HStack height="var(--spacing-12)" gap={2} paddingInline={3}>
            <Tooltip content="Sidebar hint" placement="below">
              <Button label="Toggle sidebar" onClick={() => setCollapsed(!collapsed)} />
            </Tooltip>
            <Button label="Toggle terminal" onClick={() => setShown(!shown)} />
            <Button label="Open dialog" onClick={() => setDialog(true)} />
            <Button
              label="Toggle theme"
              onClick={() => setMode(mode === "light" ? "dark" : "light")}
            />
            <Button
              label="Zoom terminal"
              onClick={() => writeSessionTerminalZoom(sessionId, 120)}
            />
            <Button label="Next session" onClick={() => setSessionId("session-two")} />
          </HStack>
        }
        sideNav={
          <SideNav
            resizable={{ defaultWidth: 280 }}
            collapsible={{ isCollapsed: collapsed, hasButton: false }}
          >
            <VStack role="listbox" aria-label="Session navigation">
              <SideNavItem label="Terminal" icon={Terminal} isSelected />
              <Tooltip content="Sessions hint" placement="end">
                <SideNavItem label="Sessions" icon={MessageSquare} />
              </Tooltip>
            </VStack>
          </SideNav>
        }
      >
        {shown ? (
          <HStack width="100%" height="100%" gap={0} vAlign="stretch">
            <StackItem size="fill" className="session-primary-terminal-astryx">
              <SessionTerminalPane
                key={sessionId}
                sessionId={sessionId}
                hostId="local-fixture"
                live
              />
            </StackItem>
          </HStack>
        ) : (
          <Text>Another destination</Text>
        )}
        <Dialog isOpen={dialog} onOpenChange={setDialog} aria-label="Test overlay">
          <VStack gap={3}>
            <Text>Overlay above native content</Text>
            <Button label="Close dialog" onClick={() => setDialog(false)} />
          </VStack>
        </Dialog>
      </AppShell>
    </Theme>
  );
}
createRoot(document.getElementById("root")!).render(<Fixture />);
