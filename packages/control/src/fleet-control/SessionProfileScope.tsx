import React, { createContext, useCallback, useContext, useEffect, useRef, useState } from "react";
import type {
  HostRecord,
  ProviderContinuationState,
  ProviderInstanceRecord,
} from "@agent-canvas/shared";
import { loadAllProviderInstances, resumeSession, stopSession } from "../data/client";
import {
  continueProviderProfile,
  loadProviderContinuation,
} from "../data/client-provider-continuation";

type ProfileOperation = {
  phase: "switching" | "cancelling" | "paused" | "resuming";
  target: string;
  targetId?: string;
  message: string;
};
export type SessionProfileIdentity = {
  id: string;
  hostId?: string;
  contextId?: string;
  adapterSessionId: string;
  providerKind?: string;
  profileHost?: HostRecord;
  providerProfile?: { id: string; label: string; enabled: boolean };
  mutationsDisabled?: boolean;
};
type ProfileScope = {
  session: SessionProfileIdentity;
  instances: ProviderInstanceRecord[];
  state?: ProviderContinuationState;
  operation?: ProfileOperation;
  revision: number;
  open: boolean;
  setOpen: (value: boolean) => void;
  loading: boolean;
  error: string;
  reload: () => Promise<void>;
  select: (id: string) => Promise<void>;
  cancel: () => Promise<void>;
  resume: () => Promise<void>;
};
const SessionProfiles = createContext<ProfileScope | undefined>(undefined);
export function useSessionProfiles(sessionId?: string) {
  const profiles = useContext(SessionProfiles);
  return profiles && (!sessionId || profiles.session.id === sessionId) ? profiles : undefined;
}
const message = (reason: unknown) =>
  reason instanceof Error
    ? reason.message
    : "The profile operation failed. Refresh before retrying.";

/** Owns operations above both header and composer; closing the menu does not cancel or hide them. */
export function SessionProfileScope({
  session,
  children,
}: {
  session: SessionProfileIdentity;
  children: React.ReactNode;
}) {
  const [state, setState] = useState<ProviderContinuationState>();
  const [instances, setInstances] = useState<ProviderInstanceRecord[]>([]);
  const [operation, setOperation] = useState<ProfileOperation>();
  const [open, setOpen] = useState(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const [revision, setRevision] = useState(0);
  const live = useRef(true);
  const reads = useRef(0);
  const pending = useRef<{ controller: AbortController; cancelled: boolean } | undefined>(
    undefined,
  );
  const latest = useRef(session);
  latest.current = session;
  const identity = React.useMemo(
    () => ({ sessionId: session.id, hostId: session.hostId }),
    [session.id, session.hostId],
  );
  const reload = useCallback(async () => {
    const sequence = ++reads.current;
    setLoading(true);
    try {
      const [next, catalog] = await Promise.all([
        loadProviderContinuation(identity),
        loadAllProviderInstances(identity.hostId),
      ]);
      if (!live.current || sequence !== reads.current) return;
      setState(next);
      setInstances(catalog.instances.filter((p) => p.hostId === identity.hostId));
      setError("");
    } catch (reason) {
      if (live.current && sequence === reads.current) setError(message(reason));
      throw reason;
    } finally {
      if (live.current && sequence === reads.current) setLoading(false);
    }
  }, [identity]);
  useEffect(() => {
    live.current = true;
    if (session.id && session.hostId) void reload().catch(() => {});
    return () => {
      live.current = false;
      // eslint-disable-next-line react-hooks/exhaustive-deps -- request sequence counter, not a DOM ref
      reads.current++;
      pending.current?.controller.abort();
    };
  }, [reload, session.id, session.hostId]);
  const show = (value: boolean) => {
    setOpen(value);
    if (value && !pending.current) void reload().catch(() => {});
  };
  const select = async (id: string) => {
    const target = state?.targets.find((p) => p.id === id);
    if (
      pending.current ||
      latest.current.mutationsDisabled ||
      !state?.available ||
      !target?.compatible ||
      target.active
    )
      return;
    const request = { controller: new AbortController(), cancelled: false };
    pending.current = request;
    setOperation({
      phase: "switching",
      target: target.label,
      targetId: target.id,
      message: `Waiting for ${target.label} to become ready. Your draft stays unsent.`,
    });
    setError("");
    try {
      const next = await continueProviderProfile(
        identity,
        {
          providerInstanceId: id,
          expectedProviderInstanceId: state.activeProviderInstanceId,
          expectedAdapterSessionId: latest.current.adapterSessionId,
        },
        request.controller.signal,
      );
      if (!live.current || request.cancelled || pending.current !== request) return;
      reads.current++;
      setState(next);
      setLoading(false);
      setRevision((value) => value + 1);
      setOperation(undefined);
      setOpen(false);
    } catch (reason) {
      if (!live.current || request.cancelled || pending.current !== request) return;
      setOperation({
        phase: "paused",
        target: target.label,
        targetId: target.id,
        message: `${message(reason)} Your draft has not been sent. Resume the selected profile or choose another.`,
      });
      await reload().catch(() => {});
      if (live.current) setRevision((value) => value + 1);
    } finally {
      if (pending.current === request && !request.cancelled) pending.current = undefined;
    }
  };
  const cancel = async () => {
    const request = pending.current;
    if (!request || request.cancelled || latest.current.mutationsDisabled) return;
    request.cancelled = true;
    request.controller.abort();
    setOperation(
      (current) =>
        current && {
          ...current,
          phase: "cancelling",
          message:
            "Cancelling the profile switch. Waiting for the host to stop the native process…",
        },
    );
    try {
      // Abort propagates to readiness. Explicit stop also waits for daemon cleanup;
      // an aborted HTTP request alone is never evidence that cancellation settled.
      await stopSession(identity.sessionId);
      await reload();
      if (live.current)
        setOperation({
          phase: "paused",
          target: "",
          message: "Profile switch cancelled. The chat is paused and your draft has not been sent.",
        });
    } catch (reason) {
      if (live.current)
        setOperation({
          phase: "paused",
          target: "",
          message: `${message(reason)} Cancellation is not confirmed. Refresh before resuming.`,
        });
    } finally {
      if (pending.current === request) pending.current = undefined;
      if (live.current) setRevision((value) => value + 1);
    }
  };
  const resume = async () => {
    if (pending.current || latest.current.mutationsDisabled) return;
    const request = { controller: new AbortController(), cancelled: false };
    pending.current = request;
    setOperation({
      phase: "resuming",
      target: "",
      message: "Resuming the selected profile. Your draft stays unsent.",
    });
    try {
      await resumeSession(identity.sessionId);
      await reload();
      if (live.current) {
        setOperation(undefined);
        setRevision((value) => value + 1);
      }
    } catch (reason) {
      if (live.current) setOperation({ phase: "paused", target: "", message: message(reason) });
    } finally {
      if (pending.current === request) pending.current = undefined;
    }
  };
  return (
    <SessionProfiles.Provider
      value={{
        session,
        instances,
        state,
        operation,
        revision,
        open,
        setOpen: show,
        loading,
        error,
        reload,
        select,
        cancel,
        resume,
      }}
    >
      {children}
    </SessionProfiles.Provider>
  );
}
