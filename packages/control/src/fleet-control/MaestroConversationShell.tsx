import { createContext, useCallback, useContext, useEffect, type ReactNode } from "react";
import { MaestroVoiceShell } from "../maestro/VoiceShell";
import { HostHumanActionsProvider } from "./HostHumanActions";

const MaestroConversationContext = createContext<() => void>(() => {});

/** Go to Maestro and put the cursor in its composer, from anywhere in the app. */
export function useOpenMaestroConversation() {
  return useContext(MaestroConversationContext);
}

function focusMaestroComposer(attempt = 0) {
  const input = document.querySelector<HTMLElement>('[data-root-composer] [role="textbox"]');
  if (input) input.focus();
  // The Maestro page mounts after navigation; give it a few frames.
  else if (attempt < 10) requestAnimationFrame(() => focusMaestroComposer(attempt + 1));
}

/**
 * Maestro is the home page. This provider keeps the ways in: Ctrl+I
 * and the top bar's Maestro button navigate there and focus the composer.
 */
export function MaestroConversationShell({
  children,
  onOpen,
}: {
  children: ReactNode;
  onOpen: () => void;
}) {
  const open = useCallback(() => {
    onOpen();
    requestAnimationFrame(() => focusMaestroComposer());
  }, [onOpen]);
  useEffect(() => {
    const keydown = (event: KeyboardEvent) => {
      if (event.ctrlKey && !event.metaKey && !event.altKey && event.key.toLowerCase() === "i") {
        event.preventDefault();
        event.stopImmediatePropagation();
        open();
      }
    };
    window.addEventListener("keydown", keydown, true);
    return () => window.removeEventListener("keydown", keydown, true);
  }, [open]);
  return (
    <MaestroVoiceShell>
      <HostHumanActionsProvider>
        <MaestroConversationContext value={open}>{children}</MaestroConversationContext>
      </HostHumanActionsProvider>
    </MaestroVoiceShell>
  );
}
