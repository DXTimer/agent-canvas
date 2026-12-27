import { useState } from "react";
import type { WorkflowDecisionOutcome } from "@agent-canvas/shared";
import { Banner } from "@astryxdesign/core/Banner";
import { Button } from "@astryxdesign/core/Button";
import { Collapsible } from "@astryxdesign/core/Collapsible";
import { NumberInput } from "@astryxdesign/core/NumberInput";
import { Selector } from "@astryxdesign/core/Selector";
import { HStack, VStack } from "@astryxdesign/core/Stack";
import { Switch } from "@astryxdesign/core/Switch";
import { Text } from "@astryxdesign/core/Text";
import { TextArea } from "@astryxdesign/core/TextArea";
import { TextInput } from "@astryxdesign/core/TextInput";

export type DecisionField =
  | {
      name: string;
      label: string;
      description?: string;
      required: boolean;
      kind: "text";
      long: boolean;
    }
  | { name: string; label: string; description?: string; required: boolean; kind: "number" }
  | { name: string; label: string; description?: string; required: boolean; kind: "boolean" }
  | {
      name: string;
      label: string;
      description?: string;
      required: boolean;
      kind: "choice";
      options: string[];
    };

function humanize(name: string) {
  const words = name
    .replace(/([a-z])([A-Z])/g, "$1 $2")
    .replace(/[_-]+/g, " ")
    .toLowerCase();
  return words.charAt(0).toUpperCase() + words.slice(1);
}

/**
 * Form fields for a decision's JSON-schema input. Covers flat objects of
 * strings, numbers, booleans and enums; returns null for anything else, which
 * then falls back to editing the response as JSON.
 */
export function decisionFields(schema: Record<string, unknown>): DecisionField[] | null {
  const properties = (schema.properties ?? {}) as Record<string, Record<string, unknown>>;
  if (schema.type !== undefined && schema.type !== "object") return null;
  const required = new Set(Array.isArray(schema.required) ? (schema.required as string[]) : []);
  const fields: DecisionField[] = [];
  for (const [name, property] of Object.entries(properties)) {
    const base = {
      name,
      label: typeof property.title === "string" ? property.title : humanize(name),
      description: typeof property.description === "string" ? property.description : undefined,
      required: required.has(name),
    };
    if (Array.isArray(property.enum) && property.enum.every((value) => typeof value === "string"))
      fields.push({ ...base, kind: "choice", options: property.enum as string[] });
    else if (property.type === "string")
      fields.push({
        ...base,
        kind: "text",
        long: typeof property.maxLength !== "number" || property.maxLength > 120,
      });
    else if (property.type === "number" || property.type === "integer")
      fields.push({ ...base, kind: "number" });
    else if (property.type === "boolean") fields.push({ ...base, kind: "boolean" });
    else return null;
  }
  return fields;
}

/**
 * Answer a workflow run's decision: fields generated from its schema, and one
 * button per outcome in the workflow's own words. It replaces a JSON textarea
 * prefilled with "{}" next to the raw schema. Used in Maestro and in the run view.
 */
export function WorkflowDecisionForm({
  question,
  inputSchema,
  outcomes,
  disabled,
  onRespond,
}: {
  question?: string;
  inputSchema: Record<string, unknown>;
  outcomes: readonly WorkflowDecisionOutcome[];
  disabled?: boolean;
  onRespond: (outcomeId: string, response: Record<string, unknown>) => Promise<unknown>;
}) {
  const fields = decisionFields(inputSchema);
  const [values, setValues] = useState<Record<string, unknown>>({});
  const [json, setJson] = useState("{}");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [attempted, setAttempted] = useState(false);
  const missing = fields
    ? fields.filter(
        (field) =>
          field.required &&
          field.kind !== "boolean" &&
          (values[field.name] === undefined || values[field.name] === ""),
      )
    : [];
  const set = (name: string, value: unknown) =>
    setValues((current) => ({ ...current, [name]: value }));
  async function respond(outcome: WorkflowDecisionOutcome) {
    setAttempted(true);
    setError("");
    let response: Record<string, unknown>;
    if (fields) {
      // The daemon checks the schema for every outcome, declines included.
      if (missing.length) return;
      response = Object.fromEntries(
        fields
          .filter((field) => values[field.name] !== undefined && values[field.name] !== "")
          .map((field) => [field.name, values[field.name]]),
      );
      for (const field of fields)
        if (field.kind === "boolean" && response[field.name] === undefined)
          response[field.name] = false;
    } else {
      try {
        const parsed: unknown = JSON.parse(json);
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed))
          throw new Error("The response must be a JSON object.");
        response = parsed as Record<string, unknown>;
      } catch (failure) {
        setError(failure instanceof Error ? failure.message : String(failure));
        return;
      }
    }
    setBusy(true);
    try {
      await onRespond(outcome.id, response);
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : String(failure));
    } finally {
      setBusy(false);
    }
  }
  return (
    <VStack gap={3} data-workflow-decision-form>
      {question && <Text>{question}</Text>}
      {fields?.map((field) => {
        const status =
          attempted && missing.includes(field)
            ? { type: "error" as const, message: "Required." }
            : undefined;
        if (field.kind === "choice")
          return (
            <Selector
              key={field.name}
              label={field.label}
              description={field.description}
              value={(values[field.name] as string) ?? ""}
              options={field.options.map((option) => ({ value: option, label: humanize(option) }))}
              onChange={(value) => set(field.name, value)}
              status={status}
              width="100%"
            />
          );
        if (field.kind === "boolean")
          return (
            <Switch
              key={field.name}
              label={field.label}
              description={field.description}
              value={Boolean(values[field.name])}
              onChange={(value) => set(field.name, value)}
            />
          );
        if (field.kind === "number")
          return (
            <NumberInput
              key={field.name}
              label={field.label}
              description={field.description}
              value={(values[field.name] as number) ?? undefined}
              onChange={(value) => set(field.name, value)}
              status={status}
              width="100%"
            />
          );
        return field.long ? (
          <TextArea
            key={field.name}
            label={field.label}
            description={field.description}
            value={(values[field.name] as string) ?? ""}
            onChange={(value) => set(field.name, value)}
            rows={3}
            status={status}
            width="100%"
          />
        ) : (
          <TextInput
            key={field.name}
            label={field.label}
            description={field.description}
            value={(values[field.name] as string) ?? ""}
            onChange={(value) => set(field.name, value)}
            status={status}
            width="100%"
          />
        );
      })}
      {!fields && (
        <Collapsible trigger="Response" defaultIsOpen>
          <TextArea
            label="Response (JSON)"
            description="This decision asks for a shape the form cannot show."
            value={json}
            onChange={setJson}
            rows={5}
            width="100%"
          />
        </Collapsible>
      )}
      {error && <Banner status="error" title="The decision was not accepted" description={error} />}
      <HStack gap={2} wrap="wrap">
        {outcomes.map((outcome) => (
          <Button
            key={outcome.id}
            label={outcome.label}
            size="sm"
            variant={
              outcome.response === "approve"
                ? "primary"
                : outcome.response === "deny"
                  ? "destructive"
                  : "secondary"
            }
            isDisabled={disabled || busy}
            isLoading={busy}
            onClick={() => void respond(outcome)}
          />
        ))}
      </HStack>
    </VStack>
  );
}
