import { Component, useState, type ErrorInfo, type ReactNode } from "react";
import { Theme } from "@astryxdesign/core/theme";
import { neutralTheme } from "@astryxdesign/theme-neutral/built";
import { AppShell } from "@astryxdesign/core/AppShell";
import { Banner } from "@astryxdesign/core/Banner";
import { Button } from "@astryxdesign/core/Button";
import { HStack, VStack } from "@astryxdesign/core/Stack";
import { Heading, Text } from "@astryxdesign/core/Text";
import { readAppAppearance } from "./appearance";
import { desktopInvoke, isDesktop } from "./platform";

function WorkspaceRecovery({ onRetry }: { onRetry: () => void }) {
  const [problem, setProblem] = useState("");
  return (
    <Theme theme={neutralTheme} mode={readAppAppearance()}>
      {/* Frame: 48px drag region and a fluid recovery column, matching startup. */}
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
          <Heading level={1}>Workspace display interrupted</Heading>
          <Text>The interface hit a problem. Retry to reopen your workspace.</Text>
          {isDesktop() && <Text color="secondary">Your agents continue running.</Text>}
          <HStack gap={3} wrap="wrap">
            <Button label="Retry workspace" onClick={onRetry} />
            <Button
              label="Reload interface"
              variant="secondary"
              onClick={() => window.location.reload()}
            />
            {isDesktop() && (
              <Button
                label="Open recovery"
                variant="ghost"
                onClick={() =>
                  void desktopInvoke("desktop_show_startup").catch((failure) =>
                    setProblem(String(failure)),
                  )
                }
              />
            )}
          </HStack>
          {problem && <Banner status="error" title="Recovery unavailable" description={problem} />}
        </VStack>
      </AppShell>
    </Theme>
  );
}

/** Keep recovery outside DesktopActivity so a failed or suspended tree cannot hide it. */
export class WorkspaceErrorBoundary extends Component<
  { children: ReactNode },
  { failed: boolean }
> {
  state = { failed: false };

  static getDerivedStateFromError() {
    return { failed: true };
  }

  componentDidCatch(error: Error, info: ErrorInfo) {
    console.error("Workspace rendering failed", error, info.componentStack);
    try {
      // Keep the latest crash locally across reloads, without growing storage or
      // sending session content to an external reporting service.
      window.localStorage.setItem(
        "agent-canvas:display-error:v1",
        JSON.stringify({
          at: new Date().toISOString(),
          path: window.location.pathname,
          error: String(error).slice(0, 2_000),
          stack: error.stack?.slice(0, 8_000),
          componentStack: info.componentStack?.slice(0, 8_000),
        }),
      );
    } catch {
      // Recovery must still render when storage is unavailable.
    }
  }

  render() {
    return this.state.failed ? (
      <WorkspaceRecovery onRetry={() => this.setState({ failed: false })} />
    ) : (
      this.props.children
    );
  }
}
