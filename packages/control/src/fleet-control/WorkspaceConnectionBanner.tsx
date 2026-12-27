import { useEffect, useState } from "react";
import { StatusNotice } from "../status/StatusCenter";
import { Button } from "@astryxdesign/core/Button";
import { desktopInvoke, isDesktop, type DesktopRuntimeStatus } from "../platform";

export function WorkspaceConnectionBanner() {
  const [problem, setProblem] = useState("");
  useEffect(() => {
    let mounted = true;
    const check = async () => {
      try {
        if (isDesktop()) {
          const status = await desktopInvoke<DesktopRuntimeStatus>("desktop_status");
          if (mounted)
            setProblem(status.updateMessage || (status.phase === "ready" ? "" : status.message));
        } else {
          const response = await fetch("/health", { signal: AbortSignal.timeout(5000) });
          if (!response.ok) throw new Error("Daemon unavailable");
          if (mounted) setProblem("");
        }
      } catch {
        if (mounted)
          setProblem(
            "The local workspace is disconnected. Reconnection is automatic; your unsent drafts are still here.",
          );
      }
    };
    void check();
    const timer = setInterval(() => void check(), 10000);
    window.addEventListener("focus", check);
    return () => {
      mounted = false;
      clearInterval(timer);
      window.removeEventListener("focus", check);
    };
  }, []);
  if (!problem) return null;
  return (
    <StatusNotice
      source="Workspace"
      container="section"
      status="warning"
      title="Workspace status"
      description={problem}
      endContent={
        isDesktop() ? (
          <Button
            label="Open recovery"
            variant="secondary"
            onClick={() =>
              void desktopInvoke("desktop_show_startup").catch((error) => setProblem(String(error)))
            }
          />
        ) : undefined
      }
    />
  );
}
