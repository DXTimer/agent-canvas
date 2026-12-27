/** Real GitHub → Herald v3 → daemon acceptance, isolated from production services. */
import { readFile, writeFile, mkdir } from "node:fs/promises";
import { join } from "node:path";
import { randomBytes, randomUUID, createHash } from "node:crypto";
import assert from "node:assert/strict";
import { canonicalWorkflowJson, type WorkflowPrimitiveInstance } from "@agent-canvas/shared";
import { buildHeraldActivationPayload } from "../packages/daemon/src/workflow/generic-webhook-trigger-v3";
import { InfisicalHostRuntime } from "../packages/daemon/src/secrets/infisical-host-runtime";
import {
  createManagedCredentialBroker,
  encodeCredentialReference,
} from "../packages/daemon/src/integrations/managed-credential-broker";

assert.ok(process.argv.includes("--live"));
const directory = (await readFile("/tmp/workflow-github-acceptance-current", "utf8")).trim();
const markerPath = join(directory, "acceptance.json");
const marker = JSON.parse(await readFile(markerPath, "utf8"));
assert.equal(marker.kind, "workflow-github-acceptance");
const privatePath = join(directory, "herald-private.json");
const phase = process.argv.find((value) => value.startsWith("--phase="))?.slice(8);
const save = () => writeFile(markerPath, JSON.stringify(marker, null, 2) + "\n", { mode: 0o600 });
const base = "http://127.0.0.1:43931";
async function api(path: string, body?: unknown) {
  const response = await fetch(base + path, {
    method: body === undefined ? "GET" : "POST",
    headers: { origin: base, "content-type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const result = await response.json();
  if (!response.ok) throw new Error(`${path}: ${response.status} ${JSON.stringify(result)}`);
  return result;
}
async function github(path: string, body?: unknown, method = body === undefined ? "GET" : "POST") {
  const child = Bun.spawn(
    ["gh", "api", path, "--method", method, ...(body === undefined ? [] : ["--input", "-"])],
    {
      stdin: body === undefined ? "ignore" : Buffer.from(JSON.stringify(body)),
      stdout: "pipe",
      stderr: "pipe",
    },
  );
  const [out, err, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  if (code !== 0) throw new Error(`GitHub ${path}: ${err}`);
  return out ? JSON.parse(out) : undefined;
}
async function admin(
  path: string,
  body?: unknown,
  method = body === undefined ? "GET" : "POST",
  headers: Record<string, string> = {},
) {
  const configuration = JSON.parse(await readFile(privatePath, "utf8"));
  const response = await fetch("http://127.0.0.1:43934" + path, {
    method,
    headers: {
      authorization: "Bearer " + configuration.operator,
      "content-type": "application/json",
      ...headers,
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const result = await response.json();
  if (!response.ok) throw new Error(`Herald ${path}: ${response.status} ${JSON.stringify(result)}`);
  return result;
}
const digest = (value: unknown) =>
  "sha256:" + createHash("sha256").update(canonicalWorkflowJson(value)).digest("hex");
if (phase === "init") {
  assert.ok(!marker.herald);
  const configuration = {
    encryption: randomBytes(32).toString("hex"),
    operator: randomBytes(32).toString("hex"),
    provider: randomBytes(32).toString("hex"),
    consumer: "credential://" + randomBytes(32).toString("hex"),
    lifecycle: randomBytes(32).toString("hex"),
  };
  await writeFile(privatePath, JSON.stringify(configuration), { mode: 0o600, flag: "wx" });
  marker.herald = {
    endpoint: "end_" + randomUUID().replaceAll("-", ""),
    customer: "cus_" + randomUUID().replaceAll("-", ""),
    incarnation: "inc_" + randomUUID().replaceAll("-", ""),
    sourceId: "src_parlour_acceptance",
    triggerId: "parlour-merged-webhook",
    scopeId: "scope_parlour_acceptance",
  };
  await save();
  const broker = await createManagedCredentialBroker(new InfisicalHostRuntime());
  for (const name of ["consumer", "lifecycle"] as const) {
    const ref = encodeCredentialReference({
      connection: "default",
      projectId: marker.credentials.projectId,
      environment: "dev",
      path: "/",
      key: "HERALD_ACCEPTANCE_" + name.toUpperCase(),
    });
    await broker.put(ref, { token: configuration[name] });
    marker.herald[name + "Ref"] = ref;
    await save();
  }
  console.log({ initialized: true, endpoint: marker.herald.endpoint });
} else if (phase === "provision") {
  const h = marker.herald;
  assert.ok(!h.policy);
  const configuration = JSON.parse(await readFile(privatePath, "utf8"));
  h.publicUrl = (await readFile(join(directory, "tunnel.log"), "utf8")).match(
    /https:\/\/[a-z-]+\.trycloudflare\.com/,
  )?.[0];
  assert.ok(h.publicUrl);
  const repository = await github(`repos/${marker.repository}`);
  h.repositoryId = String(repository.id);
  const fixture = JSON.parse(
    await readFile(
      "docs/contracts/generic-webhook-trigger-v3/fixtures/github.issue.opened@1.json",
      "utf8",
    ),
  );
  const claims = [
    ["repo", "/repository/id", "uint64"],
    ["action", "/action", "string"],
    ["merged", "/pull_request/merged", "boolean"],
    ["base", "/pull_request/base/ref", "string"],
    ["number", "/pull_request/number", "uint64"],
    ["title", "/pull_request/title", "string"],
    ["url", "/pull_request/html_url", "string"],
    ["sha", "/pull_request/merge_commit_sha", "string"],
    ["merged_at", "/pull_request/merged_at", "string"],
  ];
  h.policy = {
    ...fixture.policy,
    policy_id: "hip_parlour_acceptance",
    secret_ref: "secret://parlour/acceptance",
    selectors: claims.map(([id, pointer, type]) => ({
      id: "c_" + id,
      source: "body_pointer",
      pointer,
      type,
      required: true,
      integrity: "authenticated_body",
      authority: "authenticated",
    })),
    checks: [
      { id: "repo", selector: "c_repo", operator: "equals", value: repository.id },
      { id: "closed", selector: "c_action", operator: "equals", value: "closed" },
      { id: "merged", selector: "c_merged", operator: "equals", value: true },
      { id: "main", selector: "c_base", operator: "equals", value: "main" },
    ],
  };
  const policyKey = randomUUID();
  h.policyResult = await admin(
    `/v3/endpoints/${h.endpoint}/policy`,
    {
      endpoint_id: h.endpoint,
      policy: h.policy,
      secret: configuration.provider,
      key_id: "prov_parlour_acceptance",
      key_version: "1",
      idempotency_key: policyKey,
    },
    "PUT",
    { "Idempotency-Key": policyKey },
  );
  await save();
  const keyOp = randomUUID();
  h.keyResult = await admin(
    `/v3/endpoints/${h.endpoint}/assertion-keys/provision`,
    { endpoint_id: h.endpoint, if_match: "0", idempotency_key: keyOp },
    "POST",
    { "Idempotency-Key": keyOp },
  );
  await save();
  h.discovery = await admin(`/v3/endpoints/${h.endpoint}/assertion-keys`);
  await save();
  console.log({ policy: h.policyResult, key: h.keyResult, discovery: h.discovery });
} else if (phase === "bootstrap") {
  const h = marker.herald;
  assert.ok(!h.source);
  const keys = h.discovery.data;
  const instanceResult = Bun.spawnSync([
    "/opt/homebrew/bin/redis-cli",
    "-p",
    "43932",
    "HGET",
    "v3:service",
    "service_instance_id",
  ]);
  assert.equal(instanceResult.exitCode, 0);
  const instance = instanceResult.stdout.toString().trim();
  assert.match(instance, /^[a-f0-9]{64}$/);
  const pins = keys.map((key: { kid: string; key_version: string; public_key: string }) => ({
    kid: key.kid,
    keyVersion: Number(key.key_version),
    publicKey: key.public_key,
  }));
  h.source = (
    await api("/api/workflows/external-triggers/sources/bootstrap", {
      integrationId: "herald-parlour-acceptance",
      queue: {
        serviceInstanceId: instance,
        customerId: h.customer,
        endpointName: h.endpoint,
        incarnation: h.incarnation,
      },
      repositoryId: h.repositoryId,
      dataUrl: h.publicUrl,
      credentialRefSelector: h.consumerRef,
      pinnedServiceInstanceId: instance,
      pinnedAudience: h.endpoint,
      pinnedRingRevision: Number(h.keyResult.ring_revision),
      pinnedAssertionKeys: pins,
    })
  ).source;
  h.sourceId = h.source.id;
  await save();
  console.log({ sourceId: h.sourceId, revision: h.source.sourceRevision });
} else if (phase === "author") {
  const h = marker.herald;
  assert.ok(!h.proposal);
  h.executionProfile = (
    await api("/api/workflow-execution-profiles", {
      id: "github-webhook-acceptance",
      version: 1,
      title: "GitHub webhook acceptance",
      providerInstanceId: "claude-sdk",
      runtimeAdapter: "claude-code",
      runtimeMode: "approval-required",
      model: "claude-sonnet-4-6",
    })
  ).profile;
  await save();
  const original = (await api(`/api/workflows/${marker.rootWorkflowId}/versions/1`)).version
    .executable;
  const goal = `Author a second schema-v5 workflow titled "Parlour webhook release" for real generic-webhook ingress acceptance on ${marker.repository}. Use workflow proposal tools and finish without questions. Do not execute GitHub actions. Start with this previously agent-authored polling workflow: ${JSON.stringify(original)}. Keep its exact pinned plan handler, release script reference, environment, declared credentials, bindings, ports, and approval semantics. Remove all schedules and poll_cursor state. Keep run release_plan state. Keep github.merged event type and all its fields, but change number schema from integer to string because generic webhook uint64 claims map losslessly to decimal strings; the existing handler accepts these values. Keep literal entity key ${marker.repository}/main. Add primitives.webhooks [{triggerId:'${h.triggerId}',eventType:'github.merged'}]. Set triggers to a manual trigger plus external_event with id '${h.triggerId}', eventContract {capabilityId:'github.pull_request.merged',version:1}, integrationId:'herald-parlour-acceptance', predicates:[],inputBindings:[],runtimePolicy:{profile:{id:'github-webhook-acceptance',version:1},context:{kind:'fixed',contextId:'${marker.execution.contextId}'}},correlation:{kind:'event'},lateDelivery:{maxAgeMs:86400000}. Use empty layout, discover contracts and resolve all returned errors. Publish the complete proposal. Reusing immutable script assets is intended and no new code is needed.`;
  const created = await api("/api/workflows/authoring-proposals", {
    goal,
    hostId: "github-primitives-acceptance",
    runtimeAdapter: "claude-code",
    providerInstanceId: "claude-sdk",
  });
  h.proposal = created.proposal.id;
  await save();
  const launch = await api(`/api/workflows/authoring-proposals/${h.proposal}/launch`, {
    idempotencyKey: h.proposal + ":launch",
  });
  h.session = launch.operation.reservedSessionId;
  await save();
  console.log({ proposal: h.proposal, session: h.session });
} else if (phase === "save-workflow") {
  const h = marker.herald;
  const { proposal } = await api(`/api/workflows/authoring-proposals/${h.proposal}`);
  assert.ok(proposal.executable);
  assert.deepEqual(
    proposal.issues.filter((x: { severity: string }) => x.severity === "error"),
    [],
  );
  if (!proposal.savedWorkflowId)
    await api(`/api/workflows/authoring-proposals/${h.proposal}/save`, {
      expectedRevision: proposal.revision,
    });
  h.workflowId = (
    await api(`/api/workflows/authoring-proposals/${h.proposal}`)
  ).proposal.savedWorkflowId;
  await save();
  const { draft } = await api(`/api/workflows/${h.workflowId}/draft`);
  const { workflow } = await api(`/api/workflows/${h.workflowId}`);
  h.version = (
    workflow.activeVersion
      ? await api(`/api/workflows/${h.workflowId}/versions/${workflow.activeVersion}`)
      : await api(`/api/workflows/${h.workflowId}/activate`, {
          expectedRevision: draft.revision,
          expectedLayoutRevision: draft.layoutRevision,
        })
  ).version;
  await save();
  h.deployment = await api(`/api/workflow-primitives/${h.workflowId}/deploy`, {
    version: h.version.version,
    expectedDigest: h.version.digest,
    execution: marker.execution,
    inputs: {},
    reason: "Real GitHub generic-webhook acceptance",
  });
  await save();
  console.log({ workflow: h.workflowId, digest: h.version.digest });
} else if (phase === "repair-policy") {
  const h = marker.herald;
  const configuration = JSON.parse(await readFile(privatePath, "utf8"));
  h.source = (await api(`/api/workflows/external-triggers/sources/${h.sourceId}`)).source;
  if (h.source.status === "active")
    h.source = (
      await api(`/api/workflows/external-triggers/sources/${h.sourceId}/status`, {
        expectedSourceRevision: h.source.sourceRevision,
        status: "disabled",
      })
    ).source;
  await save();
  const consumerCall = async (
    path: string,
    body?: Record<string, unknown> & { idempotency_key: string },
  ) => {
    const response = await fetch("http://127.0.0.1:43933" + path, {
      method: body ? "POST" : "GET",
      headers: {
        authorization: "Bearer " + configuration.consumer,
        "content-type": "application/json",
        ...(body ? { "Idempotency-Key": body.idempotency_key } : {}),
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    const value = await response.json();
    assert.ok(response.ok, JSON.stringify(value));
    return value;
  };
  const poll = await consumerCall(`/v3/endpoints/${h.endpoint}/messages`);
  h.quarantinedSetupMessages ??= [];
  for (const item of poll.data) {
    assert.ok(item.claims.some((c: { id: string }) => c.id === "c_mergedAt"));
    const lease = await consumerCall(`/v3/messages/${item.message_id}/lease`, {
      message_id: item.message_id,
      consumer_id: "consumer_acceptance_repair",
      idempotency_key: randomUUID(),
    });
    const settlement = await consumerCall(`/v3/messages/${item.message_id}/settle`, {
      message_id: item.message_id,
      lease_id: lease.lease_id,
      lease_epoch: lease.lease_epoch,
      outcome: "quarantine",
      idempotency_key: randomUUID(),
    });
    h.quarantinedSetupMessages.push({
      messageId: item.message_id,
      reason: "Acceptance policy used a noncanonical uppercase claim identifier",
      settlement,
    });
    await save();
  }
  h.policy.selectors = h.policy.selectors.map((s: { id: string }) =>
    s.id === "c_mergedAt" ? { ...s, id: "c_merged_at" } : s,
  );
  h.policy.revision = 2;
  const operation = randomUUID();
  h.policyResult = await admin(
    `/v3/endpoints/${h.endpoint}/policy`,
    {
      endpoint_id: h.endpoint,
      policy: h.policy,
      secret: configuration.provider,
      key_id: "prov_parlour_acceptance",
      key_version: "1",
      idempotency_key: operation,
    },
    "PUT",
    { "Idempotency-Key": operation },
  );
  const revision = Number(h.activation.authorization_revision) + 1;
  h.activation = {
    authorization_revision: revision,
    etag: `"auth-${revision}"`,
    status: "disabled",
  };
  await save();
  console.log({ repaired: true, quarantined: h.quarantinedSetupMessages.length });
} else if (phase === "publish") {
  const h = marker.herald;
  assert.ok(h.version);
  if (h.release) {
    assert.ok(process.argv.includes("--reissue"));
    h.previousReleases ??= [];
    h.previousReleases.push(h.release);
    delete h.release;
    await save();
  }
  const releaseRevision = (h.previousReleases?.length ?? 0) + 1;
  const selectors = h.policy.selectors.map((s: { id: string; type: string }) => ({
    claim_id: s.id,
    input_id: s.id === "c_merged_at" ? "mergedAt" : s.id.slice(2),
    type: s.type,
  }));
  const extract = selectors.filter((s: { input_id: string; type: string }) =>
    ["number", "title", "url", "sha", "mergedAt"].includes(s.input_id),
  );
  const output = {
    object: "canvas_output_contract",
    id: "parlour.merged.output",
    version: 1,
    fields: extract.map((s: { input_id: string; type: string }) => ({
      id: s.input_id,
      type: s.type,
    })),
  };
  const outputContract = { ...output, digest: digest(output) };
  const manifest = {
    object: "canvas_trigger_manifest",
    format_version: 1,
    content_manifest_version: 1,
    trigger_id: h.triggerId,
    event_key: "github.pull_request.merged@1",
    transport: {
      kind: "herald_http_v3",
      endpoint_id: h.endpoint,
      policy_digest: h.policyResult.policy_digest,
    },
    source: { source_id: h.sourceId, source_revision: h.source.sourceRevision },
    selectors,
    checks: h.policy.checks.map((c: { selector: string; operator: string; value: unknown }) => ({
      claim_id: c.selector,
      operator: c.operator,
      value: c.value,
    })),
    extract,
    output_contract: {
      id: output.id,
      version: 1,
      digest: outputContract.digest,
      fields: output.fields,
    },
    semantic_identity: {
      namespace: "github.pull_request.merged",
      version: 1,
      parts: ["c_repo", "c_number", "c_sha"],
      constraints: {
        all: [
          { pointer: "/repository/id", operator: "equals", value: Number(h.repositoryId) },
          { pointer: "/action", operator: "equals", value: "closed" },
          { pointer: "/pull_request/merged", operator: "equals", value: true },
          { pointer: "/pull_request/base/ref", operator: "equals", value: "main" },
          { pointer: "/pull_request/number", operator: "positive_integer" },
        ],
      },
    },
    provider_recipe: { id: "github_hmac_sha256_v1", version: 1 },
    authorization_scope_id: h.scopeId,
  };
  const createdAt = new Date().toISOString();
  h.release = await api("/api/workflows/external-triggers/publish", {
    manifest,
    policy: h.policy,
    output_contract: outputContract,
    binding: {
      object: "canvas_workflow_binding",
      format_version: 1,
      binding_id: "bnd_parlour_acceptance",
      workflow_id: h.workflowId,
      workflow_version: h.version.version,
      workflow_digest: h.version.digest,
      trigger_id: h.triggerId,
      source_id: h.sourceId,
      source_revision: h.source.sourceRevision,
      binding_revision: releaseRevision,
      authorization_scope_id: h.scopeId,
      state: "active",
      created_at: createdAt,
      input_map: extract,
    },
    workflow_digest: h.version.digest,
    author: "real-provider-acceptance",
    created_at: createdAt,
    release_id: "rel_parlour_acceptance_" + releaseRevision,
  });
  await save();
  console.log({ release: h.release });
} else if (phase === "activate-hook") {
  const h = marker.herald;
  const configuration = JSON.parse(await readFile(privatePath, "utf8"));
  assert.ok(h.release);
  if (h.activatedReleaseDigest !== h.release.release_digest) {
    h.activationKey = randomUUID();
    await save();
    const body = buildHeraldActivationPayload({
      endpoint_id: h.endpoint,
      source_id: h.sourceId,
      source_revision: h.source.sourceRevision,
      release: h.release,
      policy_digest: h.policyResult.policy_digest,
      policy_revision: h.policy.revision,
      mode: "production",
      audience: h.endpoint,
      credential_ref: configuration.consumer,
      idempotency_key: h.activationKey,
      admission_fence: Number(h.activation?.authorization_revision ?? 0) + 1,
    });
    h.activation = await admin(`/v3/endpoints/${h.endpoint}/authorization/activate`, body, "POST", {
      "Idempotency-Key": h.activationKey,
      "If-Match": h.activation?.etag ?? '"0"',
      "X-Herald-Customer-Id": h.customer,
      "X-Herald-Incarnation": h.incarnation,
    });
    h.activatedReleaseDigest = h.release.release_digest;
    await save();
  }
  await api("/api/workflows/external-triggers/lifecycle/advance", {
    release_id: h.release.release_id,
    authorization_revision: Number(h.activation.authorization_revision),
  });
  const checked = await api(`/api/workflows/external-triggers/sources/${h.sourceId}/check`, {});
  h.source = checked.source;
  await save();
  assert.equal(h.source.connection, "passed");
  h.source = (
    await api(`/api/workflows/external-triggers/sources/${h.sourceId}/status`, {
      expectedSourceRevision: h.source.sourceRevision,
      status: "active",
    })
  ).source;
  await save();
  if (!h.hook) {
    const hook = await github(`repos/${marker.repository}/hooks`, {
      name: "web",
      active: true,
      events: ["pull_request"],
      config: {
        url: `${h.publicUrl}/v3/ingest/${h.customer}/${h.endpoint}/${h.incarnation}`,
        content_type: "json",
        secret: configuration.provider,
        insecure_ssl: "0",
      },
    });
    h.hook = {
      id: hook.id,
      url: hook.url,
      active: hook.active,
      events: hook.events,
      ingressUrl: hook.config.url,
    };
    await save();
  }
  console.log({ activation: h.activation, sourceStatus: h.source.status, hook: h.hook });
} else if (phase === "status") {
  const h = marker.herald;
  const status = await api("/api/workflows/external-triggers/status");
  const inspection = h.release
    ? await api(`/api/workflows/external-triggers/inspect/${h.release.release_id}`)
    : undefined;
  const primitives = h.workflowId
    ? await api(`/api/workflow-primitives/${h.workflowId}`)
    : undefined;
  await writeFile(
    join(directory, "webhook-status.json"),
    JSON.stringify({ status, inspection, primitives }, null, 2),
  );
  console.log(
    JSON.stringify({
      status,
      inspection,
      instances: primitives?.instances.map(
        (r: WorkflowPrimitiveInstance & { approval?: unknown; handlers: unknown[] }) => ({
          runId: r.runId,
          phase: r.phase,
          processedSequence: r.processedSequence,
          diagnostic: r.diagnostic,
          approval: r.approval,
          handlers: r.handlers,
        }),
      ),
    }),
  );
} else if (phase === "serve") {
  const configuration = JSON.parse(await readFile(privatePath, "utf8"));
  const redisDir = join(directory, "herald-redis");
  await mkdir(redisDir, { recursive: true });
  const children: ReturnType<typeof Bun.spawn>[] = [];
  const spawn = (
    argv: string[],
    name: string,
    env: Record<string, string | undefined> = process.env,
  ) => {
    const child = Bun.spawn(argv, {
      env,
      stdout: Bun.file(join(directory, name + ".log")),
      stderr: Bun.file(join(directory, name + ".log")),
    });
    children.push(child);
    return child;
  };
  spawn(
    [
      "/opt/homebrew/bin/redis-server",
      "--bind",
      "127.0.0.1",
      "--port",
      "43932",
      "--dir",
      redisDir,
      "--appendonly",
      "yes",
      "--appendfsync",
      "always",
      "--maxmemory-policy",
      "noeviction",
    ],
    "redis",
  );
  const server = spawn([process.env.HERALD_SERVER_BINARY ?? "herald-server"], "herald", {
    ...process.env,
    HERALD_REDIS_URL: "redis://127.0.0.1:43932/0",
    HERALD_LISTEN_ADDR: "127.0.0.1:43933",
    HERALD_ADMIN_LISTEN_ADDR: "127.0.0.1:43934",
    HERALD_ENCRYPTION_KEY: configuration.encryption,
    HERALD_OPERATOR_SECRET: configuration.operator,
  });
  for (let n = 0; n < 30; n++) {
    try {
      if ((await fetch("http://127.0.0.1:43933/health")).ok) break;
    } catch {
      // The listener may not be ready yet; retry within the bounded startup deadline.
    }
    if (n === 29) throw new Error("Herald did not become ready");
    await Bun.sleep(1000);
  }
  spawn(
    [
      "/opt/homebrew/bin/cloudflared",
      "tunnel",
      "--url",
      "http://127.0.0.1:43933",
      "--no-autoupdate",
      "--protocol",
      "http2",
    ],
    "tunnel",
  );
  await writeFile(
    join(directory, "herald-processes.json"),
    JSON.stringify(children.map((child) => child.pid)),
  );
  process.on("SIGTERM", () => {
    for (const child of children) child.kill();
  });
  console.log({ ready: true, publicListener: 43933, privateListener: 43934 });
  await server.exited;
} else if (phase === "daemon") {
  const child = Bun.spawn(
    [process.execPath, "scripts/workflow-primitives-acceptance-daemon.ts", "--live"],
    {
      env: {
        ...process.env,
        AGENT_CANVAS_DAEMON_PORT: "43931",
        AGENT_CANVAS_DAEMON_HOST: "127.0.0.1",
        AGENT_CANVAS_HOST_ID: "github-primitives-acceptance",
        AGENT_CANVAS_DATA_DIR: directory,
        AGENT_CANVAS_ALLOWED_ROOTS: process.cwd(),
        AGENT_CANVAS_CONTROL_DIR: join(process.cwd(), "packages/control/dist"),
        AGENT_CANVAS_GENERIC_WEBHOOK_LIFECYCLE_SECRET_REF: marker.herald.lifecycleRef,
      },
      stdout: Bun.file(join(directory, "daemon-herald.log")),
      stderr: Bun.file(join(directory, "daemon-herald.log")),
    },
  );
  process.on("SIGTERM", () => child.kill());
  await child.exited;
} else throw new Error("Unknown Herald acceptance phase");
