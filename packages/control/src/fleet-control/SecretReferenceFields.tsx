import type { SecretReference } from "@agent-canvas/shared";
import { Grid } from "@astryxdesign/core/Grid";
import { TextInput } from "@astryxdesign/core/TextInput";
import { Collapsible } from "@astryxdesign/core/Collapsible";
import { SavedCredentialPicker } from "./SavedCredentialPicker";

export const emptySecretReference = (): SecretReference => ({
  connection: "default",
  projectId: "",
  environment: "dev",
  path: "/",
  key: "",
});
export function SecretReferenceFields({
  value,
  onChange,
  label = "Source",
  isDisabled = false,
}: {
  value: SecretReference;
  onChange(value: SecretReference): void;
  label?: string;
  isDisabled?: boolean;
}) {
  return (
    <>
      <SavedCredentialPicker
        key={`${value.connection}:${value.projectId}:${value.environment}:${value.path}`}
        value={value.key ? value : undefined}
        label={label}
        isDisabled={isDisabled}
        onSelect={(reference) => onChange(reference ?? emptySecretReference())}
      />
      <Collapsible
        trigger="Advanced: enter key location"
        defaultIsOpen={false}
        isDisabled={isDisabled}
      >
        <Grid columns={{ minWidth: 220, max: 2, repeat: "fit" }} gap={2}>
          {(
            [
              ["connection", "connection"],
              ["projectId", "project ID"],
              ["environment", "environment"],
              ["path", "folder"],
              ["key", "key"],
            ] as const
          ).map(([field, title]) => (
            <TextInput
              key={field}
              label={`${label} ${title}`}
              value={value[field]}
              isDisabled={isDisabled}
              onChange={(next) => onChange({ ...value, [field]: next })}
              width="100%"
            />
          ))}
        </Grid>
      </Collapsible>
    </>
  );
}
