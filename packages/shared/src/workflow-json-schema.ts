import { canonicalWorkflowJson } from "./workflow-domain";

export type WorkflowJsonSchemaIssue = { path: string; message: string };

const SUPPORTED_SCHEMA_KEYS = new Set([
  "$schema",
  "title",
  "description",
  "type",
  "const",
  "enum",
  "properties",
  "required",
  "items",
  "additionalProperties",
]);

const SUPPORTED_TYPES = new Set([
  "object",
  "array",
  "string",
  "number",
  "integer",
  "boolean",
  "null",
]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Validate the deliberately small JSON Schema subset workflows execute today.
 * Anything outside this vocabulary is an activation error, never an ignored hint.
 */
export function validateWorkflowJsonSchemaDefinition(
  schema: Record<string, unknown>,
  path = "schema",
): WorkflowJsonSchemaIssue[] {
  const issues: WorkflowJsonSchemaIssue[] = [];
  for (const key of Object.keys(schema)) {
    if (!SUPPORTED_SCHEMA_KEYS.has(key)) {
      issues.push({
        path: `${path}.${key}`,
        message: `Unsupported workflow schema keyword: ${key}.`,
      });
    }
  }
  if (
    schema.type !== undefined &&
    (typeof schema.type !== "string" || !SUPPORTED_TYPES.has(schema.type))
  ) {
    issues.push({
      path: `${path}.type`,
      message: `Unsupported workflow schema type: ${String(schema.type)}.`,
    });
  }
  if (schema.enum !== undefined && (!Array.isArray(schema.enum) || schema.enum.length === 0)) {
    issues.push({
      path: `${path}.enum`,
      message: "Workflow schema enum must be a non-empty array.",
    });
  }
  if (schema.required !== undefined) {
    if (
      !Array.isArray(schema.required) ||
      schema.required.some((item) => typeof item !== "string")
    ) {
      issues.push({
        path: `${path}.required`,
        message: "Workflow schema required must contain strings.",
      });
    }
  }
  if (
    schema.additionalProperties !== undefined &&
    typeof schema.additionalProperties !== "boolean"
  ) {
    issues.push({
      path: `${path}.additionalProperties`,
      message: "Workflow schema additionalProperties must be boolean.",
    });
  }
  if (schema.properties !== undefined) {
    if (!isRecord(schema.properties)) {
      issues.push({
        path: `${path}.properties`,
        message: "Workflow schema properties must be an object.",
      });
    } else {
      for (const [key, nested] of Object.entries(schema.properties)) {
        if (!isRecord(nested)) {
          issues.push({
            path: `${path}.properties.${key}`,
            message: "Workflow property schemas must be objects.",
          });
        } else {
          issues.push(...validateWorkflowJsonSchemaDefinition(nested, `${path}.properties.${key}`));
        }
      }
    }
  }
  if (schema.items !== undefined) {
    if (!isRecord(schema.items)) {
      issues.push({
        path: `${path}.items`,
        message: "Workflow array items must be one schema object.",
      });
    } else {
      issues.push(...validateWorkflowJsonSchemaDefinition(schema.items, `${path}.items`));
    }
  }
  if (
    schema.type !== "object" &&
    (schema.properties !== undefined || schema.required !== undefined)
  ) {
    issues.push({
      path,
      message: "Workflow schema properties and required are supported only for type object.",
    });
  }
  if (schema.type !== "array" && schema.items !== undefined) {
    issues.push({ path, message: "Workflow schema items are supported only for type array." });
  }
  return issues;
}

export function validateWorkflowJsonValue(
  schema: Record<string, unknown>,
  value: unknown,
  path = "value",
): WorkflowJsonSchemaIssue[] {
  const schemaIssues = validateWorkflowJsonSchemaDefinition(schema, "schema");
  if (schemaIssues.length) return schemaIssues;
  const issues: WorkflowJsonSchemaIssue[] = [];
  if (
    schema.const !== undefined &&
    canonicalWorkflowJson(schema.const) !== canonicalWorkflowJson(value)
  ) {
    issues.push({ path, message: `${path} must equal the declared constant.` });
  }
  if (
    Array.isArray(schema.enum) &&
    !schema.enum.some((item) => canonicalWorkflowJson(item) === canonicalWorkflowJson(value))
  ) {
    issues.push({ path, message: `${path} is not one of the declared values.` });
  }
  const type = schema.type;
  const matches =
    type === undefined ||
    (type === "object" && isRecord(value)) ||
    (type === "array" && Array.isArray(value)) ||
    (type === "string" && typeof value === "string") ||
    (type === "number" && typeof value === "number" && Number.isFinite(value)) ||
    (type === "integer" && typeof value === "number" && Number.isInteger(value)) ||
    (type === "boolean" && typeof value === "boolean") ||
    (type === "null" && value === null);
  if (!matches) {
    issues.push({ path, message: `${path} does not match schema type ${String(type)}.` });
    return issues;
  }
  if (type === "object" && isRecord(value)) {
    const required = Array.isArray(schema.required) ? schema.required : [];
    for (const key of required) {
      if (typeof key === "string" && !(key in value)) {
        issues.push({ path: `${path}.${key}`, message: `${path}.${key} is required.` });
      }
    }
    const properties = isRecord(schema.properties) ? schema.properties : {};
    for (const [key, propertySchema] of Object.entries(properties)) {
      if (key in value && isRecord(propertySchema)) {
        issues.push(
          ...validateWorkflowJsonValue(propertySchema, value[key], `${path}.${key}`).filter(
            (issue) => !issue.path.startsWith("schema"),
          ),
        );
      }
    }
    if (schema.additionalProperties === false) {
      for (const key of Object.keys(value)) {
        if (!(key in properties)) {
          issues.push({
            path: `${path}.${key}`,
            message: `${path}.${key} is not a declared property.`,
          });
        }
      }
    }
  }
  if (type === "array" && Array.isArray(value) && isRecord(schema.items)) {
    value.forEach((item, index) => {
      issues.push(
        ...validateWorkflowJsonValue(
          schema.items as Record<string, unknown>,
          item,
          `${path}.${index}`,
        ).filter((issue) => !issue.path.startsWith("schema")),
      );
    });
  }
  return issues;
}
