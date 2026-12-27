import { useEffect, useRef, useState, type ReactNode } from "react";
import type { PendingProviderRequest, ProviderResponseReceipt } from "@agent-canvas/shared";
import { StatusNotice } from "../status/StatusCenter";
import { Button } from "@astryxdesign/core/Button";
import { VStack } from "@astryxdesign/core/Stack";
import { Text } from "@astryxdesign/core/Text";
import { loadProviderRequests, respondToApproval, respondToUserInput } from "../data/client";
import { fleetStore } from "../data/store";
import { ProviderRequestControls, providerRequestIdentity } from "./ProviderRequestControls";

// Fits the existing 420px inspector and the full-width chat. At mobile widths
// details wrap and actions remain on wrapping rows; no additional panel opens.
export function SessionProviderAttention({
  sessionId,
  hostId,
  onResponded,
  disabled,
  renderRequests,
  inDecisionGrid,
  onRequestsChanged,
  activeOnly = false,
  onVisibilityChange,
}: {
  sessionId: string;
  hostId?: string;
  onResponded?: () => void;
  disabled?: boolean;
  renderRequests?: (requests: PendingProviderRequest[], controls: ReactNode[]) => ReactNode;
  inDecisionGrid?: boolean;
  onRequestsChanged?: (sessionId: string, requests: PendingProviderRequest[]) => void;
  activeOnly?: boolean;
  onVisibilityChange?: (sessionId: string, visible: boolean) => void;
}) {
  const [requests, setRequests] = useState<PendingProviderRequest[]>([]);
  const [error, setError] = useState("");
  const [readError, setReadError] = useState("");
  const [receipt, setReceipt] = useState<{ text: string } | null>(null);
  const [responses, setResponses] = useState<ProviderResponseReceipt[]>([]);
  const [rejectedRequests, setRejectedRequests] = useState<PendingProviderRequest[]>([]);
  const refreshRef = useRef<() => Promise<void>>(async () => {});
  const approvalActionIds = useRef(new Map<string, string>());
  useEffect(() => {
    if (!activeOnly || !receipt) return;
    const timer = window.setTimeout(() => setReceipt(null), 1000);
    return () => window.clearTimeout(timer);
  }, [activeOnly, receipt]);
  const visible = !!(requests.length || rejectedRequests.length);
  useEffect(() => {
    onVisibilityChange?.(sessionId, visible);
  }, [sessionId, visible, onVisibilityChange]);
  useEffect(() => {
    onRequestsChanged?.(sessionId, requests);
  }, [sessionId, requests, onRequestsChanged]);
  useEffect(() => {
    const controller = new AbortController();
    let reading = false;
    let dirty = false;
    async function refresh() {
      dirty = true;
      if (reading || controller.signal.aborted) return;
      reading = true;
      try {
        while (dirty && !controller.signal.aborted) {
          dirty = false;
          try {
            const current = await loadProviderRequests(sessionId, controller.signal);
            if (controller.signal.aborted) return;
            if (
              current.requests.some(
                (item) =>
                  item.target.sessionId !== sessionId || (hostId && item.target.hostId !== hostId),
              )
            )
              throw new Error(
                "The provider request belongs to a different worker. Refresh its work details.",
              );
            setRequests(current.requests);
            setResponses([
              ...new Map(
                current.responses.map((response) => [response.target.token, response]),
              ).values(),
            ]);
            setReadError("");
          } catch (failure) {
            if (!controller.signal.aborted)
              setReadError(
                failure instanceof Error ? failure.message : "Could not load provider requests.",
              );
          }
        }
      } finally {
        reading = false;
      }
    }
    refreshRef.current = refresh;
    const unsubscribe = fleetStore.subscribeWorkUpdates(() => void refresh());
    const online = () => void refresh();
    window.addEventListener("online", online);
    void refresh();
    return () => {
      controller.abort();
      unsubscribe();
      window.removeEventListener("online", online);
    };
  }, [sessionId, hostId]);

  async function respond(request: PendingProviderRequest, answer: string) {
    setError("");
    let accepted = false;
    try {
      const common = { requestId: request.event.requestId, expectedTarget: request.target };
      if (request.event.type === "approval_request") {
        if (answer !== "allow" && answer !== "deny") return false;
        const { approvalId, bindingId } = request.event;
        if (!approvalId || !bindingId)
          throw new Error("This approval has no authoritative identity. Refresh its session.");
        let actionId = approvalActionIds.current.get(request.target.token);
        if (!actionId) {
          actionId = crypto.randomUUID();
          approvalActionIds.current.set(request.target.token, actionId);
        }
        const result = await respondToApproval(sessionId, {
          ...common,
          decision: answer,
          approvalId,
          bindingId,
          actionId,
        });
        if (result.approval?.state !== "resolved")
          throw new Error(
            "Approval delivery is unconfirmed. Refresh its session before continuing.",
          );
      } else await respondToUserInput(sessionId, { ...common, text: answer });
      accepted = true;
      setRejectedRequests((current) =>
        current.filter(
          (item) => providerRequestIdentity(item) !== providerRequestIdentity(request),
        ),
      );
      setRequests((current) =>
        current.filter((item) => item.target.token !== request.target.token),
      );
      setReceipt({
        text: `Response sent for request ${request.event.requestId}. Provider receipt of the response and worker progress are separate; check the worker report below. Completion still requires human confirmation.`,
      });
      onResponded?.();
    } catch (failure) {
      if (request.event.type === "user_input_request")
        setRejectedRequests((current) => [
          ...current.filter(
            (item) => providerRequestIdentity(item) !== providerRequestIdentity(request),
          ),
          request,
        ]);
      setError(failure instanceof Error ? failure.message : "Could not send the response.");
    }
    await refreshRef.current();
    return accepted;
  }
  const controls = [
    ...requests,
    ...rejectedRequests.filter(
      (rejected) =>
        !requests.some(
          (request) => providerRequestIdentity(request) === providerRequestIdentity(rejected),
        ),
    ),
  ].map((request) => (
    <ProviderRequestControls
      key={providerRequestIdentity(request)}
      request={request}
      disabled={
        disabled ||
        !!readError ||
        (request.event.type === "approval_request" &&
          (!request.event.approvalId || !request.event.bindingId)) ||
        !requests.some((current) => current.target.token === request.target.token)
      }
      onRespond={respond}
    />
  ));
  return (
    <VStack gap={3} style={inDecisionGrid ? { display: "contents" } : undefined}>
      {error && (
        <StatusNotice
          source="Provider requests"
          noticeKey={`${sessionId}:response:${error}`}
          status="error"
          title="Response not accepted"
          description={error}
        />
      )}
      {readError && (
        <StatusNotice
          source="Provider requests"
          noticeKey={`${sessionId}:request-read:${readError}`}
          status="warning"
          title="Provider requests unavailable"
          description={readError}
          endContent={
            <Button
              label="Refresh provider requests"
              size="sm"
              onClick={() => void refreshRef.current()}
            />
          }
        />
      )}
      {receipt && (
        <StatusNotice
          source="Provider requests"
          noticeKey={`${sessionId}:response-receipt:${receipt.text}`}
          status="info"
          title="Response sent to provider"
          description={receipt.text}
          isDismissable
          onDismiss={() => setReceipt(null)}
        />
      )}
      {!activeOnly && responses.length > 0 && (
        <VStack gap={2} style={inDecisionGrid ? { gridColumn: "1 / -1", minWidth: 0 } : undefined}>
          {responses.map((response) => (
            <Text key={response.target.token} type="supporting">
              Saved response for request {response.requestId}: {response.answer}.{" "}
              {response.approval &&
                `Provider decision ${response.approval.decision}, scope ${response.approval.scope}${response.approval.optionId ? `, option ${response.approval.optionId}` : ""}. `}
              {response.delivery === "acknowledged"
                ? "Provider acknowledged"
                : "Sent; provider acknowledgment not yet recorded"}{" "}
              {response.timestamp}. Worker results are recorded separately.
            </Text>
          ))}
        </VStack>
      )}
      {renderRequests ? renderRequests(requests, controls) : controls}
      {!inDecisionGrid && !requests.length && (
        <Text type="supporting">
          {readError
            ? "Provider requests unavailable. See Status."
            : "No live supported provider requests pending."}
        </Text>
      )}
    </VStack>
  );
}
