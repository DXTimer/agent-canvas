import type { IncomingMessage, ServerResponse } from "node:http";
import { createHash } from "node:crypto";
import { canonicalWorkflowJson } from "@agent-canvas/shared";
import { httpError, readJson, sendJson } from "../http";
import type { GenericWebhookTriggerService } from "./generic-webhook-trigger-v3";

const REQUEST_LIMIT_BYTES = 256 * 1024;

export function isGenericWebhookTriggerV3Path(pathname: string): boolean {
  return (
    pathname.startsWith("/v3/canvas/triggers/") ||
    pathname.startsWith("/api/workflows/external-triggers/")
  );
}

function decodeBody(value: unknown): Buffer {
  if (typeof value !== "string" || value.includes("=") || !/^[A-Za-z0-9_-]*$/u.test(value))
    throw new Error("body must be canonical unpadded base64url.");
  const body = Buffer.from(value, "base64url");
  if (body.toString("base64url") !== value) throw new Error("body must be canonical base64url.");
  return body;
}

function exactObject(
  value: Record<string, unknown>,
  expected: readonly string[],
  label: string,
): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value))
    throw httpError(400, `${label} must be a JSON object.`);
  const allowed = new Set(expected);
  if (
    Object.keys(value).length !== expected.length ||
    Object.keys(value).some((key) => !allowed.has(key))
  )
    throw httpError(400, `${label} has an unexpected or missing member.`);
  return value;
}

export async function handleGenericWebhookTriggerV3HttpRoute(input: {
  request: IncomingMessage;
  response: ServerResponse;
  url: URL;
  service: GenericWebhookTriggerService;
  poller?: { status(): unknown; repair(): Promise<unknown> };
}): Promise<boolean> {
  const { request, response, url, service, poller } = input;
  if (!isGenericWebhookTriggerV3Path(url.pathname)) return false;
  const method = request.method ?? "GET";
  const prefix = url.pathname.startsWith("/v3/canvas/triggers/")
    ? "/v3/canvas/triggers/"
    : "/api/workflows/external-triggers/";
  const operation = url.pathname.slice(prefix.length);
  if (method === "GET") {
    if (operation === "status") {
      sendJson(response, { ...service.status(), poller: poller?.status() });
      return true;
    }
    if (operation === "diagnostics") {
      sendJson(response, { ...service.status(), diagnostics: true, poller: poller?.status() });
      return true;
    }
    const inspectMatch = operation.match(/^inspect\/([^/]+)$/u);
    if (inspectMatch) {
      const result = service.inspect(decodeURIComponent(inspectMatch[1]!));
      if (!result) throw httpError(404, "Unknown generic webhook release.");
      sendJson(response, result);
      return true;
    }
    const releaseMatch = operation.match(/^releases\/([^/]+)$/u);
    if (releaseMatch) {
      const release = service.store.getRelease(decodeURIComponent(releaseMatch[1]!));
      if (!release) throw httpError(404, "Unknown generic webhook release.");
      sendJson(response, {
        object: "canvas_trigger_release_inspection",
        release,
        lifecycle: service.store.getLifecycle(release.release_digest),
      });
      return true;
    }
    return false;
  }
  if (method !== "POST") return false;
  let body: Record<string, unknown>;
  try {
    body = await readJson<Record<string, unknown>>(request, REQUEST_LIMIT_BYTES);
  } catch {
    throw httpError(400, "Generic webhook request body must be valid JSON.");
  }
  if (operation === "check") {
    exactObject(body, ["manifest", "output_contract", "semantic_definition"], "Trigger check");
    const manifest = body.manifest as never;
    const result = service.check(
      manifest,
      undefined,
      body.output_contract as never,
      body.semantic_definition as never,
    );
    sendJson(response, {
      object: "canvas_trigger_check",
      valid: true,
      diagnostics: [],
      prospective_digests: {
        manifest: result.manifest_digest,
        output_contract: result.output_contract_digest,
        semantic_definition: result.semantic_definition_digest,
      },
    });
    return true;
  }
  if (operation === "preview") {
    exactObject(body, ["manifest", "sample_body", "sample_headers"], "Trigger preview");
    const manifest = body.manifest as never;
    const policy = service.store.getPolicy(
      (body.manifest as { transport: { policy_digest: string } }).transport.policy_digest,
    );
    if (!policy) throw httpError(422, "The manifest policy artifact is not persisted.");
    const result = service.preview({
      manifest,
      policy,
      body: decodeBody(body.sample_body),
      headers: body.sample_headers as never,
    });
    const checked = service.check(manifest, policy);
    let persistedRelease;
    try {
      persistedRelease = service.store.getReleaseByManifestDigest(checked.manifest_digest);
    } catch (error) {
      if (
        typeof error === "object" &&
        error &&
        "code" in error &&
        error.code === "ambiguous_release"
      )
        throw httpError(422, "The manifest has multiple persisted releases.");
      throw error;
    }
    if (!persistedRelease)
      throw httpError(422, "The manifest has no persisted release to preview.");
    sendJson(response, {
      object: "canvas_trigger_preview",
      prospective_release_digest: persistedRelease.release_digest,
      claims: result.claims,
      checks: (manifest as { checks: readonly unknown[] }).checks,
      persisted: false,
    });
    return true;
  }
  if (operation === "releases" || operation === "publish") {
    sendJson(response, service.publish(body as never), 201);
    return true;
  }
  if (operation === "lifecycle" || ["activate", "deactivate", "retire"].includes(operation)) {
    const lifecycle = (body.lifecycle ?? body) as never;
    const published = service.publishLifecycle(lifecycle);
    sendJson(response, { object: "canvas_trigger_lifecycle", lifecycle: published });
    return true;
  }
  if (operation === "lifecycle/advance") {
    exactObject(body, ["release_id", "authorization_revision"], "Lifecycle advance");
    const lifecycle = service.advancePublishedLifecycle(body as never);
    sendJson(response, { object: "canvas_trigger_lifecycle", lifecycle });
    return true;
  }
  if (operation === "repair") {
    sendJson(response, poller ? await poller.repair() : await service.repair());
    return true;
  }
  if (operation === "test") {
    const releaseId = String(body.release_id ?? "");
    const artifacts = service.store.getArtifactsByReleaseId(releaseId);
    if (!artifacts) throw new Error(`Unknown generic webhook release ${releaseId}.`);
    service.test({
      manifest: artifacts.manifest,
      policy: artifacts.policy,
      body: decodeBody(body.body),
      headers: body.headers as never,
    });
    const messageId = `msg_${createHash("sha256")
      .update(
        canonicalWorkflowJson({
          release_id: releaseId,
          manual_nonce: body.manual_nonce,
          body: body.body,
        }),
      )
      .digest("hex")}`;
    sendJson(response, {
      object: "canvas_trigger_test",
      mode: "manual_test",
      provider_acceptance: false,
      message_id: messageId,
      evidence_id: `evi_${releaseId}`,
    });
    return true;
  }
  return false;
}
