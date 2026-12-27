import { useRef, useState } from "react";
import type { SecretReference } from "@agent-canvas/shared";
import { Button } from "@astryxdesign/core/Button";
import { Selector } from "@astryxdesign/core/Selector";
import { Text } from "@astryxdesign/core/Text";
import { secretAccessApi } from "../data/client-secret-access";

/** Inherits the parent's settings/editor frame. Loads only local reference metadata. */
export function SharedSecretReferencePicker({
  connection,
  label,
  onSelect,
}: {
  connection: string;
  label: string;
  onSelect(reference: SecretReference): void;
}) {
  const [loaded, setLoaded] = useState<{ connection: string; references: SecretReference[] }>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const latest = useRef(connection);
  latest.current = connection;
  const load = async () => {
    setBusy(true);
    setError("");
    try {
      const references = await secretAccessApi.references(connection);
      if (latest.current === connection) setLoaded({ connection, references });
    } catch {
      if (latest.current === connection) setError("Shared reference metadata could not be loaded.");
    } finally {
      setBusy(false);
    }
  };
  const references = loaded?.connection === connection ? loaded.references : undefined;
  return (
    <>
      <Button
        label={`Load shared references for ${label}`}
        isLoading={busy}
        onClick={() => void load()}
      />
      {references && references.length > 0 && (
        <Selector
          label={`${label} shared reference`}
          placeholder="Choose a reference shared with this host"
          hasSearch
          width="100%"
          options={references.map((ref, index) => ({
            value: String(index),
            label: `${ref.key} · ${ref.environment}${ref.path} · ${ref.projectId}`,
          }))}
          onChange={(index) => {
            const ref = references[Number(index)];
            if (ref) onSelect({ ...ref });
          }}
        />
      )}
      {references?.length === 0 && (
        <Text type="supporting">
          No references have been shared with this host for this connection. You can still enter one
          explicitly.
        </Text>
      )}
      {references && (
        <Text type="supporting">
          References contain no values. Delivery does not verify current cloud access; readiness is
          checked when resolving.
        </Text>
      )}
      {error && <Text type="supporting">{error}</Text>}
    </>
  );
}
