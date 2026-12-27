# Generic Webhook Trigger Protocol v3

Status: normative L0 contract. This specification freezes the cross-repository
boundary; it does not claim runtime implementation or provider acceptance.

## 1. Scope and ownership

Herald HTTP v3 is a breaking protocol from HTTP v2. Storage is fresh-only
`herald.v3.storage.v8`. Herald owns raw-byte authentication, bounded
declarative claim extraction/checks, encryption, transport deduplication,
leases, settlement, and generic Ed25519 assertions. Herald MUST NOT interpret
provider event names, workflow semantics, or registration intent.

Agent Canvas owns immutable trigger manifests/releases, semantic matching and
typed extraction, workflow bindings, author/edit/diff/preview/publish/check/
evidence/quarantine operations, and provider registration recipes. Authored
policies and manifests are declarative and bounded: no arbitrary code, regex,
network calls, unrestricted JSONPath, Lua, WASM, or JS.

The wire carries an opaque release digest and a signed execution context.
Herald stores and signs that context but never resolves a release. Canvas
accepts claims only when their signed integrity and source authorization match
the active binding.

## 2. Versioning, namespace, and deterministic primitives

- HTTP protocol identifier: `herald-http@3`.
- Redis marker: `herald.v3.storage.v8`, integer schema `8`, key prefix `v3:`.
- A restart is valid only when `v3:service` exists with exactly protocol 3,
  storage 8, marker state `active`, and the required v8 inventory. A fresh
  start is valid only when the namespace is completely empty. A namespace with
  legacy keys, a missing marker plus any v3 key, an incomplete marker, or a
  wrong marker is rejected; v3 MUST NOT upgrade or read v2/v7 data.
- JSON canonicalization is RFC 8785 JCS over UTF-8. Object keys sort by UTF-16
  code units. Duplicate keys, unpaired UTF-16 surrogates, non-finite numbers,
  and unsafe JSON integers are rejected before canonicalization.
- Digests are lowercase `sha256:` followed by 64 hexadecimal characters.
- Signed decimal values are canonical ASCII decimal strings: zero is `0`, all
  other values have no leading zero. JSON integers are permitted only through
  `2^53-1`; `int64`, `uint64`, and timestamps outside that range are strings.
- Base64url wire values are unpadded and canonical. Standard Webhooks
  signature candidates use ordinary padded base64, not base64url.
- Default limits are body 1 MiB, retained headers 64 KiB, 64 headers, 32
  claims, 32 checks, pointer depth 16, body depth 32, body nodes 4096,
  candidate signatures 8, selector output 8 KiB, queue depth 10,000 messages,
  queue bytes 1 GiB, and evaluation work 50,000 primitive operations.

## 3. Pointer, selectors, checks, and integrity

The accepted pointer grammar is:

```text
pointer = *( "/" segment )
segment = *( unescaped / "~0" / "~1" )
unescaped = %x00-2E / %x30-7D / %x7F-10FFFF except "/" and "~"
```

The empty pointer is allowed only for a whole-body selector. `/repository/id`
and `/pull_request/id` are valid. `/-`, `/*`, recursive descent, predicates,
array slices, URI fragments, and malformed escapes are forbidden. A selector
has exactly one `source`:

- `body_pointer`: bounded JSON pointer against the authenticated raw body;
- `header`: lower-case header name, always `untrusted_header` unless the
  verifier itself emits a value;
- `verifier`: a closed verifier-derived value such as `signature_valid`,
  `scheme`, `key_id`, `key_version`, or `provider_timestamp`.

Checks are only `equals`, `in`, and `present`, with at most 32 checks and 64
members per `in`. Conversions are exact: no trimming, locale conversion,
coercion, exponent notation, fractional-to-integer conversion, or lossy
Unicode normalization. Allowed types are `string`, `boolean`, `int64`,
`uint64`, `decimal`, `timestamp`, `bytes_base64url`, and bounded scalar arrays.

Integrity labels are closed: `authenticated_body`, `verifier_derived`,
`transport_observed`, `untrusted_header`, and `unsigned`. Only the first two
may have `authority: authenticated`; the latter three are `observed` or
`untrusted`. The validator rejects authority escalation.

## 4. `herald_ingress_policy@1`

The exact schema is `herald_ingress_policy@1.schema.json`. Policy fields are
opaque to Herald apart from the verifier scheme and bounded selectors. A
policy cannot contain an event key, provider action, workflow target, or
semantic identity.

```json
{
  "object": "herald_ingress_policy",
  "version": 1,
  "policy_id": "hip_fixture_github",
  "revision": 1,
  "mode": "production",
  "scheme": "github_hmac_sha256_v1",
  "verifier_version": 1,
  "secret_ref": "secret://fixture/github",
  "secret_encoding": "raw",
  "max_body_bytes": 1048576,
  "required_headers": [
    {
      "name": "x-hub-signature-256",
      "multiplicity": "exactly_one",
      "role": "signature"
    }
  ],
  "selectors": [
    {
      "id": "c1",
      "source": "body_pointer",
      "pointer": "/action",
      "type": "string",
      "required": true,
      "integrity": "authenticated_body",
      "authority": "authenticated"
    }
  ],
  "checks": []
}
```

### Exact verifier recipes

- GitHub HMAC: require exactly one physical, case-insensitive
  `X-Hub-Signature-256`; value is exactly lowercase `sha256=` plus 64 lowercase
  hex digits. The secret is raw bytes. Sign exactly the raw body with HMAC-
  SHA-256. `X-GitHub-Event`, `X-GitHub-Delivery`, and every other header are
  untrusted hints and MUST NOT grant authority. There is one signature
  candidate.
- Stripe: require exactly one `Stripe-Signature` field after rejecting
  case-insensitive duplicate physical fields. Split on commas with no empty
  components; parse exactly one `t=<canonical decimal>`, one or more `v1=`
  lowercase-hex candidates, and optional `v0=` lowercase-hex items. Duplicate
  `t` or duplicate candidate values fail closed; unknown components fail
  closed. Sign ASCII `t`, one byte `.`, then the exact body with HMAC-SHA-256.
  The secret is raw UTF-8 bytes. At most 8 v1 candidates are examined.
- Standard Webhooks: require exactly one each of `webhook-id`,
  `webhook-timestamp`, and `webhook-signature`, rejecting case-insensitive
  duplicates. The timestamp is canonical decimal. Sign ASCII id, `.`, ASCII
  timestamp, `.`, exact body. Split the signature on ASCII spaces; each
  candidate is exactly `v1,` plus ordinary padded base64. At most 8 candidates
  are examined. `v1a` is explicitly unsupported and fails with
  `unsupported_signature_version`. The stored secret is ASCII `whsec_` plus
  a canonical padded standard-base64 payload; the prefix is removed and the
  payload decoded exactly once.
- Manual test: only `mode: manual_test`; require singleton
  `X-Herald-Test-Mode: 1`, `X-Herald-Test-Timestamp`,
  `X-Herald-Test-Nonce`, and `X-Herald-Test-Signature`. The signature is
  exactly `hmac-sha256=` plus lowercase hex. Sign ASCII timestamp, `.`, nonce,
  `.`, exact body with HMAC-SHA-256 and raw secret bytes. Timestamp age,
  nonce length/ASCII grammar, and nonce uniqueness are bounded. Production
  activation rejects this scheme regardless of a valid signature.

Provider ingress freshness is separate from assertion-key freshness and queue
retention: scheme timestamps are checked at ingress only, with a default
300-second age and 30-second future skew.

## 5. Signed assertion `herald_ingress_assertion@2`

The exact schema is `herald_ingress_assertion@2.schema.json`. The outer
assertion signs JCS bytes of `payload` with the exact domain bytes
`herald.ingress-assertion.v2` followed by one NUL byte (hex
`686572616c642e696e67726573732d617373657274696f6e2e763200`). The signed
payload includes all execution-relevant admission context:

```json
{
  "object": "herald_ingress_assertion_payload",
  "version": 2,
  "alg": "Ed25519",
  "kid": "hak_fixture",
  "key_version": "7",
  "ring_revision": "12",
  "mode": "production",
  "audience": "end_fixture",
  "q": {
    "service_instance_id": "svc_fixture",
    "customer_id": "cus_fixture",
    "endpoint_id": "end_fixture",
    "incarnation": "inc_fixture"
  },
  "policy": { "digest": "sha256:...", "revision": 1 },
  "registry_revision": "9",
  "security_revision": "4",
  "auth": {
    "scheme": "github_hmac_sha256_v1",
    "verifier_version": "1",
    "key_id": "prov_fixture",
    "key_version": "1"
  },
  "transport": {
    "transport_id": "trn_...",
    "message_id": "msg_...",
    "body_sha256": "sha256:...",
    "body_length": 155,
    "headers_sha256": "sha256:..."
  },
  "consumer_context": {
    "source_id": "src_...",
    "source_revision": 3,
    "release_id": "rel_...",
    "release_digest": "sha256:...",
    "workflow_id": "wf_...",
    "workflow_version": 4,
    "workflow_digest": "sha256:...",
    "trigger_id": "trg_...",
    "binding_id": "bnd_...",
    "binding_revision": 2,
    "output_contract_digest": "sha256:...",
    "semantic_definition_digest": "sha256:...",
    "authorization_scope_id": "scope_..."
  },
  "claims": [
    {
      "id": "c1",
      "type": "string",
      "value": "opened",
      "integrity": "authenticated_body",
      "authority": "authenticated"
    }
  ],
  "claims_digest": "sha256:...",
  "times": {
    "received_at": "1735689600",
    "verified_at": "1735689600",
    "issued_at": "1735689600",
    "provider_timestamp": null,
    "expires_at": "1767225600",
    "retention_expires_at": "1767225600"
  }
}
```

`expires_at` and `retention_expires_at` cover the retained evidence horizon,
not five minutes. A queued message remains verifiable through retention even
when provider freshness has elapsed. Assertion-key metadata is cached for at
most 60 seconds. Rotation keeps `active` and `retiring` keys overlapping;
retiring keys verify assertions issued before `retire_at`. A normal revocation
permits historical `verify_only` validation when the key was valid at issue;
compromise revocation can set `invalidate_prior: true`. `verify_only` rings
never admit new ingress and are retained through the evidence horizon.

Timestamp order is `received_at <= verified_at <= issued_at <= expires_at <=
retention_expires_at`. The first two values describe ingress processing, while
the latter three bound assertion validity and retained evidence; all five are
checked against the materialized message before admission.

The verifier rejects ring mismatch, stale key-status metadata, unknown key,
invalid signature, Q/audience mismatch, context mismatch, digest mismatch,
and a message whose assertion evidence horizon is past retention. It does not
reject a legitimate queued backlog merely because five minutes elapsed.

## 6. Envelope, message, identity, and durability

`herald_envelope@1.schema.json` is the encrypted-at-rest record. It contains
Q, transport/message IDs, body/header digests and lengths, ciphertext, nonce,
key version, policy digest, and the signed assertion context. Secrets and
plaintext bodies never appear outside authenticated encryption.

`herald_message@3.schema.json` is the consumer wire object. It contains the
raw body as canonical unpadded base64url, lower-case header names with arrays
of values, the assertion, signed claims/context, lease metadata, and retention
expiry. Header values are never folded.

Transport identity is deterministic:

```text
fingerprint = fp_ + SHA256(raw_body)
transport_id = trn_ + SHA256(JCS({q, body_sha256, replay_generation, manual_nonce_or_null}))
message_id = msg_ + SHA256(JCS({transport_id, body_sha256}))
```

For production provider ingress `replay_generation` is `0` and the nonce is
null. Exact same Q/body is transport-deduplicated for at least the maximum of
queue and evidence retention. Same transport ID with different bytes is a
collision and is quarantined. An explicit Canvas replay increments
`replay_generation` and creates a distinct local dispatch identity; provider
delivery headers are never dedup authority.

Q and source authorization are scoped together: the signed static
`consumer_context`
must match the endpoint's active CAS authorization, source ID/revision,
release, binding, and workflow digest. A deleted/recreated endpoint has a new
incarnation and cannot collide with the old queue.

Herald signs only static authorization context; it never evaluates a manifest
or emits a semantic fact/dispatch identity. After verification, Canvas derives
the two semantic values. Semantic identity has two deliberately separate values.
definition is
`semantic_definition_digest = SHA256(JCS({"namespace":N,"version":V,"parts":[claim ids in manifest order],"constraints":C}))`.
For an admitted request, the fact is
`semantic_fact_id = fact_ + SHA256(JCS({semantic_definition_digest,authenticated claim values in manifest order}))`.
`semantic_fact_id` is data identity, not release identity: ordinary workflow
edits, policy/key rotation, and endpoint incarnation changes do not change it
when the authenticated fact is unchanged. Dispatch identity is
`dispatch_id = dsp_ + SHA256(JCS({semantic_fact_id,authorization_scope_id,replay_generation}))`.
`authorization_scope_id` is a stable Canvas binding scope and is not a release
digest, binding revision, key version, or endpoint incarnation. Retries and
key rotation therefore remain idempotent; a different fact, authorization
scope, or explicit replay generation is distinct.

Redis MUST be standalone with `appendonly yes`, `appendfsync always`, and
`maxmemory-policy noeviction`. Queue leases use fenced epochs, explicit
ack/retry/quarantine settlement, durable receipt history, and no keyspace-
notification dependency. Agent Canvas MUST enable SQLite WAL and
`PRAGMA synchronous=FULL` before ACK. ACK uncertainty is durable and never
re-dispatches a committed admission.

## 7. Atomic release-at-arrival protocol

Canvas MUST persist the immutable release, manifest, output contract,
semantic-identity definition, source revision, workflow version/digest, and
binding before activation. It then CAS-activates the exact `release_digest`
and complete `consumer_context` in Herald using `If-Match` and an idempotency
key. Herald returns the new authorization ETag. Only that CAS-active digest is
used for subsequent ingress.

At arrival Herald reads the active authorization atomically, authenticates the
raw request, and signs that exact release/context digest in the assertion.
Canvas compares the complete signed context—not a selected subset—with the
envelope and its source authorization: source/revision, release/id/digest,
workflow id/version/digest, trigger id, binding id/revision, output and
semantic digests, authorization scope, and admission fence. The outer
assertion `kid` MUST equal the signed payload key ID. There is no
timestamp-based release lookup and no “latest” fallback. A missing, stale, or
ambiguous CAS authorization fails closed.

Immediately before enqueue, the common lifecycle decision atomically compares
the signed authorization revision/fence with the current lifecycle authority.
The same decision is invoked again at settlement: normal retirement permits an
already-authorized retained backlog item, while compromise revocation rejects
prior assertions when `invalidate_prior` is true and all subsequent assertions
at or after `revoke_at`. Retention expiry rejects either path.

## 8. Canvas manifests, releases, and bindings

`canvas_trigger_manifest@1.schema.json` separates `format_version` from
`content_manifest_version`. The manifest includes trigger ID, event key,
Herald endpoint/policy digest, bounded checks/selectors, output-contract
reference, semantic-identity reference, provider recipe reference, and source
authorization metadata.

`canvas_release_and_binding@1.schema.json` requires immutable release ID,
manifest/output/semantic digests, source ID/revision, workflow ID/version/
digest, trigger ID, binding ID/revision, author, creation/publish metadata,
and the exact active state. Releases are immutable after publication.

`release_digest` covers only immutable content: manifest digest, output
contract digest, semantic-definition digest, source/workflow content, trigger,
and binding scope. Lifecycle metadata (`published_at`, `retired_at`, active /
retired / quarantined state, admission fence, and revocation reason) is stored
in a separate signed lifecycle record and is never rewritten into an existing
release. Editing creates a new release; retirement preserves every queued old
release and its evidence horizon. Security revocation is explicit and scoped:
`revoke_at` stops new admission at the arrival fence, while
`invalidate_prior: true` additionally invalidates historical assertions issued
before that time. Arrival authorization and consumption authorization are
separate checks; a message admitted before an activation change may be
consumed only if the final lease/settlement fence still authorizes its signed
release. The lifecycle record names its authority and revision and carries an
authenticated authority MAC. Admission, normal-retirement backlog
consumption, key revocation, and final settlement all use the same
fence/history decision: arrival at or beyond the current fence is rejected,
while an already-admitted retained message remains consumable after normal
retirement unless compromise invalidation or retention expiry applies.

The built-in GitHub issue fixture is intentionally narrow: source `src_github`,
repository `7001` with `/repository/archived` false, action `opened`, an issue
object present with positive numeric `id`, `archived` false and `state` `open`,
and no top-level or nested `pull_request` marker. The pull-request fixture is a
separate configuration-only manifest under the same Herald policy shape. Wrong
repositories, archived repositories, unrelated actions, missing fields,
zero/non-numeric IDs, PR-shaped issue payloads, and wrong scalar types are
negative admission cases.

## 9. API, schema, and validator conformance

`api-shapes@1.json` is an executable route catalog, not illustrative prose.
Every route has a request schema, response schema, required idempotency key,
CAS/ETag rule, and error set. Activation carries the complete static
`consumer_context` object as well as its digest selectors; it is the exact
context later signed by Herald. Poll data items are typed message projections,
key-ring booleans/timestamps use their declared scalar types, heartbeat
extensions are bounded nonnegative integers, and preview/check/test use real
manifest, output-contract, semantic-definition, byte, and header objects.
Activation selects the exact policy digest and
revision, mode, audience, credential reference, source revision, release
digest, and authorization scope; a timestamp or “latest” selector is invalid.
Assertion-key generation returns a private-key reference only, while public
installation accepts a complete historical-ring record with current revision,
revocation state, issue/retire times, and 60-second metadata freshness. One-time
secret recovery is returned once and later calls fail with `secret_consumed`.
Idempotency precedence is: same key and same canonical request returns the
original response; same key and different request returns
`idempotency_conflict`; stale `If-Match` returns `etag_mismatch` before any
mutation.

Both supplied validators must parse duplicate keys strictly using only JSON
whitespace (`SP`, `TAB`, `LF`, `CR`), validate every
materialized envelope/assertion/message against the published schemas, derive
claims/check results from raw bytes, compare every signed and materialized
field, execute every negative-case kind, and reject unknown kinds. Mutation
probes deliberately corrupt body bytes, Q/incarnation, body digest, assertion
signature, claims, release, and lifecycle fields and must fail in both
languages.

Canvas resolves a release by the signed CAS context captured at arrival. It
never selects a release by event timestamp. A binding edit creates a new
binding revision or release and cannot retarget a committed inbox record.

## 9. APIs and exact mutation semantics

Herald routes are `/admin/v3`, `/v3/ingest`, and `/v3/endpoints`; Canvas routes
are `/api/workflows/external-triggers/definitions`, `/versions`, `/releases`,
`/sources`, `/bindings`, `/preview`, `/test`, `/check`, `/evidence`,
`/quarantines`, and `/operations`. Exact bounded JSON shapes for activation,
key installation, polling, leases, settlement, preview/test, and one-time
secret recovery are in `api-shapes@1.json`.

Every mutation requires a UUID `Idempotency-Key`. Idempotency scope is
`(authority, method, canonical_path, key, canonical_request_digest)` and
retention is at least the longest queue/evidence retention. The server parses
strictly, canonicalizes the request with JCS, and hashes that canonical form:
raw-byte differences that canonicalize identically are the same request.
Replay before CAS returns the stored result for the same canonical request;
otherwise it returns `409 idempotency_conflict`. Existing resources require a
strong `If-Match`: missing is `428 precondition_required`, stale is
`412 etag_mismatch`, and an already-used idempotency key with a new CAS token
remains `409`.

Activation is two-phase: Canvas release persistence, then Herald CAS
activation. Key installation is staged, one-time secret recovery is an
explicit operation whose response is never replayed, and uncertain create
results are resolved through `GET /operations/{operation_id}` before retry.

## 10. Lifecycle, failures, preview, test, evidence, and quarantine

Definitions move `draft -> checked`; versions become immutable; releases move
`draft -> published -> retired` or `draft -> quarantined`; sources move
`prepared -> active -> disabled`; bindings move `draft -> active -> retired`.
Unknown versions, invalid assertions, collisions, malformed/over-limit bodies,
and failed checks are quarantined with bounded diagnostics. Transient storage
or network failures remain unacknowledged.

Preview is pure and accepts bounded sample bytes. Test uses only authenticated
manual-test mode, never production queues, and emits
`provider_acceptance: false`. Fixtures, mocks, and simulations are never
provider acceptance evidence. Only an identified real third-party run may set
`provider_acceptance: true`.

## 11. Provider registration recipes

`canvas_provider_registration_recipe@1.schema.json` versions the recipe and
requires bounded local `inspect`/`plan` operations followed by real GitHub REST
create/list/update/delete routes. Each operation carries bounded URL, auth,
content type, headers, literal-or-mapped JSON body fields, response status,
capture targets, and verification predicates. The create body maps events from
the recipe and writes the literal `config.content_type: "json"`; its response
captures the hook ID. Verification compares the exact URL, event list, JSON
content type, and active state. Provider API credentials are Canvas secret
references; recipe actions do not run in Herald.

All declarative `equals` and `in` predicates use shared JSON semantic equality:
object key order is ignored, arrays remain ordered, JSON numbers such as `1`
and `1.0` compare equal, and booleans never compare equal to numbers (`true` is
not `1`). Implementations must apply this rule recursively.

The GitHub, Stripe, Standard Webhooks, and manual recipes use the exact
verifier recipes in section 4. GitHub issue and pull-request manifests differ
in authenticated body selectors and Canvas semantics only; no authenticated
event-name header is present.

## 12. Shared executable contract data

`fixtures/` contains complete issue and pull-request policy, manifest, output
contract, release, binding, request, signed assertion, and message fixtures.
`vectors/verifier-positive.json` contains positive Stripe, Standard Webhooks,
and manual-test vectors. `vectors/canonical.json` contains the actual-NUL
JCS/Ed25519 vector. `vectors/negative.json` contains executable checks for
tampering, duplicate JSON keys/headers, UTF-16 ordering, invalid Unicode,
unsafe integer boundaries, canonical base64, timestamp boundaries, authority
escalation, unsupported `v1a`, and v8 restart/fresh namespace behavior.

Run both independent validators from this directory:

```sh
python3 validate_contract.py
node validate_contract.mjs
```

Both validators resolve every `$id`/`$ref` from the local directory only and
must produce the same pass/fail result. The validators are test tools only;
their fixtures contain explicitly marked non-production test secrets.
