import type { IntegrationCredentialInput } from "@agent-canvas/shared";
import { RadioList, RadioListItem } from "@astryxdesign/core/RadioList";
import { VStack } from "@astryxdesign/core/Stack";
import { Text } from "@astryxdesign/core/Text";
import { TextInput } from "@astryxdesign/core/TextInput";
import { emptySecretReference, SecretReferenceFields } from "./SecretReferenceFields";

export function credentialInputComplete(value: IntegrationCredentialInput | undefined) {
  return typeof value === "string"
    ? Boolean(value)
    : Boolean(value && Object.values(value.secretReference).every((part) => part.trim()));
}

/** Uses the existing setup panel's bounded form region and spacing. */
export function IntegrationCredentialField({
  label,
  testId,
  value = "",
  onChange,
}: {
  label: string;
  testId: string;
  value?: IntegrationCredentialInput;
  onChange(value: IntegrationCredentialInput): void;
}) {
  const referenced = typeof value !== "string";
  return (
    <VStack gap={2}>
      <RadioList
        label={`${label} source`}
        value={referenced ? "reference" : "value"}
        onChange={(source) =>
          onChange(source === "reference" ? { secretReference: emptySecretReference() } : "")
        }
        orientation="horizontal"
      >
        <RadioListItem value="value" label="Enter credential" />
        <RadioListItem value="reference" label="Existing Infisical secret" />
      </RadioList>
      {referenced ? (
        <>
          <SecretReferenceFields
            label={label}
            value={value.secretReference}
            onChange={(secretReference) => onChange({ secretReference })}
          />
          <Text type="supporting">
            The value stays in Infisical. Rotating the selected secret updates future credential
            reads. Removing this connection leaves the source secret intact.
          </Text>
        </>
      ) : (
        <TextInput
          data-testid={testId}
          label={label}
          type="password"
          {...{ autoComplete: "new-password" }}
          value={value}
          placeholder={label}
          onChange={onChange}
          width="100%"
        />
      )}
    </VStack>
  );
}
