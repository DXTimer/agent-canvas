import { useCallback, useEffect, useRef, useState } from "react";
import {
  claudeProfileKey,
  type ClaudeProfileSnapshot,
  type ProviderInstanceRecord,
} from "@agent-canvas/shared";
import { checkClaudeProfile, loadClaudeProfileStatus } from "../data/client-claude-profiles";
import type { JsonRequestError } from "../data/client-request";
import { profileFailureMessage } from "./claude-profile-ui-model";

export function useClaudeProfileStatus(
  instance: ProviderInstanceRecord,
  available: boolean,
  contextId?: string,
) {
  const key = JSON.stringify([
    claudeProfileKey({ hostId: instance.hostId, instanceId: instance.id }),
    instance.transport,
    instance.config,
    contextId,
  ]);
  const [result, setResult] = useState<{
    key: string;
    snapshot?: ClaudeProfileSnapshot;
    error?: string;
  }>({ key });
  const [busyKey, setBusyKey] = useState<string>();
  const [now, setNow] = useState(Date.now);
  const generation = useRef(0);
  const checking = useRef<AbortController | undefined>(undefined);
  const reads = useRef(0);
  useEffect(() => {
    const current = ++generation.current;

    const load = async () => {
      if (!available || checking.current) return;
      const sequence = ++reads.current;
      try {
        const snapshot = await loadClaudeProfileStatus(
          { hostId: instance.hostId, instanceId: instance.id },
          contextId,
        );
        if (current === generation.current && sequence === reads.current && !checking.current)
          setResult({ key, snapshot });
      } catch (error) {
        if (current === generation.current && sequence === reads.current && !checking.current)
          setResult((previous) => ({
            key,
            snapshot: previous.key === key ? staleSnapshot(previous.snapshot) : undefined,
            error: profileFailureMessage((error as JsonRequestError).failure),
          }));
      }
    };
    void load();
    const ageTimer = setInterval(() => {
      if (!document.hidden) setNow(Date.now());
    }, 1_000);
    const timer = setInterval(() => {
      if (!document.hidden) void load(); // Cached GET only; never launches Claude.
    }, 15_000);
    return () => {
      generation.current++;
      reads.current++;
      checking.current?.abort();
      checking.current = undefined;
      clearInterval(timer);
      clearInterval(ageTimer);
    };
  }, [key, available, instance.hostId, instance.id, contextId]);
  const check = useCallback(async () => {
    if (checking.current || !available) return;
    const current = generation.current;
    reads.current++;
    const controller = new AbortController();
    checking.current = controller;
    setBusyKey(key);
    try {
      const snapshot = await checkClaudeProfile(
        { hostId: instance.hostId, instanceId: instance.id },
        contextId,
        controller.signal,
      );
      if (current === generation.current) {
        setNow(Date.now());
        setResult({ key, snapshot });
      }
    } catch (error) {
      if (current === generation.current)
        setResult((previous) => ({
          key,
          snapshot: previous.key === key ? staleSnapshot(previous.snapshot) : undefined,
          error: profileFailureMessage((error as JsonRequestError).failure),
        }));
    } finally {
      if (current === generation.current) {
        checking.current = undefined;
        setBusyKey(undefined);
      }
    }
  }, [key, available, instance.hostId, instance.id, contextId]);
  return {
    snapshot: result.key === key ? result.snapshot : undefined,
    error: result.key === key ? result.error : undefined,
    busy: busyKey === key,
    now,
    check,
  };
}

function staleSnapshot(snapshot?: ClaudeProfileSnapshot): ClaudeProfileSnapshot | undefined {
  if (!snapshot) return undefined;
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
