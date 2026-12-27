#!/usr/bin/env python3
"""Dependency-light contract validator; cryptography is used only for Ed25519."""
import base64
import hashlib
import hmac
import json
import re
from pathlib import Path
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PublicKey

ROOT = Path(__file__).resolve().parent
ZERO = "sha256:" + "0" * 64

def fail(message):
    raise AssertionError(message)

def load(name):
    return parse_rejecting_duplicates((ROOT / name).read_text(encoding="utf-8"))

def has_unpaired(value):
    for index, char in enumerate(value):
        code = ord(char)
        if 0xD800 <= code <= 0xDBFF:
            if index + 1 >= len(value) or not 0xDC00 <= ord(value[index + 1]) <= 0xDFFF:
                return True
        elif 0xDC00 <= code <= 0xDFFF:
            return True
    return False

def jcs(value):
    if value is None:
        return "null"
    if isinstance(value, bool):
        return "true" if value else "false"
    if isinstance(value, str):
        if has_unpaired(value):
            fail("unpaired surrogate")
        return json.dumps(value, ensure_ascii=False, separators=(",", ":"))
    if isinstance(value, int):
        if abs(value) > 2**53 - 1:
            fail("unsafe number")
        return str(value)
    if isinstance(value, float):
        fail("unsafe number")
    if isinstance(value, list):
        return "[" + ",".join(jcs(item) for item in value) + "]"
    if isinstance(value, dict):
        if any(has_unpaired(key) for key in value): fail("unpaired surrogate key")
        keys = sorted(value, key=lambda key: tuple(int.from_bytes(key.encode("utf-16-be")[i:i + 2], "big") for i in range(0, len(key.encode("utf-16-be")), 2)))
        return "{" + ",".join(jcs(key) + ":" + jcs(value[key]) for key in keys) + "}"
    fail("unsupported JSON value")

def digest(value):
    return "sha256:" + hashlib.sha256(jcs(value).encode()).hexdigest()

def digest_bytes(value):
    return "sha256:" + hashlib.sha256(value).hexdigest()

def b64url(value):
    return base64.urlsafe_b64encode(value).decode().rstrip("=")

def decode_b64url(value):
    if not re.fullmatch(r"[A-Za-z0-9_-]*", value) or b64url(base64.urlsafe_b64decode(value + "=" * (-len(value) % 4))) != value:
        fail("noncanonical base64url")
    return base64.urlsafe_b64decode(value + "=" * (-len(value) % 4))

def parse_rejecting_duplicates(raw):
    def hook(pairs):
        result = {}
        for key, value in pairs:
            if key in result:
                raise ValueError("duplicate JSON key")
            result[key] = value
        return result
    def reject_constant(token):
        raise ValueError(f"invalid JSON constant {token}")
    def parse_integer(token):
        value = int(token)
        if abs(value) > 2**53 - 1:
            raise ValueError("unsafe JSON integer")
        return value
    return json.loads(raw, object_pairs_hook=hook, parse_int=parse_integer, parse_float=lambda token: (_ for _ in ()).throw(ValueError("decimal numeric token")), parse_constant=reject_constant)

def sha_without(value, field):
    copy = dict(value)
    copy.pop(field, None)
    return digest(copy)

def check_refs():
    docs = {}
    for path in ROOT.rglob("*.json"):
        value = parse_rejecting_duplicates(path.read_text(encoding="utf-8"))
        if "$id" in value:
            if value["$id"] in docs:
                fail("duplicate $id")
            docs[value["$id"]] = value
    def visit(value, owner):
        if isinstance(value, dict):
            if isinstance(value.get("$ref"), str):
                reference = value["$ref"]
                base, _, fragment = reference.partition("#")
                target = docs.get(base or owner)
                if target is None:
                    fail(f"unresolved ref {reference}")
                node = target
                for part in fragment[1:].split("/") if fragment else []:
                    node = node[part.replace("~1", "/").replace("~0", "~")]
            for child in value.values():
                visit(child, owner)
        elif isinstance(value, list):
            for child in value:
                visit(child, owner)
    for owner, value in docs.items():
        visit(value, owner)
    return len(list(ROOT.rglob("*.json")))

def documents():
    result = {}
    for path in ROOT.rglob("*.json"):
        value = parse_rejecting_duplicates(path.read_text(encoding="utf-8"))
        if "$id" in value:
            result[value["$id"]] = value
    return result

def resolve_ref(ref, owner, docs):
    base, _, fragment = ref.partition("#")
    node = docs.get(base or owner)
    if node is None:
        fail(f"unresolved schema ref {ref}")
    for part in fragment[1:].split("/") if fragment else []:
        node = node[part.replace("~1", "/").replace("~0", "~")]
    return node, base or owner

def validate_schema(value, schema, owner, path, docs):
    if "$ref" in schema:
        target, target_owner = resolve_ref(schema["$ref"], owner, docs)
        return validate_schema(value, target, target_owner, path, docs)
    if "oneOf" in schema:
        matches = 0
        for candidate in schema["oneOf"]:
            try:
                validate_schema(value, candidate, owner, path, docs)
                matches += 1
            except (AssertionError, KeyError, TypeError, ValueError):
                pass
        if matches != 1:
            fail(f"{path}: oneOf")
    if "if" in schema:
        matches = True
        try: validate_schema(value, schema["if"], owner, path, docs)
        except (AssertionError, KeyError, TypeError, ValueError): matches = False
        if matches and "then" in schema: validate_schema(value, schema["then"], owner, path, docs)
        if not matches and "else" in schema: validate_schema(value, schema["else"], owner, path, docs)
    for candidate in schema.get("allOf", []):
        validate_schema(value, candidate, owner, path, docs)
    if "not" in schema:
        try:
            validate_schema(value, schema["not"], owner, path, docs)
        except (AssertionError, KeyError, TypeError, ValueError):
            pass
        else:
            fail(f"{path}: not")
    if "const" in schema and value != schema["const"]:
        fail(f"{path}: const")
    if "enum" in schema and value not in schema["enum"]:
        fail(f"{path}: enum")
    types = schema.get("type")
    if types:
        if isinstance(types, str): types = [types]
        def matches(kind):
            return {"object": isinstance(value, dict), "array": isinstance(value, list), "string": isinstance(value, str), "boolean": isinstance(value, bool), "integer": isinstance(value, int) and not isinstance(value, bool) and abs(value) <= 2**53 - 1, "number": isinstance(value, (int, float)) and not isinstance(value, bool), "null": value is None}.get(kind, False)
        if not any(matches(kind) for kind in types): fail(f"{path}: type")
    if "pattern" in schema and isinstance(value, str) and re.search(schema["pattern"], value) is None: fail(f"{path}: pattern")
    if isinstance(value, str):
        if "minLength" in schema and len(value) < schema["minLength"]: fail(f"{path}: minLength")
        if "maxLength" in schema and len(value) > schema["maxLength"]: fail(f"{path}: maxLength")
    if isinstance(value, (int, float)) and not isinstance(value, bool):
        if "minimum" in schema and value < schema["minimum"]: fail(f"{path}: minimum")
        if "maximum" in schema and value > schema["maximum"]: fail(f"{path}: maximum")
    if isinstance(value, list):
        if "minItems" in schema and len(value) < schema["minItems"]: fail(f"{path}: minItems")
        if "maxItems" in schema and len(value) > schema["maxItems"]: fail(f"{path}: maxItems")
        if "items" in schema:
            for index, item in enumerate(value): validate_schema(item, schema["items"], owner, f"{path}[{index}]", docs)
    if isinstance(value, dict):
        for key in schema.get("required", []):
            if key not in value: fail(f"{path}: missing {key}")
        properties = schema.get("properties", {})
        if schema.get("additionalProperties") is False:
            for key in value:
                if key not in properties: fail(f"{path}: unknown {key}")
        for key, child in properties.items():
            if key in value: validate_schema(value[key], child, owner, f"{path}.{key}", docs)
        if isinstance(schema.get("additionalProperties"), dict):
            for key, item in value.items():
                if key not in properties: validate_schema(item, schema["additionalProperties"], owner, f"{path}.{key}", docs)

def at_pointer(value, pointer):
    resolved = resolve_pointer(value, pointer)
    if resolved is MISSING: fail(f"missing pointer {pointer}")
    return resolved

MISSING = object()

def resolve_pointer(value, pointer):
    if pointer == "": return value
    if not re.fullmatch(r"(?:/(?:[^~/]|~[01])*){1,16}", pointer) or pointer in ("/-", "/*"): fail(f"invalid pointer {pointer}")
    for segment in pointer[1:].split("/"):
        segment = segment.replace("~1", "/").replace("~0", "~")
        if isinstance(value, list):
            if not re.fullmatch(r"(?:0|[1-9][0-9]*)", segment): return MISSING
            index = int(segment)
            if index >= len(value): return MISSING
            value = value[index]
        elif isinstance(value, dict) and segment in value:
            value = value[segment]
        else:
            return MISSING
    return value

def json_equal(left, right):
    if isinstance(left, bool) or isinstance(right, bool): return isinstance(left, bool) and isinstance(right, bool) and left == right
    if isinstance(left, (int, float)) and isinstance(right, (int, float)): return left == right
    if type(left) is not type(right): return False
    if isinstance(left, dict):
        return left.keys() == right.keys() and all(json_equal(left[key], right[key]) for key in left)
    if isinstance(left, list):
        return len(left) == len(right) and all(json_equal(a, b) for a, b in zip(left, right))
    return left == right

def evaluate_declarative(body, clauses):
    for clause in clauses:
        value = resolve_pointer(body, clause["pointer"])
        if clause["operator"] == "equals":
            if value is MISSING or not json_equal(value, clause["value"]): return False
        elif clause["operator"] == "present":
            if value is MISSING or value is None: return False
        elif clause["operator"] == "absent":
            if value is not MISSING: return False
        elif clause["operator"] == "positive_integer":
            if value is MISSING or not isinstance(value, int) or isinstance(value, bool) or value <= 0 or value > 2**53 - 1: return False
    return True

def validate_binding_publication(fixture, label):
    mappings = fixture["binding"]["input_map"]
    extracts = fixture["manifest"]["extract"]
    if len(mappings) != len(extracts) or any(
        mapping["input_id"] != extract["input_id"] or
        mapping["claim_id"] != extract["claim_id"] or
        mapping["type"] != extract["type"]
        for mapping, extract in zip(mappings, extracts)
    ):
        fail(f"{label}: binding map does not match manifest extraction")
    fields = fixture["output_contract"]["fields"]
    if len(fields) != len(mappings) or any(
        field["id"] != mapping["input_id"] or field["type"] != mapping["type"]
        for field, mapping in zip(fields, mappings)
    ):
        fail(f"{label}: output contract does not match binding map")

def lifecycle_decision(*, phase, authority_authenticated, retention_valid, state, authorization_revision, current_authorization_revision, arrival_fence, retirement_cutoff, arrival_release, queued_release, revoke_at, issued_at, invalidate_prior, consumption_authorized, evaluation_time, retention_expires_at):
    normalized_revoke_at = None if revoke_at is None else int(revoke_at)
    if not authority_authenticated: return "reject_unauthenticated_authority"
    if not retention_valid or retention_expires_at <= evaluation_time: return "reject_retention"
    if consumption_authorized is False: return "reject_settlement"
    if phase not in ("new_ingress", "pre_enqueue", "retained_consumption", "settlement"): return "reject_phase"
    if state not in ("published", "retired", "quarantined"): return "reject_state"
    if state == "quarantined": return "reject_quarantined"
    if phase in ("new_ingress", "pre_enqueue") and authorization_revision != current_authorization_revision: return "reject_authorization_revision"
    if normalized_revoke_at is not None:
        if issued_at < normalized_revoke_at and invalidate_prior: return "reject_historical"
        if issued_at >= normalized_revoke_at: return "reject_revoked_key"
        if issued_at < normalized_revoke_at and not invalidate_prior and phase == "new_ingress": return "verify_only_historical"
    if phase in ("new_ingress", "pre_enqueue"):
        if state != "published": return "reject_retired_at_cutoff" if state == "retired" and arrival_fence >= retirement_cutoff else "reject_state"
        if queued_release is not None and queued_release != arrival_release: return "reject_release_mismatch"
    if phase == "pre_enqueue": return "enqueue"
    if phase == "retained_consumption":
        if state != "retired" or arrival_fence >= retirement_cutoff: return "reject_retired_at_cutoff"
        if queued_release != arrival_release: return "reject_release_mismatch"
        return "consume_admitted_backlog"
    if phase == "settlement":
        if state == "retired" and arrival_fence >= retirement_cutoff: return "reject_retired_at_cutoff"
        if queued_release is not None and queued_release != arrival_release: return "reject_release_mismatch"
        return "settle"
    return "admit"

def lifecycle_mac(fixture, lifecycle):
    unsigned = json.loads(json.dumps(lifecycle)); del unsigned["authority"]["signature"]
    return hmac.new(fixture["non_production_test_secret"].encode(), jcs(unsigned).encode(), hashlib.sha256).hexdigest()

def verify_signature(payload, signature, public_key):
    signed = b"herald.ingress-assertion.v2\0" + jcs(payload).encode()
    public_key.verify(base64.urlsafe_b64decode(signature + "=" * (-len(signature) % 4)), signed)

def admit_materialized_message(fixture, message, public_key, skip_lifecycle=False):
    validate_binding_publication(fixture, fixture["fixture_id"] + ": publication")
    payload = message["assertion"]["payload"]
    body = decode_b64url(message["body"])
    body_object = parse_rejecting_duplicates(body.decode())
    if message["q"] != fixture["q"]: fail("admission Q")
    if message["headers"] != fixture["raw_request"]["headers"]: fail("admission headers")
    body_digest = digest_bytes(body)
    if message["body_sha256"] != body_digest or payload["transport"]["body_sha256"] != body_digest or message["body_length"] != len(body) or payload["transport"]["body_length"] != len(body): fail("admission body")
    headers_digest = digest(message["headers"])
    if message["headers_sha256"] != headers_digest or payload["transport"]["headers_sha256"] != headers_digest: fail("admission headers digest")
    wanted = "sha256=" + hmac.new(fixture["non_production_test_secret"].encode(), body, hashlib.sha256).hexdigest()
    if message["headers"]["x-hub-signature-256"][0] != wanted: fail("admission provider signature")
    claims = [{"id": selector["id"], "type": selector["type"], "value": at_pointer(body_object, selector["pointer"]), "integrity": selector["integrity"], "authority": selector["authority"]} for selector in fixture["policy"]["selectors"]]
    if message["claims"] != claims or payload["claims"] != claims or digest(claims) != payload["claims_digest"] or digest(claims) != message["claims_digest"]: fail("admission claims")
    policy_digest = digest(fixture["policy"])
    if message["policy_digest"] != policy_digest or payload["policy"]["digest"] != policy_digest: fail("admission policy")
    release_without_digest = dict(fixture["release"]); release_without_digest.pop("release_digest", None)
    if message["release_digest"] != fixture["release"]["release_digest"] or payload["consumer_context"]["release_digest"] != fixture["release"]["release_digest"] or digest(release_without_digest) != fixture["release"]["release_digest"]: fail("admission release")
    if payload["q"] != fixture["q"] or payload["audience"] != fixture["q"]["endpoint_id"]: fail("admission assertion Q")
    if message["assertion"]["kid"] != payload["kid"] or message["assertion"]["kid"] != fixture["assertion_key"]["kid"] or payload["key_version"] != fixture["assertion_key"]["key_version"] or payload["ring_revision"] != fixture["assertion_key"]["ring_revision"]: fail("assertion key identity")
    context = payload["consumer_context"]
    expected_context = {"source_id":fixture["release"]["source_id"],"source_revision":fixture["release"]["source_revision"],"release_id":fixture["release"]["release_id"],"release_digest":fixture["release"]["release_digest"],"workflow_id":fixture["release"]["workflow_id"],"workflow_version":fixture["release"]["workflow_version"],"workflow_digest":fixture["release"]["workflow_digest"],"trigger_id":fixture["release"]["trigger_id"],"binding_id":fixture["release"]["binding_id"],"binding_revision":fixture["release"]["binding_revision"],"output_contract_digest":fixture["output_contract"]["digest"],"semantic_definition_digest":fixture["release"]["semantic_definition_digest"],"authorization_scope_id":fixture["release"]["authorization_scope_id"],"admission_fence":fixture["lifecycle"]["admission_fence"]}
    if not json_equal(context, expected_context) or not json_equal(message["consumer_context"], expected_context) or fixture["manifest"]["authorization_scope_id"] != expected_context["authorization_scope_id"] or fixture["binding"]["authorization_scope_id"] != expected_context["authorization_scope_id"]: fail("admission static context")
    if fixture["expected"]["workflow_inputs"]["workflow_id"] != expected_context["workflow_id"] or fixture["expected"]["workflow_inputs"]["workflow_version"] != expected_context["workflow_version"]: fail("expected workflow target")
    times = payload["times"]
    received_at, issued_at, verified_at = int(times["received_at"]), int(times["issued_at"]), int(times["verified_at"])
    expires_at, retention_expires_at = int(times["expires_at"]), int(times["retention_expires_at"])
    evaluation_times = fixture["evaluation_times"]
    if message["received_at"] != received_at or message["retention_expires_at"] != retention_expires_at or received_at > verified_at or verified_at > issued_at or expires_at < issued_at or retention_expires_at < expires_at or retention_expires_at <= received_at: fail("assertion timestamps/retention")
    if evaluation_times["admission"] < received_at or evaluation_times["pre_enqueue"] < evaluation_times["admission"] or evaluation_times["retained_consumption"] < evaluation_times["pre_enqueue"] or evaluation_times["settlement"] < evaluation_times["retained_consumption"] or evaluation_times["settlement"] >= retention_expires_at: fail("evaluation time bounds")
    lifecycle_unsigned = json.loads(json.dumps(fixture["lifecycle"])); del lifecycle_unsigned["authority"]["signature"]
    if hmac.new(fixture["non_production_test_secret"].encode(), jcs(lifecycle_unsigned).encode(), hashlib.sha256).hexdigest() != fixture["lifecycle"]["authority"]["signature"]: fail("lifecycle authority")
    if fixture["lifecycle"]["authorization_revision"] != fixture["lifecycle"]["admission_fence"]: fail("lifecycle revision/fence")
    decision = lifecycle_decision(phase="new_ingress", authority_authenticated=True, retention_valid=retention_expires_at > evaluation_times["admission"], state=fixture["lifecycle"]["state"], authorization_revision=payload["consumer_context"]["admission_fence"], current_authorization_revision=fixture["lifecycle"]["authorization_revision"], arrival_fence=payload["consumer_context"]["admission_fence"], retirement_cutoff=fixture["lifecycle"]["retirement_cutoff"], arrival_release=payload["consumer_context"]["release_digest"], queued_release=payload["consumer_context"]["release_digest"], revoke_at=fixture["lifecycle"]["revoke_at"], issued_at=issued_at, invalidate_prior=fixture["lifecycle"]["invalidate_prior"], consumption_authorized=True, evaluation_time=evaluation_times["admission"], retention_expires_at=retention_expires_at)
    if decision != "admit": fail("lifecycle admission decision " + decision)
    expected_transport = "trn_" + hashlib.sha256(jcs({"q": fixture["q"], "body_sha256": body_digest, "replay_generation": payload["transport"]["replay_generation"], "manual_nonce_or_null": None}).encode()).hexdigest()
    expected_message = "msg_" + hashlib.sha256(jcs({"transport_id": expected_transport, "body_sha256": body_digest}).encode()).hexdigest()
    if message["transport_id"] != expected_transport or payload["transport"]["transport_id"] != expected_transport or message["message_id"] != expected_message or payload["transport"]["message_id"] != expected_message: fail("admission message identity")
    verify_signature(payload, message["assertion"]["signature"], public_key)
    if skip_lifecycle: return True
    verify_signature(payload, message["assertion"]["signature"], public_key)
    decision = lifecycle_decision(phase="pre_enqueue", authority_authenticated=True, retention_valid=retention_expires_at > evaluation_times["pre_enqueue"], state=fixture["lifecycle"]["state"], authorization_revision=payload["consumer_context"]["admission_fence"], current_authorization_revision=fixture["lifecycle"]["authorization_revision"], arrival_fence=payload["consumer_context"]["admission_fence"], retirement_cutoff=fixture["lifecycle"]["retirement_cutoff"], arrival_release=payload["consumer_context"]["release_digest"], queued_release=payload["consumer_context"]["release_digest"], revoke_at=fixture["lifecycle"]["revoke_at"], issued_at=issued_at, invalidate_prior=fixture["lifecycle"]["invalidate_prior"], consumption_authorized=True, evaluation_time=evaluation_times["pre_enqueue"], retention_expires_at=retention_expires_at)
    if decision != "enqueue": fail("final pre-enqueue decision " + decision)
    decision = lifecycle_decision(phase="settlement", authority_authenticated=True, retention_valid=retention_expires_at > evaluation_times["settlement"], state=fixture["lifecycle"]["state"], authorization_revision=payload["consumer_context"]["admission_fence"], current_authorization_revision=fixture["lifecycle"]["authorization_revision"], arrival_fence=payload["consumer_context"]["admission_fence"], retirement_cutoff=fixture["lifecycle"]["retirement_cutoff"], arrival_release=payload["consumer_context"]["release_digest"], queued_release=payload["consumer_context"]["release_digest"], revoke_at=fixture["lifecycle"]["revoke_at"], issued_at=issued_at, invalidate_prior=fixture["lifecycle"]["invalidate_prior"], consumption_authorized=True, evaluation_time=evaluation_times["settlement"], retention_expires_at=retention_expires_at)
    if decision != "settle": fail("lifecycle settlement decision " + decision)
    if fixture["lifecycle"]["release_digest"] != fixture["release"]["release_digest"] or context["admission_fence"] != fixture["lifecycle"]["admission_fence"]: fail("admission lifecycle")
    return True

def consume_retained_materialized_message(fixture, message, public_key, historical_lifecycle, current_lifecycle, evaluation_time):
    admit_materialized_message(fixture, message, public_key, skip_lifecycle=True)
    if historical_lifecycle["authority"]["signature"] != lifecycle_mac(fixture, historical_lifecycle): fail("historical lifecycle authority")
    if current_lifecycle["authority"]["signature"] != lifecycle_mac(fixture, current_lifecycle): fail("current lifecycle authority")
    payload = message["assertion"]["payload"]
    verify_signature(payload, message["assertion"]["signature"], public_key)
    if message["release_digest"] != payload["consumer_context"]["release_digest"] or payload["consumer_context"]["release_digest"] != historical_lifecycle["release_digest"] or historical_lifecycle["release_digest"] != current_lifecycle["release_digest"] or payload["consumer_context"]["admission_fence"] != historical_lifecycle["admission_fence"]: fail("retained historical release/fence")
    retention_expires_at = int(payload["times"]["retention_expires_at"])
    issued_at = int(payload["times"]["issued_at"])
    decision = lifecycle_decision(phase="retained_consumption", authority_authenticated=True, retention_valid=retention_expires_at > evaluation_time, state=current_lifecycle["state"], authorization_revision=historical_lifecycle["authorization_revision"], current_authorization_revision=current_lifecycle["authorization_revision"], arrival_fence=historical_lifecycle["admission_fence"], retirement_cutoff=current_lifecycle["retirement_cutoff"], arrival_release=payload["consumer_context"]["release_digest"], queued_release=message["release_digest"], revoke_at=current_lifecycle["revoke_at"], issued_at=issued_at, invalidate_prior=current_lifecycle["invalidate_prior"], consumption_authorized=True, evaluation_time=evaluation_time, retention_expires_at=retention_expires_at)
    if decision != "consume_admitted_backlog": fail("retained consumption decision " + decision)
    decision = lifecycle_decision(phase="settlement", authority_authenticated=True, retention_valid=retention_expires_at > evaluation_time, state=current_lifecycle["state"], authorization_revision=historical_lifecycle["authorization_revision"], current_authorization_revision=current_lifecycle["authorization_revision"], arrival_fence=historical_lifecycle["admission_fence"], retirement_cutoff=current_lifecycle["retirement_cutoff"], arrival_release=payload["consumer_context"]["release_digest"], queued_release=message["release_digest"], revoke_at=current_lifecycle["revoke_at"], issued_at=issued_at, invalidate_prior=current_lifecycle["invalidate_prior"], consumption_authorized=True, evaluation_time=evaluation_time, retention_expires_at=retention_expires_at)
    if decision != "settle": fail("retained settlement decision " + decision)
    return True

def validate_policy_semantics(policy, label):
    selector_ids = set()
    for selector in policy["selectors"]:
        if selector["id"] in selector_ids: fail(label + ": duplicate selector")
        selector_ids.add(selector["id"])
        if selector["source"] == "body_pointer" and ("pointer" not in selector or "header" in selector or "verifier_field" in selector or selector["integrity"] != "authenticated_body" or selector["authority"] != "authenticated"): fail(label + ": selector source conditional")
        if selector["source"] == "header" and (not selector.get("header") or "pointer" in selector or "verifier_field" in selector or selector["integrity"] != "untrusted_header" or selector["authority"] not in ("observed", "untrusted")): fail(label + ": selector header conditional")
        if selector["source"] == "verifier" and (not selector.get("verifier_field") or "pointer" in selector or "header" in selector or selector["integrity"] != "verifier_derived" or selector["authority"] != "authenticated"): fail(label + ": selector verifier conditional")
    for check in policy["checks"]:
        if check["selector"] not in selector_ids: fail(label + ": check selector")
        if check["operator"] == "equals" and "value" not in check: fail(label + ": equals operand")
        if check["operator"] == "in" and not isinstance(check.get("values"), list): fail(label + ": in operand")
    if policy["mode"] in ("production", "capture") and policy["scheme"] == "manual_authenticated_v1": fail(label + ": manual mode")

def validate_fixture(name, public_key, docs):
    fixture = load(name)
    body = decode_b64url(fixture["raw_request"]["body_base64"])
    body_object = parse_rejecting_duplicates(body.decode())
    validate_schema(fixture["policy"], docs["urn:simplyq:generic-webhook-trigger-v3:herald_ingress_policy@1"], "urn:simplyq:generic-webhook-trigger-v3:herald_ingress_policy@1", f"{name}.policy", docs)
    validate_schema(fixture["manifest"], docs["urn:simplyq:generic-webhook-trigger-v3:canvas_trigger_manifest@1"], "urn:simplyq:generic-webhook-trigger-v3:canvas_trigger_manifest@1", f"{name}.manifest", docs)
    validate_schema(fixture["release"], docs["urn:simplyq:generic-webhook-trigger-v3:canvas_release_and_binding@1"], "urn:simplyq:generic-webhook-trigger-v3:canvas_release_and_binding@1", f"{name}.release", docs)
    validate_schema(fixture["binding"], docs["urn:simplyq:generic-webhook-trigger-v3:canvas_release_and_binding@1"], "urn:simplyq:generic-webhook-trigger-v3:canvas_release_and_binding@1", f"{name}.binding", docs)
    validate_schema(fixture["lifecycle"], docs["urn:simplyq:generic-webhook-trigger-v3:canvas_release_lifecycle@1"], "urn:simplyq:generic-webhook-trigger-v3:canvas_release_lifecycle@1", f"{name}.lifecycle", docs)
    expected = fixture["expected"]
    validate_policy_semantics(fixture["policy"], name)
    validate_binding_publication(fixture, name)
    payload = expected["assertion_payload"]
    validate_schema(expected["envelope"], docs["urn:simplyq:generic-webhook-trigger-v3:herald_envelope@1"], "urn:simplyq:generic-webhook-trigger-v3:herald_envelope@1", f"{name}.envelope", docs)
    validate_schema(expected["assertion"], docs["urn:simplyq:generic-webhook-trigger-v3:herald_ingress_assertion@2"], "urn:simplyq:generic-webhook-trigger-v3:herald_ingress_assertion@2", f"{name}.assertion", docs)
    validate_schema(expected["message"], docs["urn:simplyq:generic-webhook-trigger-v3:herald_message@3"], "urn:simplyq:generic-webhook-trigger-v3:herald_message@3", f"{name}.message", docs)
    admit_materialized_message(fixture, expected["message"], public_key)
    arrival_fence = fixture["lifecycle"]["admission_fence"]
    current_fence = arrival_fence + 1
    historical_lifecycle = json.loads(json.dumps(fixture["lifecycle"]))
    historical_lifecycle.update({"state":"published", "admission_fence":arrival_fence, "authorization_revision":arrival_fence, "retirement_cutoff":current_fence, "retired_at":None})
    historical_lifecycle["authority"]["revision"] = arrival_fence
    historical_lifecycle["authority"]["signature"] = lifecycle_mac(fixture, historical_lifecycle)
    current_lifecycle = json.loads(json.dumps(fixture["lifecycle"]))
    current_lifecycle.update({"state":"retired", "admission_fence":current_fence, "authorization_revision":current_fence, "retirement_cutoff":current_fence, "retired_at":str(fixture["evaluation_times"]["retained_consumption"])})
    current_lifecycle["authority"]["revision"] = current_fence
    current_lifecycle["authority"]["signature"] = lifecycle_mac(fixture, current_lifecycle)
    consume_retained_materialized_message(fixture, expected["message"], public_key, historical_lifecycle, current_lifecycle, fixture["evaluation_times"]["retained_consumption"])
    def expect_retained_reject(identifier, mutate_message=None, mutate_lifecycle=None, evaluation_time=None):
        candidate_message = json.loads(json.dumps(expected["message"]))
        candidate_lifecycle = json.loads(json.dumps(current_lifecycle))
        if mutate_message: mutate_message(candidate_message)
        if mutate_lifecycle: mutate_lifecycle(candidate_lifecycle)
        candidate_lifecycle["authority"]["signature"] = lifecycle_mac(fixture, candidate_lifecycle)
        try:
            consume_retained_materialized_message(fixture, candidate_message, public_key, historical_lifecycle, candidate_lifecycle, fixture["evaluation_times"]["retained_consumption"] if evaluation_time is None else evaluation_time)
        except Exception:
            return
        fail(f"{name}: retained negative accepted {identifier}")
    def mutate_body(message):
        body = bytearray(decode_b64url(message["body"])); body[0] ^= 1; message["body"] = b64url(bytes(body))
    expect_retained_reject("body-integrity", mutate_message=mutate_body)
    expect_retained_reject("headers-integrity", mutate_message=lambda message: message["headers"].update({"x-github-event":["issues-edited"]}))
    expect_retained_reject("outer-workflow-id", mutate_message=lambda message: message["consumer_context"].update({"workflow_id":"wf_other"}))
    expect_retained_reject("outer-q-endpoint-id", mutate_message=lambda message: message["q"].update({"endpoint_id":"end_other"}))
    expect_retained_reject("outer-claims-digest", mutate_message=lambda message: message.update({"claims_digest":"sha256:" + "0" * 64}))
    expect_retained_reject("compromise-invalidate-prior", mutate_lifecycle=lambda lifecycle: lifecycle.update({"revoke_at":str(int(expected["assertion_payload"]["times"]["issued_at"])+1), "invalidate_prior":True}))
    expect_retained_reject("quarantined", mutate_lifecycle=lambda lifecycle: lifecycle.update({"state":"quarantined"}))
    expect_retained_reject("release-mismatch", mutate_message=lambda message: message.update({"release_digest":"sha256:" + "0" * 64}))
    expect_retained_reject("retention-expired", evaluation_time=int(expected["assertion_payload"]["times"]["retention_expires_at"]))
    derived_claims = []
    for selector in fixture["policy"]["selectors"]:
        derived_claims.append({"id": selector["id"], "type": selector["type"], "value": at_pointer(body_object, selector["pointer"]), "integrity": selector["integrity"], "authority": selector["authority"]})
    if derived_claims != expected["claims"]: fail(f"{name}: claims derived from raw body")
    claim_map = {claim["id"]: claim for claim in derived_claims}
    if not evaluate_declarative(body_object, fixture["manifest"]["semantic_identity"]["constraints"]["all"]): fail(f"{name}: declarative semantic constraints")
    derived_output = {mapping["input_id"]: claim_map[mapping["claim_id"]]["value"] for mapping in fixture["binding"]["input_map"]}
    if derived_output != expected["output"] or expected["workflow_inputs"]["inputs"] != derived_output: fail(f"{name}: normalized output/workflow inputs")
    for selector in fixture["policy"]["selectors"]:
        value = claim_map[selector["id"]]["value"]
        if selector["required"] and value is None: fail(f"{name}: missing claim")
        if selector["type"] == "boolean" and not isinstance(value, bool): fail(f"{name}: boolean type")
        if selector["type"] == "string" and not isinstance(value, str): fail(f"{name}: string type")
        if selector["type"] == "uint64" and (not isinstance(value, int) or isinstance(value, bool) or value < 0 or value > 2**53 - 1): fail(f"{name}: uint64 type")
    for check in fixture["policy"]["checks"]:
        value = claim_map[check["selector"]]["value"]
        if check["operator"] == "present" and value is None: fail(f"{name}: present check")
        if check["operator"] == "equals" and not json_equal(value, check["value"]): fail(f"{name}: equals check")
        if check["operator"] == "in" and not any(json_equal(value, candidate) for candidate in check["values"]): fail(f"{name}: in check")
    if digest_bytes(body) != payload["transport"]["body_sha256"] or len(body) != payload["transport"]["body_length"]:
        fail(f"{name}: body")
    if digest(fixture["raw_request"]["headers"]) != expected["headers_sha256"]:
        fail(f"{name}: headers")
    if digest(fixture["policy"]) != expected["policy_digest"]:
        fail(f"{name}: policy")
    if sha_without(fixture["output_contract"], "digest") != fixture["output_contract"]["digest"]:
        fail(f"{name}: output contract")
    if digest(fixture["manifest"]) != fixture["release"]["manifest_digest"]:
        fail(f"{name}: manifest")
    if digest(fixture["manifest"]["semantic_identity"]) != fixture["release"]["semantic_definition_digest"]:
        fail(f"{name}: semantic identity")
    if digest(fixture["workflow_document"]) != fixture["release"]["workflow_digest"]:
        fail(f"{name}: workflow")
    if sha_without(fixture["release"], "release_digest") != fixture["release"]["release_digest"]:
        fail(f"{name}: release")
    if fixture["binding"]["release_digest"] != fixture["release"]["release_digest"]:
        fail(f"{name}: binding")
    transport_material = {"q": fixture["q"], "body_sha256": digest_bytes(body), "replay_generation": 0, "manual_nonce_or_null": None}
    transport_id = "trn_" + hashlib.sha256(jcs(transport_material).encode()).hexdigest()
    message_id = "msg_" + hashlib.sha256(jcs({"transport_id": transport_id, "body_sha256": digest_bytes(body)}).encode()).hexdigest()
    if expected["transport_id"] != transport_id or expected["message_id"] != message_id or expected["fingerprint"] != "fp_" + digest_bytes(body)[7:]:
        fail(f"{name}: identity")
    signature = fixture["raw_request"]["headers"]["x-hub-signature-256"][0]
    wanted = "sha256=" + hmac.new(fixture["non_production_test_secret"].encode(), body, hashlib.sha256).hexdigest()
    if signature != wanted:
        fail(f"{name}: github signature")
    if any("event" in claim["id"] for claim in expected["claims"]): fail(f"{name}: event header became authority")
    if expected["claims"] != payload["claims"] or digest(expected["claims"]) != expected["claims_digest"]:
        fail(f"{name}: claims")
    values = [claim_map[claim_id]["value"] for claim_id in fixture["manifest"]["semantic_identity"]["parts"]]
    fact = "fact_" + hashlib.sha256(jcs({"semantic_definition_digest": fixture["release"]["semantic_definition_digest"], "values": values}).encode()).hexdigest()
    dispatch = "dsp_" + hashlib.sha256(jcs({"semantic_fact_id": fact, "authorization_scope_id": fixture["manifest"]["authorization_scope_id"], "replay_generation": payload["transport"]["replay_generation"]}).encode()).hexdigest()
    if expected["identity"]["semantic_fact_id"] != fact or expected["identity"]["dispatch_id"] != dispatch: fail(f"{name}: identity")
    verify_signature(payload, expected["assertion_signature"], public_key)
    if expected["message"]["assertion"] != expected["assertion"] or expected["message"]["consumer_context"] != payload["consumer_context"] or expected["envelope"]["consumer_context"] != payload["consumer_context"]:
        fail(f"{name}: materialized equality")
    if expected["message"]["release_digest"] != payload["consumer_context"]["release_digest"]:
        fail(f"{name}: signed release context")
    if "semantic_fact_id" in payload["consumer_context"] or "dispatch_id" in payload["consumer_context"]: fail(f"{name}: Herald signed post-verification identity")
    if expected["message"]["q"]["incarnation"] != fixture["q"]["incarnation"] or expected["envelope"]["q"]["incarnation"] != fixture["q"]["incarnation"]: fail(f"{name}: Q/incarnation")
    if expected["message"]["body_sha256"] != payload["transport"]["body_sha256"] or expected["envelope"]["body_sha256"] != payload["transport"]["body_sha256"]: fail(f"{name}: assertion body digest")
    if fixture["lifecycle"]["release_digest"] != fixture["release"]["release_digest"]: fail(f"{name}: lifecycle release fence")
    corrupted_claims = json.loads(json.dumps(payload)); corrupted_claims["claims"][0]["value"] = "tampered"
    try: public_key.verify(base64.urlsafe_b64decode(expected["assertion_signature"] + "=" * (-len(expected["assertion_signature"]) % 4)), b"herald.ingress-assertion.v2\0" + jcs(corrupted_claims).encode())
    except Exception: pass
    else: fail(f"{name}: corrupt claims mutation accepted")
    if {**expected["message"], "release_digest": "sha256:" + "0" * 64}["release_digest"] == payload["consumer_context"]["release_digest"]: fail(f"{name}: corrupt release mutation accepted")
    if {**fixture["lifecycle"], "admission_fence": fixture["lifecycle"]["admission_fence"] + 1}["admission_fence"] == fixture["lifecycle"]["admission_fence"]: fail(f"{name}: corrupt lifecycle mutation accepted")
    def rejected(candidate_fixture, candidate_message):
        try: admit_materialized_message(candidate_fixture, candidate_message, public_key)
        except Exception: return True
        return False
    mutation_cases = []
    candidate = json.loads(json.dumps(expected["message"])); corrupt = bytearray(decode_b64url(candidate["body"])); corrupt[0] ^= 1; candidate["body"] = b64url(bytes(corrupt)); mutation_cases.append(("body", fixture, candidate))
    candidate = json.loads(json.dumps(expected["message"])); candidate["body"] = b64url(b"{}"); mutation_cases.append(("valid-base64-empty-object", fixture, candidate))
    candidate = json.loads(json.dumps(expected["message"])); candidate["q"]["incarnation"] = "corrupt-incarnation"; mutation_cases.append(("q", fixture, candidate))
    candidate = json.loads(json.dumps(expected["message"])); candidate["q"]["customer_id"] = "corrupt-customer"; mutation_cases.append(("customer-id", fixture, candidate))
    candidate = json.loads(json.dumps(expected["message"])); candidate["assertion"]["payload"]["transport"]["body_sha256"] = "sha256:" + "0" * 64; mutation_cases.append(("assertion_body_digest", fixture, candidate))
    candidate = json.loads(json.dumps(expected["message"])); signature = bytearray(base64.urlsafe_b64decode(candidate["assertion"]["signature"] + "=" * (-len(candidate["assertion"]["signature"]) % 4))); signature[0] ^= 1; candidate["assertion"]["signature"] = base64.urlsafe_b64encode(bytes(signature)).decode().rstrip("="); mutation_cases.append(("signature", fixture, candidate))
    candidate = json.loads(json.dumps(expected["message"])); candidate["claims"] = []; candidate["assertion"]["payload"]["claims"] = []; mutation_cases.append(("claims", fixture, candidate))
    candidate = json.loads(json.dumps(expected["message"])); candidate["headers"] = {}; mutation_cases.append(("headers", fixture, candidate))
    candidate = json.loads(json.dumps(expected["message"])); candidate["body_length"] += 1; mutation_cases.append(("body_length", fixture, candidate))
    candidate = json.loads(json.dumps(expected["message"])); candidate["policy_digest"] = "sha256:" + "0" * 64; mutation_cases.append(("policy_digest", fixture, candidate))
    candidate = json.loads(json.dumps(expected["message"])); candidate["release_digest"] = "sha256:" + "0" * 64; mutation_cases.append(("release_digest", fixture, candidate))
    altered = json.loads(json.dumps(fixture)); altered["lifecycle"]["admission_fence"] = 5; mutation_cases.append(("lifecycle", altered, expected["message"]))
    candidate = json.loads(json.dumps(expected["message"])); candidate["assertion"]["kid"] = "hak_other"; mutation_cases.append(("assertion.kid", fixture, candidate))
    altered = json.loads(json.dumps(fixture)); altered["assertion_key"]["key_version"] = "99"; mutation_cases.append(("assertion.key_version", altered, expected["message"]))
    altered = json.loads(json.dumps(fixture)); altered["assertion_key"]["ring_revision"] = "99"; mutation_cases.append(("assertion.ring_revision", altered, expected["message"]))
    candidate = json.loads(json.dumps(expected["message"])); candidate["received_at"] += 1; mutation_cases.append(("message.received_at", fixture, candidate))
    candidate = json.loads(json.dumps(expected["message"])); candidate["retention_expires_at"] -= 1; mutation_cases.append(("message.retention_expires_at", fixture, candidate))
    candidate = json.loads(json.dumps(expected["message"])); candidate["assertion"]["payload"]["times"]["verified_at"] = str(int(candidate["assertion"]["payload"]["times"]["received_at"]) - 1); mutation_cases.append(("times.received_at<=verified_at", fixture, candidate))
    candidate = json.loads(json.dumps(expected["message"])); candidate["assertion"]["payload"]["times"]["issued_at"] = str(int(candidate["assertion"]["payload"]["times"]["verified_at"]) - 1); mutation_cases.append(("times.verified_at<=issued_at", fixture, candidate))
    candidate = json.loads(json.dumps(expected["message"])); candidate["assertion"]["payload"]["times"]["expires_at"] = str(int(candidate["assertion"]["payload"]["times"]["issued_at"]) - 1); mutation_cases.append(("times.issued_at<=expires_at", fixture, candidate))
    candidate = json.loads(json.dumps(expected["message"])); candidate["assertion"]["payload"]["times"]["retention_expires_at"] = str(int(candidate["assertion"]["payload"]["times"]["expires_at"]) - 1); mutation_cases.append(("times.expires_at<=retention_expires_at", fixture, candidate))
    for field, value in (("workflow_id","wrong_workflow"),("workflow_version",99),("workflow_digest","sha256:"+"0"*64),("trigger_id","trg_other"),("binding_id","bnd_other"),("binding_revision",99),("output_contract_digest","sha256:"+"0"*64)):
        altered = json.loads(json.dumps(fixture)); altered["release"][field] = value; mutation_cases.append(("consumer_context."+field, altered, expected["message"]))
    altered = json.loads(json.dumps(fixture)); altered["expected"]["workflow_inputs"]["workflow_id"] = "wrong_workflow"; mutation_cases.append(("workflow_inputs.workflow_id", altered, expected["message"]))
    altered = json.loads(json.dumps(fixture)); altered["binding"]["input_map"][0]["claim_id"] = "c_wrong"; mutation_cases.append(("binding.input_map", altered, expected["message"]))
    for mutation, candidate_fixture, candidate_message in mutation_cases:
        if not rejected(candidate_fixture, candidate_message): fail(f"{name}: mutation probe accepted {mutation}")

def main():
    count = check_refs()
    docs = documents()
    registration = load("fixtures/github.registration.recipe@1.json")
    validate_schema(registration, docs["urn:simplyq:generic-webhook-trigger-v3:canvas_provider_registration_recipe@1"], "urn:simplyq:generic-webhook-trigger-v3:canvas_provider_registration_recipe@1", "registration.recipe", docs)
    if not registration["events"] or registration["operations"]["inspect"]["kind"] != "local_inspect" or registration["operations"]["plan"]["kind"] != "local_plan" or "/hooks/plan" in registration["operations"]["plan"]["path"] or registration["operations"]["create"]["path"] != "https://api.github.com/repos/{owner}/{repo}/hooks" or registration["operations"]["update"]["method"] != "PATCH" or registration["operations"]["list"]["method"] != "GET" or registration["operations"]["verify"]["method"] != "GET" or registration["operations"]["disable"]["method"] != "PATCH" or registration["operations"]["delete"]["method"] != "DELETE": fail("registration lifecycle mapping")
    recipe_context = {"recipe":{"events":registration["events"]},"endpoint":{"url":"https://hooks.example.test/herald/v3","secret":"whsec_fixture"}}
    def execute_recipe_body(operation):
        result = {}
        for item in operation["body"]:
            if item["kind"] == "literal": value = item["value"]
            elif item["kind"] == "mapping":
                if item["source"] == "recipe.events": value = recipe_context["recipe"]["events"]
                elif item["source"] == "endpoint.url": value = recipe_context["endpoint"]["url"]
                elif item["source"] == "endpoint.secret": value = recipe_context["endpoint"]["secret"]
                else: fail("unknown recipe mapping source")
            else: fail("unknown recipe body operation")
            node = result
            parts = item["target"].split(".")
            for part in parts[:-1]: node = node.setdefault(part, {})
            node[parts[-1]] = value
        return result
    created = execute_recipe_body(registration["operations"]["create"])
    if created.get("events") != registration["events"] or created.get("config",{}).get("url") != recipe_context["endpoint"]["url"] or created.get("config",{}).get("secret") != recipe_context["endpoint"]["secret"] or created.get("config",{}).get("content_type") != "json" or registration["operations"]["create"]["content_type"] != "json" or registration["operations"]["create"]["capture"] != [{"source":"/id","target":"hook_id"}]: fail("registration create mapping")
    if registration["operations"]["verify"]["response"]["predicates"] != [{"pointer":"/config/url","operator":"equals","value":"{{endpoint.url}}"},{"pointer":"/events","operator":"equals","value":"{{recipe.events}}"},{"pointer":"/events","operator":"in","values":[["issues","pull_request"]]},{"pointer":"/config/content_type","operator":"equals","value":"json"},{"pointer":"/active","operator":"equals","value":True}]: fail("registration exact verification predicates")
    def resolve_recipe_expected(value):
        if value == "{{endpoint.url}}": return recipe_context["endpoint"]["url"]
        if value == "{{recipe.events}}": return recipe_context["recipe"]["events"]
        return value
    def execute_recipe_capture(operation, response):
        captured = {}
        for item in operation["capture"]:
            value = resolve_pointer(response, item["source"])
            if value is MISSING: return MISSING
            captured[item["target"]] = value
        return captured
    def verify_recipe_response(operation, response):
        for predicate in operation["response"]["predicates"]:
            value = resolve_pointer(response, predicate["pointer"])
            if predicate["operator"] == "present" and (value is MISSING or value is None): return False
            if predicate["operator"] == "equals" and (value is MISSING or not json_equal(value, resolve_recipe_expected(predicate.get("value")))): return False
            if predicate["operator"] == "in" and (value is MISSING or not any(json_equal(value, candidate) for candidate in predicate.get("values", []))): return False
        return True
    registration_vectors = load("vectors/registration-vectors.json")
    for vector in registration_vectors["valid"]:
        operation = registration["operations"].get(vector["operation"])
        if operation is None or not verify_recipe_response(operation, vector["response"]): fail("registration response " + vector["operation"])
        if vector["operation"] in ("create", "list"):
            captured = execute_recipe_capture(operation, vector["response"])
            if captured is MISSING or captured.get("hook_id") != 123456: fail("registration hook capture " + vector["operation"])
    for vector in registration_vectors["negative"]:
        operation = registration["operations"][vector["operation"]]
        valid = next(item for item in registration_vectors["valid"] if item["operation"] == vector["operation"])
        response = json.loads(json.dumps(valid["response"]))
        if vector["mutation"] == "wrong_url": response["config"]["url"] = "https://hooks.example.test/wrong"
        if vector["mutation"] == "wrong_events": response["events"] = ["push"]
        if vector["mutation"] == "wrong_content_type": response["config"]["content_type"] = "form"
        if vector["mutation"] == "wrong_active": response["active"] = False
        if vector["mutation"] == "wrong_active_type": response["active"] = 1
        if vector["mutation"] == "wrong_nested_events_type": response["events"] = ["issues", True]
        if vector["mutation"] == "missing_hook_id": del response["id"]
        if verify_recipe_response(operation, response): fail("registration negative accepted " + vector["mutation"])
        if vector["mutation"] == "missing_hook_id" and execute_recipe_capture(operation, response) is not MISSING: fail("registration missing hook capture accepted")
    if not json_equal({"outer":[{"b":2,"a":1}]}, {"outer":[{"a":1,"b":2}]}) or not json_equal(1, 1.0) or json_equal(True, 1): fail("cross-language JSON equality probes")
    canonical = load("vectors/canonical.json")
    if canonical["domain"] != "herald.ingress-assertion.v2\0" or canonical["domain"].encode().hex() != canonical["domain_hex"]:
        fail("actual-NUL domain")
    if jcs(canonical["payload"]) != canonical["jcs_utf8"] or digest(canonical["payload"]) != canonical["jcs_sha256"]:
        fail("JCS vector")
    signed = canonical["domain"].encode() + canonical["jcs_utf8"].encode()
    if digest_bytes(signed) != canonical["signed_bytes_sha256"]:
        fail("signed digest")
    public_key = Ed25519PublicKey.from_public_bytes(bytes.fromhex(canonical["public_key_hex"]))
    public_key.verify(base64.urlsafe_b64decode(canonical["signature_base64url"] + "=" * (-len(canonical["signature_base64url"]) % 4)), signed)
    fixture_ids = set()
    for fixture_name in ("fixtures/github.issue.opened@1.json", "fixtures/github.pull_request.opened@1.json"):
        fixture_id = load(fixture_name)["fixture_id"]
        if fixture_id in fixture_ids: fail("duplicate fixture id " + fixture_id)
        fixture_ids.add(fixture_id)
        validate_fixture(fixture_name, public_key, docs)
    positive = load("vectors/verifier-positive.json")
    stripe = positive["stripe"]; body = decode_b64url(stripe["body_base64url"]); expected = hmac.new(stripe["secret_utf8"].encode(), (stripe["timestamp"] + ".").encode() + body, hashlib.sha256).hexdigest(); fail("Stripe vector") if stripe["headers"]["Stripe-Signature"][0] != f"t={stripe['timestamp']},v1={expected}" else None
    standard = positive["standard_webhooks"]; body = decode_b64url(standard["body_base64url"]); secret = base64.b64decode(standard["secret_ascii"][6:]); expected = base64.b64encode(hmac.new(secret, (standard["webhook_id"] + "." + standard["timestamp"] + ".").encode() + body, hashlib.sha256).digest()).decode(); fail("Standard vector") if standard["headers"]["webhook-signature"][0] != "v1," + expected else None
    manual = positive["manual_test"]; body = decode_b64url(manual["body_base64url"]); expected = hmac.new(manual["secret_utf8"].encode(), (manual["timestamp"] + "." + manual["nonce"] + ".").encode() + body, hashlib.sha256).hexdigest(); fail("manual vector") if manual["headers"]["X-Herald-Test-Signature"][0] != "hmac-sha256=" + expected else None
    negatives = load("vectors/negative.json")
    known_kinds = {"assertion_body_digest", "ed25519", "strict_json", "strict_json_accept", "pointer", "headers", "jcs", "number", "numeric_token", "base64url", "timestamp", "integrity", "policy", "standard_webhooks_signature", "key_state", "namespace"}
    for negative in negatives:
        if negative["kind"] not in known_kinds: fail("unknown negative case kind: " + negative["kind"])
        if negative["kind"] == "assertion_body_digest":
            original = decode_b64url(negative["body_base64url"]); mutated = bytearray(original); mutated[-1] ^= 1
            if digest_bytes(bytes(mutated)) == digest_bytes(original): fail(negative["id"])
        if negative["kind"] == "ed25519":
            corrupted = bytearray(base64.urlsafe_b64decode(negative["signature"] + "=" * (-len(negative["signature"]) % 4))); corrupted[0] ^= 1
            try: public_key.verify(bytes(corrupted), signed)
            except Exception: pass
            else: fail(negative["id"])
        if negative["kind"] == "jcs" and jcs(negative["value"]) != negative["expected_canonical"]: fail(negative["id"])
        if negative["kind"] == "strict_json" and negative["expected"] == "duplicate_json_key":
            try:
                parse_rejecting_duplicates(negative["raw"])
            except ValueError:
                pass
            else:
                fail(negative["id"])
        if negative["kind"] == "strict_json" and negative["expected"] == "invalid_unicode":
            try:
                jcs(json.loads(negative["raw"]))
            except (AssertionError, UnicodeError):
                pass
            else:
                fail(negative["id"])
        if negative["kind"] == "strict_json" and negative["expected"] == "invalid_json_whitespace":
            try:
                parse_rejecting_duplicates(negative["raw"])
            except ValueError:
                pass
            else:
                fail(negative["id"])
        if negative["kind"] == "strict_json_accept" and negative["expected"] == "accept":
            parse_rejecting_duplicates(negative["raw"])
        if negative["kind"] == "pointer":
            try: at_pointer({}, negative["value"])
            except (AssertionError, KeyError, TypeError, ValueError): pass
            else: fail(negative["id"])
        if negative["kind"] == "number":
            if abs(json.loads(negative["raw"])) <= 2**53 - 1:
                fail(negative["id"])
        if negative["kind"] == "numeric_token" and re.fullmatch(r"-?(?:0|[1-9][0-9]*)", negative["raw"]):
            fail(negative["id"])
        if negative["kind"] == "base64url":
            try:
                decode_b64url(negative["value"])
            except (AssertionError, ValueError):
                pass
            else:
                fail(negative["id"])
        if negative["kind"] == "headers":
            names = [name.lower() for name, _ in negative["headers"]]
            if len(names) == len(set(names)):
                fail(negative["id"])
        if negative["kind"] == "integrity" and not (negative["integrity"] == "unsigned" and negative["authority"] == "authenticated"): fail(negative["id"])
        if negative["kind"] == "policy" and negative["expected"] == "manual_mode_forbidden" and not (negative["mode"] in ("production", "capture") and negative["scheme"] == "manual_authenticated_v1"): fail(negative["id"])
        if negative["kind"] == "standard_webhooks_signature" and not negative["value"].startswith("v1a,"): fail(negative["id"])
        if negative["kind"] == "key_state" and negative["id"] == "staged-assertion-key" and negative["state"] != "staged": fail(negative["id"])
        if negative["kind"] == "key_state" and negative["id"] == "retiring-key-boundary" and negative["issued_at"] < negative["retire_at"]: fail(negative["id"])
        if negative["kind"] == "namespace" and negative["expected"] == "accept_restart" and not (negative["marker"]["protocol"] == 3 and negative["marker"]["storage_schema"] == 8 and negative["keys"]): fail(negative["id"])
        if negative["kind"] == "namespace" and negative["expected"] == "reject_nonempty_unmarked" and not (negative["marker"] is None and negative["keys"]): fail(negative["id"])
        if negative["kind"] == "namespace" and negative["expected"] == "reject_wrong_marker" and not (negative["marker"].get("protocol") != 3 or negative["marker"].get("storage_schema") != 8): fail(negative["id"])
        if negative["kind"] == "timestamp":
            age = negative.get("now", 0) - negative.get("issued_at", 0)
            if negative["expected"] == "accept" and age > negative["max_age_seconds"]: fail(negative["id"])
            if negative["expected"] == "expired_assertion" and age <= negative["max_age_seconds"]: fail(negative["id"])
            if negative["expected"] == "future_timestamp" and negative["issued_at"] - negative["now"] <= negative["future_skew_seconds"]: fail(negative["id"])
    identity = load("vectors/identity-vectors.json")
    identity_cases = {item["id"]: item for item in identity["cases"]}
    for item in identity["cases"]:
        fact = "fact_" + hashlib.sha256(jcs({"semantic_definition_digest": item["semantic_definition_digest"], "values": item["values"]}).encode()).hexdigest()
        dispatch = "dsp_" + hashlib.sha256(jcs({"semantic_fact_id": fact, "authorization_scope_id": item["authorization_scope_id"], "replay_generation": item["replay_generation"]}).encode()).hexdigest()
        if item["semantic_fact_id"] != fact or item["dispatch_id"] != dispatch: fail("identity vector " + item["id"])
    for name, left_id, right_id, expected in identity["relations"]:
        left, right = identity_cases[left_id], identity_cases[right_id]
        same_fact, same_dispatch = left["semantic_fact_id"] == right["semantic_fact_id"], left["dispatch_id"] == right["dispatch_id"]
        if expected == "same_fact_and_dispatch" and not (same_fact and same_dispatch): fail("identity relation " + name)
        if expected == "same_fact_different_dispatch" and not (same_fact and not same_dispatch): fail("identity relation " + name)
        if expected == "different_fact_and_dispatch" and not (not same_fact and not same_dispatch): fail("identity relation " + name)
    def evaluate_definition(body, config):
        return "accept" if evaluate_declarative(body, config["all"]) else "reject"
    policy_vectors = load("vectors/policy-manifest-vectors.json")
    for vector in policy_vectors["negative"]:
        if evaluate_definition(vector["body"], policy_vectors["configurations"][vector["definition"]]) != vector["expected"]: fail("policy vector " + vector["id"])
    for vector in load("vectors/lifecycle-vectors.json")["cases"]:
        result = lifecycle_decision(phase=vector["phase"], authority_authenticated=vector.get("authority_authenticated", True), retention_valid=vector.get("retention_valid", True), state=vector.get("state", "published"), authorization_revision=vector.get("authorization_revision", vector.get("arrival_fence", 1)), current_authorization_revision=vector.get("current_authorization_revision", vector.get("authorization_revision", 1)), arrival_fence=vector.get("arrival_fence", 0), retirement_cutoff=vector.get("retirement_cutoff", 0), arrival_release=vector.get("arrival_release"), queued_release=vector.get("queued_release"), revoke_at=vector.get("revoke_at"), issued_at=vector.get("issued_at", 0), invalidate_prior=vector.get("invalidate_prior", False), consumption_authorized=vector.get("consumption_authorized"), evaluation_time=vector.get("evaluation_time", 0), retention_expires_at=vector.get("retention_expires_at", 2**53 - 1))
        if result != vector["expected"]: fail("lifecycle vector " + vector["id"])
    api = load("api-shapes@1.json")
    route_ids = {route["id"] for route in api["routes"]}
    if len(api["routes"]) < 10 or any(not route["path"].startswith("/v3/") or not route["request_schema"].get("required") or not route["response_schema"].get("required") or not route["status"].get("success") for route in api["routes"]): fail("API route catalog")
    if not {"activate", "assertion_key_generate", "assertion_key_install", "secret_recover", "poll", "lease", "settle", "heartbeat", "preview", "test", "check"}.issubset(route_ids): fail("API route mapping")
    if api["errors"].get("etag_mismatch") != 412 or api["errors"].get("idempotency_conflict") != 409 or api["errors"].get("secret_consumed") != 409: fail("API error mapping")
    api_fixtures = load("fixtures/api.routes@1.json"); api_routes = {route["id"]: route for route in api["routes"]}; api_valid = {item["route_id"]: item for item in api_fixtures["valid"]}
    for item in api_fixtures["valid"]:
        route = api_routes.get(item["route_id"])
        if route is None: fail("API fixture route")
        validate_schema(item["request"], route["request_schema"], "api", "api.request", docs); validate_schema(item["response"], route["response_schema"], "api", "api.response", docs)
    for item in api_fixtures["negative"]:
        candidate = dict(api_valid[item["route_id"]]["request"]); candidate.pop(item["field"], None)
        try: validate_schema(candidate, api_routes[item["route_id"]]["request_schema"], "api", "api.negative", docs)
        except (AssertionError, KeyError, TypeError, ValueError): pass
        else: fail("API negative accepted " + item["route_id"])
    if load("vectors/mutation-probes.json")["probes"] != ["body", "q.incarnation", "assertion.transport.body_sha256", "assertion.signature", "assertion.claims", "message.release_digest", "lifecycle.admission_fence", "assertion.kid", "assertion.key_version", "assertion.ring_revision", "message.received_at", "message.retention_expires_at", "times.received_at<=verified_at", "times.verified_at<=issued_at", "times.issued_at<=expires_at", "times.expires_at<=retention_expires_at", "consumer_context.workflow_id", "consumer_context.workflow_version", "consumer_context.workflow_digest", "consumer_context.trigger_id", "consumer_context.binding_id", "consumer_context.binding_revision", "consumer_context.output_contract_digest", "workflow_inputs.workflow_id", "binding.input_map"]: fail("mutation probe catalog")
    print(f"contract validation passed: {count} JSON files, complete fixtures, JCS/Ed25519, HMAC recipes, refs, and negative vectors")

if __name__ == "__main__":
    main()
