import { createHash, createPublicKey, randomUUID, verify as verifySignature } from "node:crypto";
import { createHmac, timingSafeEqual } from "node:crypto";
import {
  canonicalWorkflowJson,
  GENERIC_WEBHOOK_SCALAR_TYPES,
  type GenericWebhookAdmissionMessage,
  type GenericWebhookAssertion,
  type GenericWebhookBinding,
  type GenericWebhookClaim,
  type GenericWebhookConsumerContext,
  type GenericWebhookEvaluationResult,
  type GenericWebhookLifecycleDecision,
  type GenericWebhookManifest,
  type GenericWebhookOutputContract,
  type GenericWebhookPolicy,
  type GenericWebhookQueueIdentity,
  type GenericWebhookRelease,
  type GenericWebhookReleaseLifecycle,
  type GenericWebhookScalarType,
  type GenericWebhookSemanticIdentity,
  type GenericWebhookWorkflowDigest,
  type WorkflowPortDefinition,
} from "@agent-canvas/shared";

const SHA256 = /^sha256:[0-9a-f]{64}$/u;
const MAX_BODY_BYTES = 1024 * 1024;
const MAX_CLAIMS = 32;
const MAX_CHECKS = 32;
const MAX_POINTER_DEPTH = 16;
const MAX_BODY_DEPTH = 32;
const MAX_BODY_NODES = 4096;
const MAX_WORK = 50_000;
const ED25519_SPKI = Buffer.from("302a300506032b6570032100", "hex");
const ASSERTION_DOMAIN = Buffer.from("herald.ingress-assertion.v2\0", "utf8");

export type GenericWebhookDatabase = {
  exec(sql: string): unknown;
  prepare(sql: string): {
    all(...params: unknown[]): unknown[];
    get(...params: unknown[]): unknown;
    run(...params: unknown[]): unknown;
  };
};

export class GenericWebhookTriggerError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "GenericWebhookTriggerError";
  }
}

function fail(code: string, message: string): never {
  throw new GenericWebhookTriggerError(code, message);
}

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function digest(value: unknown): `sha256:${string}` {
  return `sha256:${createHash("sha256").update(canonicalWorkflowJson(value), "utf8").digest("hex")}`;
}

function digestBytes(value: Uint8Array): `sha256:${string}` {
  return `sha256:${createHash("sha256").update(value).digest("hex")}`;
}

function parseLeaseEpoch(value: string): bigint {
  if (!/^(?:0|[1-9][0-9]{0,19})$/u.test(value))
    fail("lease_epoch_invalid", "Lease epoch is not canonical decimal text.");
  return BigInt(value);
}

function messageReplayGeneration(message: GenericWebhookAdmissionMessage): number {
  const transport = record(message.assertion.payload.transport)
    ? message.assertion.payload.transport
    : undefined;
  const replayGeneration = transport?.replay_generation;
  if (
    typeof replayGeneration !== "number" ||
    !Number.isSafeInteger(replayGeneration) ||
    replayGeneration < 0
  )
    fail("invalid_message", "Message replay generation is invalid.");
  return replayGeneration;
}

function boundedText(value: unknown, path: string, max = 256): string {
  if (
    typeof value !== "string" ||
    value.length === 0 ||
    value.length > max ||
    value.trim() !== value
  )
    fail("invalid_manifest", `${path} must be bounded canonical text.`);
  return value;
}

function pointerSegments(pointer: string): string[] {
  if (typeof pointer !== "string" || pointer.length > 1024 || pointer === "/-" || pointer === "/*")
    fail("invalid_selector", "Pointer is not allowed.");
  if (pointer === "") return [];
  if (!pointer.startsWith("/")) fail("invalid_selector", "Pointer must start with '/'.");
  const segments = pointer
    .slice(1)
    .split("/")
    .map((segment) => {
      if (segment.includes("~") && !segment.includes("~0") && !segment.includes("~1"))
        fail("invalid_selector", "Pointer contains a malformed escape.");
      if (/~(?![01])/u.test(segment))
        fail("invalid_selector", "Pointer contains a malformed escape.");
      return segment.replaceAll("~1", "/").replaceAll("~0", "~");
    });
  if (segments.length > MAX_POINTER_DEPTH) fail("limit", "Pointer depth exceeds the v3 limit.");
  return segments;
}

function selectPointer(root: unknown, pointer: string): { present: boolean; value?: unknown } {
  let value = root;
  for (const segment of pointerSegments(pointer)) {
    if (Array.isArray(value)) {
      if (!/^(?:0|[1-9][0-9]*)$/u.test(segment)) return { present: false };
      const index = Number(segment);
      if (!Number.isSafeInteger(index) || index >= value.length) return { present: false };
      value = value[index];
    } else if (record(value) && Object.prototype.hasOwnProperty.call(value, segment)) {
      value = value[segment];
    } else return { present: false };
  }
  return { present: true, value };
}

function parseStrictJson(raw: string): unknown {
  let index = 0;
  let nodes = 0;
  const whitespace = () => {
    while (raw[index] === " " || raw[index] === "\t" || raw[index] === "\n" || raw[index] === "\r")
      index += 1;
  };
  const parse = (depth: number): unknown => {
    whitespace();
    if (++nodes > MAX_BODY_NODES || depth > MAX_BODY_DEPTH)
      fail("limit", "JSON body exceeds evaluation limits.");
    const start = index;
    const char = raw[index];
    if (char === '"') {
      index += 1;
      let escaped = false;
      for (; index < raw.length; index += 1) {
        const current = raw[index]!;
        if (current === "\n" || current === "\r")
          fail("invalid_body", "JSON string contains a raw newline.");
        if (escaped) escaped = false;
        else if (current === "\\") escaped = true;
        else if (current === '"') {
          index += 1;
          break;
        }
      }
      if (raw[index - 1] !== '"') fail("invalid_body", "Unterminated JSON string.");
      try {
        return JSON.parse(raw.slice(start, index)) as string;
      } catch {
        fail("invalid_body", "Invalid JSON string.");
      }
    }
    if (char === "{") {
      index += 1;
      const result: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
      const keys = new Set<string>();
      whitespace();
      if (raw[index] === "}") {
        index += 1;
        return result;
      }
      while (index < raw.length) {
        whitespace();
        if (raw[index] !== '"') fail("invalid_body", "Object key must be a string.");
        const key = parse(depth + 1);
        if (typeof key !== "string") fail("invalid_body", "Object key is invalid.");
        if (keys.has(key)) fail("invalid_body", "Duplicate JSON object key.");
        keys.add(key);
        whitespace();
        if (raw[index] !== ":") fail("invalid_body", "Object member is missing ':'.");
        index += 1;
        result[key] = parse(depth + 1);
        whitespace();
        if (raw[index] === "}") {
          index += 1;
          return result;
        }
        if (raw[index] !== ",") fail("invalid_body", "Object member is missing ','.");
        index += 1;
      }
      fail("invalid_body", "Unterminated JSON object.");
    }
    if (char === "[") {
      index += 1;
      const result: unknown[] = [];
      whitespace();
      if (raw[index] === "]") {
        index += 1;
        return result;
      }
      while (index < raw.length) {
        result.push(parse(depth + 1));
        whitespace();
        if (raw[index] === "]") {
          index += 1;
          return result;
        }
        if (raw[index] !== ",") fail("invalid_body", "Array member is missing ','.");
        index += 1;
      }
      fail("invalid_body", "Unterminated JSON array.");
    }
    const match = raw
      .slice(index)
      .match(/^(?:true|false|null|-?(?:0|[1-9][0-9]*)(?:\.[0-9]+)?(?:[eE][+-]?[0-9]+)?)/u)?.[0];
    if (!match) fail("invalid_body", "Invalid JSON value.");
    index += match.length;
    if (/^-?(?:0|[1-9][0-9]*)$/u.test(match) && !Number.isSafeInteger(Number(match)))
      fail("invalid_body", "Unsafe JSON integer.");
    try {
      return JSON.parse(match) as unknown;
    } catch {
      fail("invalid_body", "Invalid JSON value.");
    }
  };
  const value = parse(0);
  whitespace();
  if (index !== raw.length) fail("invalid_body", "JSON body has trailing bytes.");
  return value;
}

function scalar(value: unknown, type: GenericWebhookScalarType, path: string): unknown {
  if (type === "string" || type === "timestamp" || type === "decimal") {
    if (typeof value !== "string") fail("type_mismatch", `${path} is not a ${type}.`);
    if (type === "timestamp" && !/^(?:0|[1-9][0-9]{0,19})$/u.test(value))
      fail("type_mismatch", `${path} is not canonical timestamp text.`);
    if (type === "decimal" && !/^-?(?:0|[1-9][0-9]*)(?:\.[0-9]+)?$/u.test(value))
      fail("type_mismatch", `${path} is not canonical decimal text.`);
    return value;
  }
  if (type === "boolean") {
    if (typeof value !== "boolean") fail("type_mismatch", `${path} is not boolean.`);
    return value;
  }
  if (type === "bytes_base64url") {
    if (
      typeof value !== "string" ||
      value.includes("=") ||
      !/^[A-Za-z0-9_-]*$/u.test(value) ||
      Buffer.from(value, "base64url").toString("base64url") !== value
    )
      fail("type_mismatch", `${path} is not canonical base64url.`);
    return value;
  }
  if (typeof value === "number") {
    if (!Number.isSafeInteger(value) || (type === "uint64" && value < 0))
      fail("type_mismatch", `${path} is not an exact ${type}.`);
    return value;
  }
  if (typeof value === "string" && /^(?:0|[1-9][0-9]{0,19})$/u.test(value)) {
    if (type === "uint64" || type === "int64") return value;
  }
  fail("type_mismatch", `${path} is not an exact ${type}.`);
}

function validateManifest(manifest: GenericWebhookManifest): void {
  if (
    manifest.object !== "canvas_trigger_manifest" ||
    manifest.format_version !== 1 ||
    manifest.content_manifest_version < 1
  )
    fail("invalid_manifest", "Manifest descriptor is invalid.");
  boundedText(manifest.trigger_id, "trigger_id");
  if (!/^[a-z][a-z0-9_.-]{2,127}@[1-9][0-9]*$/u.test(manifest.event_key))
    fail("invalid_manifest", "event_key is invalid.");
  if (
    manifest.transport.kind !== "herald_http_v3" ||
    !SHA256.test(manifest.transport.policy_digest)
  )
    fail("invalid_manifest", "Manifest transport is invalid.");
  if (!Number.isSafeInteger(manifest.source.source_revision) || manifest.source.source_revision < 1)
    fail("invalid_manifest", "source revision is invalid.");
  if (!/^scope_[a-z0-9_-]{1,63}$/u.test(manifest.authorization_scope_id))
    fail("invalid_manifest", "authorization_scope_id is invalid.");
  if (
    manifest.selectors.length > MAX_CLAIMS ||
    manifest.extract.length > MAX_CLAIMS ||
    manifest.checks.length > MAX_CHECKS
  )
    fail("limit", "Manifest exceeds v3 limits.");
  const ids = new Set<string>();
  for (const selector of manifest.selectors) {
    boundedText(selector.claim_id, "selector.claim_id", 64);
    boundedText(selector.input_id, "selector.input_id", 64);
    if (ids.has(selector.claim_id))
      fail("invalid_manifest", `Duplicate claim ${selector.claim_id}.`);
    ids.add(selector.claim_id);
    if (!selector.type) fail("invalid_manifest", `Claim ${selector.claim_id} has no type.`);
  }
  for (const extraction of manifest.extract) {
    boundedText(extraction.claim_id, "extract.claim_id", 64);
    boundedText(extraction.input_id, "extract.input_id", 64);
    if (!ids.has(extraction.claim_id))
      fail("invalid_manifest", `Extract references unknown claim ${extraction.claim_id}.`);
  }
  for (const check of manifest.checks) {
    if (!ids.has(check.claim_id))
      fail("invalid_manifest", `Check references unknown claim ${check.claim_id}.`);
    if (
      check.operator === "in" &&
      (!Array.isArray(check.values) || check.values.length === 0 || check.values.length > 64)
    )
      fail("invalid_manifest", "in check values are invalid.");
    if (check.operator === "equals" && !Object.prototype.hasOwnProperty.call(check, "value"))
      fail("invalid_manifest", "equals check requires value.");
  }
  validateOutputContract(manifest.output_contract);
  if (manifest.semantic_identity.parts.length < 1 || manifest.semantic_identity.parts.length > 8)
    fail("invalid_manifest", "Semantic identity parts are invalid.");
  for (const part of manifest.semantic_identity.parts) {
    if (!ids.has(part))
      fail("invalid_manifest", `Semantic identity references unknown claim ${part}.`);
  }
  for (const constraint of manifest.semantic_identity.constraints.all)
    pointerSegments(constraint.pointer);
}

function validateOutputContract(contract: GenericWebhookOutputContract): void {
  if (
    !record(contract) ||
    typeof contract.id !== "string" ||
    !Array.isArray(contract.fields) ||
    !boundedText(contract.id, "output_contract.id") ||
    !SHA256.test(contract.digest) ||
    !Number.isSafeInteger(contract.version) ||
    contract.version < 1 ||
    !contract.fields.length ||
    contract.fields.length > MAX_CLAIMS
  )
    fail("invalid_output_contract", "Output contract is invalid.");
  const ids = new Set<string>();
  for (const field of contract.fields) {
    if (
      !record(field) ||
      typeof field.id !== "string" ||
      !GENERIC_WEBHOOK_SCALAR_TYPES.includes(field.type as GenericWebhookScalarType)
    )
      fail("invalid_output_contract", "Output contract field is invalid.");
    boundedText(field.id, "output field.id", 64);
    if (ids.has(field.id)) fail("invalid_output_contract", `Duplicate output field ${field.id}.`);
    ids.add(field.id);
  }
}

function validateOutputContractArtifact(contract: GenericWebhookOutputContract): void {
  if (!record(contract) || contract.object !== "canvas_output_contract")
    fail("invalid_output_contract", "Companion output contract object is invalid.");
  if (
    Object.keys(contract).some(
      (key) => !["object", "id", "version", "digest", "fields"].includes(key),
    )
  )
    fail("invalid_output_contract", "Companion output contract contains an unknown field.");
  validateOutputContract(contract);
  const { digest: _digest, ...unsigned } = contract;
  if (digest(unsigned) !== contract.digest)
    fail("invalid_output_contract", "Companion output contract digest is invalid.");
}

function validateSemanticDefinitionArtifact(definition: GenericWebhookSemanticIdentity): void {
  if (
    !record(definition) ||
    !Array.isArray(definition.parts) ||
    !record(definition.constraints) ||
    !Array.isArray(definition.constraints.all)
  )
    fail("invalid_semantic_definition", "Semantic definition artifact is invalid.");
  boundedText(definition.namespace, "semantic_definition.namespace", 128);
  if (!Number.isSafeInteger(definition.version) || definition.version < 1)
    fail("invalid_semantic_definition", "Semantic definition version is invalid.");
  if (definition.parts.length < 1 || definition.parts.length > 8)
    fail("invalid_semantic_definition", "Semantic definition parts are invalid.");
  for (const part of definition.parts) boundedText(part, "semantic_definition.part", 64);
  if (definition.constraints.all.length > MAX_CHECKS)
    fail("invalid_semantic_definition", "Semantic definition constraints exceed the v3 limit.");
  for (const constraint of definition.constraints.all) {
    pointerSegments(constraint.pointer);
    if (!["equals", "present", "absent", "positive_integer"].includes(constraint.operator))
      fail("invalid_semantic_definition", "Semantic definition operator is invalid.");
    if (
      constraint.operator === "equals" &&
      !Object.prototype.hasOwnProperty.call(constraint, "value")
    )
      fail("invalid_semantic_definition", "Equals constraint requires a value.");
    if (
      ["present", "absent", "positive_integer"].includes(constraint.operator) &&
      Object.prototype.hasOwnProperty.call(constraint, "value")
    )
      fail("invalid_semantic_definition", "Presence constraint cannot carry a value.");
  }
}

function validateBindingPublication(
  manifest: GenericWebhookManifest,
  binding: Pick<
    GenericWebhookBinding,
    "input_map" | "workflow_id" | "workflow_version" | "authorization_scope_id"
  >,
  outputContract: GenericWebhookOutputContract,
): void {
  if (!record(binding) || !Array.isArray(binding.input_map))
    fail("invalid_binding", "Binding input_map is invalid.");
  if (
    binding.input_map.length !== manifest.extract.length ||
    binding.input_map.some(
      (mapping, index) =>
        mapping.input_id !== manifest.extract[index]!.input_id ||
        mapping.claim_id !== manifest.extract[index]!.claim_id ||
        mapping.type !== manifest.extract[index]!.type,
    )
  )
    fail("invalid_binding", "Binding input_map does not match the immutable manifest extraction.");
  if (binding.authorization_scope_id !== manifest.authorization_scope_id)
    fail("invalid_binding", "Binding authorization scope does not match the manifest.");
  if (
    outputContract.fields.length !== binding.input_map.length ||
    outputContract.fields.some(
      (field, index) =>
        field.id !== binding.input_map[index]!.input_id ||
        field.type !== binding.input_map[index]!.type,
    )
  )
    fail("invalid_binding", "Output contract does not match the binding input map.");
}

function validateOutputContractMapping(
  extract: GenericWebhookManifest["extract"],
  outputContract: GenericWebhookOutputContract,
): void {
  if (
    outputContract.fields.length !== extract.length ||
    outputContract.fields.some(
      (field, index) =>
        field.id !== extract[index]!.input_id || field.type !== extract[index]!.type,
    )
  )
    fail("invalid_output_contract", "Output contract does not match manifest extraction.");
}

function validateBindingArtifact(binding: GenericWebhookBinding): void {
  const expectedKeys = [
    "object",
    "format_version",
    "binding_id",
    "workflow_id",
    "workflow_version",
    "workflow_digest",
    "trigger_id",
    "release_id",
    "release_digest",
    "source_id",
    "source_revision",
    "binding_revision",
    "authorization_scope_id",
    "state",
    "created_at",
    "input_map",
  ];
  if (
    !record(binding) ||
    Object.keys(binding).length !== expectedKeys.length ||
    Object.keys(binding).some((key) => !expectedKeys.includes(key))
  )
    fail("invalid_binding", "Binding artifact has an unexpected or missing member.");
  if (binding.object !== "canvas_workflow_binding" || binding.format_version !== 1)
    fail("invalid_binding", "Binding artifact descriptor is invalid.");
  boundedText(binding.binding_id, "binding_id");
  boundedText(binding.workflow_id, "workflow_id");
  boundedText(binding.trigger_id, "trigger_id");
  boundedText(binding.release_id, "release_id");
  boundedText(binding.source_id, "source_id");
  boundedText(binding.created_at, "created_at", 128);
  if (!Number.isSafeInteger(binding.workflow_version) || binding.workflow_version < 1)
    fail("invalid_binding", "Binding workflow version is invalid.");
  if (!Number.isSafeInteger(binding.source_revision) || binding.source_revision < 1)
    fail("invalid_binding", "Binding source revision is invalid.");
  if (!Number.isSafeInteger(binding.binding_revision) || binding.binding_revision < 1)
    fail("invalid_binding", "Binding revision is invalid.");
  if (!SHA256.test(binding.release_digest))
    fail("invalid_binding", "Binding release digest is invalid.");
  if (!/^scope_[a-z0-9_-]{1,63}$/u.test(binding.authorization_scope_id))
    fail("invalid_binding", "Binding authorization scope is invalid.");
  if (!["draft", "active", "retired"].includes(binding.state))
    fail("invalid_binding", "Binding state is invalid.");
  if (
    !Array.isArray(binding.input_map) ||
    binding.input_map.length < 1 ||
    binding.input_map.length > MAX_CLAIMS ||
    binding.input_map.some(
      (mapping) =>
        !record(mapping) ||
        typeof mapping.input_id !== "string" ||
        typeof mapping.claim_id !== "string" ||
        !GENERIC_WEBHOOK_SCALAR_TYPES.includes(mapping.type as GenericWebhookScalarType),
    )
  )
    fail("invalid_binding", "Binding input_map is invalid.");
  for (const mapping of binding.input_map) {
    boundedText(mapping.input_id, "binding.input_map.input_id", 64);
    boundedText(mapping.claim_id, "binding.input_map.claim_id", 64);
  }
}

/**
 * A generic webhook scalar is richer than the deliberately small workflow
 * JSON-schema vocabulary. Validate that every published binding has a target
 * input that can carry the authenticated claim. Integer claims use an
 * explicit decimal-string boundary when the workflow input is a string; this
 * preserves values outside JavaScript's safe-integer range.
 */
export function validateGenericWebhookWorkflowInputCompatibility(input: {
  binding: Pick<GenericWebhookBinding, "input_map">;
  workflowInputs: readonly WorkflowPortDefinition[];
}): void {
  const inputsById = new Map(input.workflowInputs.map((port) => [port.id, port]));
  for (const mapping of input.binding.input_map) {
    const port = inputsById.get(mapping.input_id);
    if (!port) {
      fail(
        "invalid_binding",
        `Workflow input ${mapping.input_id} is not declared by the activated workflow version.`,
      );
    }
    const type = port.schema.type;
    if (type === undefined) continue;
    const stringLike =
      mapping.type === "string" ||
      mapping.type === "timestamp" ||
      mapping.type === "decimal" ||
      mapping.type === "bytes_base64url";
    if (type === "string" && (stringLike || mapping.type === "uint64" || mapping.type === "int64"))
      continue;
    if (type === "boolean" && mapping.type === "boolean") continue;
    fail(
      "invalid_binding",
      `Binding input ${mapping.input_id} type ${mapping.type} cannot satisfy workflow schema type ${String(type)}; use a string workflow input for exact decimal integer claims.`,
    );
  }
}

/** Adapt trusted generic evaluation inputs at the explicit decimal-string boundary. */
export function prepareGenericWebhookWorkflowInputs(input: {
  binding: Pick<GenericWebhookBinding, "input_map">;
  workflowInputs: readonly WorkflowPortDefinition[];
  inputs: Readonly<Record<string, unknown>>;
}): Record<string, unknown> {
  validateGenericWebhookWorkflowInputCompatibility(input);
  const inputsById = new Map(input.workflowInputs.map((port) => [port.id, port]));
  const prepared = { ...input.inputs };
  for (const mapping of input.binding.input_map) {
    if (mapping.type !== "uint64" && mapping.type !== "int64") continue;
    if (inputsById.get(mapping.input_id)?.schema.type !== "string") continue;
    if (!Object.prototype.hasOwnProperty.call(prepared, mapping.input_id)) continue;
    const value = prepared[mapping.input_id];
    if (typeof value === "number") {
      if (!Number.isSafeInteger(value) || (mapping.type === "uint64" && value < 0))
        fail("invalid_dispatch", `Input ${mapping.input_id} is not an exact ${mapping.type}.`);
      prepared[mapping.input_id] = String(value);
    }
  }
  return prepared;
}

function completeBindingPublication(
  input: PublishGenericWebhookReleaseInput,
  release: GenericWebhookRelease,
): GenericWebhookBinding {
  if (!record(input.binding)) fail("invalid_binding", "Binding artifact must be an object.");
  const supplied = input.binding as Record<string, unknown>;
  const inherited: Array<readonly [keyof GenericWebhookBinding, unknown]> = [
    ["trigger_id", release.trigger_id],
    ["source_id", release.source_id],
    ["source_revision", release.source_revision],
    ["workflow_digest", release.workflow_digest],
  ];
  for (const [key, value] of inherited) {
    if (supplied[key] !== undefined && supplied[key] !== value)
      fail("invalid_binding", `Binding ${String(key)} does not match the release.`);
  }
  if (supplied.release_id !== undefined && supplied.release_id !== release.release_id)
    fail("invalid_binding", "Binding release_id does not match the release.");
  if (supplied.release_digest !== undefined && supplied.release_digest !== release.release_digest)
    fail("invalid_binding", "Binding release_digest does not match the release.");
  const binding = {
    ...supplied,
    trigger_id: supplied.trigger_id ?? release.trigger_id,
    source_id: supplied.source_id ?? release.source_id,
    source_revision: supplied.source_revision ?? release.source_revision,
    workflow_digest: supplied.workflow_digest ?? release.workflow_digest,
    release_id: release.release_id,
    release_digest: release.release_digest,
  } as GenericWebhookBinding;
  validateBindingArtifact(binding);
  return binding;
}

function validatePolicy(policy: GenericWebhookPolicy): void {
  if (
    policy.object !== "herald_ingress_policy" ||
    policy.version !== 1 ||
    !Number.isSafeInteger(policy.revision) ||
    policy.revision < 1 ||
    !Number.isSafeInteger(policy.max_body_bytes) ||
    policy.max_body_bytes < 1 ||
    policy.max_body_bytes > MAX_BODY_BYTES ||
    policy.selectors.length < 1 ||
    policy.selectors.length > MAX_CLAIMS ||
    policy.checks.length > MAX_CHECKS
  )
    fail("invalid_policy", "Policy descriptor is invalid.");
  const ids = new Set<string>();
  for (const selector of policy.selectors) {
    boundedText(selector.id, "policy.selector.id", 64);
    if (!/^[a-z][a-z0-9_-]{0,63}$/u.test(selector.id))
      fail(
        "invalid_policy",
        `Policy selector ${selector.id} must use a canonical lowercase claim id.`,
      );
    if (ids.has(selector.id)) fail("invalid_policy", `Duplicate policy selector ${selector.id}.`);
    ids.add(selector.id);
    if (selector.source === "body_pointer") {
      pointerSegments(selector.pointer ?? "");
      if (selector.integrity !== "authenticated_body" || selector.authority !== "authenticated")
        fail("invalid_policy", `Body selector ${selector.id} is not authenticated.`);
    } else if (selector.source === "header") {
      if (!selector.header || !/^[a-z0-9][a-z0-9-]{0,127}$/u.test(selector.header))
        fail("invalid_policy", `Header selector ${selector.id} has no canonical header field.`);
      if (
        selector.integrity !== "untrusted_header" ||
        !["observed", "untrusted"].includes(selector.authority)
      )
        fail("invalid_policy", `Header selector ${selector.id} escalates untrusted data.`);
    } else {
      if (!selector.verifier_field)
        fail("invalid_policy", `Verifier selector ${selector.id} has no verifier_field.`);
      if (selector.integrity !== "verifier_derived" || selector.authority !== "authenticated")
        fail("invalid_policy", `Verifier selector ${selector.id} is not authenticated.`);
    }
  }
}

/** Require the manifest claim projection to be the exact policy projection. */
export function validateGenericWebhookManifestPolicyCompatibility(
  manifest: GenericWebhookManifest,
  policy: GenericWebhookPolicy,
): void {
  const policySelectors = new Map(policy.selectors.map((selector) => [selector.id, selector]));
  const manifestSelectors = new Map(
    manifest.selectors.map((selector) => [selector.claim_id, selector]),
  );
  for (const selector of manifest.selectors) {
    const policySelector = policySelectors.get(selector.claim_id);
    if (!policySelector || policySelector.type !== selector.type)
      fail(
        "invalid_manifest",
        `Manifest claim ${selector.claim_id} is not provided by the policy with the same type.`,
      );
    if (
      policySelector.authority === "authenticated" &&
      !["authenticated_body", "verifier_derived"].includes(policySelector.integrity)
    )
      fail("invalid_policy", `Policy claim ${selector.claim_id} escalates observed data.`);
  }
  for (const extraction of manifest.extract) {
    const selector = manifestSelectors.get(extraction.claim_id);
    if (!selector || selector.type !== extraction.type)
      fail(
        "invalid_manifest",
        `Manifest extraction ${extraction.claim_id} does not preserve the selector type.`,
      );
  }
}

export type EvaluateGenericWebhookInput = {
  manifest: GenericWebhookManifest;
  policy: GenericWebhookPolicy;
  body: Uint8Array;
  headers?: Readonly<Record<string, readonly string[]>>;
  verifierClaims?: Readonly<Record<string, unknown>>;
  authorization?: GenericWebhookConsumerContext;
  replayGeneration?: number;
};

export function evaluateGenericWebhookManifest(
  input: EvaluateGenericWebhookInput,
): GenericWebhookEvaluationResult {
  validateManifest(input.manifest);
  validatePolicy(input.policy);
  validateGenericWebhookManifestPolicyCompatibility(input.manifest, input.policy);
  if (input.body.byteLength > Math.min(MAX_BODY_BYTES, input.policy.max_body_bytes))
    fail("limit", "Webhook body exceeds the configured limit.");
  if (input.policy.selectors.length > MAX_CLAIMS || input.policy.checks.length > MAX_CHECKS)
    fail("limit", "Policy exceeds v3 limits.");
  const policySelectors = new Map(
    input.policy.selectors.map((selector) => [selector.id, selector]),
  );
  for (const part of input.manifest.semantic_identity.parts) {
    const selector = policySelectors.get(part);
    if (
      !selector ||
      selector.authority !== "authenticated" ||
      !["authenticated_body", "verifier_derived"].includes(selector.integrity)
    )
      fail("invalid_manifest", `Semantic identity part ${part} is not authenticated.`);
  }
  const body = parseStrictJson(Buffer.from(input.body).toString("utf8"));
  const values = new Map<string, unknown>();
  const claims: GenericWebhookClaim[] = [];
  let work = 0;
  for (const selector of input.policy.selectors) {
    const selected =
      selector.source === "body_pointer"
        ? selectPointer(body, selector.pointer ?? "")
        : selector.source === "verifier"
          ? {
              present: Object.prototype.hasOwnProperty.call(
                input.verifierClaims ?? {},
                selector.verifier_field ?? selector.id,
              ),
              value: (input.verifierClaims ?? {})[selector.verifier_field ?? selector.id],
            }
          : {
              present: Object.prototype.hasOwnProperty.call(
                input.headers ?? {},
                selector.header ?? selector.id,
              ),
              value: (input.headers ?? {})[selector.header ?? selector.id]?.[0],
            };
    work += 1;
    if (work > MAX_WORK) fail("limit", "Manifest evaluation work exceeded.");
    if (!selected.present) {
      if (selector.required) fail("missing_claim", `Required selector ${selector.id} is absent.`);
      continue;
    }
    const converted = scalar(selected.value, selector.type, selector.id);
    values.set(selector.id, converted);
    claims.push({
      id: selector.id,
      type: selector.type,
      value: converted,
      integrity: selector.integrity,
      authority: selector.authority,
    });
  }
  const failures: string[] = [];
  for (const check of input.manifest.checks) {
    work += 1;
    const actual = values.get(check.claim_id);
    const present = values.has(check.claim_id);
    const ok =
      check.operator === "present"
        ? present
        : check.operator === "equals"
          ? present && canonicalWorkflowJson(actual) === canonicalWorkflowJson(check.value)
          : present &&
            (check.values ?? []).some(
              (value) => canonicalWorkflowJson(actual) === canonicalWorkflowJson(value),
            );
    if (!ok) failures.push(check.claim_id);
  }
  for (const check of input.policy.checks) {
    const actual = values.get(check.selector);
    const present = values.has(check.selector);
    const ok =
      check.operator === "present"
        ? present
        : check.operator === "equals"
          ? present && canonicalWorkflowJson(actual) === canonicalWorkflowJson(check.value)
          : present &&
            (check.values ?? []).some(
              (value) => canonicalWorkflowJson(actual) === canonicalWorkflowJson(value),
            );
    if (!ok) failures.push(`policy:${check.id}`);
  }
  for (const constraint of input.manifest.semantic_identity.constraints.all) {
    const selected = selectPointer(body, constraint.pointer);
    const ok =
      constraint.operator === "present"
        ? selected.present
        : constraint.operator === "absent"
          ? !selected.present
          : constraint.operator === "positive_integer"
            ? selected.present &&
              ((typeof selected.value === "number" &&
                Number.isSafeInteger(selected.value) &&
                selected.value > 0) ||
                (typeof selected.value === "string" && /^[1-9][0-9]*$/u.test(selected.value)))
            : selected.present &&
              canonicalWorkflowJson(selected.value) === canonicalWorkflowJson(constraint.value);
    if (!ok) failures.push(`semantic:${constraint.pointer}`);
  }
  const inputs: Record<string, unknown> = {};
  for (const extraction of input.manifest.extract)
    if (values.has(extraction.claim_id))
      inputs[extraction.input_id] = scalar(
        values.get(extraction.claim_id),
        extraction.type,
        extraction.input_id,
      );
  const output: Record<string, unknown> = {};
  for (const field of input.manifest.output_contract.fields) {
    const inputId = Object.prototype.hasOwnProperty.call(inputs, field.id)
      ? field.id
      : Object.keys(inputs).find((key) => key.endsWith(`_${field.id}`));
    if (inputId) output[field.id] = inputs[inputId];
    else failures.push(`output:${field.id}`);
  }
  const semanticDefinitionDigest = semanticDefinitionDigestForManifest(input.manifest);
  const matched = failures.length === 0;
  const result: GenericWebhookEvaluationResult = {
    matched,
    claims,
    inputs,
    output,
    semantic_definition_digest: semanticDefinitionDigest,
    failures,
    work,
  };
  if (matched) {
    const partValues = input.manifest.semantic_identity.parts.map((id) => values.get(id));
    const semanticFactId = genericWebhookSemanticFactId(semanticDefinitionDigest, partValues);
    const scope =
      input.authorization?.authorization_scope_id ?? input.manifest.authorization_scope_id;
    result.semantic_fact_id = semanticFactId;
    result.dispatch_id = genericWebhookDispatchId(
      semanticFactId,
      scope,
      input.replayGeneration ?? 0,
    );
  }
  return result;
}

export function genericWebhookSemanticFactId(
  semanticDefinitionDigest: `sha256:${string}`,
  values: readonly unknown[],
): `fact_${string}` {
  return `fact_${createHash("sha256")
    .update(canonicalWorkflowJson({ semantic_definition_digest: semanticDefinitionDigest, values }))
    .digest("hex")}` as `fact_${string}`;
}

export function genericWebhookDispatchId(
  semanticFactId: `fact_${string}`,
  authorizationScopeId: `scope_${string}`,
  replayGeneration: number,
): `dsp_${string}` {
  return `dsp_${createHash("sha256")
    .update(
      canonicalWorkflowJson({
        semantic_fact_id: semanticFactId,
        authorization_scope_id: authorizationScopeId,
        replay_generation: replayGeneration,
      }),
    )
    .digest("hex")}` as `dsp_${string}`;
}

export function semanticDefinitionDigest(manifest: GenericWebhookManifest): `sha256:${string}` {
  validateManifest(manifest);
  return semanticDefinitionDigestForManifest(manifest);
}

function semanticDefinitionDigestForManifest(manifest: GenericWebhookManifest): `sha256:${string}` {
  return digest(manifest.semantic_identity);
}

export function buildHeraldConsumerContext(args: {
  release: GenericWebhookRelease;
  admissionFence: number;
}): GenericWebhookConsumerContext {
  const context: GenericWebhookConsumerContext = {
    source_id: args.release.source_id,
    source_revision: args.release.source_revision,
    release_id: args.release.release_id,
    release_digest: args.release.release_digest,
    workflow_id: args.release.workflow_id,
    workflow_version: args.release.workflow_version,
    workflow_digest: args.release.workflow_digest,
    trigger_id: args.release.trigger_id,
    binding_id: args.release.binding_id,
    binding_revision: args.release.binding_revision,
    output_contract_digest: args.release.output_contract_digest,
    semantic_definition_digest: args.release.semantic_definition_digest,
    authorization_scope_id: args.release.authorization_scope_id,
    admission_fence: args.admissionFence,
  };
  return context;
}

export function buildHeraldActivationPayload(args: {
  endpoint_id: string;
  source_id: string;
  source_revision: number;
  release: GenericWebhookRelease;
  policy_digest: `sha256:${string}`;
  policy_revision: number;
  mode: "production" | "capture" | "manual_test";
  audience: string;
  credential_ref: string;
  idempotency_key: string;
  admission_fence: number;
}) {
  const consumer_context = buildHeraldConsumerContext({
    release: args.release,
    admissionFence: args.admission_fence,
  });
  return {
    endpoint_id: args.endpoint_id,
    source_id: args.source_id,
    source_revision: args.source_revision,
    release_id: args.release.release_id,
    release_digest: args.release.release_digest,
    semantic_definition_digest: args.release.semantic_definition_digest,
    policy_digest: args.policy_digest,
    policy_revision: args.policy_revision,
    mode: args.mode,
    audience: args.audience,
    credential_ref: args.credential_ref,
    authorization_scope_id: args.release.authorization_scope_id,
    idempotency_key: args.idempotency_key,
    consumer_context,
  };
}

export function verifyGenericWebhookAssertion(args: {
  message: GenericWebhookAdmissionMessage;
  expectedContext: GenericWebhookConsumerContext;
  expectedQueue: GenericWebhookQueueIdentity;
  expectedAudience: string;
  publicKey: string;
  expectedKey?: { kid: string; key_version: string; ring_revision: string };
  now?: number;
}): void {
  const { message } = args;
  if (
    message.object !== "herald_message" ||
    message.version !== 3 ||
    message.body.byteLength > MAX_BODY_BYTES ||
    message.body_length !== message.body.byteLength ||
    digestBytes(message.body) !== message.body_sha256 ||
    !/^[a-z0-9][a-z0-9_-]{0,127}$/u.test(message.lease.lease_id) ||
    !/^(?:0|[1-9][0-9]{0,19})$/u.test(message.lease.lease_epoch) ||
    !Number.isSafeInteger(message.lease.leased_until) ||
    message.lease.leased_until < 0
  )
    fail("invalid_message", "Message body evidence is invalid.");
  const payload = message.assertion.payload;
  if (!record(payload)) fail("invalid_assertion", "Assertion payload is invalid.");
  const payloadQueue = record(payload.q) ? payload.q : undefined;
  if (!payloadQueue) fail("invalid_assertion", "Signed queue identity is invalid.");
  const queueField = (
    ["service_instance_id", "customer_id", "endpoint_id", "incarnation"] as const
  ).find((field) => message.q[field] !== args.expectedQueue[field]);
  if (queueField)
    fail(
      "authorization_mismatch",
      `Message Q field ${queueField} is not the signed queue identity.`,
    );
  if (canonicalWorkflowJson(message.q) !== canonicalWorkflowJson(payloadQueue))
    fail("authorization_mismatch", "Message Q differs from the signed queue identity.");
  if (
    message.release_digest !== message.consumer_context.release_digest ||
    canonicalWorkflowJson(message.consumer_context) !== canonicalWorkflowJson(args.expectedContext)
  )
    fail("authorization_mismatch", "Signed consumer context is not active.");
  if (message.headers_sha256 !== digest(message.headers))
    fail("invalid_message", "Header digest is invalid.");
  if (message.claims_digest !== digest(message.claims))
    fail("invalid_message", "Claim digest is invalid.");
  if (
    message.assertion.object !== "herald_ingress_assertion" ||
    message.assertion.version !== 2 ||
    message.assertion.alg !== "Ed25519"
  )
    fail("invalid_assertion", "Assertion descriptor is invalid.");
  if (
    canonicalWorkflowJson(payload) !==
      canonicalWorkflowJson(JSON.parse(canonicalWorkflowJson(payload))) ||
    payload.consumer_context === undefined
  )
    fail("invalid_assertion", "Assertion payload is invalid.");
  const payloadPolicy = record(payload.policy) ? payload.policy : undefined;
  const payloadContext = record(payload.consumer_context) ? payload.consumer_context : undefined;
  const transport = record(payload.transport) ? payload.transport : undefined;
  if (
    payload.audience !== args.expectedAudience ||
    message.policy_digest !== payloadPolicy?.digest ||
    message.release_digest !== payloadContext?.release_digest ||
    canonicalWorkflowJson(message.consumer_context) !==
      canonicalWorkflowJson(payload.consumer_context) ||
    canonicalWorkflowJson(payload.consumer_context) !==
      canonicalWorkflowJson(args.expectedContext) ||
    !transport ||
    transport.body_sha256 !== message.body_sha256 ||
    transport.body_length !== message.body_length ||
    transport.headers_sha256 !== message.headers_sha256 ||
    transport.message_id !== message.message_id ||
    transport.transport_id !== message.transport_id ||
    canonicalWorkflowJson(payload.claims) !== canonicalWorkflowJson(message.claims) ||
    payload.claims_digest !== message.claims_digest
  )
    fail(
      "authorization_mismatch",
      "Assertion audience, transport, context, or claims are invalid.",
    );
  const expectedTransportId = `trn_${createHash("sha256")
    .update(
      canonicalWorkflowJson({
        q: message.q,
        body_sha256: message.body_sha256,
        replay_generation: transport.replay_generation,
        manual_nonce_or_null: null,
      }),
    )
    .digest("hex")}`;
  const expectedMessageId = `msg_${createHash("sha256")
    .update(
      canonicalWorkflowJson({
        transport_id: expectedTransportId,
        body_sha256: message.body_sha256,
      }),
    )
    .digest("hex")}`;
  if (
    message.transport_id !== expectedTransportId ||
    message.message_id !== expectedMessageId ||
    message.fingerprint !== `fp_${message.body_sha256.slice("sha256:".length)}`
  )
    fail("invalid_message", "Transport identity is not derived from the signed material.");
  if (
    message.assertion.kid !== payload.kid ||
    (args.expectedKey?.kid !== undefined && message.assertion.kid !== args.expectedKey.kid)
  )
    fail("authorization_mismatch", "Assertion key identity is not bound to the message.");
  if (
    args.expectedKey &&
    (payload.key_version !== args.expectedKey.key_version ||
      payload.ring_revision !== args.expectedKey.ring_revision)
  )
    fail("authorization_mismatch", "Assertion key version is not active for this message.");
  const times = record(payload.times) ? payload.times : undefined;
  const receivedAt = typeof times?.received_at === "string" ? Number(times.received_at) : NaN;
  const verifiedAt = typeof times?.verified_at === "string" ? Number(times.verified_at) : NaN;
  const issuedAt = typeof times?.issued_at === "string" ? Number(times.issued_at) : NaN;
  const expiresAt = typeof times?.expires_at === "string" ? Number(times.expires_at) : NaN;
  const retentionExpiresAt =
    typeof times?.retention_expires_at === "string" ? Number(times.retention_expires_at) : NaN;
  if (
    !Number.isSafeInteger(receivedAt) ||
    !Number.isSafeInteger(verifiedAt) ||
    !Number.isSafeInteger(issuedAt) ||
    !Number.isSafeInteger(expiresAt) ||
    !Number.isSafeInteger(retentionExpiresAt) ||
    receivedAt > verifiedAt ||
    verifiedAt > issuedAt ||
    issuedAt > expiresAt ||
    expiresAt > retentionExpiresAt ||
    message.received_at !== receivedAt ||
    message.received_at_ns !== `${receivedAt}000000000` ||
    message.retention_expires_at !== retentionExpiresAt
  )
    fail("invalid_assertion", "Assertion timestamp evidence is invalid.");
  const encoded = Buffer.from(canonicalWorkflowJson(payload), "utf8");
  const signature = Buffer.from(message.assertion.signature, "base64url");
  if (
    signature.byteLength !== 64 ||
    Buffer.from(signature).toString("base64url") !== message.assertion.signature
  )
    fail("invalid_assertion", "Assertion signature is not canonical.");
  let key: ReturnType<typeof createPublicKey>;
  try {
    const publicKeyBytes = Buffer.from(args.publicKey, "base64url");
    if (publicKeyBytes.length !== 32 || publicKeyBytes.toString("base64url") !== args.publicKey)
      fail("invalid_assertion", "Assertion public key is invalid.");
    key = createPublicKey({
      key: Buffer.concat([ED25519_SPKI, publicKeyBytes]),
      format: "der",
      type: "spki",
    });
  } catch (error) {
    if (error instanceof GenericWebhookTriggerError) throw error;
    fail("invalid_assertion", "Assertion public key is invalid.");
  }
  if (!verifySignature(null, Buffer.concat([ASSERTION_DOMAIN, encoded]), key, signature))
    fail("invalid_assertion", "Assertion signature is invalid.");
  const retention = message.retention_expires_at;
  const evaluationNow = args.now ?? Math.floor(Date.now() / 1000);
  if (!Number.isSafeInteger(retention) || expiresAt <= evaluationNow || retention <= evaluationNow)
    fail("retention_expired", "Message evidence is past retention.");
}

export function decideGenericWebhookLifecycle(args: {
  lifecycle?: GenericWebhookReleaseLifecycle;
  context: GenericWebhookConsumerContext;
  phase: "new_ingress" | "pre_enqueue" | "retained_consumption" | "settlement";
  authorityAuthenticated: boolean;
  retentionValid: boolean;
  currentAuthorizationRevision: number;
  arrivalRelease?: string;
  queuedRelease?: string;
  issuedAt: number;
  consumptionAuthorized?: boolean;
  evaluationTime?: number;
  retentionExpiresAt: number;
  now?: number;
}): GenericWebhookLifecycleDecision {
  const lifecycle = args.lifecycle;
  if (!args.authorityAuthenticated) return "reject_unauthenticated_authority";
  const now = args.evaluationTime ?? args.now ?? Math.floor(Date.now() / 1000);
  if (!args.retentionValid || args.retentionExpiresAt <= now) return "reject_retention";
  if (args.consumptionAuthorized === false) return "reject_settlement";
  if (
    !(["new_ingress", "pre_enqueue", "retained_consumption", "settlement"] as const).includes(
      args.phase,
    )
  )
    return "reject_phase";
  if (!lifecycle || lifecycle.release_digest !== args.context.release_digest) return "reject_state";
  if (lifecycle.state === "quarantined") return "reject_quarantined";
  if (
    !Number.isSafeInteger(args.currentAuthorizationRevision) ||
    args.currentAuthorizationRevision < 1
  )
    return "reject_authorization_revision";
  if (
    ["new_ingress", "pre_enqueue"].includes(args.phase) &&
    lifecycle.authorization_revision !== args.currentAuthorizationRevision
  )
    return "reject_authorization_revision";
  const revokeAt =
    lifecycle.revoke_at === null || lifecycle.revoke_at === undefined
      ? null
      : Number(lifecycle.revoke_at);
  if (revokeAt !== null) {
    if (args.issuedAt < revokeAt && lifecycle.invalidate_prior) return "reject_historical";
    if (args.issuedAt >= revokeAt) return "reject_revoked_key";
    if (args.issuedAt < revokeAt && args.phase === "new_ingress") return "verify_only_historical";
  }
  const state = lifecycle.state;
  if (!["published", "retired", "quarantined"].includes(state)) return "reject_state";
  const arrivalRelease = args.arrivalRelease ?? args.context.release_digest;
  if (arrivalRelease !== args.context.release_digest) return "reject_release_mismatch";
  if (args.context.admission_fence > lifecycle.admission_fence)
    return "reject_authorization_revision";
  if (
    ["new_ingress", "pre_enqueue"].includes(args.phase) &&
    lifecycle.admission_fence !== args.context.admission_fence
  )
    return "reject_authorization_revision";
  if (
    ["new_ingress", "pre_enqueue"].includes(args.phase) &&
    args.queuedRelease !== undefined &&
    args.queuedRelease !== arrivalRelease
  )
    return "reject_release_mismatch";
  if (["new_ingress", "pre_enqueue"].includes(args.phase) && state !== "published") {
    return state === "retired" && args.context.admission_fence >= lifecycle.retirement_cutoff
      ? "reject_retired_at_cutoff"
      : "reject_state";
  }
  if (args.phase === "pre_enqueue") return "enqueue";
  if (args.phase === "retained_consumption") {
    if (state !== "retired" || args.context.admission_fence >= lifecycle.retirement_cutoff)
      return "reject_retired_at_cutoff";
    if (args.queuedRelease !== arrivalRelease) return "reject_release_mismatch";
    return "consume_admitted_backlog";
  }
  if (args.phase === "settlement") {
    if (state === "retired" && args.context.admission_fence >= lifecycle.retirement_cutoff)
      return "reject_retired_at_cutoff";
    if (args.queuedRelease !== undefined && args.queuedRelease !== arrivalRelease)
      return "reject_release_mismatch";
    return "settle";
  }
  return "admit";
}

function lifecycleSigningBytes(lifecycle: GenericWebhookReleaseLifecycle): Buffer {
  const unsigned = structuredClone(lifecycle) as GenericWebhookReleaseLifecycle;
  const { signature: _signature, ...authority } = unsigned.authority;
  const unsignedLifecycle = { ...unsigned, authority };
  return Buffer.from(canonicalWorkflowJson(unsignedLifecycle), "utf8");
}

export function signGenericWebhookLifecycle(
  lifecycle: Omit<GenericWebhookReleaseLifecycle, "authority"> & {
    authority: Omit<GenericWebhookReleaseLifecycle["authority"], "signature">;
  },
  secret: Uint8Array | string,
): GenericWebhookReleaseLifecycle {
  const unsigned = structuredClone({
    ...lifecycle,
    authority: { ...lifecycle.authority, signature: "" },
  }) as GenericWebhookReleaseLifecycle;
  const signature = createHmac("sha256", secret)
    .update(lifecycleSigningBytes(unsigned))
    .digest("hex");
  return { ...unsigned, authority: { ...unsigned.authority, signature } };
}

export function verifyGenericWebhookLifecycle(
  lifecycle: GenericWebhookReleaseLifecycle,
  secret: Uint8Array | string,
): void {
  if (!/^[0-9a-f]{64}$/u.test(lifecycle.authority.signature))
    fail("invalid_lifecycle", "Lifecycle authority signature is invalid.");
  const expected = Buffer.from(
    createHmac("sha256", secret).update(lifecycleSigningBytes(lifecycle)).digest("hex"),
    "utf8",
  );
  const actual = Buffer.from(lifecycle.authority.signature, "utf8");
  if (actual.length !== expected.length || !timingSafeEqual(actual, expected))
    fail("invalid_lifecycle", "Lifecycle authority signature does not verify.");
}

export type PublishGenericWebhookReleaseInput = {
  manifest: GenericWebhookManifest;
  policy: GenericWebhookPolicy;
  output_contract: GenericWebhookOutputContract;
  binding: Omit<GenericWebhookBinding, "release_id" | "release_digest">;
  workflow_digest: GenericWebhookWorkflowDigest;
  author: string;
  created_at: string;
  release_id: string;
};

export type AdvanceGenericWebhookLifecycleInput = {
  release_id: string;
  authorization_revision: number;
};

export function createGenericWebhookRelease(
  input: PublishGenericWebhookReleaseInput,
): GenericWebhookRelease {
  validateManifest(input.manifest);
  validateOutputContractArtifact(input.output_contract);
  if (input.output_contract.digest !== input.manifest.output_contract.digest)
    fail("invalid_output_contract", "Output contract is not the manifest-referenced artifact.");
  validateBindingPublication(input.manifest, input.binding, input.output_contract);
  const manifest_digest = digest(input.manifest);
  const semantic_definition_digest = semanticDefinitionDigest(input.manifest);
  const content = {
    manifest_digest,
    output_contract_digest: input.output_contract.digest,
    semantic_definition_digest,
    source_id: input.manifest.source.source_id,
    source_revision: input.manifest.source.source_revision,
    workflow_id: input.binding.workflow_id,
    workflow_version: input.binding.workflow_version,
    workflow_digest: input.workflow_digest,
    trigger_id: input.manifest.trigger_id,
    binding_id: input.binding.binding_id,
    binding_revision: input.binding.binding_revision,
    authorization_scope_id: input.manifest.authorization_scope_id,
  };
  return {
    object: "canvas_trigger_release",
    format_version: 1,
    release_id: boundedText(input.release_id, "release_id"),
    ...content,
    author: boundedText(input.author, "author"),
    created_at: boundedText(input.created_at, "created_at", 128),
    release_digest: digest({
      object: "canvas_trigger_release",
      format_version: 1,
      release_id: boundedText(input.release_id, "release_id"),
      ...content,
      author: boundedText(input.author, "author"),
      created_at: boundedText(input.created_at, "created_at", 128),
    }),
  };
}

function rowJson<T>(row: Record<string, unknown>, key: string): T {
  return JSON.parse(String(row[key])) as T;
}

export function createGenericWebhookTriggerStore(args: {
  db: GenericWebhookDatabase;
  now?: () => string;
  nowEpoch?: () => number;
  lifecycleSecret?: Uint8Array | string;
}) {
  const now = args.now ?? (() => new Date().toISOString());
  const nowEpoch = args.nowEpoch ?? (() => Math.floor(Date.now() / 1000));
  const db = args.db;
  const put = (table: string, key: string, value: unknown, extra: readonly unknown[] = []) =>
    db
      .prepare(
        `INSERT INTO ${table} (${key}, ${extra.map((_, i) => `c${i}`).join(", ")}) VALUES (?, ${extra.map(() => "?").join(", ")})`,
      )
      .run(value, ...extra);
  const publish = (input: PublishGenericWebhookReleaseInput) => {
    const release = createGenericWebhookRelease(input);
    validatePolicy(input.policy);
    validateGenericWebhookManifestPolicyCompatibility(input.manifest, input.policy);
    if (digest(input.policy) !== input.manifest.transport.policy_digest)
      fail("invalid_policy", "Published policy digest does not match the manifest.");
    const manifestJson = canonicalWorkflowJson(input.manifest);
    const binding = completeBindingPublication(input, release);
    const lifecycle = args.lifecycleSecret
      ? signGenericWebhookLifecycle(
          {
            object: "canvas_release_lifecycle",
            format_version: 1,
            release_id: release.release_id,
            release_digest: release.release_digest,
            state: "published",
            admission_fence: 1,
            authorization_revision: 1,
            retirement_cutoff: 0,
            invalidate_prior: false,
            authority: {
              id: "lca_canvas_publish",
              revision: 1,
              key_id: "lak_canvas_publish",
              scheme: "hmac-sha256",
            },
          },
          args.lifecycleSecret,
        )
      : undefined;
    db.exec("BEGIN IMMEDIATE");
    try {
      db.prepare(
        "INSERT OR IGNORE INTO canvas_trigger_manifests (digest, trigger_id, event_key, manifest_json, created_at) VALUES (?, ?, ?, ?, ?)",
      ).run(
        digest(input.manifest),
        input.manifest.trigger_id,
        input.manifest.event_key,
        manifestJson,
        now(),
      );
      db.prepare(
        "INSERT OR IGNORE INTO canvas_trigger_output_contracts (digest, output_contract_json, created_at) VALUES (?, ?, ?)",
      ).run(input.output_contract.digest, canonicalWorkflowJson(input.output_contract), now());
      db.prepare(
        "INSERT OR IGNORE INTO canvas_trigger_policy_artifacts (digest, policy_id, revision, policy_json, created_at) VALUES (?, ?, ?, ?, ?)",
      ).run(
        digest(input.policy),
        input.policy.policy_id,
        input.policy.revision,
        canonicalWorkflowJson(input.policy),
        now(),
      );
      db.prepare(
        "INSERT INTO canvas_trigger_releases (release_digest, release_id, manifest_digest, output_contract_digest, semantic_definition_digest, source_id, source_revision, workflow_id, workflow_version, workflow_digest, trigger_id, binding_id, binding_revision, authorization_scope_id, release_json, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
      ).run(
        release.release_digest,
        release.release_id,
        release.manifest_digest,
        release.output_contract_digest,
        release.semantic_definition_digest,
        release.source_id,
        release.source_revision,
        release.workflow_id,
        release.workflow_version,
        release.workflow_digest,
        release.trigger_id,
        release.binding_id,
        release.binding_revision,
        release.authorization_scope_id,
        canonicalWorkflowJson(release),
        now(),
      );
      db.prepare(
        "INSERT INTO canvas_trigger_bindings (binding_id, binding_revision, release_id, release_digest, workflow_id, workflow_version, binding_json, created_at, state) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
      ).run(
        binding.binding_id,
        binding.binding_revision,
        binding.release_id,
        binding.release_digest,
        binding.workflow_id,
        binding.workflow_version,
        canonicalWorkflowJson(binding),
        now(),
        binding.state,
      );
      if (lifecycle) {
        db.prepare(
          "INSERT INTO canvas_trigger_release_lifecycle (release_digest, release_id, state, admission_fence, authorization_revision, retirement_cutoff, lifecycle_json, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
        ).run(
          lifecycle.release_digest,
          lifecycle.release_id,
          lifecycle.state,
          lifecycle.admission_fence,
          lifecycle.authorization_revision,
          lifecycle.retirement_cutoff,
          canonicalWorkflowJson(lifecycle),
          now(),
        );
      }
      db.exec("COMMIT");
      return release;
    } catch (error) {
      try {
        db.exec("ROLLBACK");
      } catch {
        // Preserve the original transaction error.
      }
      throw error;
    }
  };
  const getRelease = (releaseId: string): GenericWebhookRelease | undefined => {
    const row = db
      .prepare("SELECT release_json FROM canvas_trigger_releases WHERE release_id = ?")
      .get(releaseId) as Record<string, unknown> | undefined;
    return row ? rowJson<GenericWebhookRelease>(row, "release_json") : undefined;
  };
  const getReleaseByManifestDigest = (
    manifestDigest: string,
  ): GenericWebhookRelease | undefined => {
    const rows = db
      .prepare(
        "SELECT release_json FROM canvas_trigger_releases WHERE manifest_digest = ? ORDER BY release_digest ASC",
      )
      .all(manifestDigest) as Array<Record<string, unknown>>;
    if (rows.length > 1) fail("ambiguous_release", "The manifest has multiple persisted releases.");
    return rows[0] ? rowJson<GenericWebhookRelease>(rows[0], "release_json") : undefined;
  };
  const listReleases = () =>
    (
      db
        .prepare("SELECT release_json FROM canvas_trigger_releases ORDER BY created_at DESC")
        .all() as Array<Record<string, unknown>>
    ).map((row) => rowJson<GenericWebhookRelease>(row, "release_json"));
  const publishLifecycle = (
    lifecycle: GenericWebhookReleaseLifecycle,
    authoritySecret: Uint8Array | string,
  ) => {
    verifyGenericWebhookLifecycle(lifecycle, authoritySecret);
    const release = getRelease(lifecycle.release_id);
    if (!release || lifecycle.release_digest !== release.release_digest)
      fail("unknown_release", "Lifecycle references an unpublished release.");
    db.exec("BEGIN IMMEDIATE");
    try {
      const current = db
        .prepare(
          "SELECT lifecycle_json FROM canvas_trigger_release_lifecycle WHERE release_digest = ?",
        )
        .get(lifecycle.release_digest) as Record<string, unknown> | undefined;
      if (current) {
        const previous = rowJson<GenericWebhookReleaseLifecycle>(current, "lifecycle_json");
        if (canonicalWorkflowJson(previous) === canonicalWorkflowJson(lifecycle)) {
          db.exec("COMMIT");
          return lifecycle;
        }
        if (
          lifecycle.authority.revision <= previous.authority.revision ||
          lifecycle.authorization_revision < previous.authorization_revision ||
          lifecycle.admission_fence < previous.admission_fence
        )
          fail("lifecycle_rollback", "Lifecycle authority revisions cannot move backward.");
      }
      db.prepare(
        "INSERT INTO canvas_trigger_release_lifecycle (release_digest, release_id, state, admission_fence, authorization_revision, retirement_cutoff, lifecycle_json, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(release_digest) DO UPDATE SET state=excluded.state, admission_fence=excluded.admission_fence, authorization_revision=excluded.authorization_revision, retirement_cutoff=excluded.retirement_cutoff, lifecycle_json=excluded.lifecycle_json, updated_at=excluded.updated_at WHERE excluded.authorization_revision >= canvas_trigger_release_lifecycle.authorization_revision AND excluded.admission_fence >= canvas_trigger_release_lifecycle.admission_fence",
      ).run(
        lifecycle.release_digest,
        lifecycle.release_id,
        lifecycle.state,
        lifecycle.admission_fence,
        lifecycle.authorization_revision,
        lifecycle.retirement_cutoff,
        canonicalWorkflowJson(lifecycle),
        now(),
      );
      db.exec("COMMIT");
      return lifecycle;
    } catch (error) {
      try {
        db.exec("ROLLBACK");
      } catch {
        // Preserve the original transaction error.
      }
      throw error;
    }
  };
  const advancePublishedLifecycle = (
    input: AdvanceGenericWebhookLifecycleInput,
    authoritySecret: Uint8Array | string,
  ) => {
    if (!Number.isSafeInteger(input.authorization_revision) || input.authorization_revision < 1)
      fail(
        "invalid_authorization_revision",
        "The Herald authorization revision must be a positive safe integer.",
      );
    const release = getRelease(input.release_id);
    if (!release) fail("unknown_release", "Lifecycle references an unpublished release.");
    const current = getLifecycle(release.release_digest);
    if (!current) fail("missing_lifecycle", "The release has no persisted lifecycle authority.");
    if (current.state !== "published")
      fail(
        "invalid_lifecycle_state",
        "Only a published lifecycle can advance its admission fence.",
      );
    if (input.authorization_revision === current.authorization_revision) return current;
    if (input.authorization_revision < current.authorization_revision)
      fail("lifecycle_rollback", "The Herald authorization revision cannot move backward.");
    const { signature: _signature, ...authority } = current.authority;
    return publishLifecycle(
      signGenericWebhookLifecycle(
        {
          ...current,
          admission_fence: input.authorization_revision,
          authorization_revision: input.authorization_revision,
          authority: { ...authority, revision: authority.revision + 1 },
        },
        authoritySecret,
      ),
      authoritySecret,
    );
  };
  const getArtifacts = (releaseDigest: string) => {
    const releaseRow = db
      .prepare(
        "SELECT release_json, manifest_digest FROM canvas_trigger_releases WHERE release_digest = ?",
      )
      .get(releaseDigest) as Record<string, unknown> | undefined;
    if (!releaseRow) return undefined;
    const release = rowJson<GenericWebhookRelease>(releaseRow, "release_json");
    const manifestRow = db
      .prepare("SELECT manifest_json FROM canvas_trigger_manifests WHERE digest = ?")
      .get(String(releaseRow.manifest_digest)) as Record<string, unknown> | undefined;
    const bindingRow = db
      .prepare(
        "SELECT binding_json FROM canvas_trigger_bindings WHERE release_digest = ? AND binding_revision = ?",
      )
      .get(releaseDigest, release.binding_revision) as Record<string, unknown> | undefined;
    const manifest = manifestRow
      ? rowJson<GenericWebhookManifest>(manifestRow, "manifest_json")
      : undefined;
    const policyRow = manifest
      ? (db
          .prepare("SELECT policy_json FROM canvas_trigger_policy_artifacts WHERE digest = ?")
          .get(manifest.transport.policy_digest) as Record<string, unknown> | undefined)
      : undefined;
    const outputContractRow = db
      .prepare("SELECT output_contract_json FROM canvas_trigger_output_contracts WHERE digest = ?")
      .get(release.output_contract_digest) as Record<string, unknown> | undefined;
    if (!manifestRow || !bindingRow || !policyRow || !outputContractRow) return undefined;
    const binding = rowJson<GenericWebhookBinding>(bindingRow, "binding_json");
    const policy = rowJson<GenericWebhookPolicy>(policyRow, "policy_json");
    const outputContract = rowJson<GenericWebhookOutputContract>(
      outputContractRow,
      "output_contract_json",
    );
    try {
      validateBindingArtifact(binding);
      validateOutputContractArtifact(outputContract);
    } catch {
      return undefined;
    }
    const { release_digest: _releaseDigest, ...unsignedRelease } = release;
    if (
      release.release_digest !== releaseDigest ||
      String(releaseRow.manifest_digest) !== release.manifest_digest ||
      digest(unsignedRelease) !== release.release_digest ||
      digest(manifest!) !== release.manifest_digest ||
      digest(policy) !== manifest!.transport.policy_digest ||
      outputContract.digest !== manifest!.output_contract.digest ||
      binding.release_digest !== release.release_digest ||
      binding.release_id !== release.release_id ||
      binding.binding_id !== release.binding_id ||
      binding.binding_revision !== release.binding_revision ||
      binding.trigger_id !== release.trigger_id ||
      binding.source_id !== release.source_id ||
      binding.source_revision !== release.source_revision ||
      binding.workflow_id !== release.workflow_id ||
      binding.workflow_version !== release.workflow_version ||
      binding.workflow_digest !== release.workflow_digest ||
      binding.authorization_scope_id !== release.authorization_scope_id
    )
      return undefined;
    try {
      validateManifest(manifest!);
      validatePolicy(policy);
      validateGenericWebhookManifestPolicyCompatibility(manifest!, policy);
      validateBindingPublication(manifest!, binding, outputContract);
    } catch {
      return undefined;
    }
    return {
      release,
      manifest: manifest!,
      binding,
      policy,
      output_contract: outputContract,
    };
  };
  const getArtifactsByReleaseId = (releaseId: string) => {
    const row = db
      .prepare("SELECT release_digest FROM canvas_trigger_releases WHERE release_id = ?")
      .get(releaseId) as { release_digest: string } | undefined;
    return row ? getArtifacts(row.release_digest) : undefined;
  };
  const getPolicy = (policyDigest: string): GenericWebhookPolicy | undefined => {
    const row = db
      .prepare("SELECT policy_json FROM canvas_trigger_policy_artifacts WHERE digest = ?")
      .get(policyDigest) as Record<string, unknown> | undefined;
    return row ? rowJson<GenericWebhookPolicy>(row, "policy_json") : undefined;
  };
  const getAdmission = (messageId: string) => {
    const row = db
      .prepare(
        "SELECT body, headers_json, claims_json, consumer_context_json, assertion_json, replay_generation, retention_expires_at FROM canvas_trigger_inbox WHERE message_id = ?",
      )
      .get(messageId) as Record<string, unknown> | undefined;
    if (!row) return undefined;
    return {
      body: Buffer.from(row.body as Uint8Array),
      headers: rowJson<Readonly<Record<string, readonly string[]>>>(row, "headers_json"),
      claims: rowJson<readonly GenericWebhookClaim[]>(row, "claims_json"),
      consumer_context: rowJson<GenericWebhookConsumerContext>(row, "consumer_context_json"),
      assertion: rowJson<GenericWebhookAssertion>(row, "assertion_json"),
      replay_generation: Number(row.replay_generation),
      retention_expires_at: Number(row.retention_expires_at),
    };
  };
  const getLifecycle = (releaseDigest: string): GenericWebhookReleaseLifecycle | undefined => {
    const row = db
      .prepare(
        "SELECT lifecycle_json FROM canvas_trigger_release_lifecycle WHERE release_digest = ?",
      )
      .get(releaseDigest) as Record<string, unknown> | undefined;
    return row ? rowJson<GenericWebhookReleaseLifecycle>(row, "lifecycle_json") : undefined;
  };
  type DispatchReservationInput = {
    dispatch_id: `dsp_${string}`;
    message_id: `msg_${string}`;
    release_digest: `sha256:${string}`;
    semantic_fact_id: `fact_${string}`;
    authorization_scope_id: `scope_${string}`;
    replay_generation: number;
    lease_id: string;
    lease_owner: string;
    lease_epoch: string;
    leased_until: number;
    settlement_intent: unknown;
  };
  const validateLeaseReservation = (input: DispatchReservationInput) => {
    if (
      !/^[a-z0-9][a-z0-9_-]{0,127}$/u.test(input.lease_id) ||
      !/^[a-z0-9][a-z0-9_-]{0,127}$/u.test(input.lease_owner) ||
      !Number.isSafeInteger(input.leased_until) ||
      input.leased_until < 0
    )
      fail("invalid_lease", "Dispatch lease fence is invalid.");
  };
  const upsertDeliveryLease = (input: DispatchReservationInput, state = "pending") => {
    validateLeaseReservation(input);
    const incomingEpoch = parseLeaseEpoch(input.lease_epoch);
    const existing = db
      .prepare(
        "SELECT dispatch_id, release_digest, lease_id, lease_owner, lease_epoch, leased_until, state FROM canvas_trigger_dispatch_deliveries WHERE message_id = ?",
      )
      .get(input.message_id) as
      | {
          dispatch_id: string;
          release_digest: string;
          lease_id: string;
          lease_owner: string;
          lease_epoch: string;
          leased_until: number;
          state: string;
        }
      | undefined;
    if (existing) {
      if (
        existing.dispatch_id !== input.dispatch_id ||
        existing.release_digest !== input.release_digest
      )
        fail("dispatch_collision", "Delivery is already bound to another dispatch.");
      const currentEpoch = parseLeaseEpoch(existing.lease_epoch);
      if (incomingEpoch > currentEpoch) {
        db.prepare(
          "UPDATE canvas_trigger_dispatch_deliveries SET lease_id = ?, lease_owner = ?, lease_epoch = ?, leased_until = ?, state = ?, updated_at = ? WHERE message_id = ?",
        ).run(
          input.lease_id,
          input.lease_owner,
          input.lease_epoch,
          input.leased_until,
          state,
          now(),
          input.message_id,
        );
        db.prepare(
          "UPDATE canvas_trigger_dispatches SET lease_id = ?, lease_owner = ?, lease_epoch = ?, leased_until = ?, updated_at = ? WHERE dispatch_id = ?",
        ).run(
          input.lease_id,
          input.lease_owner,
          input.lease_epoch,
          input.leased_until,
          now(),
          input.dispatch_id,
        );
      } else if (incomingEpoch === currentEpoch) {
        if (existing.lease_id !== input.lease_id || existing.lease_owner !== input.lease_owner)
          fail("lease_epoch_stale", "Same-epoch delivery lease identity changed.");
        if (input.leased_until > existing.leased_until) {
          db.prepare(
            "UPDATE canvas_trigger_dispatch_deliveries SET leased_until = ?, updated_at = ? WHERE message_id = ?",
          ).run(input.leased_until, now(), input.message_id);
          db.prepare(
            "UPDATE canvas_trigger_dispatches SET leased_until = ?, updated_at = ? WHERE dispatch_id = ? AND lease_epoch = ? AND lease_id = ? AND lease_owner = ?",
          ).run(
            input.leased_until,
            now(),
            input.dispatch_id,
            input.lease_epoch,
            input.lease_id,
            input.lease_owner,
          );
        }
      }
      return;
    }
    db.prepare(
      "INSERT INTO canvas_trigger_dispatch_deliveries (dispatch_id, message_id, release_digest, lease_id, lease_owner, lease_epoch, leased_until, state, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    ).run(
      input.dispatch_id,
      input.message_id,
      input.release_digest,
      input.lease_id,
      input.lease_owner,
      input.lease_epoch,
      input.leased_until,
      state,
      now(),
      now(),
    );
    const dispatch = db
      .prepare("SELECT lease_epoch FROM canvas_trigger_dispatches WHERE dispatch_id = ?")
      .get(input.dispatch_id) as { lease_epoch: string } | undefined;
    if (dispatch && incomingEpoch > parseLeaseEpoch(dispatch.lease_epoch))
      db.prepare(
        "UPDATE canvas_trigger_dispatches SET lease_id = ?, lease_owner = ?, lease_epoch = ?, leased_until = ?, updated_at = ? WHERE dispatch_id = ?",
      ).run(
        input.lease_id,
        input.lease_owner,
        input.lease_epoch,
        input.leased_until,
        now(),
        input.dispatch_id,
      );
  };
  const insertDispatchReservation = (input: DispatchReservationInput) => {
    validateLeaseReservation(input);
    parseLeaseEpoch(input.lease_epoch);
    const existing = db
      .prepare("SELECT * FROM canvas_trigger_dispatches WHERE dispatch_id = ? OR message_id = ?")
      .get(input.dispatch_id, input.message_id) as Record<string, unknown> | undefined;
    if (existing) {
      if (
        existing.dispatch_id !== input.dispatch_id ||
        existing.semantic_fact_id !== input.semantic_fact_id ||
        existing.authorization_scope_id !== input.authorization_scope_id ||
        Number(existing.replay_generation) !== input.replay_generation
      )
        fail("dispatch_collision", "Dispatch identity is already bound to another message.");
      upsertDeliveryLease(input);
      return {
        duplicate: existing.message_id === input.message_id,
        dispatch_id: input.dispatch_id,
      };
    }
    db.prepare(
      "INSERT INTO canvas_trigger_dispatches (dispatch_id, message_id, release_digest, semantic_fact_id, authorization_scope_id, replay_generation, lease_epoch, lease_id, lease_owner, leased_until, state, settlement_intent_json, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'reserved', ?, ?, ?)",
    ).run(
      input.dispatch_id,
      input.message_id,
      input.release_digest,
      input.semantic_fact_id,
      input.authorization_scope_id,
      input.replay_generation,
      input.lease_epoch,
      input.lease_id,
      input.lease_owner,
      input.leased_until,
      canonicalWorkflowJson(input.settlement_intent),
      now(),
      now(),
    );
    upsertDeliveryLease(input);
    return { duplicate: false, dispatch_id: input.dispatch_id };
  };
  const admit = (
    message: GenericWebhookAdmissionMessage,
    identity: { semantic_fact_id: `fact_${string}`; dispatch_id: `dsp_${string}` },
    reservation?: Pick<
      DispatchReservationInput,
      | "authorization_scope_id"
      | "lease_id"
      | "lease_owner"
      | "lease_epoch"
      | "leased_until"
      | "settlement_intent"
    >,
  ) => {
    db.exec("PRAGMA synchronous=FULL; BEGIN IMMEDIATE");
    try {
      const existing = db
        .prepare(
          "SELECT message_id, transport_id FROM canvas_trigger_inbox WHERE message_id = ? OR transport_id = ?",
        )
        .get(message.message_id, message.transport_id) as
        | { message_id: string; transport_id: string }
        | undefined;
      if (existing) {
        if (reservation)
          insertDispatchReservation({
            ...reservation,
            dispatch_id: identity.dispatch_id,
            message_id: message.message_id,
            release_digest: message.release_digest,
            semantic_fact_id: identity.semantic_fact_id,
            replay_generation: messageReplayGeneration(message),
            lease_id: message.lease.lease_id,
            lease_owner: message.q.service_instance_id,
            leased_until: message.lease.leased_until,
          });
        db.exec("COMMIT");
        return { duplicate: true, messageId: existing.message_id };
      }
      db.prepare(
        "INSERT INTO canvas_trigger_inbox (message_id, transport_id, release_digest, source_id, body, body_sha256, headers_json, claims_json, claims_digest, consumer_context_json, assertion_json, replay_generation, semantic_fact_id, dispatch_id, state, retention_expires_at, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
      ).run(
        message.message_id,
        message.transport_id,
        message.release_digest,
        message.consumer_context.source_id,
        Buffer.from(message.body),
        message.body_sha256,
        canonicalWorkflowJson(message.headers),
        canonicalWorkflowJson(message.claims),
        message.claims_digest,
        canonicalWorkflowJson(message.consumer_context),
        canonicalWorkflowJson(message.assertion),
        messageReplayGeneration(message),
        identity.semantic_fact_id,
        identity.dispatch_id,
        "admitted",
        message.retention_expires_at,
        now(),
      );
      if (reservation)
        insertDispatchReservation({
          ...reservation,
          dispatch_id: identity.dispatch_id,
          message_id: message.message_id,
          release_digest: message.release_digest,
          semantic_fact_id: identity.semantic_fact_id,
          replay_generation: messageReplayGeneration(message),
          lease_id: message.lease.lease_id,
          lease_owner: message.q.service_instance_id,
          leased_until: message.lease.leased_until,
        });
      db.exec("COMMIT");
      return { duplicate: false, messageId: message.message_id };
    } catch (error) {
      try {
        db.exec("ROLLBACK");
      } catch {
        // Preserve the original transaction error.
      }
      throw error;
    }
  };
  const reserveDispatch = (input: DispatchReservationInput) => {
    db.exec("BEGIN IMMEDIATE");
    try {
      const result = insertDispatchReservation(input);
      db.exec("COMMIT");
      return result;
    } catch (error) {
      try {
        db.exec("ROLLBACK");
      } catch {
        // Preserve the original transaction error.
      }
      throw error;
    }
  };
  const claimDispatch = (dispatchId: string, owner: string, at = nowEpoch()) => {
    if (!/^[a-z0-9][a-z0-9_-]{0,127}$/u.test(owner) || !Number.isSafeInteger(at))
      fail("invalid_dispatch_claim", "Dispatch claim identity or clock value is invalid.");
    db.exec("BEGIN IMMEDIATE");
    try {
      const row = db
        .prepare(
          "SELECT state, dispatch_completed_at, dispatch_claim_owner, dispatch_claimed_until, dispatch_invocation_id, EXISTS (SELECT 1 FROM canvas_trigger_dispatch_deliveries WHERE dispatch_id = ? AND state IN ('pending', 'uncertain')) AS has_open_deliveries FROM canvas_trigger_dispatches WHERE dispatch_id = ?",
        )
        .get(dispatchId, dispatchId) as
        | {
            state: string;
            dispatch_completed_at: string | null;
            dispatch_claim_owner: string | null;
            dispatch_claimed_until: number | null;
            dispatch_invocation_id: string | null;
            has_open_deliveries: number;
          }
        | undefined;
      if (!row) fail("dispatch_unknown", "Dispatch reservation is missing.");
      if (
        row.dispatch_claim_owner &&
        row.dispatch_claim_owner !== owner &&
        row.dispatch_claimed_until !== null &&
        row.dispatch_claimed_until > at
      ) {
        db.exec("COMMIT");
        return { claimed: false, completed: false as const };
      }
      if (
        row.has_open_deliveries === 0 &&
        (row.state === "settled" ||
          row.dispatch_completed_at !== null ||
          (row.state === "dispatched" && row.dispatch_invocation_id === null))
      ) {
        db.exec("COMMIT");
        return { claimed: false, completed: true as const };
      }
      const invocationId =
        row.dispatch_invocation_id ??
        `inv_${createHash("sha256").update(dispatchId, "utf8").digest("hex")}`;
      const deliveryLease = db
        .prepare(
          "SELECT COALESCE(MAX(leased_until), 0) AS leased_until FROM canvas_trigger_dispatch_deliveries WHERE dispatch_id = ? AND state IN ('pending', 'uncertain')",
        )
        .get(dispatchId) as { leased_until: number };
      db.prepare(
        "UPDATE canvas_trigger_dispatches SET dispatch_claim_owner = ?, dispatch_claimed_until = ?, dispatch_invocation_id = ?, updated_at = ? WHERE dispatch_id = ?",
      ).run(
        owner,
        Math.max(at + 60, Number(deliveryLease.leased_until)),
        invocationId,
        now(),
        dispatchId,
      );
      db.exec("COMMIT");
      return {
        claimed: true as const,
        completed: false as const,
        invocation_id: invocationId,
        recovery: row.dispatch_invocation_id !== null,
      };
    } catch (error) {
      try {
        db.exec("ROLLBACK");
      } catch {
        // Preserve the original transaction error.
      }
      throw error;
    }
  };
  const renewDispatchClaim = (dispatchId: string, owner: string, at = nowEpoch()) => {
    if (!/^[a-z0-9][a-z0-9_-]{0,127}$/u.test(owner) || !Number.isSafeInteger(at))
      fail("invalid_dispatch_claim", "Dispatch claim identity or clock value is invalid.");
    db.exec("BEGIN IMMEDIATE");
    try {
      const current = db
        .prepare(
          "SELECT dispatch_claim_owner, dispatch_claimed_until FROM canvas_trigger_dispatches WHERE dispatch_id = ?",
        )
        .get(dispatchId) as
        | { dispatch_claim_owner: string | null; dispatch_claimed_until: number | null }
        | undefined;
      if (!current || current.dispatch_claim_owner !== owner) {
        db.exec("COMMIT");
        return false;
      }
      const deliveryLease = db
        .prepare(
          "SELECT COALESCE(MAX(leased_until), 0) AS leased_until FROM canvas_trigger_dispatch_deliveries WHERE dispatch_id = ? AND state IN ('pending', 'uncertain')",
        )
        .get(dispatchId) as { leased_until: number };
      db.prepare(
        "UPDATE canvas_trigger_dispatches SET dispatch_claimed_until = ?, updated_at = ? WHERE dispatch_id = ? AND dispatch_claim_owner = ?",
      ).run(Math.max(at + 60, Number(deliveryLease.leased_until)), now(), dispatchId, owner);
      db.exec("COMMIT");
      return true;
    } catch (error) {
      try {
        db.exec("ROLLBACK");
      } catch {
        // Preserve the original transaction error.
      }
      throw error;
    }
  };
  const renewDeliveryLease = (input: {
    message_id: string;
    lease_id: string;
    lease_owner: string;
    lease_epoch: string;
    leased_until: number;
  }) => {
    const incomingEpoch = parseLeaseEpoch(input.lease_epoch);
    if (
      !/^[a-z0-9][a-z0-9_-]{0,127}$/u.test(input.lease_id) ||
      !/^[a-z0-9][a-z0-9_-]{0,127}$/u.test(input.lease_owner) ||
      !Number.isSafeInteger(input.leased_until) ||
      input.leased_until < 0
    )
      fail("invalid_lease", "Delivery lease renewal is invalid.");
    db.exec("BEGIN IMMEDIATE");
    try {
      const current = db
        .prepare(
          "SELECT dispatch_id, lease_id, lease_owner, lease_epoch, leased_until FROM canvas_trigger_dispatch_deliveries WHERE message_id = ?",
        )
        .get(input.message_id) as
        | {
            dispatch_id: string;
            lease_id: string;
            lease_owner: string;
            lease_epoch: string;
            leased_until: number;
          }
        | undefined;
      if (
        !current ||
        current.lease_id !== input.lease_id ||
        current.lease_owner !== input.lease_owner ||
        incomingEpoch !== parseLeaseEpoch(current.lease_epoch) ||
        input.leased_until < current.leased_until
      )
        fail("lease_epoch_stale", "Delivery lease renewal does not hold the current fence.");
      db.prepare(
        "UPDATE canvas_trigger_dispatch_deliveries SET leased_until = ?, updated_at = ? WHERE message_id = ?",
      ).run(input.leased_until, now(), input.message_id);
      db.prepare(
        "UPDATE canvas_trigger_dispatches SET leased_until = ?, updated_at = ? WHERE dispatch_id = ? AND lease_id = ? AND lease_owner = ? AND lease_epoch = ?",
      ).run(
        input.leased_until,
        now(),
        current.dispatch_id,
        input.lease_id,
        input.lease_owner,
        input.lease_epoch,
      );
      db.exec("COMMIT");
    } catch (error) {
      try {
        db.exec("ROLLBACK");
      } catch {
        // Preserve the original transaction error.
      }
      throw error;
    }
  };
  const listDispatches = (limit = 20) =>
    db
      .prepare(
        "SELECT * FROM canvas_trigger_dispatches WHERE state IN ('reserved', 'dispatched', 'uncertain') OR EXISTS (SELECT 1 FROM canvas_trigger_dispatch_deliveries delivery WHERE delivery.dispatch_id = canvas_trigger_dispatches.dispatch_id AND delivery.state IN ('pending', 'uncertain')) ORDER BY updated_at ASC LIMIT ?",
      )
      .all(limit) as Array<Record<string, unknown>>;
  const listDispatchHistory = (releaseDigest: string, limit = 100) =>
    db
      .prepare(
        "SELECT * FROM canvas_trigger_dispatches WHERE release_digest = ? ORDER BY created_at DESC LIMIT ?",
      )
      .all(releaseDigest, limit) as Array<Record<string, unknown>>;
  const listDispatchDeliveries = (dispatchId: string) =>
    db
      .prepare(
        "SELECT * FROM canvas_trigger_dispatch_deliveries WHERE dispatch_id = ? AND state IN ('pending', 'uncertain') ORDER BY updated_at ASC",
      )
      .all(dispatchId) as Array<Record<string, unknown>>;
  const getDispatchDelivery = (messageId: string) =>
    db
      .prepare("SELECT * FROM canvas_trigger_dispatch_deliveries WHERE message_id = ?")
      .get(messageId) as Record<string, unknown> | undefined;
  const getDispatchDeliverySummary = (dispatchId: string) =>
    db
      .prepare(
        "SELECT COALESCE(SUM(CASE WHEN state IN ('pending', 'uncertain') THEN 1 ELSE 0 END), 0) AS open_count, COALESCE(SUM(CASE WHEN state = 'quarantined' THEN 1 ELSE 0 END), 0) AS quarantined_count FROM canvas_trigger_dispatch_deliveries WHERE dispatch_id = ?",
      )
      .get(dispatchId) as { open_count: number; quarantined_count: number };
  const getDispatch = (dispatchId: string) =>
    db.prepare("SELECT * FROM canvas_trigger_dispatches WHERE dispatch_id = ?").get(dispatchId) as
      | Record<string, unknown>
      | undefined;
  const updateDispatch = (input: {
    dispatch_id: string;
    state: "dispatched" | "settled" | "retry" | "uncertain" | "quarantined";
    invocation_id?: string;
    workflow_run_id?: string;
    dispatch_completed_at?: string;
    clear_dispatch_claim?: boolean;
    claim_owner?: string;
    diagnostic?: string;
  }) => {
    const current = getDispatch(input.dispatch_id);
    if (!current) fail("dispatch_unknown", "Dispatch reservation is missing.");
    if (input.claim_owner && !/^[a-z0-9][a-z0-9_-]{0,127}$/u.test(input.claim_owner))
      fail("invalid_dispatch_claim", "Dispatch claim identity is invalid.");
    if (
      input.claim_owner &&
      (current.dispatch_claim_owner !== input.claim_owner ||
        Number(current.dispatch_claimed_until) <= nowEpoch())
    )
      return false;
    if (current.state === "settled" && input.state !== "settled")
      fail("dispatch_terminal", "A settled dispatch cannot be reopened.");
    const claimPredicate = input.claim_owner
      ? " AND dispatch_claim_owner = ? AND dispatch_claimed_until > ?"
      : "";
    const result = db
      .prepare(
        `UPDATE canvas_trigger_dispatches SET state = ?, invocation_id = COALESCE(?, invocation_id), workflow_run_id = COALESCE(?, workflow_run_id), dispatch_completed_at = COALESCE(?, dispatch_completed_at), dispatch_claim_owner = CASE WHEN ? = 1 THEN NULL ELSE dispatch_claim_owner END, dispatch_claimed_until = CASE WHEN ? = 1 THEN NULL ELSE dispatch_claimed_until END, diagnostic = ?, updated_at = ? WHERE dispatch_id = ?${claimPredicate}`,
      )
      .run(
        input.state,
        input.invocation_id ?? null,
        input.workflow_run_id ?? null,
        input.dispatch_completed_at ?? null,
        input.clear_dispatch_claim ? 1 : 0,
        input.clear_dispatch_claim ? 1 : 0,
        input.diagnostic ?? null,
        now(),
        input.dispatch_id,
        ...(input.claim_owner ? [input.claim_owner, nowEpoch()] : []),
      ) as { changes: number };
    return result.changes > 0;
  };
  const quarantineDelivery = (messageId: string, diagnostic: string) => {
    db.exec("BEGIN IMMEDIATE");
    try {
      const delivery = db
        .prepare("SELECT dispatch_id FROM canvas_trigger_dispatch_deliveries WHERE message_id = ?")
        .get(messageId) as { dispatch_id: string } | undefined;
      if (delivery) {
        db.prepare(
          "UPDATE canvas_trigger_dispatch_deliveries SET state = 'quarantined', updated_at = ? WHERE message_id = ? AND state <> 'acked'",
        ).run(now(), messageId);
        db.prepare(
          "UPDATE canvas_trigger_dispatches SET state = 'quarantined', diagnostic = ?, updated_at = ? WHERE dispatch_id = ? AND state <> 'settled'",
        ).run(diagnostic.slice(0, 1000), now(), delivery.dispatch_id);
      }
      db.exec("COMMIT");
    } catch (error) {
      try {
        db.exec("ROLLBACK");
      } catch {
        // Preserve the original transaction error.
      }
      throw error;
    }
  };
  const settle = (input: {
    message_id: string;
    lease_id: string;
    lease_owner: string;
    lease_epoch: string;
    leased_until: number;
    state: "ack_pending" | "acked" | "uncertain" | "retry" | "quarantined";
    diagnostic?: string;
    dispatch_id: string;
  }) => {
    const nextLeaseEpoch = parseLeaseEpoch(input.lease_epoch);
    if (
      !/^[a-z0-9][a-z0-9_-]{0,127}$/u.test(input.lease_id) ||
      !/^[a-z0-9][a-z0-9_-]{0,127}$/u.test(input.lease_owner) ||
      !Number.isSafeInteger(input.leased_until) ||
      input.leased_until < 0
    )
      fail("invalid_lease", "Settlement lease fence is invalid.");
    const trustedNow = nowEpoch();
    db.exec("PRAGMA synchronous=FULL; BEGIN IMMEDIATE");
    try {
      const delivery = db
        .prepare(
          "SELECT dispatch_id, lease_id, lease_owner, lease_epoch, leased_until, state FROM canvas_trigger_dispatch_deliveries WHERE message_id = ?",
        )
        .get(input.message_id) as
        | {
            dispatch_id: string;
            lease_id: string;
            lease_owner: string;
            lease_epoch: string;
            leased_until: number;
            state: string;
          }
        | undefined;
      if (delivery && nextLeaseEpoch < parseLeaseEpoch(delivery.lease_epoch))
        fail("lease_epoch_stale", "Settlement lease epoch moved backward.");
      if (
        !delivery ||
        delivery.dispatch_id !== input.dispatch_id ||
        delivery.lease_id !== input.lease_id ||
        delivery.lease_owner !== input.lease_owner ||
        delivery.leased_until !== input.leased_until ||
        input.leased_until <= trustedNow ||
        nextLeaseEpoch !== parseLeaseEpoch(delivery.lease_epoch)
      )
        fail("lease_epoch_stale", "Settlement does not hold the current delivery lease fence.");
      const latest = db
        .prepare(
          "SELECT lease_epoch, state, diagnostic FROM canvas_trigger_settlements WHERE message_id = ? ORDER BY LENGTH(lease_epoch) DESC, lease_epoch DESC LIMIT 1",
        )
        .get(input.message_id) as
        | { lease_epoch: string; state: string; diagnostic: string | null }
        | undefined;
      if (latest && nextLeaseEpoch < parseLeaseEpoch(latest.lease_epoch))
        fail("lease_epoch_stale", "Settlement lease epoch moved backward.");
      if (
        latest &&
        nextLeaseEpoch === parseLeaseEpoch(latest.lease_epoch) &&
        latest.state === input.state
      ) {
        db.exec("COMMIT");
        return;
      }
      if (latest && latest.state === "acked" && input.state !== "acked")
        fail("settlement_terminal", "An acknowledged message cannot be unsettled.");
      db.prepare(
        "INSERT INTO canvas_trigger_settlements (message_id, lease_epoch, state, diagnostic, updated_at) VALUES (?, ?, ?, ?, ?) ON CONFLICT(message_id, lease_epoch) DO UPDATE SET state=excluded.state, diagnostic=excluded.diagnostic, updated_at=excluded.updated_at",
      ).run(input.message_id, input.lease_epoch, input.state, input.diagnostic ?? null, now());
      const deliveryState =
        input.state === "acked"
          ? "acked"
          : input.state === "quarantined"
            ? "quarantined"
            : "uncertain";
      db.prepare(
        "UPDATE canvas_trigger_dispatch_deliveries SET state = ?, updated_at = ? WHERE message_id = ?",
      ).run(deliveryState, now(), input.message_id);
      if (input.state === "acked")
        db.prepare(
          "UPDATE canvas_trigger_dispatches SET state = CASE WHEN NOT EXISTS (SELECT 1 FROM canvas_trigger_dispatch_deliveries WHERE dispatch_id = ? AND state <> 'acked') THEN 'settled' ELSE state END, updated_at = ? WHERE dispatch_id = ?",
        ).run(delivery.dispatch_id, now(), delivery.dispatch_id);
      db.exec("COMMIT");
    } catch (error) {
      try {
        db.exec("ROLLBACK");
      } catch {
        // Preserve the original transaction error.
      }
      throw error;
    }
  };
  /**
   * Records an authenticated remote ACK after the local delivery lease expired.
   * This is deliberately narrower than settle: it requires the persisted
   * settlement operation identity and never authorizes a new external effect.
   */
  const recordRemoteSettlement = (input: {
    message_id: string;
    dispatch_id: string;
    lease_id: string;
    lease_owner: string;
    lease_epoch: string;
    operation_id: string;
    diagnostic?: string;
  }) => {
    db.exec("PRAGMA synchronous=FULL; BEGIN IMMEDIATE");
    try {
      const delivery = db
        .prepare(
          "SELECT dispatch_id, lease_id, lease_owner, lease_epoch, settlement_operation_id FROM canvas_trigger_dispatch_deliveries WHERE message_id = ?",
        )
        .get(input.message_id) as Record<string, unknown> | undefined;
      if (
        !delivery ||
        delivery.dispatch_id !== input.dispatch_id ||
        delivery.lease_id !== input.lease_id ||
        delivery.lease_owner !== input.lease_owner ||
        delivery.lease_epoch !== input.lease_epoch ||
        delivery.settlement_operation_id !== input.operation_id
      )
        fail(
          "settlement_operation_stale",
          "Remote settlement proof does not match the durable operation.",
        );
      db.prepare(
        "INSERT INTO canvas_trigger_settlements (message_id, lease_epoch, state, diagnostic, updated_at) VALUES (?, ?, 'acked', ?, ?) ON CONFLICT(message_id, lease_epoch) DO UPDATE SET state='acked', diagnostic=excluded.diagnostic, updated_at=excluded.updated_at",
      ).run(input.message_id, input.lease_epoch, input.diagnostic ?? null, now());
      db.prepare(
        "UPDATE canvas_trigger_dispatch_deliveries SET state = 'acked', updated_at = ? WHERE message_id = ?",
      ).run(now(), input.message_id);
      db.prepare(
        "UPDATE canvas_trigger_dispatches SET state = CASE WHEN NOT EXISTS (SELECT 1 FROM canvas_trigger_dispatch_deliveries WHERE dispatch_id = ? AND state <> 'acked') THEN 'settled' ELSE state END, updated_at = ? WHERE dispatch_id = ?",
      ).run(input.dispatch_id, now(), input.dispatch_id);
      db.exec("COMMIT");
    } catch (error) {
      try {
        db.exec("ROLLBACK");
      } catch {
        // Preserve the original transaction error.
      }
      throw error;
    }
  };
  const quarantine = (input: {
    message_id?: string;
    release_digest: string;
    reason: string;
    diagnostic: string;
    evidence?: unknown;
  }) =>
    db
      .prepare(
        "INSERT INTO canvas_trigger_quarantines (id, message_id, release_digest, reason, diagnostic, evidence_json, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
      )
      .run(
        `quarantine_${randomUUID()}`,
        input.message_id ?? null,
        input.release_digest,
        input.reason,
        input.diagnostic.slice(0, 1000),
        input.evidence === undefined ? null : canonicalWorkflowJson(input.evidence),
        now(),
      );
  const idempotent = <T>(input: {
    authority: string;
    method: string;
    path: string;
    key: string;
    request: unknown;
    execute: () => T;
  }): T => {
    const requestDigest = digest(input.request);
    const existing = db
      .prepare(
        "SELECT request_digest, response_json FROM canvas_trigger_idempotency WHERE authority = ? AND method = ? AND path = ? AND idempotency_key = ?",
      )
      .get(input.authority, input.method, input.path, input.key) as
      | { request_digest: string; response_json: string }
      | undefined;
    if (existing) {
      if (existing.request_digest !== requestDigest)
        fail("idempotency_conflict", "Idempotency key was already used for another request.");
      return JSON.parse(existing.response_json) as T;
    }
    const response = input.execute();
    db.prepare(
      "INSERT INTO canvas_trigger_idempotency (authority, method, path, idempotency_key, request_digest, response_json, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
    ).run(
      input.authority,
      input.method,
      input.path,
      input.key,
      requestDigest,
      canonicalWorkflowJson(response),
      now(),
    );
    return response;
  };
  return {
    publish,
    getRelease,
    getReleaseByManifestDigest,
    listReleases,
    publishLifecycle,
    advancePublishedLifecycle,
    getLifecycle,
    getArtifacts,
    getArtifactsByReleaseId,
    getPolicy,
    getAdmission,
    admit,
    reserveDispatch,
    claimDispatch,
    renewDeliveryLease,
    renewDispatchClaim,
    listDispatches,
    listDispatchHistory,
    listDispatchDeliveries,
    getDispatchDelivery,
    getDispatchDeliverySummary,
    getDispatch,
    updateDispatch,
    quarantineDelivery,
    settle,
    recordRemoteSettlement,
    quarantine,
    idempotent,
    put,
  };
}

export type GenericWebhookTriggerServiceOptions = {
  db: GenericWebhookDatabase;
  now?: () => string;
  nowEpoch?: () => number;
  lifecycleSecret?: Uint8Array | string;
  lifecycleAuthorityDiagnostic?: string;
  validateWorkflowInputs?: (input: {
    workflowId: string;
    triggerId: string;
    workflowVersion: number;
    workflowDigest: GenericWebhookWorkflowDigest;
    binding: PublishGenericWebhookReleaseInput["binding"];
  }) => void;
  deferDispatch?: (messageId: string) => boolean;
  dispatch?: (input: {
    dispatch_id: string;
    message_id: string;
    invocation_id: string;
    recovery: boolean;
    release: GenericWebhookRelease;
    binding: GenericWebhookBinding;
    manifest: GenericWebhookManifest;
    policy: GenericWebhookPolicy;
    evaluation: GenericWebhookEvaluationResult;
  }) => Promise<{ invocation_id?: string; workflow_run_id?: string }>;
  reconcileDispatch?: (input: {
    dispatch_id: string;
    invocation_id: string;
  }) => Promise<
    { completed: true; workflow_run_id?: string; invocation_id?: string } | { completed: false }
  >;
  settle?: (input: {
    message_id: string;
    dispatch_id: string;
    lease_id: string;
    lease_owner: string;
    lease_epoch: string;
    leased_until: number;
  }) => Promise<{ durable: boolean }>;
};

export function createGenericWebhookTriggerService(options: GenericWebhookTriggerServiceOptions) {
  const store = createGenericWebhookTriggerStore(options);
  const check = (
    manifest: GenericWebhookManifest,
    policy?: GenericWebhookPolicy,
    outputContract?: GenericWebhookOutputContract,
    semanticDefinition?: GenericWebhookSemanticIdentity,
  ) => {
    validateManifest(manifest);
    if (policy) {
      validatePolicy(policy);
      validateGenericWebhookManifestPolicyCompatibility(manifest, policy);
      if (manifest.transport.policy_digest !== digest(policy))
        fail("invalid_policy", "Manifest policy digest does not match policy.");
    }
    if (outputContract) {
      validateOutputContractArtifact(outputContract);
      if (outputContract.digest !== manifest.output_contract.digest)
        fail("invalid_output_contract", "Output contract is not the manifest-referenced artifact.");
      validateOutputContractMapping(manifest.extract, outputContract);
    }
    if (semanticDefinition) {
      validateSemanticDefinitionArtifact(semanticDefinition);
      if (
        canonicalWorkflowJson(semanticDefinition) !==
        canonicalWorkflowJson(manifest.semantic_identity)
      )
        fail(
          "invalid_semantic_definition",
          "Semantic definition is not the manifest-referenced artifact.",
        );
    }
    const outputContractDigest = outputContract?.digest ?? manifest.output_contract.digest;
    const semanticDefinitionDigest = semanticDefinition
      ? digest(semanticDefinition)
      : semanticDefinitionDigestForManifest(manifest);
    return {
      ok: true as const,
      semantic_definition_digest: semanticDefinitionDigest,
      output_contract_digest: outputContractDigest,
      manifest_digest: digest(manifest),
    };
  };
  const preview = (input: EvaluateGenericWebhookInput) => evaluateGenericWebhookManifest(input);
  const test = (input: EvaluateGenericWebhookInput) => {
    if (input.policy.mode !== "manual_test")
      fail("invalid_policy", "Trigger test requires manual_test mode.");
    return evaluateGenericWebhookManifest(input);
  };
  const publish = (input: PublishGenericWebhookReleaseInput) => {
    validatePolicy(input.policy);
    validateGenericWebhookManifestPolicyCompatibility(input.manifest, input.policy);
    const release = createGenericWebhookRelease(input);
    options.validateWorkflowInputs?.({
      workflowId: release.workflow_id,
      triggerId: release.trigger_id,
      workflowVersion: release.workflow_version,
      workflowDigest: release.workflow_digest,
      binding: input.binding,
    });
    return store.publish(input);
  };
  const publishLifecycle = (lifecycle: GenericWebhookReleaseLifecycle) => {
    if (!options.lifecycleSecret)
      fail("lifecycle_unconfigured", "Lifecycle authority is not configured.");
    return store.publishLifecycle(lifecycle, options.lifecycleSecret);
  };
  const advancePublishedLifecycle = (input: AdvanceGenericWebhookLifecycleInput) => {
    if (!options.lifecycleSecret)
      fail("lifecycle_unconfigured", "Lifecycle authority is not configured.");
    return store.advancePublishedLifecycle(input, options.lifecycleSecret);
  };
  const status = () => ({
    object: "canvas_trigger_runtime_status" as const,
    releases: store.listReleases().length,
    dispatches: Number(
      (
        options.db.prepare("SELECT COUNT(*) AS count FROM canvas_trigger_dispatches").get() as {
          count: number;
        }
      ).count,
    ),
    pendingDeliveries: Number(
      (
        options.db
          .prepare(
            "SELECT COUNT(*) AS count FROM canvas_trigger_dispatch_deliveries WHERE state IN ('pending', 'uncertain')",
          )
          .get() as { count?: number } | undefined
      )?.count ?? 0,
    ),
    quarantinedMessages: Number(
      (
        options.db.prepare("SELECT COUNT(*) AS count FROM canvas_trigger_quarantines").get() as
          | { count?: number }
          | undefined
      )?.count ?? 0,
    ),
    lifecycleAuthorityConfigured: Boolean(options.lifecycleSecret),
    ...(options.lifecycleAuthorityDiagnostic
      ? { lifecycleAuthorityDiagnostic: options.lifecycleAuthorityDiagnostic }
      : {}),
  });
  const inspect = (releaseId: string) => {
    const release = store.getRelease(releaseId);
    if (!release) return undefined;
    return {
      release,
      lifecycle: store.getLifecycle(release.release_digest),
      artifacts: store.getArtifacts(release.release_digest),
      dispatches: store.listDispatchHistory(release.release_digest),
    };
  };
  const repair = async () => ({
    processed: await processAvailable(),
    ...status(),
  });
  const admit = (input: {
    message: GenericWebhookAdmissionMessage;
    expectedQueue: GenericWebhookQueueIdentity;
    expectedAudience?: string;
    publicKey: string;
    expectedKey?: { kid: string; key_version: string; ring_revision: string };
    lifecycleSecret: Uint8Array | string;
    currentAuthorizationRevision: number;
    now?: number;
  }) => {
    const artifacts = store.getArtifacts(input.message.release_digest);
    const lifecycle = store.getLifecycle(input.message.release_digest);
    if (!artifacts || !lifecycle) {
      store.quarantine({
        message_id: input.message.message_id,
        release_digest: input.message.release_digest,
        reason: artifacts ? "missing_persisted_lifecycle" : "missing_persisted_artifacts",
        diagnostic: artifacts
          ? "Signed release digest has no persisted lifecycle authority."
          : "Signed release digest has no complete persisted artifact bundle.",
        evidence: input.message.assertion,
      });
      return { outcome: "quarantined" as const, lifecycle: "reject_state" as const };
    }
    try {
      verifyGenericWebhookLifecycle(lifecycle, input.lifecycleSecret);
    } catch (error) {
      store.quarantine({
        message_id: input.message.message_id,
        release_digest: input.message.release_digest,
        reason: "invalid_lifecycle_authority",
        diagnostic: error instanceof Error ? error.message : String(error),
        evidence: input.message.assertion,
      });
      return {
        outcome: "quarantined" as const,
        lifecycle: "reject_unauthenticated_authority" as const,
      };
    }
    const signedArrivalFence = input.message.consumer_context.admission_fence;
    const expectedContext = buildHeraldConsumerContext({
      release: artifacts.release,
      admissionFence: signedArrivalFence,
    });
    const issuedAt = Number(
      (input.message.assertion.payload.times as Record<string, unknown> | undefined)?.issued_at,
    );
    const lifecycleDecision = decideGenericWebhookLifecycle({
      lifecycle,
      context: expectedContext,
      phase: lifecycle.state === "retired" ? "retained_consumption" : "new_ingress",
      authorityAuthenticated: true,
      retentionValid:
        input.message.retention_expires_at > (input.now ?? Math.floor(Date.now() / 1000)),
      currentAuthorizationRevision: input.currentAuthorizationRevision,
      arrivalRelease: input.message.release_digest,
      queuedRelease: input.message.release_digest,
      issuedAt,
      evaluationTime: input.now,
      retentionExpiresAt: input.message.retention_expires_at,
    });
    if (!["admit", "consume_admitted_backlog"].includes(lifecycleDecision)) {
      store.quarantine({
        message_id: input.message.message_id,
        release_digest: input.message.release_digest,
        reason: lifecycleDecision,
        diagnostic: "v3 lifecycle rejected new ingress before admission.",
        evidence: lifecycle,
      });
      return { outcome: "quarantined" as const, lifecycle: lifecycleDecision };
    }
    verifyGenericWebhookAssertion({
      message: input.message,
      expectedContext,
      expectedQueue: input.expectedQueue,
      expectedAudience: input.expectedAudience ?? input.expectedQueue.endpoint_id,
      publicKey: input.publicKey,
      expectedKey: input.expectedKey,
      now: input.now,
    });
    const evaluation = evaluateGenericWebhookManifest({
      manifest: artifacts.manifest,
      policy: artifacts.policy,
      body: input.message.body,
      headers: input.message.headers,
      verifierClaims: Object.fromEntries(
        input.message.claims.flatMap((claim) => {
          const verifierField = artifacts.policy.selectors.find(
            (selector) => selector.id === claim.id,
          )?.verifier_field;
          return verifierField
            ? [
                [claim.id, claim.value],
                [verifierField, claim.value],
              ]
            : [[claim.id, claim.value]];
        }),
      ),
      authorization: expectedContext,
      replayGeneration: messageReplayGeneration(input.message),
    });
    if (
      !evaluation.matched ||
      evaluation.semantic_definition_digest !== artifacts.release.semantic_definition_digest ||
      canonicalWorkflowJson(evaluation.claims) !== canonicalWorkflowJson(input.message.claims)
    ) {
      store.quarantine({
        message_id: input.message.message_id,
        release_digest: input.message.release_digest,
        reason: "manifest_check_failed",
        diagnostic:
          evaluation.failures.join(",") || "Persisted evaluation differs from signed claims.",
        evidence: evaluation,
      });
      return { outcome: "ignored" as const, evaluation };
    }
    const stored = store.admit(
      input.message,
      {
        semantic_fact_id: evaluation.semantic_fact_id!,
        dispatch_id: evaluation.dispatch_id!,
      },
      {
        authorization_scope_id: expectedContext.authorization_scope_id,
        lease_id: input.message.lease.lease_id,
        lease_owner: input.message.q.service_instance_id,
        lease_epoch: input.message.lease.lease_epoch,
        leased_until: input.message.lease.leased_until,
        settlement_intent: {
          message_id: input.message.message_id,
          lease_epoch: input.message.lease.lease_epoch,
          outcome: "ack",
        },
      },
    );
    return {
      outcome: stored.duplicate ? ("duplicate" as const) : ("admitted" as const),
      evaluation,
      dispatch_id: evaluation.dispatch_id,
      ...stored,
    };
  };
  const trustedEpoch = options.nowEpoch ?? (() => Math.floor(Date.now() / 1000));
  const authorizeDelivery = (dispatchId: string, delivery: Record<string, unknown>) => {
    const messageId = String(delivery.message_id);
    const admission = store.getAdmission(messageId);
    const artifacts = store.getArtifacts(String(delivery.release_digest));
    const evaluationTime = trustedEpoch();
    if (!admission || !artifacts)
      return {
        allowed: false as const,
        diagnostic: "Missing durable delivery artifacts.",
        messageId,
      };
    if (String(delivery.dispatch_id) !== dispatchId)
      return {
        allowed: false as const,
        diagnostic: "Delivery dispatch identity changed.",
        messageId,
      };
    if (Number(delivery.leased_until) <= evaluationTime)
      return { allowed: false as const, diagnostic: "Delivery lease has expired.", messageId };
    const lifecycle = store.getLifecycle(String(delivery.release_digest));
    try {
      if (!lifecycle || !options.lifecycleSecret)
        throw new GenericWebhookTriggerError(
          "invalid_lifecycle",
          "Missing lifecycle authority for delivery.",
        );
      verifyGenericWebhookLifecycle(lifecycle, options.lifecycleSecret);
      const issuedAt = Number(
        (admission.assertion.payload.times as Record<string, unknown> | undefined)?.issued_at,
      );
      const lifecycleDecision = decideGenericWebhookLifecycle({
        lifecycle,
        context: admission.consumer_context,
        phase: lifecycle.state === "retired" ? "retained_consumption" : "settlement",
        authorityAuthenticated: true,
        retentionValid: admission.retention_expires_at > evaluationTime,
        currentAuthorizationRevision: lifecycle.authorization_revision,
        arrivalRelease: admission.consumer_context.release_digest,
        queuedRelease: String(delivery.release_digest),
        issuedAt,
        evaluationTime,
        retentionExpiresAt: admission.retention_expires_at,
      });
      return {
        allowed: ["consume_admitted_backlog", "settle"].includes(lifecycleDecision),
        diagnostic: `Lifecycle rejected delivery: ${lifecycleDecision}`,
        messageId,
        admission,
        artifacts,
      };
    } catch (error) {
      return {
        allowed: false as const,
        diagnostic: error instanceof Error ? error.message : String(error),
        messageId,
      };
    }
  };
  const withDispatchClaim = async <T>(
    dispatchId: string,
    claimOwner: string,
    operation: () => Promise<T>,
  ): Promise<{ active: true; value: T } | { active: false }> => {
    let lost = false;
    const heartbeat = setInterval(() => {
      if (!lost) {
        try {
          if (!store.renewDispatchClaim(dispatchId, claimOwner, trustedEpoch())) lost = true;
        } catch {
          lost = true;
        }
      }
    }, 5_000);
    try {
      const value = await operation();
      if (lost || !store.renewDispatchClaim(dispatchId, claimOwner, trustedEpoch()))
        return { active: false };
      return { active: true, value };
    } finally {
      clearInterval(heartbeat);
    }
  };
  const validateInvocationIdentity = (
    result: { invocation_id?: string; workflow_run_id?: string },
    expectedInvocationId: string,
    existingWorkflowRunId: unknown,
  ) => {
    if (result.invocation_id !== expectedInvocationId)
      fail(
        "dispatch_identity_conflict",
        "Dispatch completion returned an invocation identity different from its reservation.",
      );
    if (
      typeof existingWorkflowRunId === "string" &&
      result.workflow_run_id !== undefined &&
      result.workflow_run_id !== existingWorkflowRunId
    )
      fail(
        "dispatch_identity_conflict",
        "Dispatch completion returned a different workflow identity.",
      );
    return result;
  };
  const processAvailable = async (limit = 20) => {
    if (!options.dispatch && !options.settle) return 0;
    let processed = 0;
    const claimOwner = `gwc_${randomUUID().replaceAll("-", "")}`;
    const updateClaimedDispatch = (input: Parameters<typeof store.updateDispatch>[0]) =>
      store.updateDispatch({ ...input, claim_owner: claimOwner });
    const retainedDiagnostic = (row: Record<string, unknown>, next: string): string => {
      const previous = typeof row.diagnostic === "string" ? row.diagnostic.trim() : "";
      if (!previous || previous === next || previous.includes(next)) return previous || next;
      return `${previous}; ${next}`.slice(0, 1000);
    };
    for (const listedRow of store.listDispatches(limit)) {
      const dispatchId = String(listedRow.dispatch_id);
      let acquisitionPending = false;
      try {
        acquisitionPending = Boolean(
          options.db
            .prepare(
              "SELECT 1 FROM canvas_trigger_consumer_leases WHERE message_id = ? AND state = 'acquiring' LIMIT 1",
            )
            .get(String(listedRow.message_id)),
        );
      } catch {
        // Older or narrowly scoped callers may not install the optional v3
        // consumer-lease staging table; their normal lease fences still apply.
      }
      if (acquisitionPending || options.deferDispatch?.(String(listedRow.message_id))) continue;
      const claimed = store.claimDispatch(dispatchId, claimOwner, trustedEpoch());
      if (!claimed.claimed && !claimed.completed) continue;
      const row = store.getDispatch(dispatchId) ?? listedRow;
      const deliveries = store.listDispatchDeliveries(dispatchId);
      if (!deliveries.length) {
        const summary = store.getDispatchDeliverySummary(dispatchId);
        updateClaimedDispatch({
          dispatch_id: dispatchId,
          state:
            row.state === "settled"
              ? "settled"
              : summary.open_count > 0 || row.state === "uncertain"
                ? "uncertain"
                : summary.quarantined_count > 0 || row.state === "quarantined"
                  ? "quarantined"
                  : "settled",
          clear_dispatch_claim: true,
        });
        continue;
      }
      const dispatchCompleted =
        (row.dispatch_completed_at !== null && row.dispatch_completed_at !== undefined) ||
        row.state === "settled" ||
        row.state === "dispatched" ||
        row.invocation_id !== null ||
        row.workflow_run_id !== null;
      if (!dispatchCompleted) {
        if (!options.dispatch && !options.reconcileDispatch) {
          updateClaimedDispatch({
            dispatch_id: dispatchId,
            state: "uncertain",
            clear_dispatch_claim: true,
            diagnostic: "No workflow dispatcher is configured for this reservation.",
          });
          continue;
        }
        const authorizationResults = deliveries.map((delivery) => ({
          delivery,
          result: authorizeDelivery(dispatchId, delivery),
        }));
        const authorized = authorizationResults
          .filter(({ result }) => result.allowed)
          .map(({ result }) => result);
        for (const { delivery, result } of authorizationResults) {
          if (!result.allowed)
            store.quarantineDelivery(String(delivery.message_id), result.diagnostic);
        }
        if (!authorized.length) {
          updateClaimedDispatch({
            dispatch_id: dispatchId,
            state: "quarantined",
            clear_dispatch_claim: true,
            diagnostic: "No delivery remains authorized for dispatch.",
          });
          continue;
        }
        const selected = authorized[0]!;
        const evaluation = evaluateGenericWebhookManifest({
          manifest: selected.artifacts!.manifest,
          policy: selected.artifacts!.policy,
          body: selected.admission!.body,
          headers: selected.admission!.headers,
          verifierClaims: Object.fromEntries(
            selected.admission!.claims.flatMap((claim) => {
              const verifierField = selected.artifacts!.policy.selectors.find(
                (selector) => selector.id === claim.id,
              )?.verifier_field;
              return verifierField
                ? [
                    [claim.id, claim.value],
                    [verifierField, claim.value],
                  ]
                : [[claim.id, claim.value]];
            }),
          ),
          authorization: selected.admission!.consumer_context,
          replayGeneration: selected.admission!.replay_generation,
        });
        if (
          !evaluation.matched ||
          !evaluation.dispatch_id ||
          evaluation.dispatch_id !== dispatchId ||
          evaluation.semantic_fact_id !== row.semantic_fact_id
        ) {
          updateClaimedDispatch({
            dispatch_id: dispatchId,
            state: "quarantined",
            clear_dispatch_claim: true,
            diagnostic: evaluation.failures.join(","),
          });
          continue;
        }
        try {
          let adopted = false;
          if (claimed.claimed && claimed.recovery) {
            if (!options.reconcileDispatch) {
              updateClaimedDispatch({
                dispatch_id: dispatchId,
                state: "uncertain",
                clear_dispatch_claim: true,
                diagnostic: retainedDiagnostic(
                  row,
                  "Dispatch recovery requires an invocation reconciler.",
                ),
              });
              continue;
            }
            const reconciliationResult = await withDispatchClaim(dispatchId, claimOwner, () =>
              options.reconcileDispatch!({
                dispatch_id: dispatchId,
                invocation_id: claimed.invocation_id,
              }),
            );
            if (!reconciliationResult.active) continue;
            const reconciliation = reconciliationResult.value;
            if (reconciliation.completed) {
              const identity = validateInvocationIdentity(
                reconciliation,
                String(claimed.invocation_id),
                row.workflow_run_id,
              );
              if (
                !updateClaimedDispatch({
                  dispatch_id: dispatchId,
                  state: "dispatched",
                  ...identity,
                  dispatch_completed_at: new Date().toISOString(),
                })
              )
                continue;
              adopted = true;
            } else {
              updateClaimedDispatch({
                dispatch_id: dispatchId,
                state: "uncertain",
                clear_dispatch_claim: true,
                diagnostic: retainedDiagnostic(
                  row,
                  "Dispatch reconciliation did not establish an outcome.",
                ),
              });
              continue;
            }
          }
          if (!adopted) {
            if (claimed.claimed && claimed.recovery) continue;
            if (!options.dispatch) {
              updateClaimedDispatch({
                dispatch_id: dispatchId,
                state: "uncertain",
                clear_dispatch_claim: true,
                diagnostic: retainedDiagnostic(
                  row,
                  "Dispatch recovery could not adopt the invocation.",
                ),
              });
              continue;
            }
            const beforeDispatchDelivery = store.getDispatchDelivery(selected.messageId);
            const beforeDispatch = beforeDispatchDelivery
              ? authorizeDelivery(dispatchId, beforeDispatchDelivery)
              : { allowed: false as const, diagnostic: "Delivery disappeared before dispatch." };
            if (!beforeDispatchDelivery || !beforeDispatch.allowed) {
              if (beforeDispatchDelivery)
                store.quarantineDelivery(selected.messageId, beforeDispatch.diagnostic);
              updateClaimedDispatch({
                dispatch_id: dispatchId,
                state: "quarantined",
                clear_dispatch_claim: true,
                diagnostic: beforeDispatch.diagnostic,
              });
              continue;
            }
            const invocationId = claimed.claimed
              ? String(claimed.invocation_id ?? "")
              : String(row.dispatch_invocation_id ?? "");
            const recovery = claimed.claimed ? Boolean(claimed.recovery) : true;
            const startedResult = await withDispatchClaim(dispatchId, claimOwner, () =>
              options.dispatch!({
                dispatch_id: dispatchId,
                message_id: selected.messageId,
                invocation_id: invocationId,
                recovery,
                release: selected.artifacts!.release,
                binding: selected.artifacts!.binding,
                manifest: selected.artifacts!.manifest,
                policy: selected.artifacts!.policy,
                evaluation,
              }),
            );
            if (!startedResult.active) continue;
            const started = validateInvocationIdentity(
              startedResult.value,
              invocationId,
              row.workflow_run_id,
            );
            if (
              !updateClaimedDispatch({
                dispatch_id: dispatchId,
                state: "dispatched",
                ...started,
                dispatch_completed_at: new Date().toISOString(),
              })
            )
              continue;
          }
        } catch (error) {
          updateClaimedDispatch({
            dispatch_id: dispatchId,
            state: "uncertain",
            clear_dispatch_claim: true,
            diagnostic: retainedDiagnostic(
              row,
              error instanceof Error ? error.message : String(error),
            ),
          });
          continue;
        }
      }
      let allSettled = true;
      for (const listedDelivery of store.listDispatchDeliveries(dispatchId)) {
        const currentDelivery = store.getDispatchDelivery(String(listedDelivery.message_id));
        if (!currentDelivery) {
          allSettled = false;
          continue;
        }
        const authorization = authorizeDelivery(dispatchId, currentDelivery);
        if (!authorization.allowed) {
          store.quarantineDelivery(String(currentDelivery.message_id), authorization.diagnostic);
          allSettled = false;
          continue;
        }
        if (!options.settle) {
          allSettled = false;
          continue;
        }
        const latestDelivery = store.getDispatchDelivery(String(currentDelivery.message_id));
        const latestAuthorization = latestDelivery
          ? authorizeDelivery(dispatchId, latestDelivery)
          : { allowed: false as const, diagnostic: "Delivery disappeared before settlement." };
        if (!latestDelivery || !latestAuthorization.allowed) {
          if (latestDelivery)
            store.quarantineDelivery(
              String(latestDelivery.message_id),
              latestAuthorization.diagnostic,
            );
          allSettled = false;
          continue;
        }
        try {
          const settlementResult = await withDispatchClaim(dispatchId, claimOwner, () =>
            options.settle!({
              message_id: String(latestDelivery.message_id),
              dispatch_id: dispatchId,
              lease_id: String(latestDelivery.lease_id),
              lease_owner: String(latestDelivery.lease_owner),
              lease_epoch: String(latestDelivery.lease_epoch),
              leased_until: Number(latestDelivery.leased_until),
            }),
          );
          if (!settlementResult.active) {
            allSettled = false;
            continue;
          }
          const settlement = settlementResult.value;
          store.settle({
            message_id: String(latestDelivery.message_id),
            dispatch_id: dispatchId,
            lease_id: String(latestDelivery.lease_id),
            lease_owner: String(latestDelivery.lease_owner),
            lease_epoch: String(latestDelivery.lease_epoch),
            leased_until: Number(latestDelivery.leased_until),
            state: settlement.durable ? "acked" : "uncertain",
            diagnostic: settlement.durable ? undefined : "Remote ACK is not durable.",
          });
          if (!settlement.durable) {
            allSettled = false;
            if (store.getDispatch(dispatchId)?.state !== "settled")
              updateClaimedDispatch({
                dispatch_id: dispatchId,
                state: "uncertain",
                diagnostic: "Remote ACK is not durable.",
              });
          } else processed += 1;
        } catch (error) {
          allSettled = false;
          if (store.getDispatch(dispatchId)?.state !== "settled")
            updateClaimedDispatch({
              dispatch_id: dispatchId,
              state: "uncertain",
              diagnostic: error instanceof Error ? error.message : String(error),
            });
        }
      }
      if (allSettled) {
        const summary = store.getDispatchDeliverySummary(dispatchId);
        const current = store.getDispatch(dispatchId);
        updateClaimedDispatch({
          dispatch_id: dispatchId,
          state:
            current?.state === "settled"
              ? "settled"
              : summary.quarantined_count > 0
                ? "quarantined"
                : "settled",
          clear_dispatch_claim: true,
        });
      } else {
        const current = store.getDispatch(dispatchId);
        updateClaimedDispatch({
          dispatch_id: dispatchId,
          state:
            current?.state === "settled"
              ? "settled"
              : current?.state === "quarantined"
                ? "quarantined"
                : "uncertain",
          clear_dispatch_claim: true,
        });
      }
    }
    return processed;
  };
  return {
    check,
    preview,
    test,
    publish,
    publishLifecycle,
    advancePublishedLifecycle,
    status,
    inspect,
    repair,
    admit,
    store,
    buildHeraldActivationPayload,
    evaluate: evaluateGenericWebhookManifest,
    verifyMessage: verifyGenericWebhookAssertion,
    lifecycle: decideGenericWebhookLifecycle,
    processAvailable,
  };
}

export type GenericWebhookTriggerService = ReturnType<typeof createGenericWebhookTriggerService>;
