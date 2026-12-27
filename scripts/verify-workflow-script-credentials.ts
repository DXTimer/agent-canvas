/** Explicit provider acceptance; creates and cleans a dedicated synthetic Infisical project. */
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Database } from "bun:sqlite";
import type { WorkflowScriptEnvironment } from "@agent-canvas/shared";
import { initializeDaemonDatabase } from "../packages/daemon/src/db/schema";
import { createContentStore } from "../packages/daemon/src/external-data/content-store";
import { createIntegrationBindingSecretAccess } from "../packages/daemon/src/integrations/fulfillment";
import { createManagedCredentialBroker } from "../packages/daemon/src/integrations/managed-credential-broker";
import {
  InfisicalError,
  InfisicalHostRuntime,
} from "../packages/daemon/src/secrets/infisical-host-runtime";
import { InfisicalManagement } from "../packages/daemon/src/secrets/infisical-management";
import { createWorkflowScriptCredentialResolver } from "../packages/daemon/src/workflow/script-credential-resolver";
import { createWorkflowScriptRuntime } from "../packages/daemon/src/workflow/script-runtime";

if (!process.argv.includes("--live")) throw new Error("Pass --live for real Infisical acceptance.");
const reportPath = process.env.WORKFLOW_CREDENTIAL_EVIDENCE_PATH;
if (!reportPath) throw new Error("WORKFLOW_CREDENTIAL_EVIDENCE_PATH is required.");
const operator = new InfisicalHostRuntime();
const management = new InfisicalManagement(operator);
const hostConnection = await operator.connection();
assert.ok(hostConnection.identityId, "The configured host identity is required.");
// Authentication is checked before creating any synthetic resource.
await operator.accessToken("default", true);
const directory = await mkdtemp(join(tmpdir(), "workflow-credential-acceptance-"));
const provider = new InfisicalHostRuntime(join(directory, "infisical"), operator.cli);
const db = new Database(join(directory, "acceptance.sqlite"));
initializeDaemonDatabase(db);
const now = () => new Date().toISOString();
const startedAt = now();
const hostId = "script-credentials-acceptance";
const canary = `synthetic-${randomUUID()}-${randomUUID()}`;
const evidence: Record<string, unknown> = {
  acceptance: "real-infisical-script-credentials",
  startedAt,
  provider: hostConnection.siteUrl,
  bindingAuthorization:
    "Isolated SQLite grant fixture; secret storage and reads use the production Infisical broker and binding adapter.",
  executions: [],
};
let projectId: string | undefined;
let failure: unknown;
const cleanupFailures: string[] = [];
try {
  const project = await management.createProject(
    "Workflow script credential acceptance",
    `ac-workflow-credentials-${Date.now()}`,
  );
  projectId = project.id;
  evidence.projectId = project.id;
  await management.addProjectMembership(hostConnection.identityId, project.id, "member");
  await provider.configure("default", {
    ...hostConnection,
    platformProjectId: project.id,
    platformEnvironment: "dev",
    platformPath: "/",
    productionProjectIds: [],
  });
  const broker = await createManagedCredentialBroker(provider);
  const secretRef = broker.allocateRef();
  const deadline = Date.now() + 75_000;
  for (;;) {
    try {
      await broker.put(secretRef, { token: canary });
      break;
    } catch (error) {
      if (!(error instanceof InfisicalError) || error.status !== 403 || Date.now() >= deadline)
        throw error;
      await Bun.sleep(2000);
    }
  }
  const at = now();
  db.prepare(
    `INSERT INTO integration_authorization_bindings
    (id,integration_instance_id,requirement_id,authorization_profile_id,host_id,state,
     capabilities_json,scopes_json,subject_json,secret_ref,issued_at,expires_at,
     last_verified_at,last_refresh_at,reauthentication_reason,created_at,updated_at)
    VALUES('canary-binding','canary-integration','canary-requirement','token',?,'active',
     '[]','[]','{}',?,?,NULL,?,NULL,NULL,?,?)`,
  ).run(hostId, secretRef, at, at, at, at);
  const bindings = createIntegrationBindingSecretAccess({ db, hostId, broker });
  const resolveCredential = createWorkflowScriptCredentialResolver({ bindings, hostId, now });
  const runtime = createWorkflowScriptRuntime({
    db,
    dataDir: directory,
    blobs: createContentStore({ db, rootDir: join(directory, "content"), locationId: hostId, now }),
    resolveCredential,
  });
  const script = await runtime.publish(
    "broker-canary",
    `
import {createHash} from 'node:crypto';
const secret=process.env.ACCEPTANCE_TOKEN;
if (!secret) throw new Error('Missing scoped credential');
process.stdout.write('before '+secret.slice(0,10));
await Bun.sleep(25);
process.stdout.write(secret.slice(10)+' after');
await Bun.write(process.env.WORKFLOW_OUTPUT_PATH, JSON.stringify({digest:createHash('sha256').update(secret).digest('hex')}));
`,
  );
  const executions = evidence.executions as unknown[];
  for (const execution of [
    { kind: "host", executable: process.execPath, version: Bun.version },
    {
      kind: "container",
      engine: "docker",
      executable: "bun",
      image: "oven/bun@sha256:e10577f0db68676a7024391c6e5cb4b879ebd17188ab750cf10024a6d700e5c4",
    },
  ] satisfies WorkflowScriptEnvironment["execution"][]) {
    const profile: WorkflowScriptEnvironment = {
      id: `broker-${execution.kind}`,
      version: 1,
      runtime: "bun",
      execution,
      dependencies: { kind: "none" },
      network: "deny",
      timeoutMs: 10000,
      maxOutputBytes: 65536,
    };
    runtime.publishEnvironment(profile);
    const id = randomUUID();
    const result = await runtime.execute({
      id,
      runId: "infisical-script-acceptance",
      stepId: execution.kind,
      attemptFence: randomUUID(),
      script,
      environment: { id: profile.id, version: 1 },
      inputs: {},
      authority: { mode: "external_write", allowedIntegrationIds: ["canary-integration"] },
      credentials: [
        {
          integrationId: "canary-integration",
          bindingId: "canary-binding",
          field: "token",
          environmentVariable: "ACCEPTANCE_TOKEN",
        },
      ],
    });
    assert.equal(result.status, "succeeded", result.error);
    assert.deepEqual(result.outputs, { digest: createHash("sha256").update(canary).digest("hex") });
    const logs = await Promise.all(
      (runtime.listLogs(id) as Array<{ blob_digest: string }>).map((row) =>
        runtime.readBlob(row.blob_digest),
      ),
    );
    assert.equal(Buffer.concat(logs).toString(), "before [REDACTED] after");
    assert.ok(!JSON.stringify(runtime.inspect(id)).includes(canary));
    const environment = await runtime.inspectEnvironment({ id: profile.id, version: 1 });
    executions.push({
      id,
      runId: "infisical-script-acceptance",
      profile,
      environmentDigest: environment.digest,
      script,
      status: result.status,
      splitLogRedacted: true,
      receiptContainsSecret: false,
    });
    console.log(
      JSON.stringify({
        check: `real-infisical-${execution.kind}-script-and-redaction`,
        passed: true,
        executionId: id,
      }),
    );
  }
  const reference = {
    integrationId: "canary-integration",
    bindingId: "canary-binding",
    field: "token",
    environmentVariable: "ACCEPTANCE_TOKEN",
  };
  await assert.rejects(() =>
    resolveCredential({ ...reference, integrationId: "another-integration" }),
  );
  await assert.rejects(() =>
    createWorkflowScriptCredentialResolver({ bindings, hostId: "another-host", now })(reference),
  );
  db.prepare(
    "UPDATE integration_authorization_bindings SET expires_at=? WHERE id='canary-binding'",
  ).run("2000-01-01T00:00:00Z");
  await assert.rejects(() => resolveCredential(reference));
  db.prepare(
    "UPDATE integration_authorization_bindings SET expires_at=NULL,state='revoked' WHERE id='canary-binding'",
  ).run();
  await assert.rejects(() => resolveCredential(reference));
  evidence.invalidBindingsDenied = ["wrong-integration", "wrong-host", "expired", "revoked"];
  await broker.delete(secretRef);
  evidence.status = "passed";
} catch (error) {
  failure = error;
  evidence.status = "failed";
  // Only the synthetic canary could occur in an assertion, but redact it here as well.
  evidence.error = String(error).replaceAll(canary, "[REDACTED]");
} finally {
  try {
    await provider.disconnect();
  } catch {
    cleanupFailures.push("temporary-runtime-disconnect");
  }
  if (projectId) {
    try {
      await management.deleteProject(projectId);
    } catch {
      cleanupFailures.push(`synthetic-project:${projectId}`);
    }
  }
  db.close();
  if (!cleanupFailures.length) await rm(directory, { recursive: true, force: true });
  evidence.cleanup = cleanupFailures.length
    ? { status: "failed", failures: cleanupFailures }
    : { status: "completed" };
  evidence.completedAt = now();
  await writeFile(reportPath, JSON.stringify(evidence, null, 2) + "\n", { mode: 0o600 });
}
console.log(
  JSON.stringify({ status: evidence.status, cleanup: evidence.cleanup, evidence: reportPath }),
);
if (failure || cleanupFailures.length) process.exitCode = 1;
