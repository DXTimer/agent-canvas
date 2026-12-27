import { useEffect, useRef, useState, type ReactNode } from "react";
import { HostActionsContext, useHostHumanActions } from "./host-human-actions-context";
import { WorkflowDecision, type WorkflowDecisionAction } from "./WorkflowDecision";
import type { HostHumanAction, HostHumanActions } from "@agent-canvas/shared";
import { Button } from "@astryxdesign/core/Button";
import { Banner } from "@astryxdesign/core/Banner";
import { VStack } from "@astryxdesign/core/Stack";
import { Text } from "@astryxdesign/core/Text";
import { List, ListItem } from "@astryxdesign/core/List";
import { WorkHeaderDialog } from "./WorkHeaderDialog";
import { WorkDecisionControls } from "./WorkAttention";
import { loadHostHumanActions } from "../data/client-work";
import { fleetStore } from "../data/store";

export function HostHumanActionsProvider({ children }: { children: ReactNode }) {
  const [snapshot, setSnapshot] = useState<HostHumanActions | null>(null);
  const [error, setError] = useState("");
  const refresh = useRef<() => Promise<void>>(async () => {});
  useEffect(() => {
    const controller = new AbortController();
    let active: Promise<void> | null = null;
    let dirty = false;
    function read(): Promise<void> {
      dirty = true;
      if (active) return active;
      active = (async () => {
        try {
          while (dirty && !controller.signal.aborted) {
            dirty = false;
            const next = await loadHostHumanActions(controller.signal);
            if (controller.signal.aborted) return;
            setSnapshot(next);
            setError("");
          }
        } catch (failure) {
          if (!controller.signal.aborted)
            setError(failure instanceof Error ? failure.message : "Could not read host actions.");
        } finally {
          active = null;
        }
      })();
      return active;
    }
    refresh.current = read;
    const update = () => {
      void read();
    };
    const unsubscribe = fleetStore.subscribeWorkUpdates(update);
    const timer = window.setInterval(update, 5000);
    window.addEventListener("online", update);
    update();
    return () => {
      controller.abort();
      unsubscribe();
      window.clearInterval(timer);
      window.removeEventListener("online", update);
    };
  }, []);
  return (
    <HostActionsContext value={{ snapshot, error, refresh: () => refresh.current() }}>
      {children}
    </HostActionsContext>
  );
}

export { useHostHumanActions };

export function HostHumanActionsNavigator() {
  const { snapshot, error, refresh, label, disabled } = useHostHumanActions();
  const [open, setOpen] = useState(false);
  const [selected, setSelected] = useState<string | null>(null);
  const actions = snapshot?.items ?? [];
  const groups = new Map<string, HostHumanAction[]>();
  for (const action of actions)
    groups.set(action.workId, [...(groups.get(action.workId) ?? []), action]);
  const current = selected ? (groups.get(selected) ?? []) : [];
  const sessions = [
    ...new Set(
      current.flatMap((action) =>
        "providerRequest" in action ? [action.providerRequest.target.sessionId] : [],
      ),
    ),
  ];
  return (
    <>
      <Button
        label={label}
        size="sm"
        variant="ghost"
        onClick={() => {
          setOpen(true);
          void refresh();
        }}
      />
      <WorkHeaderDialog title="Actions needed on this host" isOpen={open} onOpenChange={setOpen}>
        <VStack gap={3} style={{ overflowWrap: "anywhere" }}>
          <Text role="status">{label}</Text>
          {error || snapshot?.issues.length ? (
            <Banner
              status="warning"
              title="Action information is unavailable"
              description={
                error ||
                "Some sources could not be read. The total is unknown and responses are disabled until refreshed."
              }
            />
          ) : null}
          <Button label="Refresh actions" size="sm" onClick={() => void refresh()} />
          {snapshot?.staleProviderCount ? (
            <Text type="supporting">
              {snapshot.staleProviderCount} saved provider records have no matching live request.
              They remain in session history and are excluded from this count.
            </Text>
          ) : null}
          {selected ? (
            <>
              <Button label="All actions" variant="ghost" onClick={() => setSelected(null)} />
              <Text type="label">{current[0]?.title ?? "No actions remain for this work."}</Text>
              {current
                .filter((action) => action.kind === "workflow_decision")
                .map((action) => (
                  <WorkflowDecision
                    key={action.id}
                    action={action as WorkflowDecisionAction}
                    disabled={disabled}
                    refresh={refresh}
                  />
                ))}
              {sessions.length > 0 && (
                <WorkDecisionControls
                  compact
                  disabled={disabled}
                  refresh={refresh}
                  item={{
                    id: selected,
                    hostId: snapshot!.hostId,
                    session: null,
                    attention: { items: [], truncated: false },
                    providerSessions: sessions.map((id) => ({ id })),
                  }}
                />
              )}
            </>
          ) : (
            <List header="Work awaiting your response" hasDividers density="compact">
              {[...groups].map(([id, group]) => (
                <ListItem
                  key={id}
                  label={group[0]!.title}
                  description={`${group.length} ${group.length === 1 ? "action" : "actions"}`}
                  onClick={() => setSelected(id)}
                />
              ))}
            </List>
          )}
        </VStack>
      </WorkHeaderDialog>
    </>
  );
}
