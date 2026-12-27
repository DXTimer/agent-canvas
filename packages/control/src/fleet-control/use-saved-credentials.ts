import { useEffect, useState } from "react";
import type { SecretReference, SecretScope } from "@agent-canvas/shared";
import { secretAccessApi } from "../data/client-secret-access";

export const credentialScopeId = (scope: SecretScope) =>
  JSON.stringify([scope.connection, scope.projectId, scope.environment, scope.path]);
export const savedCredentialId = (ref: SecretReference) =>
  JSON.stringify([credentialScopeId(ref), ref.key]);

/** Search every configured location; the person choosing a key need not know its storage scope. */
export function useSavedCredentials(current?: SecretReference) {
  const [references, setReferences] = useState<SecretReference[]>([]);
  const [busy, setBusy] = useState(true);
  const [error, setError] = useState("");
  const [revision, setRevision] = useState(0);
  const [initialScope] = useState(() =>
    current?.projectId
      ? {
          connection: current.connection,
          projectId: current.projectId,
          environment: current.environment,
          path: current.path,
        }
      : undefined,
  );
  useEffect(() => {
    let active = true;
    setBusy(true);
    setError("");
    setReferences([]);
    void (async () => {
      const catalog = await secretAccessApi.catalog();
      const scopes = new Map(catalog.scopes.map((scope) => [credentialScopeId(scope), scope]));
      if (initialScope) scopes.set(credentialScopeId(initialScope), initialScope);
      const results = await Promise.allSettled(
        [...scopes.values()].map((scope) => secretAccessApi.keys(scope)),
      );
      if (!active) return;
      const unique = new Map<string, SecretReference>();
      for (const result of results)
        if (result.status === "fulfilled")
          for (const ref of result.value) unique.set(savedCredentialId(ref), ref);
      setReferences([...unique.values()].sort((a, b) => a.key.localeCompare(b.key)));
      if (results.some((result) => result.status === "rejected"))
        setError(
          unique.size
            ? "Some saved keys could not be loaded. You can use the keys shown, or refresh to try again."
            : "Saved keys could not be loaded. Check this host's credential access, then refresh.",
        );
    })()
      .catch(() => {
        if (active)
          setError("Saved keys could not be loaded. Check Credentials settings, then refresh.");
      })
      .finally(() => {
        if (active) setBusy(false);
      });
    return () => {
      active = false;
    };
  }, [initialScope, revision]);
  return { references, busy, error, refresh: () => setRevision((value) => value + 1) };
}
