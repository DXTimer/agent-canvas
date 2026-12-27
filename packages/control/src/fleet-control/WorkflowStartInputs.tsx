import type { WorkflowPortDefinition } from "@agent-canvas/shared";
import { TextArea } from "@astryxdesign/core/TextArea";
import { TextInput } from "@astryxdesign/core/TextInput";
import { VStack } from "@astryxdesign/core/Stack";
import { Heading, Text } from "@astryxdesign/core/Text";

export type WorkflowStartInputsChange = {
  text: Readonly<Record<string, string>>;
  inputs?: Record<string, unknown>;
  issues: Readonly<Record<string, string | undefined>>;
};

export type WorkflowStartInputsProps = {
  inputs: readonly WorkflowPortDefinition[];
  value: Readonly<Record<string, string>>;
  disabled?: boolean;
  onChange: (next: WorkflowStartInputsChange) => void;
};

function schemaType(schema: Record<string, unknown>) {
  return typeof schema.type === "string" ? schema.type : undefined;
}

function portLabel(port: WorkflowPortDefinition) {
  return port.title?.trim() || port.id;
}

function expectsJson(port: WorkflowPortDefinition) {
  return schemaType(port.schema) !== "string";
}

function matchesSchemaType(value: unknown, type: string | undefined) {
  if (!type) return true;
  if (type === "object")
    return Boolean(value) && typeof value === "object" && !Array.isArray(value);
  if (type === "array") return Array.isArray(value);
  if (type === "null") return value === null;
  if (type === "integer") return typeof value === "number" && Number.isInteger(value);
  return typeof value === type;
}

/**
 * Convert the controlled text draft into the typed request payload. Unknown or
 * complex JSON schemas deliberately use JSON input rather than guessed fields.
 */
export function parseWorkflowStartInputs(
  ports: readonly WorkflowPortDefinition[],
  text: Readonly<Record<string, string>>,
): WorkflowStartInputsChange {
  const inputs: Record<string, unknown> = {};
  const issues: Record<string, string | undefined> = {};

  for (const port of ports) {
    const raw = text[port.id] ?? "";
    if (!raw.trim()) {
      if (port.required) issues[port.id] = "This input is required.";
      continue;
    }
    if (!expectsJson(port)) {
      inputs[port.id] = raw;
      continue;
    }
    try {
      const parsed: unknown = JSON.parse(raw);
      if (!matchesSchemaType(parsed, schemaType(port.schema))) {
        issues[port.id] = `Enter JSON matching ${schemaType(port.schema) ?? "the input schema"}.`;
        continue;
      }
      inputs[port.id] = parsed;
    } catch {
      issues[port.id] = "Enter valid JSON for this input.";
    }
  }

  return {
    text,
    ...(Object.values(issues).some(Boolean) ? {} : { inputs }),
    issues,
  };
}

export function WorkflowStartInputs({
  inputs,
  value,
  disabled = false,
  onChange,
}: WorkflowStartInputsProps) {
  const update = (id: string, nextValue: string) => {
    const next = { ...value, [id]: nextValue };
    onChange(parseWorkflowStartInputs(inputs, next));
  };

  return (
    <VStack gap={3}>
      <VStack gap={0.5}>
        <Heading level={3}>Run inputs</Heading>
        <Text type="supporting" color="secondary">
          String inputs use text fields. Other schema shapes accept JSON so the request remains
          typed.
        </Text>
      </VStack>
      {inputs.map((port) => {
        const issue = parseWorkflowStartInputs(inputs, value).issues[port.id];
        const status = issue ? { type: "error" as const, message: issue } : undefined;
        const description = expectsJson(port)
          ? "Enter JSON that matches this input schema."
          : "String input.";
        return expectsJson(port) ? (
          <TextArea
            key={port.id}
            label={portLabel(port)}
            description={description}
            value={value[port.id] ?? ""}
            onChange={(next) => update(port.id, next)}
            isRequired={port.required}
            isDisabled={disabled}
            status={status}
            rows={4}
            width="100%"
          />
        ) : (
          <TextInput
            key={port.id}
            label={portLabel(port)}
            description={description}
            value={value[port.id] ?? ""}
            onChange={(next) => update(port.id, next)}
            isRequired={port.required}
            isDisabled={disabled}
            status={status}
            width="100%"
          />
        );
      })}
    </VStack>
  );
}
