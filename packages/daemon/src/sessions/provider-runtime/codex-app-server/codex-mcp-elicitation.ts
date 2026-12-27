/** MCP form elicitation stays a structured form; required input is never auto-approved. */
type Field = {
  type?: string | string[];
  title?: string;
  description?: string;
  enum?: unknown[];
  enumNames?: string[];
  oneOf?: Array<{ const: unknown; title?: string }>;
  default?: unknown;
  minimum?: number;
  maximum?: number;
  minLength?: number;
  maxLength?: number;
  format?: string;
};
type Form = { type?: string; properties?: Record<string, Field>; required?: string[] };
export type McpForm = { properties: Record<string, Field>; required: string[] };
export function mcpForm(params: Record<string, unknown>): McpForm | undefined {
  if (params.mode !== "form" && params.mode !== "openai/form") return undefined;
  const schema = params.requestedSchema as Form | undefined;
  if (
    !schema ||
    schema.type !== "object" ||
    !schema.properties ||
    typeof schema.properties !== "object"
  )
    return undefined;
  for (const field of Object.values(schema.properties)) {
    if (!field || typeof field !== "object") return undefined;
    const types = Array.isArray(field.type) ? field.type : [field.type];
    if (
      types.some(
        (type) => !type || !["string", "boolean", "integer", "number", "null"].includes(type),
      )
    )
      return undefined;
  }
  return { properties: schema.properties, required: schema.required ?? [] };
}
function choices(field: Field): Array<{ label: string; value: unknown }> {
  if (field.oneOf)
    return field.oneOf.map((option) => ({
      label: option.title ?? String(option.const),
      value: option.const,
    }));
  if (field.enum)
    return field.enum.map((value, index) => ({
      label: field.enumNames?.[index] ?? String(value),
      value,
    }));
  if (field.type === "boolean")
    return [
      { label: "Yes", value: true },
      { label: "No", value: false },
    ];
  return [];
}
export function mcpFormQuestions(form: McpForm) {
  return Object.entries(form.properties).map(([id, field]) => ({
    id,
    header: field.title ?? id,
    question: field.description ?? field.title ?? id,
    isOther: choices(field).length === 0,
    options: choices(field).map((option) => ({ label: option.label, description: option.label })),
  }));
}
export function mcpFormResponse(
  form: McpForm,
  answers: Record<string, string[]>,
): Record<string, unknown> {
  const content: Record<string, unknown> = {};
  for (const [id, field] of Object.entries(form.properties)) {
    const values = answers[id] ?? [];
    if (values.length > 1) throw new Error(`MCP field ${id} requires one value.`);
    const text = values[0];
    if (text === undefined || text === "") {
      if (field.default !== undefined) content[id] = field.default;
      else if (form.required.includes(id)) throw new Error(`MCP field ${id} is required.`);
      continue;
    }
    const options = choices(field);
    let value: unknown;
    if (options.length) {
      const choice = options.find(
        (option) => option.label === text || String(option.value) === text,
      );
      if (!choice) throw new Error(`MCP field ${id} has an invalid choice.`);
      value = choice.value;
    } else {
      const type = Array.isArray(field.type)
        ? field.type.find((type) => type !== "null")
        : field.type;
      value = type === "number" || type === "integer" ? Number(text) : text;
      if (type === "number" || type === "integer") {
        if (!Number.isFinite(value) || (type === "integer" && !Number.isInteger(value)))
          throw new Error(`MCP field ${id} requires a ${type}.`);
        if (typeof field.minimum === "number" && (value as number) < field.minimum)
          throw new Error(`MCP field ${id} is below its minimum.`);
        if (typeof field.maximum === "number" && (value as number) > field.maximum)
          throw new Error(`MCP field ${id} is above its maximum.`);
      }
      if (
        typeof value === "string" &&
        ((field.minLength !== undefined && value.length < field.minLength) ||
          (field.maxLength !== undefined && value.length > field.maxLength))
      )
        throw new Error(`MCP field ${id} has an invalid length.`);
    }
    content[id] = value;
  }
  return { action: "accept", content, _meta: null };
}

function approvalSchema(params: Record<string, unknown>): Form | undefined {
  const schema = params.requestedSchema;
  if (!schema || typeof schema !== "object" || Array.isArray(schema)) return undefined;
  const value = schema as Form;
  if (
    value.required &&
    (!Array.isArray(value.required) || value.required.some((key) => typeof key !== "string"))
  )
    return undefined;
  if (value.properties && (typeof value.properties !== "object" || Array.isArray(value.properties)))
    return undefined;
  for (const field of Object.values(value.properties ?? {})) {
    if (!field || typeof field !== "object" || Array.isArray(field)) return undefined;
    if (
      field.enum &&
      (!Array.isArray(field.enum) || field.enum.some((option) => typeof option !== "string"))
    )
      return undefined;
    if (
      field.oneOf &&
      (!Array.isArray(field.oneOf) ||
        field.oneOf.some(
          (option) => !option || typeof option !== "object" || typeof option.const !== "string",
        ))
    )
      return undefined;
  }
  return value;
}
function persistence(value: string): "session" | "always" | undefined {
  if (/session/i.test(value)) return "session";
  if (/always|permanent|forever|persistent/i.test(value)) return "always";
}
/** Translate only persistence values actually advertised by the native MCP request. */
export function mcpApprovalResponse(
  params: Record<string, unknown>,
  choice: "once" | "session" | "always" | "deny" | "cancel",
): Record<string, unknown> {
  if (choice === "deny" || choice === "cancel")
    return { action: choice === "deny" ? "decline" : "cancel", content: null, _meta: null };
  if (params.mode === "url") return { action: "decline", content: null, _meta: null };
  const schema = approvalSchema(params);
  if (params.requestedSchema && !schema) return { action: "decline", content: null, _meta: null };
  const content: Record<string, unknown> = {};
  for (const [key, field] of Object.entries(schema?.properties ?? {})) {
    const selected = choices(field).find(
      (option) =>
        typeof option.value === "string" &&
        (choice === "once"
          ? /once|accept|approve|allow/i.test(option.value) && !persistence(option.value)
          : persistence(option.value) === choice),
    );
    if (selected) content[key] = selected.value;
    else if (
      field.type === "boolean" &&
      (/persist/i.test(key) ||
        persistence(key) ||
        persistence(field.title ?? "") ||
        persistence(field.description ?? ""))
    )
      content[key] = choice === "always";
    else if (field.default !== undefined && field.default !== null) content[key] = field.default;
  }
  if (schema?.required?.some((key) => !Object.hasOwn(content, key)))
    return { action: "decline", content: null, _meta: null };
  return {
    action: "accept",
    content: schema ? content : null,
    _meta: choice === "once" ? null : { persist: choice },
  };
}
export function mcpApprovalChoices(
  params: Record<string, unknown>,
): import("@agent-canvas/shared").ApprovalChoice[] {
  const meta = params._meta as
    | { persist?: string | string[]; allowPersistentApproval?: boolean }
    | undefined;
  const scopes = new Set<string>();
  for (const value of typeof meta?.persist === "string" ? [meta.persist] : (meta?.persist ?? [])) {
    const scope = typeof value === "string" ? persistence(value) : undefined;
    if (scope) scopes.add(scope);
  }
  if (meta?.allowPersistentApproval) scopes.add("always");
  const schema = approvalSchema(params);
  for (const [key, field] of Object.entries(schema?.properties ?? {})) {
    for (const option of choices(field)) {
      if (typeof option.value === "string") {
        const scope = persistence(option.value);
        if (scope) scopes.add(scope);
      }
    }
    if (
      field.type === "boolean" &&
      (/persist/i.test(key) ||
        persistence(key) ||
        persistence(field.title ?? "") ||
        persistence(field.description ?? ""))
    )
      scopes.add("always");
  }
  const result: import("@agent-canvas/shared").ApprovalChoice[] = [
    { id: "deny", label: "Deny", decision: "deny", scope: "once" },
    { id: "cancel", label: "Cancel", decision: "deny", scope: "once" },
  ];
  for (const scope of ["once", "session", "always"] as const)
    if (
      (scope === "once" || scopes.has(scope)) &&
      mcpApprovalResponse(params, scope).action === "accept"
    )
      result.unshift({
        id: scope,
        label:
          scope === "once"
            ? "Allow once"
            : scope === "session"
              ? "Allow for session"
              : "Always allow",
        decision: "allow",
        scope,
      });
  return result;
}
