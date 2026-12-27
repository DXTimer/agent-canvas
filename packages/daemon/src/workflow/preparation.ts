import { createHash, createHmac } from "node:crypto";
import {
  canonicalWorkflowJson,
  validateWorkflowJsonValue,
  workflowPrimitiveWebhookPorts,
  workflowTriggerSetupSchema,
  type FilesystemContextRecord,
  type ProviderInstanceRecord,
  type WorkflowAuthoredExecutableDocument,
  type WorkflowExecutableDocumentV5,
  type WorkflowPreparationCheck,
  type WorkflowTriggerSetup,
  type WorkflowValidationIssue,
  type WorkflowVersion,
  type GenericWebhookManifest,
  type GenericWebhookPolicy,
} from "@agent-canvas/shared";
import { startWorkflowExecutionRequestSchema } from "@agent-canvas/shared/schemas/workflow-execution";
import type { SchemaDatabase } from "../db/migrations";
import { portsSchema } from "./scheduler";
import {
  buildHeraldActivationPayload,
  validateGenericWebhookWorkflowInputCompatibility,
  type GenericWebhookTriggerService,
} from "./generic-webhook-trigger-v3";
import type { WorkflowHeraldManagementService } from "./herald-management";
import {
  createTriggerRegistration,
  registrationExpectsEnabled,
  type RegistrationAuthority,
} from "./trigger-registration";

const sha = (value: unknown): `sha256:${string}` =>
  `sha256:${createHash("sha256").update(canonicalWorkflowJson(value)).digest("hex")}`;

const key = (workflowId: string, triggerId: string) => sha([workflowId, triggerId]).slice(7, 39);
const operationId = (value: string) => {
  const hex = sha(value).slice(7, 39);
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-5${hex.slice(13, 16)}-a${hex.slice(17, 20)}-${hex.slice(20)}`;
};

export function createWorkflowPreparation(input: {
  db: SchemaDatabase;
  hostId: string;
  contexts: () => readonly FilesystemContextRecord[];
  providers: () => readonly ProviderInstanceRecord[];
  herald: WorkflowHeraldManagementService;
  webhooks: GenericWebhookTriggerService;
  resolveCredential: (reference: string) => Promise<string>;
  credentialAvailable: (reference: string) => boolean;
  signingSecret?: string;
  controlConnection?: { url: string; credentialRef: string; ingressUrl?: string };
  authorizeRegistration: (
    bindingId: string,
    integrationId: string,
  ) => Promise<RegistrationAuthority>;
  fetchImpl?: typeof fetch;
  now?: () => string;
}) {
  const now = input.now ?? (() => new Date().toISOString());
  const register = createTriggerRegistration({
    authorize: input.authorizeRegistration,
    fetchImpl: input.fetchImpl,
  });
  const setupDigest = (
    document: WorkflowExecutableDocumentV5,
    triggerId: string,
    setup: WorkflowTriggerSetup,
  ) => {
    const { source } = input.herald.read(setup.sourceId);
    return sha({
      setup,
      source: { config: source.config, queue: source.queue },
      signingKey: sha(input.signingSecret ?? ""),
      trigger: document.triggers.find((trigger) => trigger.id === triggerId),
      ports: workflowPrimitiveWebhookPorts(document, triggerId),
    });
  };
  const callbackUrl = (source: ReturnType<typeof input.herald.read>["source"]) =>
    new URL(
      `/v3/ingest/${encodeURIComponent(source.customerId)}/${encodeURIComponent(source.endpointName)}/${encodeURIComponent(source.queue.incarnation)}`,
      input.controlConnection?.ingressUrl ?? source.config!.dataUrl,
    ).href;
  const checkRuntime = (document: WorkflowExecutableDocumentV5): WorkflowPreparationCheck => {
    try {
      const runtime = startWorkflowExecutionRequestSchema
        .pick({ execution: true, inputs: true })
        .parse(document.primitives.runtime);
      const context = input
        .contexts()
        .find(
          (context) =>
            context.id === runtime.execution.contextId && context.hostId === input.hostId,
        );
      if (!context) throw new Error("Choose an available checkout on the workflow's host.");
      const provider = input
        .providers()
        .find(
          (provider) =>
            provider.id === runtime.execution.providerInstanceId &&
            provider.enabled &&
            provider.hostId === input.hostId,
        );
      if (!provider) throw new Error("Choose an enabled runtime provider on the workflow's host.");
      if (runtime.execution.runtimeAdapter && runtime.execution.runtimeAdapter !== provider.kind)
        throw new Error("The runtime selection does not match its provider.");
      const errors = validateWorkflowJsonValue(
        portsSchema(document.inputs),
        runtime.inputs,
        "inputs",
      );
      if (errors.length) throw new Error(errors.map((error) => error.message).join(" "));
      return {
        id: "runtime",
        title: "Workflow runtime",
        status: "ready",
        message: "Checkout, provider and inputs are configured.",
      };
    } catch (error) {
      return {
        id: "runtime",
        title: "Workflow runtime",
        status: "blocked",
        message: document.primitives.runtime
          ? String(error instanceof Error ? error.message : error)
          : "Prepare the workflow runtime and inputs before activation.",
      };
    }
  };

  const artifacts = (
    workflowId: string,
    document: WorkflowExecutableDocumentV5,
    triggerId: string,
    setup: WorkflowTriggerSetup,
  ) => {
    const trigger = document.triggers.find((trigger) => trigger.id === triggerId);
    if (!trigger || trigger.kind !== "external_event")
      throw new Error("Select an external event trigger from this workflow.");
    if (!registrationExpectsEnabled(setup.registration))
      throw new Error("The provider webhook must be enabled to deliver this trigger's events.");
    const { source } = input.herald.read(setup.sourceId);
    if (source.route && source.route.workflowId !== workflowId)
      throw new Error("This event source belongs to another workflow. Prepare a separate source.");
    if (source.integrationId !== trigger.integrationId)
      throw new Error("The trigger must use the selected source's integration identity.");
    const policy = setup.policy as unknown as GenericWebhookPolicy;
    if (policy.mode !== "production")
      throw new Error("Workflow triggers require a production policy.");
    const mappings = setup.inputs.map(({ claimId, inputId, type }) => ({
      claim_id: claimId,
      input_id: inputId,
      type,
    }));
    const output = {
      object: "canvas_output_contract" as const,
      id: `output_${key(workflowId, triggerId)}`,
      version: 1,
      fields: mappings.map((field) => ({ id: field.input_id, type: field.type })),
    };
    const outputContract = { ...output, digest: sha(output) };
    const manifest: GenericWebhookManifest = {
      object: "canvas_trigger_manifest",
      format_version: 1,
      content_manifest_version: 1,
      trigger_id: triggerId,
      event_key: `${trigger.eventContract.capabilityId}@${trigger.eventContract.version}`,
      transport: {
        kind: "herald_http_v3",
        endpoint_id: source.endpointName,
        policy_digest: sha(policy),
      },
      source: { source_id: source.id, source_revision: source.sourceRevision },
      selectors: policy.selectors.map((selector) => ({
        claim_id: selector.id,
        input_id:
          mappings.find((mapping) => mapping.claim_id === selector.id)?.input_id ?? selector.id,
        type: selector.type,
      })),
      checks: policy.checks.map((check) => ({
        claim_id: check.selector,
        operator: check.operator,
        ...(check.value === undefined ? {} : { value: check.value }),
        ...(check.values === undefined ? {} : { values: check.values }),
      })),
      extract: mappings,
      output_contract: outputContract,
      semantic_identity: {
        namespace: trigger.eventContract.capabilityId,
        version: trigger.eventContract.version,
        parts: setup.identity.parts,
        constraints: { all: setup.identity.constraints },
      },
      provider_recipe: { id: policy.scheme, version: policy.verifier_version },
      authorization_scope_id: `scope_${key(workflowId, triggerId)}`,
    };
    input.webhooks.check(manifest, policy, outputContract, manifest.semantic_identity);
    validateGenericWebhookWorkflowInputCompatibility({
      binding: { input_map: mappings },
      workflowInputs: workflowPrimitiveWebhookPorts(document, triggerId),
    });
    for (const port of workflowPrimitiveWebhookPorts(document, triggerId))
      if (port.required && !mappings.some((mapping) => mapping.input_id === port.id))
        throw new Error(`Map the required event field ${port.id}.`);
    return { manifest, policy, outputContract, mappings, source };
  };

  const checkTrigger = (
    workflowId: string,
    document: WorkflowExecutableDocumentV5,
    triggerId: string,
  ): WorkflowPreparationCheck => {
    try {
      const webhook = document.primitives.webhooks?.find(
        (webhook) => webhook.triggerId === triggerId,
      );
      if (!webhook?.setup)
        throw new Error("Register this trigger through trigger.prepare before activation.");
      const setup = workflowTriggerSetupSchema.parse(webhook.setup);
      if (!input.webhooks.status().lifecycleAuthorityConfigured)
        throw new Error("Connect Herald on this host; its activation credential is missing.");
      if (!input.controlConnection)
        throw new Error(
          "Connect Herald's setup service on this host before preparing event triggers.",
        );
      const { source } = artifacts(workflowId, document, triggerId, setup);
      if (source.configuration !== "configured")
        throw new Error("Configure the event source's connection and credential.");
      for (const ref of [input.controlConnection.credentialRef])
        if (!input.credentialAvailable(ref))
          throw new Error(
            "An event setup credential is unavailable. Reconnect its credential source.",
          );
      const receipt = input.db
        .prepare(
          "SELECT setup_digest FROM workflow_trigger_preparations WHERE workflow_id=? AND trigger_id=?",
        )
        .get(workflowId, triggerId) as { setup_digest: string } | undefined;
      if (receipt?.setup_digest !== setupDigest(document, triggerId, setup))
        throw new Error(
          "Prepare this trigger's current configuration; no matching registration check exists.",
        );
      return {
        id: triggerId,
        title: "Event trigger",
        status: "ready",
        message:
          "Provider webhook verified and receiver policy prepared. Activation checks reception access.",
      };
    } catch (error) {
      return {
        id: triggerId,
        title: "Event trigger",
        status: "blocked",
        message: error instanceof Error ? error.message : String(error),
      };
    }
  };

  const checks = (
    workflowId: string,
    document: WorkflowAuthoredExecutableDocument,
  ): WorkflowPreparationCheck[] => {
    if (
      document.documentSchemaVersion !== 5 ||
      !document.steps.some((step) => step.kind === "event_loop")
    )
      return [];
    return [
      checkRuntime(document),
      ...document.triggers
        .filter((trigger) => trigger.kind === "external_event")
        .map((trigger) => checkTrigger(workflowId, document, trigger.id)),
    ];
  };
  const receptionEnabled = (document: WorkflowExecutableDocumentV5) =>
    document.triggers
      .filter((trigger) => trigger.kind === "external_event")
      .every((trigger) => {
        const setup = document.primitives.webhooks?.find(
          (webhook) => webhook.triggerId === trigger.id,
        )?.setup;
        if (!setup) return false;
        try {
          const source = input.herald.read(setup.sourceId).source;
          return source.status === "active" && source.connection === "passed";
        } catch {
          return false;
        }
      });
  const issues = (
    workflowId: string,
    document: WorkflowAuthoredExecutableDocument,
  ): WorkflowValidationIssue[] =>
    checks(workflowId, document)
      .filter((check) => check.status === "blocked")
      .map((check) => ({
        code: "workflow_setup_required",
        severity: "error",
        stage: "setup",
        path:
          check.id === "runtime"
            ? "executable.primitives.runtime"
            : `executable.triggers.${check.id}`,
        message: check.message,
      }));

  const control = async (
    path: string,
    body: unknown,
    headers: Record<string, string> = {},
    method = "POST",
  ) => {
    if (!input.controlConnection) throw new Error("Connect Herald's setup service on this host.");
    const url = new URL(input.controlConnection.url);
    const octets = url.hostname.split(".").map(Number);
    const tailnet = octets.length === 4 && octets[0] === 100 && octets[1] >= 64 && octets[1] <= 127;
    if (
      url.username ||
      url.password ||
      url.search ||
      url.hash ||
      (url.protocol !== "https:" &&
        !(
          url.protocol === "http:" &&
          (tailnet || ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname))
        ))
    )
      throw new Error("Herald control must use HTTPS, loopback HTTP or the private tailnet.");
    if (!input.credentialAvailable(input.controlConnection.credentialRef))
      throw new Error("The Herald control credential is unavailable.");
    const token = await input.resolveCredential(input.controlConnection.credentialRef);
    const response = await (input.fetchImpl ?? fetch)(new URL(path, url), {
      method,
      redirect: "error",
      signal: AbortSignal.timeout(15_000),
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json", ...headers },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    if (!response.ok) {
      const detail = (await response.json().catch(() => ({}))) as { error?: { code?: unknown } };
      const code =
        typeof detail.error?.code === "string" && /^[a-z_]{1,80}$/.test(detail.error.code)
          ? `: ${detail.error.code}`
          : "";
      throw new Error(`Herald setup failed (HTTP ${response.status}${code}).`);
    }
    return (await response.json()) as Record<string, unknown>;
  };

  const prepareTrigger = async (
    workflowId: string,
    document: WorkflowExecutableDocumentV5,
    triggerId: string,
    raw: unknown,
  ) => {
    const setup = workflowTriggerSetupSchema.parse(raw);
    const { policy, source, manifest } = artifacts(workflowId, document, triggerId, setup);
    if (source.status === "active") {
      if (
        checkTrigger(
          workflowId,
          {
            ...document,
            primitives: {
              ...document.primitives,
              webhooks: document.primitives.webhooks!.map((webhook) =>
                webhook.triggerId === triggerId ? { ...webhook, setup } : webhook,
              ),
            },
          },
          triggerId,
        ).status !== "ready"
      )
        throw new Error(
          "Prepare changes on a separate source so the current workflow keeps receiving its existing events.",
        );
      await register(setup.registration, source.integrationId, "", callbackUrl(source), true);
      const checked = await input.herald.check(source.id);
      if (checked.source.connection !== "passed")
        throw new Error("The live event source check failed.");
      return {
        setup,
        status: "ready" as const,
        message: "Existing provider registration and connection checked.",
      };
    }
    if (!input.webhooks.status().lifecycleAuthorityConfigured)
      throw new Error(
        "Connect Herald on this host before preparing event triggers; its activation credential is missing.",
      );
    if (!input.signingSecret) throw new Error("The host webhook signing authority is unavailable.");
    const secret = createHmac("sha256", input.signingSecret)
      .update(`canvas:provider-webhook:v1:${source.id}`)
      .digest("hex");
    const idempotencyKey = operationId(key(workflowId, `${triggerId}:${sha(policy)}`));
    const result = await control(
      `/v3/endpoints/${encodeURIComponent(source.endpointName)}/policy`,
      {
        endpoint_id: source.endpointName,
        policy,
        secret,
        key_id: `provider_${key(workflowId, triggerId)}`,
        key_version: String(policy.revision),
        idempotency_key: idempotencyKey,
      },
      { "Idempotency-Key": idempotencyKey },
      "PUT",
    );
    if (result.policy_digest !== manifest.transport.policy_digest)
      throw new Error("Herald did not confirm the exact event policy.");
    // Consumer authorization belongs to Activate. Verify receiver identity through
    // its configured control connection without prematurely enabling consumption.
    const keys = await control(
      `/v3/endpoints/${encodeURIComponent(source.endpointName)}/assertion-keys`,
      undefined,
      {},
      "GET",
    );
    const pins = input.db
      .prepare("SELECT pinned_assertion_keys_json FROM workflow_herald_sources WHERE id=?")
      .get(source.id) as { pinned_assertion_keys_json: string };
    const expectedKeys = JSON.parse(pins.pinned_assertion_keys_json) as {
      kid: string;
      keyVersion: number;
      publicKey: string;
    }[];
    if (
      !Array.isArray(keys.data) ||
      !expectedKeys.every((pin) =>
        (keys.data as Record<string, unknown>[]).some(
          (key) =>
            key.kid === pin.kid &&
            Number(key.key_version) === pin.keyVersion &&
            key.public_key === pin.publicKey &&
            Number(key.ring_revision) === source.config!.pinnedRingRevision &&
            key.state === "active",
        ),
      )
    )
      throw new Error(
        "Herald's assertion keys do not match this event source's configured identity.",
      );
    await register(setup.registration, source.integrationId, secret, callbackUrl(source));
    input.db
      .prepare(
        "INSERT INTO workflow_trigger_preparations VALUES(?,?,?,?,?,?) ON CONFLICT(workflow_id,trigger_id) DO UPDATE SET setup_digest=excluded.setup_digest,source_id=excluded.source_id,source_revision=excluded.source_revision,checked_at=excluded.checked_at",
      )
      .run(
        workflowId,
        triggerId,
        setupDigest(document, triggerId, setup),
        source.id,
        source.sourceRevision,
        now(),
      );
    return {
      setup,
      status: "ready" as const,
      message:
        "Provider webhook verified and receiver policy prepared. Activation will check reception access and enable processing.",
    };
  };

  const activateTriggers = async (version: WorkflowVersion) => {
    if (version.executable.documentSchemaVersion !== 5) return;
    for (const webhook of version.executable.primitives.webhooks ?? []) {
      if (!webhook.setup)
        throw new Error(`Prepare trigger ${webhook.triggerId} before activation.`);
      const setup = webhook.setup;
      const { manifest, policy, outputContract, mappings, source } = artifacts(
        version.workflowId,
        version.executable,
        webhook.triggerId,
        setup,
      );
      await register(setup.registration, source.integrationId, "", callbackUrl(source), true);
      const releaseId = `rel_${key(version.workflowId, webhook.triggerId)}_${version.version}`;
      let release = input.webhooks.store.getRelease(releaseId);
      if (!release)
        release = input.webhooks.publish({
          manifest,
          policy,
          output_contract: outputContract,
          workflow_digest: version.digest as `fnv1a64:${string}`,
          author: version.activatedBy.id,
          created_at: version.activatedAt,
          release_id: releaseId,
          binding: {
            object: "canvas_workflow_binding",
            format_version: 1,
            binding_id: `bnd_${key(version.workflowId, webhook.triggerId)}`,
            workflow_id: version.workflowId,
            workflow_version: version.version,
            workflow_digest: version.digest as `fnv1a64:${string}`,
            trigger_id: webhook.triggerId,
            source_id: source.id,
            source_revision: source.sourceRevision,
            binding_revision: version.version,
            authorization_scope_id: manifest.authorization_scope_id,
            state: "active",
            created_at: version.activatedAt,
            input_map: mappings,
          },
        });
      const consumer = input.db
        .prepare("SELECT consumer_credential_ref FROM workflow_herald_sources WHERE id=?")
        .get(source.id) as { consumer_credential_ref: string };
      const credential = await input.resolveCredential(consumer.consumer_credential_ref);
      const idempotencyKey = operationId(release.release_id);
      type Activation = {
        release_id: string;
        expected_etag: string;
        admission_fence: number;
        response_json: string | null;
      };
      let activation = input.db
        .prepare("SELECT * FROM workflow_trigger_activations WHERE release_id=?")
        .get(releaseId) as Activation | undefined;
      if (!activation) {
        const previous = input.db
          .prepare(
            "SELECT * FROM workflow_trigger_activations WHERE source_id=? ORDER BY admission_fence DESC LIMIT 1",
          )
          .get(source.id) as Activation | undefined;
        if (previous && !previous.response_json)
          throw new Error(
            "A previous event activation has an uncertain result. Retry that version before changing its trigger.",
          );
        const expected = previous ? String(JSON.parse(previous.response_json!).etag) : '"0"';
        activation = {
          release_id: releaseId,
          expected_etag: expected,
          admission_fence: (previous?.admission_fence ?? 0) + 1,
          response_json: null,
        };
        input.db
          .prepare("INSERT INTO workflow_trigger_activations VALUES(?,?,?,?,NULL)")
          .run(releaseId, source.id, expected, activation.admission_fence);
      }
      const body = buildHeraldActivationPayload({
        endpoint_id: source.endpointName,
        source_id: source.id,
        source_revision: release.source_revision,
        release,
        policy_digest: manifest.transport.policy_digest,
        policy_revision: policy.revision,
        mode: "production",
        audience: source.config!.pinnedAudience,
        credential_ref: credential,
        idempotency_key: idempotencyKey,
        admission_fence: activation.admission_fence,
      });
      const result = activation.response_json
        ? (JSON.parse(activation.response_json) as Record<string, unknown>)
        : await control(
            `/v3/endpoints/${encodeURIComponent(source.endpointName)}/authorization/activate`,
            body,
            {
              "Idempotency-Key": idempotencyKey,
              "If-Match": activation.expected_etag,
              "X-Herald-Customer-Id": source.customerId,
              "X-Herald-Incarnation": source.queue.incarnation,
            },
          );
      const revision = Number(result.authorization_revision);
      if (
        !Number.isSafeInteger(revision) ||
        revision !== activation.admission_fence ||
        typeof result.etag !== "string"
      )
        throw new Error("Herald did not confirm event activation.");
      input.db
        .prepare("UPDATE workflow_trigger_activations SET response_json=? WHERE release_id=?")
        .run(JSON.stringify(result), releaseId);
      input.webhooks.advancePublishedLifecycle({
        release_id: release.release_id,
        authorization_revision: revision,
      });
      const checked = await input.herald.check(source.id);
      if (checked.source.connection !== "passed")
        throw new Error(
          checked.source.check?.diagnostic ?? "Event source verification failed during activation.",
        );
    }
  };
  const enableTriggers = (document: WorkflowExecutableDocumentV5) => {
    const enabled: string[] = [];
    const undo = () => {
      for (const id of enabled) {
        const source = input.herald.read(id).source;
        input.herald.setStatus(id, {
          expectedSourceRevision: source.sourceRevision,
          status: "disabled",
        });
      }
    };
    try {
      for (const webhook of document.primitives.webhooks ?? []) {
        const source = input.herald.read(webhook.setup!.sourceId).source;
        if (source.status !== "active") {
          input.herald.setStatus(source.id, {
            expectedSourceRevision: source.sourceRevision,
            status: "active",
          });
          enabled.push(source.id);
        }
      }
      return undo;
    } catch (error) {
      undo();
      throw error;
    }
  };
  const disableTriggers = (document: WorkflowExecutableDocumentV5) => {
    for (const webhook of document.primitives.webhooks ?? []) {
      const source = input.herald.read(webhook.setup!.sourceId).source;
      if (source.status === "active")
        input.herald.setStatus(source.id, {
          expectedSourceRevision: source.sourceRevision,
          status: "disabled",
        });
    }
  };
  return {
    checks,
    issues,
    receptionEnabled,
    checkRuntime,
    prepareTrigger,
    activateTriggers,
    enableTriggers,
    disableTriggers,
    sources: input.herald.list,
    bootstrapSource: input.herald.bootstrap,
  };
}

export type WorkflowPreparation = ReturnType<typeof createWorkflowPreparation>;
