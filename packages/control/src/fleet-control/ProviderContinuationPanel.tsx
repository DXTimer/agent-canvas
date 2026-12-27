import React from "react";
import { Button } from "@astryxdesign/core/Button";
import { Selector, SelectorOption } from "@astryxdesign/core/Selector";
import { HStack, VStack } from "@astryxdesign/core/Stack";
import { Text } from "@astryxdesign/core/Text";
import { jsonRequest } from "../data/client-request";
import {
  providerContinuationStateSchema,
  type ProviderContinuationState,
} from "@agent-canvas/shared";

export type ContinuationState = ProviderContinuationState;

/** Remains inside the composer drawer, using its available width on narrow screens. */
export function ProviderContinuationPanel({
  sessionId,
  adapterSessionId,
  onClose,
  onChanged,
}: {
  sessionId: string;
  adapterSessionId: string;
  onClose: () => void;
  onChanged: () => Promise<unknown>;
}) {
  const [state, setState] = React.useState<ContinuationState>();
  const [target, setTarget] = React.useState("");
  const [error, setError] = React.useState("");
  const [busy, setBusy] = React.useState(false);
  const [reload, setReload] = React.useState(0);
  const generation = React.useRef(0);
  const request = React.useRef<AbortController | undefined>(undefined);
  const endpoint = `/api/sessions/${encodeURIComponent(sessionId)}/provider-continuation`;
  React.useEffect(() => {
    const current = ++generation.current;
    setState(undefined);
    setTarget("");
    setError("");
    setBusy(false);
    let cancelled = false;
    const controller = new AbortController();
    void jsonRequest<ContinuationState>(endpoint, { signal: controller.signal, cache: "no-store" })
      .then((value) => {
        if (cancelled) return;
        if (value.protocolVersion !== 1)
          throw new Error("This host does not support continuing with another provider profile.");
        const parsed = providerContinuationStateSchema.parse(value);
        setState(parsed);
        setTarget(parsed.activeProviderInstanceId);
      })
      .catch((reason) => {
        if (!cancelled) setError(reason instanceof Error ? reason.message : String(reason));
      });
    return () => {
      cancelled = true;
      generation.current = current + 1;
      controller.abort();
      request.current?.abort();
      request.current = undefined;
    };
  }, [endpoint, adapterSessionId, reload]);
  const selected = state?.targets.find((option) => option.id === target);
  return (
    <VStack gap={2}>
      <Text type="label">Continue with another profile</Text>
      <Text type="supporting">
        Keep this conversation and its native history. Your current draft stays here. The
        destination profile’s authentication settings apply. Claude SDK profiles must share the
        recorded native history directory; PTY profile changes remain unavailable.
      </Text>
      {state ? (
        <Selector
          label="Provider profile"
          value={target}
          onChange={setTarget}
          options={state.targets.map((option) => ({
            value: option.id,
            label: option.label,
            disabled: !option.compatible,
          }))}
          renderOption={(option) => (
            <SelectorOption
              label={option.label}
              description={state.targets.find((target) => target.id === option.value)?.reason}
            />
          )}
          isDisabled={busy || !state.available}
          disabledMessage={state.reason}
        />
      ) : (
        !error && <Text type="supporting">Checking compatible profiles…</Text>
      )}
      {state?.reason && <Text type="supporting">{state.reason}</Text>}
      {error && <Text role="alert">{error}</Text>}
      <HStack gap={1} wrap="wrap">
        {error && (
          <Button
            label="Refresh compatible profiles"
            size="sm"
            variant="ghost"
            isDisabled={busy}
            onClick={() => setReload((value) => value + 1)}
          />
        )}
        <Button
          label={busy ? "Continuing…" : "Continue with profile"}
          size="sm"
          variant="secondary"
          isDisabled={
            busy ||
            !state?.available ||
            !selected?.compatible ||
            selected.active ||
            !adapterSessionId
          }
          onClick={async () => {
            if (!state || !selected?.compatible || selected.active || busy) return;
            setBusy(true);
            const current = generation.current;
            const controller = new AbortController();
            request.current = controller;
            setError("");
            try {
              await jsonRequest(endpoint, {
                method: "POST",
                signal: controller.signal,
                body: JSON.stringify({
                  providerInstanceId: target,
                  expectedProviderInstanceId: state.activeProviderInstanceId,
                  expectedAdapterSessionId: adapterSessionId,
                }),
              });
              if (current !== generation.current) return;
              await onChanged();
              if (current !== generation.current) return;
              onClose();
            } catch (reason) {
              if (current === generation.current)
                setError(
                  reason instanceof Error ? reason.message : "Provider continuation failed.",
                );
            } finally {
              if (current === generation.current) {
                setBusy(false);
                request.current = undefined;
              }
            }
          }}
        />
        <Button
          label="Close provider profiles"
          size="sm"
          variant="ghost"
          isDisabled={busy}
          onClick={onClose}
        />
      </HStack>
    </VStack>
  );
}
