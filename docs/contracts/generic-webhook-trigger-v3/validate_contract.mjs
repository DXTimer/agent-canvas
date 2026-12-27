#!/usr/bin/env node
import { readFileSync, readdirSync, statSync } from "node:fs";
import { createHash, createHmac, createPublicKey, verify } from "node:crypto";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const root = dirname(fileURLToPath(import.meta.url));
const fail = (message) => {
  throw new Error(message);
};
const text = (value) => readFileSync(join(root, value), "utf8");
const json = (value) => strictJson(text(value));
const hex = (bytes) => createHash("sha256").update(bytes).digest("hex");
const digestBytes = (bytes) => `sha256:${hex(bytes)}`;
const digest = (value) => digestBytes(Buffer.from(jcs(value), "utf8"));
const utf16 = (value) =>
  Array.from({ length: value.length }, (_, i) => value.charCodeAt(i));
const hasUnpairedSurrogate = (value) => {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      if (
        i + 1 >= value.length ||
        value.charCodeAt(i + 1) < 0xdc00 ||
        value.charCodeAt(i + 1) > 0xdfff
      )
        return true;
      i += 1;
    } else if (code >= 0xdc00 && code <= 0xdfff) return true;
  }
  return false;
};
function jcs(value) {
  if (value === null) return "null";
  if (typeof value === "string") {
    if (hasUnpairedSurrogate(value)) fail("unpaired surrogate");
    return JSON.stringify(value);
  }
  if (typeof value === "boolean") return value ? "true" : "false";
  if (typeof value === "number") {
    if (!Number.isSafeInteger(value)) fail("unsafe number");
    return String(value);
  }
  if (Array.isArray(value)) return `[${value.map(jcs).join(",")}]`;
  if (typeof value === "object") {
    const keys = Object.keys(value).sort((a, b) => {
      const aa = utf16(a),
        bb = utf16(b);
      for (let i = 0; i < Math.min(aa.length, bb.length); i++)
        if (aa[i] !== bb[i]) return aa[i] - bb[i];
      return aa.length - bb.length;
    });
    for (const key of keys)
      if (hasUnpairedSurrogate(key)) fail("unpaired surrogate key");
    return `{${keys.map((key) => `${JSON.stringify(key)}:${jcs(value[key])}`).join(",")}}`;
  }
  fail("unsupported JSON value");
}
const b64url = (bytes) => Buffer.from(bytes).toString("base64url");
const decodeB64url = (value) => {
  if (
    !/^[A-Za-z0-9_-]*$/.test(value) ||
    b64url(Buffer.from(value, "base64url")) !== value
  )
    fail(`noncanonical base64url: ${value}`);
  return Buffer.from(value, "base64url");
};
function jsonEqual(a, b) {
  if (a === b) return true;
  if (typeof a !== typeof b || a === null || b === null) return false;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  if (typeof a === "number") return Number.isFinite(a) && Number.isFinite(b) && a === b;
  if (Array.isArray(a))
    return Array.isArray(b) && a.length === b.length && a.every((item, i) => jsonEqual(item, b[i]));
  if (typeof a === "object") {
    const aKeys = Object.keys(a);
    const bKeys = Object.keys(b);
    return aKeys.length === bKeys.length && aKeys.every((key) => Object.prototype.hasOwnProperty.call(b, key) && jsonEqual(a[key], b[key]));
  }
  return false;
}
const equal = (a, b, label) => {
  if (!jsonEqual(a, b)) fail(label);
};
function strictJson(raw) {
  let index = 0;
  const ws = () => {
    while (/[ \t\n\r]/.test(raw[index] || "")) index += 1;
  };
  const string = () => {
    const start = index;
    index += 1;
    while (index < raw.length) {
      if (raw[index] === "\\") {
        index += 2;
        continue;
      }
      if (raw[index] === '"') {
        index += 1;
        return JSON.parse(raw.slice(start, index));
      }
      index += 1;
    }
    fail("unterminated JSON string");
  };
  const value = () => {
    ws();
    if (raw[index] === '"') return string();
    if (raw[index] === "{") return object();
    if (raw[index] === "[") return array();
    const match = raw
      .slice(index)
      .match(
        /^(?:true|false|null|-?(?:0|[1-9][0-9]*)(?:\.[0-9]+)?(?:[eE][+-]?[0-9]+)?)/,
      );
    if (!match) fail("invalid JSON token");
    if (/^-?[0-9]/.test(match[0]) && /[.eE]/.test(match[0]))
      fail("noncanonical numeric token");
    index += match[0].length;
    const parsed = JSON.parse(match[0]);
    if (typeof parsed === "number" && !Number.isSafeInteger(parsed))
      fail("unsafe JSON integer");
    return parsed;
  };
  const object = () => {
    const result = Object.create(null);
    const keys = new Set();
    index += 1;
    ws();
    if (raw[index] === "}") {
      index += 1;
      return result;
    }
    while (true) {
      ws();
      if (raw[index] !== '"') fail("object key required");
      const key = string();
      if (keys.has(key)) fail(`duplicate JSON key ${key}`);
      keys.add(key);
      ws();
      if (raw[index++] !== ":") fail("colon required");
      result[key] = value();
      ws();
      if (raw[index] === "}") {
        index += 1;
        return result;
      }
      if (raw[index++] !== ",") fail("comma required");
    }
  };
  const array = () => {
    const result = [];
    index += 1;
    ws();
    if (raw[index] === "]") {
      index += 1;
      return result;
    }
    while (true) {
      result.push(value());
      ws();
      if (raw[index] === "]") {
        index += 1;
        return result;
      }
      if (raw[index++] !== ",") fail("comma required");
    }
  };
  const result = value();
  ws();
  if (index !== raw.length) fail("trailing JSON data");
  return result;
}
const schemaRef = (ref, ownerId) => {
  const [base, fragment] = ref.split("#");
  let node = documents.get(base || ownerId);
  if (!node) fail(`unresolved schema ref ${ref}`);
  if (fragment)
    for (const part of fragment.slice(1).split("/"))
      node = node[part.replaceAll("~1", "/").replaceAll("~0", "~")];
  return node;
};
function validateSchema(value, schema, ownerId, path = "$", seen = new Set()) {
  if (schema.$ref)
    return validateSchema(
      value,
      schemaRef(schema.$ref, ownerId),
      schema.$ref.split("#")[0] || ownerId,
      path,
      seen,
    );
  if (schema.oneOf) {
    const matches = schema.oneOf.filter((candidate) => {
      try {
        validateSchema(value, candidate, ownerId, path, new Set(seen));
        return true;
      } catch {
        return false;
      }
    });
    if (matches.length !== 1) fail(`${path}: oneOf`);
  }
  if (schema.if) {
    let matches = false;
    try {
      validateSchema(value, schema.if, ownerId, path, new Set(seen));
      matches = true;
    } catch {
      // A non-matching condition selects the else schema below.
    }
    if (matches && schema.then)
      validateSchema(value, schema.then, ownerId, path, seen);
    if (!matches && schema.else)
      validateSchema(value, schema.else, ownerId, path, seen);
  }
  if (schema.allOf)
    for (const candidate of schema.allOf)
      validateSchema(value, candidate, ownerId, path, seen);
  if (schema.not) {
    try {
      validateSchema(value, schema.not, ownerId, path, new Set(seen));
      fail(`${path}: not`);
    } catch (error) {
      if (String(error.message).endsWith(": not")) throw error;
    }
  }
  if (
    schema.const !== undefined &&
    JSON.stringify(value) !== JSON.stringify(schema.const)
  )
    fail(`${path}: const`);
  if (
    schema.enum &&
    !schema.enum.some((item) => JSON.stringify(item) === JSON.stringify(value))
  )
    fail(`${path}: enum`);
  if (schema.type) {
    const types = Array.isArray(schema.type) ? schema.type : [schema.type];
    const ok = types.some((type) =>
      type === "object"
        ? value !== null && typeof value === "object" && !Array.isArray(value)
        : type === "array"
          ? Array.isArray(value)
          : type === "integer"
            ? Number.isSafeInteger(value)
            : type === "number"
              ? typeof value === "number" && Number.isFinite(value)
              : type === "null"
                ? value === null
                : typeof value === type,
    );
    if (!ok) fail(`${path}: type`);
  }
  if (
    schema.pattern &&
    typeof value === "string" &&
    !new RegExp(schema.pattern).test(value)
  )
    fail(`${path}: pattern`);
  if (
    schema.minLength !== undefined &&
    typeof value === "string" &&
    value.length < schema.minLength
  )
    fail(`${path}: minLength`);
  if (
    schema.maxLength !== undefined &&
    typeof value === "string" &&
    value.length > schema.maxLength
  )
    fail(`${path}: maxLength`);
  if (schema.minimum !== undefined && value < schema.minimum)
    fail(`${path}: minimum`);
  if (schema.maximum !== undefined && value > schema.maximum)
    fail(`${path}: maximum`);
  if (Array.isArray(value)) {
    if (schema.minItems !== undefined && value.length < schema.minItems)
      fail(`${path}: minItems`);
    if (schema.maxItems !== undefined && value.length > schema.maxItems)
      fail(`${path}: maxItems`);
    if (schema.items)
      value.forEach((item, i) =>
        validateSchema(item, schema.items, ownerId, `${path}[${i}]`, seen),
      );
  }
  if (value && typeof value === "object" && !Array.isArray(value)) {
    if (schema.required)
      for (const key of schema.required)
        if (!(key in value)) fail(`${path}: missing ${key}`);
    if (schema.additionalProperties === false)
      for (const key of Object.keys(value))
        if (!schema.properties || !(key in schema.properties))
          fail(`${path}: unknown ${key}`);
    if (schema.properties)
      for (const [key, child] of Object.entries(schema.properties))
        if (key in value)
          validateSchema(value[key], child, ownerId, `${path}.${key}`, seen);
    if (
      schema.additionalProperties &&
      typeof schema.additionalProperties === "object"
    )
      for (const [key, child] of Object.entries(value))
        if (!schema.properties || !(key in schema.properties))
          validateSchema(
            child,
            schema.additionalProperties,
            ownerId,
            `${path}.${key}`,
            seen,
          );
  }
}
const files = [];
function walk(directory) {
  for (const name of readdirSync(directory)) {
    const path = join(directory, name);
    if (statSync(path).isDirectory()) walk(path);
    else if (name.endsWith(".json")) files.push(path);
  }
}
walk(root);
const documents = new Map();
for (const file of files) {
  const value = strictJson(readFileSync(file, "utf8"));
  if (value.$id) {
    if (documents.has(value.$id)) fail(`duplicate $id ${value.$id}`);
    documents.set(value.$id, value);
  }
}
const atPointer = (value, pointer) => {
  if (pointer === "") return value;
  if (
    !/^((\/(?:[^~/]|~[01])*){1,16})$/.test(pointer) ||
    pointer === "/-" ||
    pointer === "/*"
  )
    fail(`invalid pointer ${pointer}`);
  return pointer
    .slice(1)
    .split("/")
    .map((s) => s.replaceAll("~1", "/").replaceAll("~0", "~"))
    .reduce((node, key) => {
      if (
        node === null ||
        typeof node !== "object" ||
        !Object.prototype.hasOwnProperty.call(node, key)
      )
        fail(`missing pointer ${pointer}`);
      return node[key];
    }, value);
};
function checkRefs(value, ownerId) {
  if (!value || typeof value !== "object") return;
  if (typeof value.$ref === "string") {
    const ref = value.$ref;
    const [base, fragment] = ref.split("#");
    const targetId = base || ownerId;
    const target = documents.get(targetId);
    if (!target) fail(`unresolved ref ${ref}`);
    let node = target;
    if (fragment)
      for (const part of fragment.slice(1).split("/")) {
        const key = part.replaceAll("~1", "/").replaceAll("~0", "~");
        if (!Object.prototype.hasOwnProperty.call(node, key))
          fail(`unresolved fragment ${ref}`);
        node = node[key];
      }
  }
  for (const child of Object.values(value)) checkRefs(child, ownerId);
}

const MISSING = Symbol("missing");
function resolvePointer(value, pointer) {
  if (pointer === "") return value;
  if (
    !/^((\/(?:[^~/]|~[01])*){1,16})$/.test(pointer) ||
    pointer === "/-" ||
    pointer === "/*"
  )
    fail(`invalid pointer ${pointer}`);
  for (const segment of pointer
    .slice(1)
    .split("/")
    .map((s) => s.replaceAll("~1", "/").replaceAll("~0", "~"))) {
    if (Array.isArray(value)) {
      if (!/^(?:0|[1-9][0-9]*)$/.test(segment)) return MISSING;
      const index = Number(segment);
      if (!Number.isSafeInteger(index) || index >= value.length) return MISSING;
      value = value[index];
      continue;
    }
    if (
      value === null ||
      typeof value !== "object" ||
      !Object.prototype.hasOwnProperty.call(value, segment)
    ) return MISSING;
    value = value[segment];
  }
  return value;
}
function lifecycleDecision({
  phase,
  authorityAuthenticated,
  retentionValid,
  state,
  authorizationRevision,
  currentAuthorizationRevision,
  arrivalFence,
  retirementCutoff,
  arrivalRelease,
  queuedRelease,
  revokeAt,
  issuedAt,
  invalidatePrior,
  consumptionAuthorized,
  evaluationTime,
  retentionExpiresAt,
}) {
  const normalizedRevokeAt =
    revokeAt === null || revokeAt === undefined ? null : Number(revokeAt);
  if (!authorityAuthenticated) return "reject_unauthenticated_authority";
  if (!retentionValid || retentionExpiresAt <= evaluationTime)
    return "reject_retention";
  if (consumptionAuthorized === false) return "reject_settlement";
  if (!["new_ingress", "pre_enqueue", "retained_consumption", "settlement"].includes(phase))
    return "reject_phase";
  if (state === "quarantined") return "reject_quarantined";
  if (
    ["new_ingress", "pre_enqueue"].includes(phase) &&
    authorizationRevision !== currentAuthorizationRevision
  )
    return "reject_authorization_revision";
  if (normalizedRevokeAt !== null) {
    if (issuedAt < normalizedRevokeAt && invalidatePrior)
      return "reject_historical";
    if (issuedAt >= normalizedRevokeAt) return "reject_revoked_key";
    if (
      issuedAt < normalizedRevokeAt &&
      !invalidatePrior &&
      phase === "new_ingress"
    )
      return "verify_only_historical";
  }
  if (["new_ingress", "pre_enqueue"].includes(phase) && state !== "published")
    return state === "retired" && arrivalFence >= retirementCutoff
      ? "reject_retired_at_cutoff"
      : "reject_state";
  if (["new_ingress", "pre_enqueue"].includes(phase) && queuedRelease !== undefined && queuedRelease !== arrivalRelease)
    return "reject_release_mismatch";
  if (phase === "pre_enqueue") return "enqueue";
  if (phase === "retained_consumption") {
    if (state !== "retired" || arrivalFence >= retirementCutoff)
      return "reject_retired_at_cutoff";
    if (queuedRelease !== arrivalRelease) return "reject_release_mismatch";
    return "consume_admitted_backlog";
  }
  if (phase === "settlement") {
    if (state === "retired" && arrivalFence >= retirementCutoff)
      return "reject_retired_at_cutoff";
    if (queuedRelease !== undefined && queuedRelease !== arrivalRelease)
      return "reject_release_mismatch";
    return "settle";
  }
  return "admit";
}
function lifecycleMac(fixture, lifecycle) {
  const unsigned = structuredClone(lifecycle);
  delete unsigned.authority.signature;
  return createHmac("sha256", fixture.non_production_test_secret)
    .update(jcs(unsigned))
    .digest("hex");
}
function evaluateDeclarative(body, clauses) {
  for (const clause of clauses) {
    const value = resolvePointer(body, clause.pointer);
    if (clause.operator === "equals") {
      if (value === MISSING || !jsonEqual(value, clause.value))
        return false;
    } else if (clause.operator === "present") {
      if (value === MISSING || value === null) return false;
    } else if (clause.operator === "absent") {
      if (value !== MISSING) return false;
    } else if (
      clause.operator === "positive_integer" &&
      (value === MISSING || !Number.isSafeInteger(value) || value <= 0)
    )
      return false;
  }
  return true;
}
function validateBindingPublication(f, label) {
  const mappings = f.binding.input_map;
  const extracts = f.manifest.extract;
  if (
    mappings.length !== extracts.length ||
    mappings.some(
      (mapping, index) =>
        mapping.input_id !== extracts[index].input_id ||
        mapping.claim_id !== extracts[index].claim_id ||
        mapping.type !== extracts[index].type,
    )
  )
    fail(`${label}: binding map does not match manifest extraction`);
  const fields = f.output_contract.fields;
  if (
    fields.length !== mappings.length ||
    fields.some(
      (field, index) =>
        field.id !== mappings[index].input_id ||
        field.type !== mappings[index].type,
    )
  )
    fail(`${label}: output contract does not match binding map`);
}
for (const [id, value] of documents) checkRefs(value, id);

const canonical = json("vectors/canonical.json");
if (
  canonical.domain !== "herald.ingress-assertion.v2\0" ||
  Buffer.from(canonical.domain, "utf8").toString("hex") !== canonical.domain_hex
)
  fail("actual-NUL domain vector");
if (
  jcs(canonical.payload) !== canonical.jcs_utf8 ||
  digest(canonical.payload) !== canonical.jcs_sha256
)
  fail("JCS vector");
const signed = Buffer.concat([
  Buffer.from(canonical.domain, "utf8"),
  Buffer.from(canonical.jcs_utf8, "utf8"),
]);
if (digestBytes(signed) !== canonical.signed_bytes_sha256)
  fail("signed-bytes digest");
const publicKey = createPublicKey({
  key: Buffer.concat([
    Buffer.from("302a300506032b6570032100", "hex"),
    Buffer.from(canonical.public_key_hex, "hex"),
  ]),
  format: "der",
  type: "spki",
});
if (
  !verify(
    null,
    signed,
    publicKey,
    Buffer.from(canonical.signature_base64url, "base64url"),
  )
)
  fail("Ed25519 vector");

const fixtureNames = [
  "fixtures/github.issue.opened@1.json",
  "fixtures/github.pull_request.opened@1.json",
];
function admitMaterializedMessage(f, message, publicKey, domain, { skipLifecycle = false } = {}) {
  validateBindingPublication(f, `${f.fixture_id}: publication`);
  const assertion = message.assertion;
  const payload = assertion.payload;
  const body = decodeB64url(message.body);
  const bodyObject = strictJson(body.toString("utf8"));
  const bodyDigest = digestBytes(body);
  const headersDigest = digest(message.headers);
  if (
    message.q === undefined ||
    JSON.stringify(message.q) !== JSON.stringify(f.q)
  )
    fail(`${f.fixture_id}: admission Q`);
  if (JSON.stringify(message.headers) !== JSON.stringify(f.raw_request.headers))
    fail(`${f.fixture_id}: admission headers`);
  if (
    message.body_sha256 !== bodyDigest ||
    payload.transport.body_sha256 !== bodyDigest ||
    message.body_length !== body.length ||
    payload.transport.body_length !== body.length
  )
    fail(`${f.fixture_id}: admission body`);
  if (
    message.headers_sha256 !== headersDigest ||
    payload.transport.headers_sha256 !== headersDigest
  )
    fail(`${f.fixture_id}: admission headers digest`);
  const signatureHeader = message.headers["x-hub-signature-256"]?.[0];
  const expectedHmac = createHmac("sha256", f.non_production_test_secret)
    .update(body)
    .digest("hex");
  if (signatureHeader !== `sha256=${expectedHmac}`)
    fail(`${f.fixture_id}: admission provider signature`);
  const claims = f.policy.selectors.map((selector) => ({
    id: selector.id,
    type: selector.type,
    value:
      selector.source === "body_pointer"
        ? atPointer(bodyObject, selector.pointer)
        : null,
    integrity: selector.integrity,
    authority: selector.authority,
  }));
  equal(message.claims, claims, `${f.fixture_id}: admission claims`);
  equal(payload.claims, claims, `${f.fixture_id}: signed claims`);
  if (
    digest(claims) !== payload.claims_digest ||
    digest(claims) !== message.claims_digest
  )
    fail(`${f.fixture_id}: admission claims digest`);
  const policyDigest = digest(f.policy);
  if (
    message.policy_digest !== policyDigest ||
    payload.policy.digest !== policyDigest
  )
    fail(`${f.fixture_id}: admission policy digest`);
  const releaseNoDigest = { ...f.release };
  delete releaseNoDigest.release_digest;
  if (
    message.release_digest !== f.release.release_digest ||
    payload.consumer_context.release_digest !== f.release.release_digest ||
    digest(releaseNoDigest) !== f.release.release_digest
  )
    fail(`${f.fixture_id}: admission release digest`);
  if (
    JSON.stringify(payload.q) !== JSON.stringify(f.q) ||
    payload.audience !== f.q.endpoint_id
  )
    fail(`${f.fixture_id}: admission assertion Q/audience`);
  if (
    assertion.kid !== payload.kid ||
    assertion.kid !== f.assertion_key.kid ||
    payload.key_version !== f.assertion_key.key_version ||
    payload.ring_revision !== f.assertion_key.ring_revision
  )
    fail(`${f.fixture_id}: assertion key identity`);
  const expectedContext = {
    source_id: f.release.source_id,
    source_revision: f.release.source_revision,
    release_id: f.release.release_id,
    release_digest: f.release.release_digest,
    workflow_id: f.release.workflow_id,
    workflow_version: f.release.workflow_version,
    workflow_digest: f.release.workflow_digest,
    trigger_id: f.release.trigger_id,
    binding_id: f.release.binding_id,
    binding_revision: f.release.binding_revision,
    output_contract_digest: f.output_contract.digest,
    semantic_definition_digest: f.release.semantic_definition_digest,
    authorization_scope_id: f.release.authorization_scope_id,
    admission_fence: f.lifecycle.admission_fence,
  };
  if (
    !jsonEqual(payload.consumer_context, expectedContext) ||
    !jsonEqual(message.consumer_context, expectedContext) ||
    f.manifest.authorization_scope_id !== expectedContext.authorization_scope_id ||
    f.binding.authorization_scope_id !== expectedContext.authorization_scope_id
  )
    fail(`${f.fixture_id}: admission static context`);
  if (
    f.expected.workflow_inputs.workflow_id !== expectedContext.workflow_id ||
    f.expected.workflow_inputs.workflow_version !== expectedContext.workflow_version
  )
    fail(`${f.fixture_id}: expected workflow target`);
  const times = payload.times;
  const receivedAt = Number(times.received_at);
  const issuedAt = Number(times.issued_at);
  const verifiedAt = Number(times.verified_at);
  const expiresAt = Number(times.expires_at);
  const retentionExpiresAt = Number(times.retention_expires_at);
  const evaluationTimes = f.evaluation_times;
  if (
    message.received_at !== receivedAt ||
    message.retention_expires_at !== retentionExpiresAt ||
    receivedAt > verifiedAt ||
    verifiedAt > issuedAt ||
    expiresAt < issuedAt ||
    retentionExpiresAt < expiresAt ||
    retentionExpiresAt <= receivedAt
  )
    fail(`${f.fixture_id}: assertion timestamps/retention`);
  if (
    !evaluationTimes ||
    evaluationTimes.admission < receivedAt ||
    evaluationTimes.pre_enqueue < evaluationTimes.admission ||
    evaluationTimes.retained_consumption < evaluationTimes.pre_enqueue ||
    evaluationTimes.settlement < evaluationTimes.retained_consumption ||
    evaluationTimes.settlement >= retentionExpiresAt
  )
    fail(`${f.fixture_id}: evaluation time bounds`);
  const lifecycleUnsigned = structuredClone(f.lifecycle);
  delete lifecycleUnsigned.authority.signature;
  const lifecycleMac = createHmac("sha256", f.non_production_test_secret)
    .update(jcs(lifecycleUnsigned))
    .digest("hex");
  if (f.lifecycle.authority.signature !== lifecycleMac)
    fail(`${f.fixture_id}: lifecycle authority`);
  if (f.lifecycle.authorization_revision !== f.lifecycle.admission_fence)
    fail(`${f.fixture_id}: lifecycle revision/fence`);
  const arrivalDecision = lifecycleDecision({
    phase: "new_ingress",
    authorityAuthenticated: true,
    retentionValid: retentionExpiresAt > evaluationTimes.admission,
    state: f.lifecycle.state,
    authorizationRevision: payload.consumer_context.admission_fence,
    currentAuthorizationRevision: f.lifecycle.authorization_revision,
    arrivalFence: payload.consumer_context.admission_fence,
    retirementCutoff: f.lifecycle.retirement_cutoff,
    arrivalRelease: payload.consumer_context.release_digest,
    queuedRelease: payload.consumer_context.release_digest,
    revokeAt: f.lifecycle.revoke_at,
    issuedAt,
    invalidatePrior: f.lifecycle.invalidate_prior,
    consumptionAuthorized: true,
    evaluationTime: evaluationTimes.admission,
    retentionExpiresAt,
  });
  if (arrivalDecision !== "admit")
    fail(`${f.fixture_id}: lifecycle admission decision ${arrivalDecision}`);
  const expectedTransport = `trn_${hex(Buffer.from(jcs({ q: f.q, body_sha256: bodyDigest, replay_generation: payload.transport.replay_generation, manual_nonce_or_null: null })))}`;
  const expectedMessage = `msg_${hex(Buffer.from(jcs({ transport_id: expectedTransport, body_sha256: bodyDigest })))}`;
  if (
    message.transport_id !== expectedTransport ||
    payload.transport.transport_id !== expectedTransport ||
    message.message_id !== expectedMessage ||
    payload.transport.message_id !== expectedMessage
  )
    fail(`${f.fixture_id}: admission message identity`);
  const earlyAssertionBytes = Buffer.concat([
    Buffer.from(domain, "utf8"),
    Buffer.from(jcs(payload), "utf8"),
  ]);
  if (
    !verify(
      null,
      earlyAssertionBytes,
      publicKey,
      Buffer.from(assertion.signature, "base64url"),
    )
  )
    fail(`${f.fixture_id}: admission assertion signature`);
  if (skipLifecycle) return true;
  const assertionBytes = Buffer.concat([
    Buffer.from(domain, "utf8"),
    Buffer.from(jcs(payload), "utf8"),
  ]);
  if (
    !verify(
      null,
      assertionBytes,
      publicKey,
      Buffer.from(assertion.signature, "base64url"),
    )
  )
    fail(`${f.fixture_id}: admission assertion signature`);
  const preEnqueueDecision = lifecycleDecision({
    phase: "pre_enqueue",
    authorityAuthenticated: true,
    retentionValid: retentionExpiresAt > evaluationTimes.pre_enqueue,
    state: f.lifecycle.state,
    authorizationRevision: payload.consumer_context.admission_fence,
    currentAuthorizationRevision: f.lifecycle.authorization_revision,
    arrivalFence: payload.consumer_context.admission_fence,
    retirementCutoff: f.lifecycle.retirement_cutoff,
    arrivalRelease: payload.consumer_context.release_digest,
    queuedRelease: payload.consumer_context.release_digest,
    revokeAt: f.lifecycle.revoke_at,
    issuedAt,
    invalidatePrior: f.lifecycle.invalidate_prior,
    consumptionAuthorized: true,
    evaluationTime: evaluationTimes.pre_enqueue,
    retentionExpiresAt,
  });
  if (preEnqueueDecision !== "enqueue")
    fail(`${f.fixture_id}: final pre-enqueue decision ${preEnqueueDecision}`);
  const settlementDecision = lifecycleDecision({
    phase: "settlement",
    authorityAuthenticated: true,
    retentionValid: retentionExpiresAt > evaluationTimes.settlement,
    state: f.lifecycle.state,
    authorizationRevision: payload.consumer_context.admission_fence,
    currentAuthorizationRevision: f.lifecycle.authorization_revision,
    arrivalFence: payload.consumer_context.admission_fence,
    retirementCutoff: f.lifecycle.retirement_cutoff,
    arrivalRelease: payload.consumer_context.release_digest,
    queuedRelease: payload.consumer_context.release_digest,
    revokeAt: f.lifecycle.revoke_at,
    issuedAt,
    invalidatePrior: f.lifecycle.invalidate_prior,
    consumptionAuthorized: true,
    evaluationTime: evaluationTimes.settlement,
    retentionExpiresAt,
  });
  if (settlementDecision !== "settle")
    fail(`${f.fixture_id}: lifecycle settlement decision ${settlementDecision}`);
  if (typeof assertion.signature !== "string" || !assertion.payload)
    fail(`${f.fixture_id}: admission embedded assertion`);
  if (
    f.lifecycle.release_digest !== f.release.release_digest ||
    payload.consumer_context.admission_fence !== f.lifecycle.admission_fence
  )
    fail(`${f.fixture_id}: admission lifecycle fence`);
  return true;
}
function consumeRetainedMaterializedMessage(
  f,
  message,
  publicKey,
  domain,
  historicalLifecycle,
  currentLifecycle,
  evaluationTime,
) {
  admitMaterializedMessage(f, message, publicKey, domain, { skipLifecycle: true });
  const lifecycleSchema = documents.get(
    "urn:simplyq:generic-webhook-trigger-v3:canvas_release_lifecycle@1",
  );
  validateSchema(
    historicalLifecycle,
    lifecycleSchema,
    "urn:simplyq:generic-webhook-trigger-v3:canvas_release_lifecycle@1",
    `${f.fixture_id}: historical lifecycle`,
  );
  validateSchema(
    currentLifecycle,
    lifecycleSchema,
    "urn:simplyq:generic-webhook-trigger-v3:canvas_release_lifecycle@1",
    `${f.fixture_id}: current lifecycle`,
  );
  if (historicalLifecycle.authority.signature !== lifecycleMac(f, historicalLifecycle))
    fail(`${f.fixture_id}: historical lifecycle authority`);
  if (currentLifecycle.authority.signature !== lifecycleMac(f, currentLifecycle))
    fail(`${f.fixture_id}: current lifecycle authority`);
  const payload = message.assertion?.payload;
  const signature = message.assertion?.signature;
  if (!payload || typeof signature !== "string")
    fail(`${f.fixture_id}: retained assertion shape`);
  const assertionBytes = Buffer.concat([
    Buffer.from(domain, "utf8"),
    Buffer.from(jcs(payload), "utf8"),
  ]);
  if (!verify(null, assertionBytes, publicKey, Buffer.from(signature, "base64url")))
    fail(`${f.fixture_id}: retained assertion signature`);
  if (
    message.release_digest !== payload.consumer_context.release_digest ||
    payload.consumer_context.release_digest !== historicalLifecycle.release_digest ||
    historicalLifecycle.release_digest !== currentLifecycle.release_digest ||
    payload.consumer_context.admission_fence !== historicalLifecycle.admission_fence
  )
    fail(`${f.fixture_id}: retained historical release/fence`);
  const retentionExpiresAt = Number(payload.times.retention_expires_at);
  const issuedAt = Number(payload.times.issued_at);
  const retainedDecision = lifecycleDecision({
    phase: "retained_consumption",
    authorityAuthenticated: true,
    retentionValid: retentionExpiresAt > evaluationTime,
    state: currentLifecycle.state,
    authorizationRevision: historicalLifecycle.authorization_revision,
    currentAuthorizationRevision: currentLifecycle.authorization_revision,
    arrivalFence: historicalLifecycle.admission_fence,
    retirementCutoff: currentLifecycle.retirement_cutoff,
    arrivalRelease: payload.consumer_context.release_digest,
    queuedRelease: message.release_digest,
    revokeAt: currentLifecycle.revoke_at,
    issuedAt,
    invalidatePrior: currentLifecycle.invalidate_prior,
    consumptionAuthorized: true,
    evaluationTime,
    retentionExpiresAt,
  });
  if (retainedDecision !== "consume_admitted_backlog")
    fail(`${f.fixture_id}: retained consumption decision ${retainedDecision}`);
  const settlementDecision = lifecycleDecision({
    phase: "settlement",
    authorityAuthenticated: true,
    retentionValid: retentionExpiresAt > evaluationTime,
    state: currentLifecycle.state,
    authorizationRevision: historicalLifecycle.authorization_revision,
    currentAuthorizationRevision: currentLifecycle.authorization_revision,
    arrivalFence: historicalLifecycle.admission_fence,
    retirementCutoff: currentLifecycle.retirement_cutoff,
    arrivalRelease: payload.consumer_context.release_digest,
    queuedRelease: message.release_digest,
    revokeAt: currentLifecycle.revoke_at,
    issuedAt,
    invalidatePrior: currentLifecycle.invalidate_prior,
    consumptionAuthorized: true,
    evaluationTime,
    retentionExpiresAt,
  });
  if (settlementDecision !== "settle")
    fail(`${f.fixture_id}: retained settlement decision ${settlementDecision}`);
  return true;
}
function validatePolicySemantics(policy, label) {
  const selectorIds = new Set();
  for (const selector of policy.selectors) {
    if (selectorIds.has(selector.id)) fail(`${label}: duplicate selector`);
    selectorIds.add(selector.id);
    if (
      selector.source === "body_pointer" &&
      (!("pointer" in selector) ||
        "header" in selector ||
        "verifier_field" in selector ||
        selector.integrity !== "authenticated_body" ||
        selector.authority !== "authenticated")
    )
      fail(`${label}: selector source conditional`);
    if (
      selector.source === "header" &&
      (!selector.header ||
        "pointer" in selector ||
        "verifier_field" in selector ||
        selector.integrity !== "untrusted_header" ||
        !["observed", "untrusted"].includes(selector.authority))
    )
      fail(`${label}: selector header conditional`);
    if (
      selector.source === "verifier" &&
      (!selector.verifier_field ||
        "pointer" in selector ||
        "header" in selector ||
        selector.integrity !== "verifier_derived" ||
        selector.authority !== "authenticated")
    )
      fail(`${label}: selector verifier conditional`);
  }
  for (const check of policy.checks) {
    if (!selectorIds.has(check.selector)) fail(`${label}: check selector`);
    if (check.operator === "equals" && !("value" in check))
      fail(`${label}: equals operand`);
    if (check.operator === "in" && !Array.isArray(check.values))
      fail(`${label}: in operand`);
  }
  if (
    (policy.mode === "production" &&
      policy.scheme === "manual_authenticated_v1") ||
    (policy.mode === "capture" && policy.scheme === "manual_authenticated_v1")
  )
    fail(`${label}: manual mode`);
}
const fixtureResults = [];
const fixtureIds = new Set();
validateSchema(
  json("fixtures/github.registration.recipe@1.json"),
  documents.get(
    "urn:simplyq:generic-webhook-trigger-v3:canvas_provider_registration_recipe@1",
  ),
  "urn:simplyq:generic-webhook-trigger-v3:canvas_provider_registration_recipe@1",
  "registration.recipe",
);
const registration = json("fixtures/github.registration.recipe@1.json");
if (
  registration.events.length === 0 ||
  registration.operations.inspect.kind !== "local_inspect" ||
  registration.operations.plan.kind !== "local_plan" ||
  registration.operations.plan.path.includes("/hooks/plan") ||
  registration.operations.create.path !==
    "https://api.github.com/repos/{owner}/{repo}/hooks" ||
  registration.operations.update.method !== "PATCH" ||
  registration.operations.list.method !== "GET" ||
  registration.operations.verify.method !== "GET" ||
  registration.operations.disable.method !== "PATCH" ||
  registration.operations.delete.method !== "DELETE"
)
  fail("registration lifecycle mapping");
const recipeContext = {
  recipe: { events: registration.events },
  endpoint: {
    url: "https://hooks.example.test/herald/v3",
    secret: "whsec_fixture",
  },
};
const setRecipeTarget = (target, value, output) => {
  const parts = target.split(".");
  let node = output;
  for (const part of parts.slice(0, -1)) node = node[part] ??= {};
  node[parts.at(-1)] = value;
};
const recipeSource = (source) => {
  if (source === "recipe.events") return recipeContext.recipe.events;
  if (source === "endpoint.url") return recipeContext.endpoint.url;
  if (source === "endpoint.secret") return recipeContext.endpoint.secret;
  fail(`unknown recipe mapping source ${source}`);
};
const executeRecipeBody = (operation) => {
  const output = {};
  for (const item of operation.body) {
    if (item.kind === "mapping") setRecipeTarget(item.target, recipeSource(item.source), output);
    else if (item.kind === "literal") setRecipeTarget(item.target, item.value, output);
    else fail("unknown recipe body operation");
  }
  return output;
};
const resolveRecipeExpected = (value) => {
  if (value === "{{endpoint.url}}") return recipeContext.endpoint.url;
  if (value === "{{recipe.events}}") return recipeContext.recipe.events;
  return value;
};
const executeRecipeCapture = (operation, response) => {
  const captured = {};
  for (const item of operation.capture) {
    const value = resolvePointer(response, item.source);
    if (value === MISSING) return MISSING;
    captured[item.target] = value;
  }
  return captured;
};
const verifyRecipeResponse = (operation, response) => {
  for (const predicate of operation.response.predicates) {
    const value = resolvePointer(response, predicate.pointer);
    if (predicate.operator === "present") {
      if (value === MISSING || value === null) return false;
    } else if (predicate.operator === "equals") {
      if (value === MISSING || !jsonEqual(value, resolveRecipeExpected(predicate.value))) return false;
    } else if (predicate.operator === "in") {
      if (value === MISSING || !predicate.values.some((item) => jsonEqual(item, value))) return false;
    }
  }
  return true;
};
const createBody = executeRecipeBody(registration.operations.create);
if (
  JSON.stringify(createBody.events) !== JSON.stringify(registration.events) ||
  createBody.config?.url !== recipeContext.endpoint.url ||
  createBody.config?.secret !== recipeContext.endpoint.secret ||
  createBody.config?.content_type !== "json" ||
  registration.operations.create.content_type !== "json" ||
  registration.operations.create.capture[0]?.source !== "/id" ||
  registration.operations.create.capture[0]?.target !== "hook_id"
)
  fail("registration create mapping");
const verifyPredicates = registration.operations.verify.response.predicates;
if (
  JSON.stringify(verifyPredicates) !==
  JSON.stringify([
    { pointer: "/config/url", operator: "equals", value: "{{endpoint.url}}" },
    { pointer: "/events", operator: "equals", value: "{{recipe.events}}" },
    { pointer: "/events", operator: "in", values: [["issues", "pull_request"]] },
    { pointer: "/config/content_type", operator: "equals", value: "json" },
    { pointer: "/active", operator: "equals", value: true },
  ])
)
  fail("registration exact verification predicates");
const registrationVectors = json("vectors/registration-vectors.json");
for (const vector of registrationVectors.valid) {
  const operation = registration.operations[vector.operation];
  if (!operation || !verifyRecipeResponse(operation, vector.response))
    fail(`registration response ${vector.operation}`);
  if (vector.operation === "create" || vector.operation === "list") {
    const captured = executeRecipeCapture(operation, vector.response);
    if (captured === MISSING || captured.hook_id !== 123456)
      fail(`registration hook capture ${vector.operation}`);
  }
}
for (const vector of registrationVectors.negative) {
  const operation = registration.operations[vector.operation];
  const valid = registrationVectors.valid.find((item) => item.operation === vector.operation);
  const response = structuredClone(valid.response);
  if (vector.mutation === "wrong_url") response.config.url = "https://hooks.example.test/wrong";
  if (vector.mutation === "wrong_events") response.events = ["push"];
  if (vector.mutation === "wrong_content_type") response.config.content_type = "form";
  if (vector.mutation === "wrong_active") response.active = false;
  if (vector.mutation === "wrong_active_type") response.active = 1;
  if (vector.mutation === "wrong_nested_events_type") response.events = ["issues", true];
  if (vector.mutation === "missing_hook_id") delete response.id;
  if (verifyRecipeResponse(operation, response)) fail(`registration negative accepted ${vector.mutation}`);
  if (vector.mutation === "missing_hook_id" && executeRecipeCapture(operation, response) !== MISSING)
    fail("registration missing hook capture accepted");
}
if (
  !jsonEqual({ outer: [{ b: 2, a: 1 }] }, { outer: [{ a: 1, b: 2 }] }) ||
  !jsonEqual(1, 1.0) ||
  jsonEqual(true, 1)
)
  fail("cross-language JSON equality probes");
for (const fixtureName of fixtureNames) {
  const f = json(fixtureName);
  if (fixtureIds.has(f.fixture_id))
    fail(`duplicate fixture id ${f.fixture_id}`);
  fixtureIds.add(f.fixture_id);
  validatePolicySemantics(f.policy, f.fixture_id);
  if (
    new Set(f.output_contract.fields.map((field) => field.id)).size !==
      f.output_contract.fields.length ||
    new Set(f.binding.input_map.map((field) => field.input_id)).size !==
      f.binding.input_map.length ||
    f.binding.input_map.some((field) => field === null)
  )
    fail(`${f.fixture_id}: output/binding shape`);
  const body = decodeB64url(f.raw_request.body_base64);
  const bodyObject = strictJson(body.toString("utf8"));
  validateSchema(
    f.policy,
    documents.get(
      "urn:simplyq:generic-webhook-trigger-v3:herald_ingress_policy@1",
    ),
    "urn:simplyq:generic-webhook-trigger-v3:herald_ingress_policy@1",
    `${f.fixture_id}.policy`,
  );
  validateSchema(
    f.manifest,
    documents.get(
      "urn:simplyq:generic-webhook-trigger-v3:canvas_trigger_manifest@1",
    ),
    "urn:simplyq:generic-webhook-trigger-v3:canvas_trigger_manifest@1",
    `${f.fixture_id}.manifest`,
  );
  validateSchema(
    f.release,
    documents.get(
      "urn:simplyq:generic-webhook-trigger-v3:canvas_release_and_binding@1",
    ),
    "urn:simplyq:generic-webhook-trigger-v3:canvas_release_and_binding@1",
    `${f.fixture_id}.release`,
  );
  validateSchema(
    f.binding,
    documents.get(
      "urn:simplyq:generic-webhook-trigger-v3:canvas_release_and_binding@1",
    ),
    "urn:simplyq:generic-webhook-trigger-v3:canvas_release_and_binding@1",
    `${f.fixture_id}.binding`,
  );
  validateSchema(
    f.lifecycle,
    documents.get(
      "urn:simplyq:generic-webhook-trigger-v3:canvas_release_lifecycle@1",
    ),
    "urn:simplyq:generic-webhook-trigger-v3:canvas_release_lifecycle@1",
    `${f.fixture_id}.lifecycle`,
  );
  validateSchema(
    f.expected.envelope,
    documents.get("urn:simplyq:generic-webhook-trigger-v3:herald_envelope@1"),
    "urn:simplyq:generic-webhook-trigger-v3:herald_envelope@1",
    `${f.fixture_id}.envelope`,
  );
  validateSchema(
    f.expected.assertion,
    documents.get(
      "urn:simplyq:generic-webhook-trigger-v3:herald_ingress_assertion@2",
    ),
    "urn:simplyq:generic-webhook-trigger-v3:herald_ingress_assertion@2",
    `${f.fixture_id}.assertion`,
  );
  validateSchema(
    f.expected.message,
    documents.get("urn:simplyq:generic-webhook-trigger-v3:herald_message@3"),
    "urn:simplyq:generic-webhook-trigger-v3:herald_message@3",
    `${f.fixture_id}.message`,
  );
  admitMaterializedMessage(f, f.expected.message, publicKey, canonical.domain);
  const arrivalFence = f.lifecycle.admission_fence;
  const currentFence = arrivalFence + 1;
  const historicalLifecycle = structuredClone(f.lifecycle);
  historicalLifecycle.state = "published";
  historicalLifecycle.admission_fence = arrivalFence;
  historicalLifecycle.authorization_revision = arrivalFence;
  historicalLifecycle.retirement_cutoff = currentFence;
  historicalLifecycle.retired_at = null;
  historicalLifecycle.authority.revision = arrivalFence;
  historicalLifecycle.authority.signature = lifecycleMac(f, historicalLifecycle);
  const currentLifecycle = structuredClone(f.lifecycle);
  currentLifecycle.state = "retired";
  currentLifecycle.admission_fence = currentFence;
  currentLifecycle.authorization_revision = currentFence;
  currentLifecycle.retirement_cutoff = currentFence;
  currentLifecycle.retired_at = String(f.evaluation_times.retained_consumption);
  currentLifecycle.authority.revision = currentFence;
  currentLifecycle.authority.signature = lifecycleMac(f, currentLifecycle);
  consumeRetainedMaterializedMessage(
    f,
    f.expected.message,
    publicKey,
    canonical.domain,
    historicalLifecycle,
    currentLifecycle,
    f.evaluation_times.retained_consumption,
  );
  const expectRetainedReject = (id, mutateMessage = () => {}, mutateLifecycle = () => {}, evaluationTime = f.evaluation_times.retained_consumption) => {
    const candidateMessage = structuredClone(f.expected.message);
    const candidateLifecycle = structuredClone(currentLifecycle);
    mutateMessage(candidateMessage);
    mutateLifecycle(candidateLifecycle);
    candidateLifecycle.authority.signature = lifecycleMac(f, candidateLifecycle);
    let rejected = false;
    try {
      consumeRetainedMaterializedMessage(f, candidateMessage, publicKey, canonical.domain, historicalLifecycle, candidateLifecycle, evaluationTime);
    } catch {
      rejected = true;
    }
    if (!rejected) fail(`${f.fixture_id}: retained negative accepted ${id}`);
  };
  expectRetainedReject("body-integrity", (message) => {
    const body = Buffer.from(message.body, "base64url");
    body[0] ^= 1;
    message.body = body.toString("base64url");
  });
  expectRetainedReject("headers-integrity", (message) => {
    message.headers["x-github-event"] = ["issues-edited"];
  });
  expectRetainedReject("outer-workflow-id", (message) => {
    message.consumer_context.workflow_id = "wf_other";
  });
  expectRetainedReject("outer-q-endpoint-id", (message) => {
    message.q.endpoint_id = "end_other";
  });
  expectRetainedReject("outer-claims-digest", (message) => {
    message.claims_digest = "sha256:" + "0".repeat(64);
  });
  expectRetainedReject("compromise-invalidate-prior", undefined, (lifecycle) => {
    lifecycle.revoke_at = String(Number(f.expected.assertion_payload.times.issued_at) + 1);
    lifecycle.invalidate_prior = true;
  });
  expectRetainedReject("quarantined", undefined, (lifecycle) => {
    lifecycle.state = "quarantined";
  });
  expectRetainedReject("release-mismatch", (message) => {
    message.release_digest = "sha256:" + "0".repeat(64);
  });
  expectRetainedReject("retention-expired", undefined, undefined, Number(f.expected.assertion_payload.times.retention_expires_at));
  const derivedClaims = f.policy.selectors.map((selector) => ({
    id: selector.id,
    type: selector.type,
    value:
      selector.source === "body_pointer"
        ? atPointer(bodyObject, selector.pointer)
        : null,
    integrity: selector.integrity,
    authority: selector.authority,
  }));
  equal(
    derivedClaims,
    f.expected.claims,
    `${f.fixture_id}: claims derived from raw body`,
  );
  const claimMap = new Map(derivedClaims.map((claim) => [claim.id, claim]));
  if (
    !evaluateDeclarative(
      bodyObject,
      f.manifest.semantic_identity.constraints.all,
    )
  )
    fail(`${f.fixture_id}: declarative semantic constraints`);
  const derivedOutput = Object.fromEntries(
    f.binding.input_map.map((mapping) => [
      mapping.input_id,
      claimMap.get(mapping.claim_id).value,
    ]),
  );
  equal(derivedOutput, f.expected.output, `${f.fixture_id}: normalized output`);
  equal(
    f.expected.workflow_inputs.inputs,
    derivedOutput,
    `${f.fixture_id}: workflow inputs`,
  );
  for (const selector of f.policy.selectors) {
    const claim = claimMap.get(selector.id);
    if (selector.required && claim.value === null)
      fail(`${f.fixture_id}: missing required claim ${selector.id}`);
    if (selector.type === "boolean" && typeof claim.value !== "boolean")
      fail(`${f.fixture_id}: boolean claim type`);
    if (selector.type === "string" && typeof claim.value !== "string")
      fail(`${f.fixture_id}: string claim type`);
    if (
      selector.type === "uint64" &&
      (!Number.isSafeInteger(claim.value) || claim.value < 0)
    )
      fail(`${f.fixture_id}: uint64 claim type`);
  }
  for (const check of f.policy.checks) {
    const value = claimMap.get(check.selector)?.value;
    if (check.operator === "present" && (value === undefined || value === null))
      fail(`${f.fixture_id}: failed present check`);
    if (
      check.operator === "equals" &&
      !jsonEqual(value, check.value)
    )
      fail(`${f.fixture_id}: failed equals check`);
    if (
      check.operator === "in" &&
      !check.values.some(
        (item) => jsonEqual(item, value),
      )
    )
      fail(`${f.fixture_id}: failed in check`);
  }
  const bodyDigest = digestBytes(body);
  const headersDigest = digest(f.raw_request.headers);
  if (
    bodyDigest !== f.expected.assertion_payload.transport.body_sha256 ||
    body.length !== f.expected.assertion_payload.transport.body_length
  )
    fail(`${f.fixture_id}: body`);
  if (headersDigest !== f.expected.headers_sha256)
    fail(`${f.fixture_id}: headers`);
  if (digest(f.policy) !== f.expected.policy_digest)
    fail(`${f.fixture_id}: policy digest`);
  const outputNoDigest = { ...f.output_contract };
  delete outputNoDigest.digest;
  if (digest(outputNoDigest) !== f.output_contract.digest)
    fail(`${f.fixture_id}: output digest`);
  if (
    f.manifest.transport.policy_digest !== f.expected.policy_digest ||
    f.manifest.output_contract.digest !== f.output_contract.digest
  )
    fail(`${f.fixture_id}: manifest references`);
  if (digest(f.manifest) !== f.release.manifest_digest)
    fail(`${f.fixture_id}: manifest digest`);
  if (
    digest(f.manifest.semantic_identity) !==
    f.release.semantic_definition_digest
  )
    fail(`${f.fixture_id}: semantic digest`);
  if (digest(f.workflow_document) !== f.release.workflow_digest)
    fail(`${f.fixture_id}: workflow digest`);
  const releaseNoDigest = { ...f.release };
  delete releaseNoDigest.release_digest;
  if (digest(releaseNoDigest) !== f.release.release_digest)
    fail(`${f.fixture_id}: release digest`);
  if (
    f.binding.release_digest !== f.release.release_digest ||
    f.binding.workflow_digest !== f.release.workflow_digest
  )
    fail(`${f.fixture_id}: binding references`);
  const expectedTransport =
    "trn_" +
    hex(
      Buffer.from(
        jcs({
          q: f.q,
          body_sha256: bodyDigest,
          replay_generation: 0,
          manual_nonce_or_null: null,
        }),
      ),
    );
  const expectedMessage =
    "msg_" +
    hex(
      Buffer.from(
        jcs({ transport_id: expectedTransport, body_sha256: bodyDigest }),
      ),
    );
  if (
    f.expected.transport_id !== expectedTransport ||
    f.expected.message_id !== expectedMessage ||
    f.expected.fingerprint !== `fp_${bodyDigest.slice(7)}`
  )
    fail(`${f.fixture_id}: transport identity`);
  const signatureHeader = f.raw_request.headers["x-hub-signature-256"][0];
  const expectedHmac = createHmac("sha256", f.non_production_test_secret)
    .update(body)
    .digest("hex");
  if (signatureHeader !== `sha256=${expectedHmac}`)
    fail(`${f.fixture_id}: github HMAC`);
  if (
    f.raw_request.headers["x-github-event"] &&
    f.expected.claims.some((claim) => claim.id.includes("event"))
  )
    fail(`${f.fixture_id}: authenticated event header claim`);
  equal(
    f.expected.claims,
    f.expected.assertion_payload.claims,
    `${f.fixture_id}: claims`,
  );
  if (digest(f.expected.claims) !== f.expected.claims_digest)
    fail(`${f.fixture_id}: claims digest`);
  const payload = f.expected.assertion_payload;
  const semanticValues = f.manifest.semantic_identity.parts.map(
    (id) => claimMap.get(id).value,
  );
  const expectedFact = `fact_${hex(Buffer.from(jcs({ semantic_definition_digest: f.release.semantic_definition_digest, values: semanticValues })))}`;
  const expectedDispatch = `dsp_${hex(Buffer.from(jcs({ semantic_fact_id: expectedFact, authorization_scope_id: f.manifest.authorization_scope_id, replay_generation: payload.transport.replay_generation })))}`;
  if (
    f.expected.identity.semantic_definition_digest !==
      f.release.semantic_definition_digest ||
    f.expected.identity.semantic_fact_id !== expectedFact ||
    f.expected.identity.dispatch_id !== expectedDispatch
  )
    fail(`${f.fixture_id}: semantic/dispatch identity`);
  if (
    payload.consumer_context.authorization_scope_id !==
      f.manifest.authorization_scope_id ||
    "semantic_fact_id" in payload.consumer_context ||
    "dispatch_id" in payload.consumer_context
  )
    fail(`${f.fixture_id}: Herald signed post-verification identity`);
  const assertionBytes = Buffer.concat([
    Buffer.from(canonical.domain, "utf8"),
    Buffer.from(jcs(payload), "utf8"),
  ]);
  if (
    !verify(
      null,
      assertionBytes,
      publicKey,
      Buffer.from(f.expected.assertion_signature, "base64url"),
    )
  )
    fail(`${f.fixture_id}: assertion signature`);
  const message = f.expected.message;
  equal(
    message.assertion,
    f.expected.assertion,
    `${f.fixture_id}: message assertion equality`,
  );
  equal(
    message.consumer_context,
    payload.consumer_context,
    `${f.fixture_id}: message context equality`,
  );
  equal(
    f.expected.envelope.consumer_context,
    payload.consumer_context,
    `${f.fixture_id}: envelope context equality`,
  );
  if (
    message.q.incarnation !== f.q.incarnation ||
    f.expected.envelope.q.incarnation !== f.q.incarnation
  )
    fail(`${f.fixture_id}: Q/incarnation equality`);
  if (
    message.body_sha256 !== payload.transport.body_sha256 ||
    f.expected.envelope.body_sha256 !== payload.transport.body_sha256
  )
    fail(`${f.fixture_id}: assertion body digest equality`);
  if (
    f.lifecycle.state !== "published" ||
    f.lifecycle.release_digest !== f.release.release_digest
  )
    fail(`${f.fixture_id}: arrival lifecycle fence`);
  const mutations = [
    [
      "corrupt-body",
      () => {
        const candidate = structuredClone(message);
        const corrupt = Buffer.from(body);
        corrupt[0] ^= 1;
        candidate.body = corrupt.toString("base64url");
        return [f, candidate];
      },
    ],
    [
      "valid-base64-empty-object",
      () => {
        const candidate = structuredClone(message);
        candidate.body = Buffer.from("{}").toString("base64url");
        return [f, candidate];
      },
    ],
    [
      "corrupt-q",
      () => {
        const candidate = structuredClone(message);
        candidate.q.incarnation = "corrupt-incarnation";
        return [f, candidate];
      },
    ],
    [
      "corrupt-customer-id",
      () => {
        const candidate = structuredClone(message);
        candidate.q.customer_id = "corrupt-customer";
        return [f, candidate];
      },
    ],
    [
      "corrupt-assertion-body-digest",
      () => {
        const candidate = structuredClone(message);
        candidate.assertion.payload.transport.body_sha256 =
          "sha256:" + "0".repeat(64);
        return [f, candidate];
      },
    ],
    [
      "corrupt-ed25519",
      () => {
        const candidate = structuredClone(message);
        const corrupted = Buffer.from(
          candidate.assertion.signature,
          "base64url",
        );
        corrupted[0] ^= 1;
        candidate.assertion.signature = corrupted.toString("base64url");
        return [f, candidate];
      },
    ],
    [
      "corrupt-claims",
      () => {
        const candidate = structuredClone(message);
        candidate.claims = [];
        candidate.assertion.payload.claims = [];
        return [f, candidate];
      },
    ],
    [
      "corrupt-headers",
      () => {
        const candidate = structuredClone(message);
        candidate.headers = {};
        return [f, candidate];
      },
    ],
    [
      "corrupt-body-length",
      () => {
        const candidate = structuredClone(message);
        candidate.body_length += 1;
        return [f, candidate];
      },
    ],
    [
      "corrupt-policy",
      () => {
        const candidate = structuredClone(message);
        candidate.policy_digest = "sha256:" + "0".repeat(64);
        return [f, candidate];
      },
    ],
    [
      "corrupt-release",
      () => {
        const candidate = structuredClone(message);
        candidate.release_digest = "sha256:" + "0".repeat(64);
        return [f, candidate];
      },
    ],
    [
      "corrupt-lifecycle-fence",
      () => {
        const altered = structuredClone(f);
        altered.lifecycle.admission_fence = 5;
        return [altered, message];
      },
    ],
    [
      "corrupt-assertion-kid",
      () => {
        const candidate = structuredClone(message);
        candidate.assertion.kid = "hak_other";
        return [f, candidate];
      },
    ],
    [
      "corrupt-assertion-key-version",
      () => {
        const altered = structuredClone(f);
        altered.assertion_key.key_version = "99";
        return [altered, message];
      },
    ],
    [
      "corrupt-assertion-ring-revision",
      () => {
        const altered = structuredClone(f);
        altered.assertion_key.ring_revision = "99";
        return [altered, message];
      },
    ],
    [
      "corrupt-received-at",
      () => {
        const candidate = structuredClone(message);
        candidate.received_at += 1;
        return [f, candidate];
      },
    ],
    [
      "corrupt-retention",
      () => {
        const candidate = structuredClone(message);
        candidate.retention_expires_at -= 1;
        return [f, candidate];
      },
    ],
    [
      "reversed-received-verified",
      () => {
        const candidate = structuredClone(message);
        candidate.assertion.payload.times.verified_at =
          candidate.assertion.payload.times.received_at - 1 + "";
        return [f, candidate];
      },
    ],
    [
      "reversed-verified-issued",
      () => {
        const candidate = structuredClone(message);
        candidate.assertion.payload.times.issued_at =
          candidate.assertion.payload.times.verified_at - 1 + "";
        return [f, candidate];
      },
    ],
    [
      "expiry-before-issued",
      () => {
        const candidate = structuredClone(message);
        candidate.assertion.payload.times.expires_at =
          candidate.assertion.payload.times.issued_at - 1 + "";
        return [f, candidate];
      },
    ],
    [
      "retention-before-expiry",
      () => {
        const candidate = structuredClone(message);
        candidate.assertion.payload.times.retention_expires_at =
          candidate.assertion.payload.times.expires_at - 1 + "";
        return [f, candidate];
      },
    ],
    ...[
      ["workflow-id", "workflow_id", "wrong_workflow"],
      ["workflow-version", "workflow_version", 99],
      ["workflow-digest", "workflow_digest", `sha256:${"0".repeat(64)}`],
      ["trigger-id", "trigger_id", "trg_other"],
      ["binding-id", "binding_id", "bnd_other"],
      ["binding-revision", "binding_revision", 99],
      [
        "output-contract-digest",
        "output_contract_digest",
        `sha256:${"0".repeat(64)}`,
      ],
    ].map(([name, field, value]) => [
      `corrupt-${name}`,
      () => {
        const altered = structuredClone(f);
        altered.release[field] = value;
        return [altered, message];
      },
    ]),
    [
      "corrupt-workflow-target",
      () => {
        const altered = structuredClone(f);
        altered.expected.workflow_inputs.workflow_id = "wrong_workflow";
        return [altered, message];
      },
    ],
    [
      "corrupt-binding-map",
      () => {
        const altered = structuredClone(f);
        altered.binding.input_map[0].claim_id = "c_wrong";
        return [altered, message];
      },
    ],
  ];
  for (const [mutation, makeCandidate] of mutations) {
    const [candidateFixture, candidateMessage] = makeCandidate();
    let rejected = false;
    try {
      admitMaterializedMessage(
        candidateFixture,
        candidateMessage,
        publicKey,
        canonical.domain,
      );
    } catch {
      rejected = true;
    }
    if (!rejected) fail(`${f.fixture_id}: mutation probe accepted ${mutation}`);
  }
  fixtureResults.push(f);
}
if (
  fixtureResults[0].policy.scheme !== "github_hmac_sha256_v1" ||
  fixtureResults[1].policy.scheme !== "github_hmac_sha256_v1" ||
  fixtureResults[0].policy.required_headers[0].name !==
    fixtureResults[1].policy.required_headers[0].name
)
  fail("GitHub policies diverge in verifier structure");
if (
  fixtureResults[0].manifest.event_key === fixtureResults[1].manifest.event_key
)
  fail("issue/PR manifests not independent");
const positives = json("vectors/verifier-positive.json");
for (const name of ["stripe", "standard_webhooks", "manual_test"]) {
  const vector = positives[name];
  const body = decodeB64url(vector.body_base64url);
  if (digestBytes(body) !== vector.expected_body_sha256)
    fail(`${name}: body digest`);
}
const stripe = positives.stripe;
const stripeBody = decodeB64url(stripe.body_base64url);
if (
  stripe.headers["Stripe-Signature"][0] !==
  `t=${stripe.timestamp},v1=${createHmac("sha256", stripe.secret_utf8).update(`${stripe.timestamp}.${stripeBody.toString()}`).digest("hex")}`
)
  fail("Stripe vector");
const standard = positives.standard_webhooks;
const standardBody = decodeB64url(standard.body_base64url);
const standardSecret = Buffer.from(standard.secret_ascii.slice(6), "base64");
const standardSig = createHmac("sha256", standardSecret)
  .update(
    `${standard.webhook_id}.${standard.timestamp}.${standardBody.toString()}`,
  )
  .digest("base64");
if (standard.headers["webhook-signature"][0] !== `v1,${standardSig}`)
  fail("Standard Webhooks vector");
const manual = positives.manual_test;
const manualBody = decodeB64url(manual.body_base64url);
const manualSig = createHmac("sha256", manual.secret_utf8)
  .update(`${manual.timestamp}.${manual.nonce}.${manualBody.toString()}`)
  .digest("hex");
if (manual.headers["X-Herald-Test-Signature"][0] !== `hmac-sha256=${manualSig}`)
  fail("manual vector");
const knownNegativeKinds = new Set([
  "assertion_body_digest",
  "ed25519",
  "strict_json",
  "strict_json_accept",
  "pointer",
  "headers",
  "jcs",
  "number",
  "numeric_token",
  "base64url",
  "timestamp",
  "integrity",
  "policy",
  "standard_webhooks_signature",
  "key_state",
  "namespace",
]);
for (const negative of json("vectors/negative.json")) {
  if (!knownNegativeKinds.has(negative.kind))
    fail(`unknown negative case kind ${negative.kind}`);
  if (negative.kind === "assertion_body_digest") {
    const mutated = decodeB64url(negative.body_base64url);
    mutated[mutated.length - 1] ^= 1;
    if (
      digestBytes(mutated) ===
      digestBytes(decodeB64url(negative.body_base64url))
    )
      fail(negative.id);
  }
  if (negative.kind === "ed25519") {
    const corrupted = Buffer.from(negative.signature, "base64url");
    corrupted[0] ^= 1;
    if (verify(null, signed, publicKey, corrupted)) fail(negative.id);
  }
  if (
    negative.kind === "jcs" &&
    jcs(negative.value) !== negative.expected_canonical
  )
    fail(negative.id);
  if (
    negative.kind === "strict_json" &&
    negative.expected === "duplicate_json_key"
  ) {
    let rejected = false;
    try {
      strictJson(negative.raw);
    } catch {
      rejected = true;
    }
    if (!rejected) fail(negative.id);
  }
  if (
    negative.kind === "strict_json" &&
    negative.expected === "invalid_unicode"
  ) {
    let rejected = false;
    try {
      jcs(strictJson(negative.raw));
    } catch {
      rejected = true;
    }
    if (!rejected) fail(negative.id);
  }
  if (
    negative.kind === "strict_json" &&
    negative.expected === "invalid_json_whitespace"
  ) {
    let rejected = false;
    try {
      strictJson(negative.raw);
    } catch {
      rejected = true;
    }
    if (!rejected) fail(negative.id);
  }
  if (negative.kind === "strict_json_accept" && negative.expected === "accept")
    strictJson(negative.raw);
  if (negative.kind === "pointer") {
    let rejected = false;
    try {
      atPointer({}, negative.value);
    } catch {
      rejected = true;
    }
    if (!rejected) fail(negative.id);
  }
  if (negative.kind === "number") {
    const value = JSON.parse(negative.raw);
    if (Number.isSafeInteger(value)) fail(negative.id);
  }
  if (
    negative.kind === "numeric_token" &&
    /^-?(?:0|[1-9][0-9]*)$/.test(negative.raw)
  )
    fail(negative.id);
  if (
    negative.kind === "base64url" &&
    (() => {
      try {
        decodeB64url(negative.value);
        return false;
      } catch {
        return true;
      }
    })() !== true
  )
    fail(negative.id);
  if (negative.kind === "headers") {
    const names = negative.headers.map(([name]) => name.toLowerCase());
    if (new Set(names).size === names.length) fail(negative.id);
  }
  if (
    negative.kind === "integrity" &&
    !(
      negative.integrity === "unsigned" &&
      negative.authority === "authenticated"
    )
  )
    fail(negative.id);
  if (
    negative.kind === "policy" &&
    negative.expected === "manual_mode_forbidden" &&
    !(
      (negative.mode === "production" || negative.mode === "capture") &&
      negative.scheme === "manual_authenticated_v1"
    )
  )
    fail(negative.id);
  if (
    negative.kind === "standard_webhooks_signature" &&
    !negative.value.startsWith("v1a,")
  )
    fail(negative.id);
  if (
    negative.kind === "key_state" &&
    negative.id === "staged-assertion-key" &&
    negative.state !== "staged"
  )
    fail(negative.id);
  if (
    negative.kind === "key_state" &&
    negative.id === "retiring-key-boundary" &&
    negative.issued_at < negative.retire_at
  )
    fail(negative.id);
  if (
    negative.kind === "namespace" &&
    negative.expected === "accept_restart" &&
    !(
      negative.marker?.protocol === 3 &&
      negative.marker.storage_schema === 8 &&
      negative.keys.length > 0
    )
  )
    fail(negative.id);
  if (
    negative.kind === "namespace" &&
    negative.expected === "reject_nonempty_unmarked" &&
    !(negative.marker === null && negative.keys.length > 0)
  )
    fail(negative.id);
  if (
    negative.kind === "namespace" &&
    negative.expected === "reject_wrong_marker" &&
    !(negative.marker?.protocol !== 3 || negative.marker?.storage_schema !== 8)
  )
    fail(negative.id);
  if (
    negative.kind === "timestamp" &&
    negative.expected === "accept" &&
    negative.now - negative.issued_at > negative.max_age_seconds
  )
    fail(negative.id);
  if (
    negative.kind === "timestamp" &&
    negative.expected === "expired_assertion" &&
    negative.now - negative.issued_at <= negative.max_age_seconds
  )
    fail(negative.id);
  if (
    negative.kind === "timestamp" &&
    negative.expected === "future_timestamp" &&
    negative.issued_at - negative.now <= negative.future_skew_seconds
  )
    fail(negative.id);
}
const identityVectors = json("vectors/identity-vectors.json");
const identityCases = new Map(
  identityVectors.cases.map((item) => [item.id, item]),
);
for (const item of identityVectors.cases) {
  const fact = `fact_${hex(Buffer.from(jcs({ semantic_definition_digest: item.semantic_definition_digest, values: item.values })))}`;
  const dispatch = `dsp_${hex(Buffer.from(jcs({ semantic_fact_id: fact, authorization_scope_id: item.authorization_scope_id, replay_generation: item.replay_generation })))}`;
  if (item.semantic_fact_id !== fact || item.dispatch_id !== dispatch)
    fail(`identity vector ${item.id}`);
}
for (const [name, leftId, rightId, expected] of identityVectors.relations) {
  const left = identityCases.get(leftId);
  const right = identityCases.get(rightId);
  if (!left || !right) fail(`identity relation ${name}: unknown case`);
  const sameFact = left.semantic_fact_id === right.semantic_fact_id;
  const sameDispatch = left.dispatch_id === right.dispatch_id;
  if (expected === "same_fact_and_dispatch" && (!sameFact || !sameDispatch))
    fail(`identity relation ${name}`);
  if (
    expected === "same_fact_different_dispatch" &&
    (!sameFact || sameDispatch)
  )
    fail(`identity relation ${name}`);
  if (expected === "different_fact_and_dispatch" && (sameFact || sameDispatch))
    fail(`identity relation ${name}`);
}
const policyVectors = json("vectors/policy-manifest-vectors.json");
const evaluateDefinition = (body, config) =>
  evaluateDeclarative(body, config.all) ? "accept" : "reject";
for (const vector of policyVectors.negative)
  if (
    evaluateDefinition(
      vector.body,
      policyVectors.configurations[vector.definition],
    ) !== (vector.expected === "accept" ? "accept" : "reject")
  )
    fail(`policy vector ${vector.id}`);
const lifecycleVectors = json("vectors/lifecycle-vectors.json");
const lifecycleVectorDecision = (vector) =>
  lifecycleDecision({
    phase: vector.phase,
    authorityAuthenticated: vector.authority_authenticated !== false,
    retentionValid: vector.retention_valid !== false,
    state: vector.state ?? "published",
    authorizationRevision:
      vector.authorization_revision ?? vector.arrival_fence ?? 1,
    currentAuthorizationRevision:
      vector.current_authorization_revision ?? vector.admission_fence ?? 1,
    arrivalFence: vector.arrival_fence ?? 0,
    retirementCutoff:
      vector.retirement_cutoff ?? vector.admission_fence ?? 0,
    arrivalRelease: vector.arrival_release,
    queuedRelease: vector.queued_release,
    revokeAt: vector.revoke_at,
    issuedAt: vector.issued_at ?? 0,
    invalidatePrior: vector.invalidate_prior ?? false,
    consumptionAuthorized: vector.consumption_authorized,
    evaluationTime: vector.evaluation_time ?? 0,
    retentionExpiresAt: vector.retention_expires_at ?? Number.MAX_SAFE_INTEGER,
  });
for (const vector of lifecycleVectors.cases) {
  const result = lifecycleVectorDecision(vector);
  if (result !== vector.expected) fail(`lifecycle vector ${vector.id}`);
}
const api = json("api-shapes@1.json");
const routeIds = new Set(api.routes.map((route) => route.id));
if (
  api.routes.length < 10 ||
  api.routes.some(
    (route) =>
      !/^\/v3\//.test(route.path) ||
      !route.request_schema.required ||
      !route.response_schema.required ||
      !route.status.success,
  )
)
  fail("API route catalog");
if (
  ![
    "activate",
    "assertion_key_generate",
    "assertion_key_install",
    "secret_recover",
    "poll",
    "lease",
    "settle",
    "heartbeat",
    "preview",
    "test",
    "check",
  ].every((id) => routeIds.has(id))
)
  fail("API route mapping");
if (
  api.errors.etag_mismatch !== 412 ||
  api.errors.idempotency_conflict !== 409 ||
  api.errors.secret_consumed !== 409
)
  fail("API error mapping");
const apiFixtures = json("fixtures/api.routes@1.json");
for (const fixture of apiFixtures.valid) {
  const route = api.routes.find((item) => item.id === fixture.route_id);
  if (!route) fail(`API fixture route ${fixture.route_id}`);
  validateSchema(
    fixture.request,
    route.request_schema,
    "api",
    `api.${fixture.route_id}.request`,
  );
  validateSchema(
    fixture.response,
    route.response_schema,
    "api",
    `api.${fixture.route_id}.response`,
  );
}
for (const fixture of apiFixtures.negative) {
  const route = api.routes.find((item) => item.id === fixture.route_id);
  const request = apiFixtures.valid.find(
    (item) => item.route_id === fixture.route_id,
  ).request;
  const candidate = structuredClone(request);
  delete candidate[fixture.field];
  let rejected = false;
  try {
    validateSchema(
      candidate,
      route.request_schema,
      "api",
      `api.${fixture.route_id}.negative`,
    );
  } catch {
    rejected = true;
  }
  if (!rejected) fail(`API negative accepted ${fixture.route_id}`);
}
const mutationSpec = json("vectors/mutation-probes.json");
if (
  JSON.stringify(mutationSpec.probes) !==
  JSON.stringify([
    "body",
    "q.incarnation",
    "assertion.transport.body_sha256",
    "assertion.signature",
    "assertion.claims",
    "message.release_digest",
    "lifecycle.admission_fence",
    "assertion.kid",
    "assertion.key_version",
    "assertion.ring_revision",
    "message.received_at",
    "message.retention_expires_at",
    "times.received_at<=verified_at",
    "times.verified_at<=issued_at",
    "times.issued_at<=expires_at",
    "times.expires_at<=retention_expires_at",
    "consumer_context.workflow_id",
    "consumer_context.workflow_version",
    "consumer_context.workflow_digest",
    "consumer_context.trigger_id",
    "consumer_context.binding_id",
    "consumer_context.binding_revision",
    "consumer_context.output_contract_digest",
    "workflow_inputs.workflow_id",
    "binding.input_map",
  ])
)
  fail("mutation probe catalog");
console.log(
  `contract validation passed: ${files.length} JSON files, ${fixtureNames.length} complete fixtures, JCS/Ed25519, HMAC recipes, refs, and negative vectors`,
);
