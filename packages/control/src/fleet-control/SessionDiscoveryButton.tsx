import { useCallback, useEffect, useRef, useState } from "react";
import type { ClaudeSessionDiscoverySnapshot, DiscoveredClaudeSession } from "@agent-canvas/shared";
import { Banner } from "@astryxdesign/core/Banner";
import { Button } from "@astryxdesign/core/Button";
import { Dialog, DialogHeader } from "@astryxdesign/core/Dialog";
import { EmptyState } from "@astryxdesign/core/EmptyState";
import { Layout, LayoutContent, LayoutFooter } from "@astryxdesign/core/Layout";
import { List, ListItem } from "@astryxdesign/core/List";
import { HStack, VStack } from "@astryxdesign/core/Stack";
import { StatusDot, type StatusDotVariant } from "@astryxdesign/core/StatusDot";
import { Text } from "@astryxdesign/core/Text";
import { sessionDiscoveryApi } from "../data/client-session-discovery";

export function discoveredSessionStatus(row: DiscoveredClaudeSession): {
  label: string;
  variant: StatusDotVariant;
} {
  if (row.stale) return { label: "Status unavailable", variant: "neutral" };
  if (row.waitingFor)
    return { label: `Needs input · ${row.waitingFor.replaceAll("_", " ")}`, variant: "warning" };
  const state = row.state || row.status;
  if (state === "blocked" || state === "waiting")
    return { label: "Needs input", variant: "warning" };
  if (state === "busy" || state === "running" || state === "active")
    return { label: "Working", variant: "accent" };
  if (state === "idle" || state === "shell")
    return { label: state === "shell" ? "At shell prompt" : "Idle", variant: "neutral" };
  if (state === "failed" || state === "error") return { label: "Failed", variant: "error" };
  if (state === "completed" || state === "finished" || state === "done")
    return { label: "Finished", variant: "success" };
  return { label: state?.replaceAll("_", " ") || "Status unknown", variant: "neutral" };
}

export function SessionDiscoveryButton({
  onOpenSession,
}: {
  onOpenSession: (id: string) => Promise<void> | void;
}) {
  const [isOpen, setIsOpen] = useState(false);
  return (
    <>
      <Button label="Discover sessions" size="sm" variant="ghost" onClick={() => setIsOpen(true)} />
      {isOpen && (
        <SessionDiscoveryDialog onClose={() => setIsOpen(false)} onOpenSession={onOpenSession} />
      )}
    </>
  );
}

function SessionDiscoveryDialog({
  onClose,
  onOpenSession,
}: {
  onClose: () => void;
  onOpenSession: (id: string) => Promise<void> | void;
}) {
  const [snapshot, setSnapshot] = useState<ClaudeSessionDiscoverySnapshot>();
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [pendingId, setPendingId] = useState("");
  const requestId = useRef(0);
  const mounted = useRef(true);
  const load = useCallback(async (refresh = false) => {
    const request = ++requestId.current;
    setLoading(true);
    try {
      const result = await (refresh ? sessionDiscoveryApi.refresh() : sessionDiscoveryApi.list());
      if (mounted.current && request === requestId.current) {
        setSnapshot(result);
        setError("");
      }
    } catch (reason) {
      if (mounted.current && request === requestId.current)
        setError(reason instanceof Error ? reason.message : String(reason));
    } finally {
      if (mounted.current && request === requestId.current) setLoading(false);
    }
  }, []);
  useEffect(() => {
    mounted.current = true;
    void load();
    const timer = setInterval(() => {
      if (!document.hidden) void load();
    }, 10_000);
    return () => {
      mounted.current = false;
      requestId.current += 1;
      clearInterval(timer);
    };
  }, [load]);
  const open = async (row: DiscoveredClaudeSession) => {
    if (pendingId || (!row.managedSessionId && (!row.adoption?.available || row.stale))) return;
    setPendingId(row.id);
    setError("");
    try {
      let id = row.managedSessionId;
      if (!id) {
        const result = await sessionDiscoveryApi.adopt(row.id);
        id = result.session.id;
        // Adoption succeeded even if opening the conversation later fails.
        if (mounted.current)
          setSnapshot(
            (current) =>
              current && {
                ...current,
                sessions: current.sessions.map((item) =>
                  item.id === row.id ? { ...item, managedSessionId: id } : item,
                ),
              },
          );
      }
      await onOpenSession(id);
      if (mounted.current) onClose();
    } catch (reason) {
      if (mounted.current) setError(reason instanceof Error ? reason.message : String(reason));
    } finally {
      if (mounted.current) setPendingId("");
    }
  };
  const failures = [
    ...new Set(snapshot?.sources.flatMap((source) => (source.error ? [source.error] : [])) ?? []),
  ];
  return (
    // Existing Sessions frame stays behind this 720px modal. Header/footer stay
    // fixed; dense rows scroll. Dialog constrains width to the viewport on mobile.
    <Dialog
      isOpen
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
      width="calc(var(--spacing-12) * 15)"
    >
      <Layout
        height="auto"
        header={
          <DialogHeader
            title="Discover sessions"
            subtitle="Claude Code sessions on this host"
            onOpenChange={onClose}
          />
        }
        content={
          <LayoutContent padding={0}>
            <VStack gap={0}>
              {error && (
                <Banner
                  container="section"
                  status="error"
                  title="Session discovery needs attention"
                  description={error}
                />
              )}
              {failures.length > 0 && (
                <Banner
                  container="section"
                  status="warning"
                  title="Some session details could not be refreshed"
                  description={failures.join(" ")}
                />
              )}
              {!snapshot && loading && (
                <VStack padding={4}>
                  <Text>Looking for sessions…</Text>
                </VStack>
              )}
              {snapshot && snapshot.sessions.length === 0 && (
                <EmptyState
                  isCompact
                  title="No Claude Code sessions found"
                  description="Start Claude Code on this host, then refresh to bring its session into Canvas."
                />
              )}
              {snapshot && snapshot.sessions.length > 0 && (
                <List
                  header={
                    <HStack paddingInline={2} paddingBlock={2}>
                      <Text type="supporting">
                        {snapshot.sessions.length} sessions on this host
                      </Text>
                    </HStack>
                  }
                  density="compact"
                  hasDividers
                >
                  {snapshot.sessions.map((row) => {
                    const status = discoveredSessionStatus(row);
                    const reason = row.managedSessionId
                      ? "Already in Canvas"
                      : row.adoption?.reason ||
                        (row.stale
                          ? "Refresh this session before bringing it into Canvas."
                          : "This session cannot be attached yet.");
                    return (
                      <ListItem
                        key={row.id}
                        label={
                          row.name ||
                          row.cwd?.split("/").filter(Boolean).at(-1) ||
                          "Claude Code session"
                        }
                        description={
                          <VStack gap={1}>
                            {row.cwd && (
                              <Text type="supporting" maxLines={1}>
                                {row.cwd}
                              </Text>
                            )}
                            <HStack gap={1.5} vAlign="center" wrap="wrap">
                              <StatusDot variant={status.variant} label={status.label} />
                              <Text type="supporting">{status.label}</Text>
                              <Text type="supporting">
                                {row.kind || (row.backgroundId ? "Background" : "Terminal")}
                              </Text>
                            </HStack>
                            {(!row.adoption?.available || row.stale) && (
                              <Text type="supporting">{reason}</Text>
                            )}
                          </VStack>
                        }
                        endContent={
                          <Button
                            label={row.managedSessionId ? "Open in Canvas" : "Bring into Canvas"}
                            size="sm"
                            isDisabled={
                              Boolean(pendingId) ||
                              (!row.managedSessionId && (!row.adoption?.available || row.stale))
                            }
                            isLoading={pendingId === row.id}
                            tooltip={
                              row.managedSessionId || row.adoption?.available ? undefined : reason
                            }
                            onClick={() => {
                              void open(row);
                            }}
                          />
                        }
                      />
                    );
                  })}
                </List>
              )}
            </VStack>
          </LayoutContent>
        }
        footer={
          <LayoutFooter hasDivider>
            <HStack gap={2} hAlign="end" wrap="wrap">
              <Button
                label="Refresh"
                isLoading={loading}
                isDisabled={Boolean(pendingId)}
                onClick={() => {
                  void load(true);
                }}
              />
              <Button label="Close" variant="ghost" onClick={onClose} />
            </HStack>
          </LayoutFooter>
        }
      />
    </Dialog>
  );
}
