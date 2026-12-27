import { useMemo } from "react";
import type { SecretReference } from "@agent-canvas/shared";
import { Button } from "@astryxdesign/core/Button";
import { HStack, VStack } from "@astryxdesign/core/Stack";
import { Text } from "@astryxdesign/core/Text";
import { Typeahead, createStaticSource } from "@astryxdesign/core/Typeahead";
import { savedCredentialId, useSavedCredentials } from "./use-saved-credentials";

export function SavedCredentialPicker({
  value,
  onSelect,
  label = "Saved API key",
  suggestedKey,
  isDisabled = false,
}: {
  value?: SecretReference;
  onSelect(reference: SecretReference | undefined): void;
  label?: string;
  suggestedKey?: string;
  isDisabled?: boolean;
}) {
  const { references, busy, error, refresh } = useSavedCredentials(value);
  const items = useMemo(() => {
    const counts = new Map<string, number>();
    for (const ref of references) counts.set(ref.key, (counts.get(ref.key) ?? 0) + 1);
    return references
      .map((ref) => ({
        id: savedCredentialId(ref),
        label:
          counts.get(ref.key) === 1
            ? ref.key
            : `${ref.key} · ${ref.environment}${ref.path} · ${ref.connection} · ${ref.projectId}`,
        auxiliaryData: ref,
      }))
      .sort(
        (a, b) =>
          Number(b.auxiliaryData.key === suggestedKey) -
          Number(a.auxiliaryData.key === suggestedKey),
      );
  }, [references, suggestedKey]);
  const source = useMemo(() => createStaticSource(items), [items]);
  const selected = value
    ? (items.find((item) => item.id === savedCredentialId(value)) ?? {
        id: savedCredentialId(value),
        label: value.key,
        auxiliaryData: value,
      })
    : null;
  return (
    <VStack gap={2}>
      <Typeahead
        label={label}
        placeholder={busy ? "Loading saved keys…" : "Search saved keys…"}
        searchSource={source}
        value={selected}
        onChange={(item) => onSelect(item?.auxiliaryData)}
        hasEntriesOnFocus
        width="100%"
        debounceMs={0}
        isDisabled={busy || isDisabled}
        emptySearchResultsText={error ? "Key discovery is unavailable" : "No saved keys match"}
      />
      <HStack gap={2} wrap="wrap" vAlign="center">
        {value && (
          <Text type="supporting" color="secondary">
            {value.environment} · {value.path} · {value.connection}
          </Text>
        )}
        <Button
          label="Refresh keys"
          variant="ghost"
          size="sm"
          isLoading={busy}
          isDisabled={isDisabled}
          onClick={refresh}
        />
      </HStack>
      {error && (
        <Text type="supporting" role="alert">
          {error}
        </Text>
      )}
      {!busy && !error && !references.length && (
        <Text type="supporting">
          No saved keys are available on this host. Add a key to your credential store, then
          refresh.
        </Text>
      )}
    </VStack>
  );
}
