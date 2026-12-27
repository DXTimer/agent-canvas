import { useState } from "react";
import type { SecretReference } from "@agent-canvas/shared";
import { Plus, X } from "lucide-react";
import { Button } from "@astryxdesign/core/Button";
import { Icon } from "@astryxdesign/core/Icon";
import { IconButton } from "@astryxdesign/core/IconButton";
import { SegmentedControl, SegmentedControlItem } from "@astryxdesign/core/SegmentedControl";
import { HStack, StackItem, VStack } from "@astryxdesign/core/Stack";
import { Text } from "@astryxdesign/core/Text";
import { TextInput } from "@astryxdesign/core/TextInput";
import {
  parseKeyValueLines,
  serializeKeyValueRows,
  secretPlaceholder,
  secretValueParts,
  type McpKeyValueRow,
} from "./mcp-key-value-rows";
import { SecretCatalogBrowser } from "../fleet-control/SecretCatalogBrowser";

/** Environment variables or headers as rows; a value is either text or a secret. */
export function McpKeyValueRows({
  kind,
  label,
  keyPlaceholder,
  value,
  onChange,
  secretReferences,
  onReferencesChange,
}: {
  kind: "env" | "header";
  label: string;
  keyPlaceholder: string;
  value: string;
  onChange: (value: string) => void;
  secretReferences: Record<string, SecretReference>;
  onReferencesChange: (references: Record<string, SecretReference>) => void;
}) {
  // A blank row being typed into is kept locally; it reaches the saved text
  // once it has a key.
  const [draft, setDraft] = useState<McpKeyValueRow | null>(null);
  const rows = parseKeyValueLines(value);
  const all = draft ? [...rows, draft] : rows;
  const update = (index: number, patch: Partial<McpKeyValueRow>) => {
    const next = all.map((row, i) => (i === index ? { ...row, ...patch } : row));
    const last = next[next.length - 1];
    if (draft && index === next.length - 1 && last && !last.key.trim()) {
      setDraft(last);
      return;
    }
    setDraft(null);
    onChange(serializeKeyValueRows(kind, next));
  };
  const remove = (index: number) => {
    if (draft && index === all.length - 1) {
      setDraft(null);
      return;
    }
    onChange(
      serializeKeyValueRows(
        kind,
        rows.filter((_, i) => i !== index),
      ),
    );
  };
  return (
    <VStack gap={2}>
      <Text type="label">{label}</Text>
      {all.map((row, index) => {
        const parts = secretValueParts(row.value);
        const slot = parts?.slot ?? `${kind}:${row.key.trim()}`;
        return (
          <VStack key={index} gap={2}>
            <HStack gap={2} vAlign="center">
              <StackItem size="fill">
                <TextInput
                  label={`${label} name ${index + 1}`}
                  isLabelHidden
                  value={row.key}
                  placeholder={keyPlaceholder}
                  onChange={(key) => update(index, { key })}
                  width="100%"
                />
              </StackItem>
              <SegmentedControl
                label={`${label} ${index + 1} kind`}
                value={row.secret ? "secret" : "text"}
                isDisabled={!row.key.trim()}
                onChange={(mode) =>
                  update(index, {
                    secret: mode === "secret",
                    value:
                      mode === "secret"
                        ? parts
                          ? row.value
                          : `${kind === "header" && row.key.toLowerCase() === "authorization" ? "Bearer " : ""}${secretPlaceholder(kind, row.key.trim())}`
                        : "",
                  })
                }
              >
                <SegmentedControlItem value="text" label="Text" />
                <SegmentedControlItem value="secret" label="Secret" />
              </SegmentedControl>
              <IconButton
                label={`Remove ${row.key || "row"}`}
                variant="ghost"
                size="sm"
                icon={<Icon icon={X} size="sm" />}
                onClick={() => remove(index)}
              />
            </HStack>
            {row.secret ? (
              <>
                <SecretCatalogBrowser
                  key={slot}
                  label={`${row.key || label} credential`}
                  value={secretReferences[slot]}
                  onSelect={(reference) => {
                    const next = { ...secretReferences };
                    if (reference) next[slot] = reference;
                    else delete next[slot];
                    onReferencesChange(next);
                  }}
                />
                <TextInput
                  label={`${row.key || label} value prefix`}
                  description="Optional text before the key, such as Bearer followed by a space."
                  value={parts?.prefix ?? ""}
                  width="100%"
                  onChange={(prefix) =>
                    update(index, {
                      value: `${prefix}${parts?.placeholder ?? secretPlaceholder(kind, row.key)}${parts?.suffix ?? ""}`,
                    })
                  }
                />
                {parts?.suffix && (
                  <TextInput
                    label={`${row.key} value suffix`}
                    value={parts.suffix}
                    width="100%"
                    onChange={(suffix) =>
                      update(index, { value: `${parts.prefix}${parts.placeholder}${suffix}` })
                    }
                  />
                )}
              </>
            ) : (
              <TextInput
                label={`${label} value ${index + 1}`}
                isLabelHidden
                value={row.value}
                placeholder="Value"
                onChange={(next) => update(index, { value: next })}
                width="100%"
              />
            )}
          </VStack>
        );
      })}
      <HStack>
        <Button
          label={`Add ${kind === "env" ? "variable" : "header"}`}
          variant="ghost"
          size="sm"
          icon={<Icon icon={Plus} size="sm" />}
          isDisabled={Boolean(draft)}
          onClick={() => setDraft({ key: "", value: "", secret: false })}
        />
      </HStack>
    </VStack>
  );
}
