import { describe, expect, test } from "bun:test";
import {
  validateWorkflowJsonSchemaDefinition,
  validateWorkflowJsonValue,
} from "./workflow-json-schema";

describe("workflow JSON schema subset", () => {
  const schema = {
    type: "object",
    properties: {
      audience: { type: "string", enum: ["engineers", "customers"] },
      tone: { type: "string" },
    },
    required: ["audience", "tone"],
    additionalProperties: false,
  } as const;

  test("validates the structured-decision subset", () => {
    expect(validateWorkflowJsonSchemaDefinition(schema)).toEqual([]);
    expect(validateWorkflowJsonValue(schema, { audience: "engineers", tone: "concise" })).toEqual(
      [],
    );
    expect(
      validateWorkflowJsonValue(schema, { audience: "unknown" }).map((item) => item.path),
    ).toEqual(["value.tone", "value.audience"]);
  });

  test("rejects unsupported keywords instead of silently ignoring them", () => {
    expect(validateWorkflowJsonSchemaDefinition({ type: "string", pattern: "^unsafe$" })).toEqual([
      {
        path: "schema.pattern",
        message: "Unsupported workflow schema keyword: pattern.",
      },
    ]);
  });
});
