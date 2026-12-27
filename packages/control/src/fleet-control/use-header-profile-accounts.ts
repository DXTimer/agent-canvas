import { useCallback, useEffect, useRef, useState } from "react";
import {
  claudeProfileKey,
  type ClaudeProfileSnapshot,
  type HostRecord,
  type ProviderInstanceRecord,
} from "@agent-canvas/shared";
import { checkClaudeProfile, loadClaudeProfileStatus } from "../data/client-claude-profiles";
import { profileFailureMessage, profileHostAccess } from "./claude-profile-ui-model";
import type { JsonRequestError } from "../data/client-request";

/** Cached automatic reads; only an explicit check crosses the owning-host probe boundary. */
export function useHeaderProfileAccounts(
  instances: ProviderInstanceRecord[],
  host: HostRecord | undefined,
  contextId: string | undefined,
  activeId: string,
  open: boolean,
) {
  const key = JSON.stringify([
    host?.id,
    contextId,
    instances.map((p) => [p.hostId, p.id, p.transport, p.config]),
  ]);
  const [observed, setObserved] = useState<{
    key: string;
    values: Record<string, ClaudeProfileSnapshot>;
  }>({ key, values: {} });
  const [busyId, setBusyId] = useState<string>();
  const [error, setError] = useState("");
  const [now, setNow] = useState(Date.now);
  const generation = useRef(0);
  const sequence = useRef(0);
  const checkRequest = useRef<AbortController | undefined>(undefined);
  const catalog = useRef(instances);
  catalog.current = instances;
  const available = profileHostAccess(host).supported && host?.status === "online";
  const load = useCallback(async () => {
    if (!available || checkRequest.current) return;
    const current = generation.current;
    const read = ++sequence.current;
    const entries = catalog.current.filter(
      (p) => p.kind === "claude-code" && (open || p.id === activeId),
    );
    const results = await Promise.allSettled(
      entries.map((p) =>
        loadClaudeProfileStatus({ hostId: p.hostId, instanceId: p.id }, contextId),
      ),
    );
    if (generation.current !== current || read !== sequence.current || checkRequest.current) return;
    setObserved((previous) => {
      const values = { ...(previous.key === key ? previous.values : {}) };
      results.forEach((result, i) => {
        const instance = entries[i]!;
        const id = claudeProfileKey({ hostId: instance.hostId, instanceId: instance.id });
        if (result.status === "fulfilled") values[id] = result.value;
        else if (values[id]) values[id] = historical(values[id]);
      });
      return { key, values };
    });
  }, [key, available, activeId, contextId, open]);
  useEffect(() => {
    generation.current++;
    setError("");
    setBusyId(undefined);
    return () => {
      generation.current++;
      checkRequest.current?.abort();
      checkRequest.current = undefined;
    };
  }, [key, available]);
  useEffect(() => {
    void load();
    const timer = setInterval(() => {
      if (!document.hidden) void load();
    }, 15_000);
    const age = setInterval(() => {
      if (!document.hidden) setNow(Date.now());
    }, 1_000);
    return () => {
      sequence.current++;
      clearInterval(timer);
      clearInterval(age);
    };
  }, [load]);
  const check = async (id: string) => {
    const instance = catalog.current.find((p) => p.id === id && p.kind === "claude-code");
    if (!instance || checkRequest.current || !profileHostAccess(host).writable) return;
    const current = generation.current;
    const controller = new AbortController();
    checkRequest.current = controller;
    sequence.current++;
    setBusyId(id);
    setError("");
    try {
      const result = await checkClaudeProfile(
        { hostId: instance.hostId, instanceId: instance.id },
        contextId,
        controller.signal,
      );
      if (current !== generation.current) return;
      setObserved((previous) => ({
        key,
        values: {
          ...(previous.key === key ? previous.values : {}),
          [claudeProfileKey(result.profile)]: result,
        },
      }));
      setNow(Date.now());
    } catch (reason) {
      if (current === generation.current) {
        setError(profileFailureMessage((reason as JsonRequestError).failure));
        const id = claudeProfileKey({ hostId: instance.hostId, instanceId: instance.id });
        setObserved((previous) =>
          previous.key === key && previous.values[id]
            ? { key, values: { ...previous.values, [id]: historical(previous.values[id]!) } }
            : previous,
        );
      }
    } finally {
      if (checkRequest.current === controller) {
        checkRequest.current = undefined;
        setBusyId(undefined);
      }
    }
  };
  return { snapshots: observed.key === key ? observed.values : {}, now, check, busyId, error };
}

function historical(snapshot: ClaudeProfileSnapshot): ClaudeProfileSnapshot {
  return {
    ...snapshot,
    account:
      snapshot.account.state === "current"
        ? { ...snapshot.account, state: "stale" }
        : snapshot.account,
    quota:
      snapshot.quota.state === "current" ? { ...snapshot.quota, state: "stale" } : snapshot.quota,
  };
}
