import { Children, useCallback, useEffect, useRef, useState } from "react";
import type { PendingProviderRequest, WorkAttentionItem, WorkItem } from "@agent-canvas/shared";
import { StatusNotice } from "../status/StatusCenter";
import { Button } from "@astryxdesign/core/Button";
import { Link } from "@astryxdesign/core/Link";
import { Grid } from "@astryxdesign/core/Grid";
import { VStack } from "@astryxdesign/core/Stack";
import { Heading, Text } from "@astryxdesign/core/Text";
import { inspectWork } from "../data/client-work";
import { SessionProviderAttention } from "./SessionProviderAttention";

export function SavedDecision({
  target,
}: {
  target: WorkAttentionItem;
  disabled?: boolean;
  refresh: () => Promise<void>;
  onSaved: () => void;
}) {
  return (
    <VStack gap={2}>
      <Text>{target.title}</Text>
      {target.body && <Text type="supporting">{target.body}</Text>}
      <Text type="supporting">Open the worker session to respond to its current request.</Text>
      {target.links
        .filter((link) => !link.href.startsWith("/api/"))
        .map((link) => (
          <Link key={link.href} href={link.href} isStandalone>
            {link.label}
          </Link>
        ))}
    </VStack>
  );
}

function matchesProvider(target: WorkAttentionItem, request: PendingProviderRequest) {
  if (target.hostId !== request.target.hostId || target.sessionId !== request.target.sessionId)
    return false;
  return (
    (request.event.type === "approval_request" &&
      target.id === `approval:${request.event.approvalId}`) ||
    (request.event.type === "user_input_request" &&
      target.type === "question" &&
      target.title === request.event.prompt &&
      target.createdAt === request.event.timestamp)
  );
}

type DecisionWork = Pick<WorkItem, "id" | "hostId" | "session" | "attention"> & {
  providerSessions?: { id: string }[];
};

export function WorkDecisionControls({
  item: current,
  refresh,
  compact = false,
  disabled = false,
  onVisibilityChange,
}: {
  item: DecisionWork;
  refresh: () => Promise<void>;
  compact?: boolean;
  disabled?: boolean;
  onVisibilityChange?: (visible: boolean) => void;
}) {
  const [acknowledged, setAcknowledged] = useState(0);
  useEffect(() => {
    if (!compact || !acknowledged) return;
    const timer = window.setTimeout(() => setAcknowledged(0), 1000);
    return () => window.clearTimeout(timer);
  }, [compact, acknowledged]);
  const [providerVisible, setProviderVisible] = useState<Record<string, boolean>>({});
  const onProviderVisibilityChange = useCallback((sessionId: string, visible: boolean) => {
    setProviderVisible((current) =>
      current[sessionId] === visible ? current : { ...current, [sessionId]: visible },
    );
  }, []);
  const [providerRequests, setProviderRequests] = useState<
    Record<string, PendingProviderRequest[]>
  >({});
  const onRequestsChanged = useCallback((sessionId: string, requests: PendingProviderRequest[]) => {
    setProviderRequests((current) => ({ ...current, [sessionId]: requests }));
  }, []);
  const sessions =
    current.providerSessions ?? (current.session ? [{ id: current.session.id }] : []);
  const requests = sessions.flatMap((session) => providerRequests[session.id] ?? []);
  const saved = current.attention.items.filter(
    (target) =>
      target.state === "open" &&
      target.type !== "review_ready" &&
      !requests.some((request) => matchesProvider(target, request)),
  );
  const visible = !!(saved.length || sessions.some((session) => providerVisible[session.id]));
  useEffect(() => {
    onVisibilityChange?.(visible);
  }, [visible, onVisibilityChange]);
  return (
    <VStack gap={2} width="100%" style={{ overflowWrap: "anywhere" }}>
      {!compact && visible && <Heading level={3}>Needs your decision</Heading>}
      {acknowledged > 0 && (
        <StatusNotice
          source="Task decisions"
          status="success"
          title="Response saved."
          isDismissable
        />
      )}
      {/* The chat owns the frame. Use at most two 320px columns, stacked on mobile. */}
      <Grid
        columns={
          compact && requests.length + saved.length > 1
            ? { minWidth: 320, max: 2, repeat: "fit" }
            : 1
        }
        gap={4}
        width="100%"
        align="start"
      >
        {sessions.map((session) => (
          <SessionProviderAttention
            key={JSON.stringify([current.hostId, session.id])}
            sessionId={session.id}
            hostId={current.hostId}
            disabled={disabled}
            inDecisionGrid
            onRequestsChanged={onRequestsChanged}
            activeOnly={compact}
            onVisibilityChange={onProviderVisibilityChange}
            onResponded={() => {
              void refresh().catch(() => {});
            }}
            renderRequests={(_, controls) =>
              Children.map(controls, (control) => (
                <VStack data-task-decision="provider" style={{ minWidth: 0 }}>
                  {control}
                </VStack>
              ))
            }
          />
        ))}
        {saved.map((target) => (
          <SavedDecision
            key={JSON.stringify([target.hostId, target.sessionId, target.nodeId, target.id])}
            target={target}
            disabled={disabled}
            refresh={refresh}
            onSaved={() => setAcknowledged((current) => current + 1)}
          />
        ))}
      </Grid>
      {current.attention.truncated && (
        <Text type="supporting">More saved decisions are available in the worker session.</Text>
      )}
    </VStack>
  );
}

export function WorkAttention({
  item,
  onRefresh,
}: {
  item: WorkItem;
  onRefresh?: (item: WorkItem) => void;
}) {
  const [fresh, setFresh] = useState<{ source: WorkItem; current: WorkItem } | null>(null);
  const [error, setError] = useState("");
  async function refresh() {
    try {
      const next = await inspectWork(item.id, new AbortController().signal);
      setFresh({ source: item, current: next });
      setError("");
      onRefresh?.(next);
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : "Could not refresh task decisions.");
      throw failure;
    }
  }
  return (
    <VStack gap={2}>
      {error && (
        <StatusNotice
          source="Task decisions"
          status="warning"
          title="Task decisions unavailable"
          description={error}
        />
      )}
      <WorkDecisionControls
        item={fresh?.source === item ? fresh.current : item}
        refresh={refresh}
        disabled={!!error}
      />
    </VStack>
  );
}
