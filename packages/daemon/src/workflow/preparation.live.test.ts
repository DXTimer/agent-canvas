import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  canonicalWorkflowJson,
  workflowExecutableDigest,
  type WorkflowExecutableDocumentV5,
  type WorkflowTriggerSetup,
  type WorkflowVersion,
} from "@agent-canvas/shared";
import fixture from "../../../../docs/contracts/generic-webhook-trigger-v3/fixtures/github.issue.opened@1.json";
import { initializeDaemonDatabase } from "../db/schema";
import { createWorkflowHeraldManagementService } from "./herald-management";
import { createGenericWebhookTriggerService } from "./generic-webhook-trigger-v3";
import { createWorkflowPreparation } from "./preparation";

/** Real protocol acceptance. No workflow execution or provider-event delivery is claimed. */
test.skipIf(process.env.AGENT_CANVAS_LIVE_WORKFLOW_PREPARATION !== "1")(
  "prepare and activate through real GitHub and an unchanged Herald server",
  async () => {
    const binary = process.env.AGENT_CANVAS_TEST_HERALD_BINARY;
    const repository = process.env.AGENT_CANVAS_WEBHOOK_TEST_REPOSITORY;
    if (!binary || !repository || !/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repository))
      throw new Error("Provide a Herald binary and explicit acceptance repository.");
    const directory = await mkdtemp(join(tmpdir(), "workflow-preparation-live-"));
    const db = new Database(":memory:");
    const children: Bun.Subprocess[] = [];
    const tokenProcess = Bun.spawn(["gh", "auth", "token", "--hostname", "github.com"], {
      stdout: "pipe",
      stderr: "pipe",
    });
    const token = (await new Response(tokenProcess.stdout).text()).trim();
    if ((await tokenProcess.exited) || !token) throw new Error("GitHub authorization unavailable.");
    const collection = `https://api.github.com/repos/${repository}/hooks`;
    const github = async (url: string, method = "GET") => {
      const response = await fetch(url, {
        method,
        redirect: "error",
        headers: { authorization: `Bearer ${token}` },
      });
      if (!response.ok) throw new Error(`GitHub acceptance request failed (${response.status}).`);
      return response.status === 204 ? undefined : response.json();
    };
    let callback: string | undefined;
    const freePort = () => {
      const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() });
      const port = server.port!;
      void server.stop(true);
      return port;
    };
    const [redisPort, dataPort, controlPort] = [freePort(), freePort(), freePort()];
    const spawn = (command: string[], name: string, env = process.env) => {
      const child = Bun.spawn(command, {
        cwd: directory,
        env,
        stdout: Bun.file(join(directory, `${name}.log`)),
        stderr: Bun.file(join(directory, `${name}.log`)),
      });
      children.push(child);
      return child;
    };
    const controlToken = randomBytes(32).toString("hex");
    const consumerToken = `credential://${randomBytes(32).toString("hex")}`;
    const lifecycleSecret = randomBytes(32).toString("hex");
    const endpoint = `end_${randomUUID().replaceAll("-", "")}`;
    const controlUrl = `http://127.0.0.1:${controlPort}`;
    const admin = async (path: string, body?: unknown) => {
      const response = await fetch(controlUrl + path, {
        method: body ? "POST" : "GET",
        headers: {
          authorization: `Bearer ${controlToken}`,
          "content-type": "application/json",
          ...(body
            ? { "Idempotency-Key": (body as { idempotency_key: string }).idempotency_key }
            : {}),
        },
        ...(body ? { body: JSON.stringify(body) } : {}),
      });
      if (!response.ok) throw new Error(`Herald acceptance setup failed (${response.status}).`);
      return response.json();
    };
    try {
      initializeDaemonDatabase(db);
      spawn(
        [
          "redis-server",
          "--bind",
          "127.0.0.1",
          "--port",
          String(redisPort),
          "--dir",
          directory,
          "--appendonly",
          "yes",
          "--appendfsync",
          "always",
          "--maxmemory-policy",
          "noeviction",
        ],
        "redis",
      );
      await Bun.sleep(500);
      const heraldProcess = spawn([binary], "herald", {
        ...process.env,
        HERALD_REDIS_URL: `redis://127.0.0.1:${redisPort}/0`,
        HERALD_LISTEN_ADDR: `127.0.0.1:${dataPort}`,
        HERALD_ADMIN_LISTEN_ADDR: `127.0.0.1:${controlPort}`,
        HERALD_ENCRYPTION_KEY: randomBytes(32).toString("hex"),
        HERALD_OPERATOR_SECRET: controlToken,
      });
      let healthy = false;
      for (let n = 0; n < 60; n++) {
        if (heraldProcess.exitCode !== null) throw new Error("Acceptance Herald process exited.");
        try {
          healthy = (await fetch(`http://127.0.0.1:${dataPort}/health`)).ok;
        } catch {
          /* bounded startup */
        }
        if (healthy) break;
        await Bun.sleep(250);
      }
      expect(healthy).toBe(true);
      const keyResult = await admin(`/v3/endpoints/${endpoint}/assertion-keys/provision`, {
        endpoint_id: endpoint,
        if_match: "0",
        idempotency_key: randomUUID(),
      });
      const keys = await admin(`/v3/endpoints/${endpoint}/assertion-keys`);
      const identity = Bun.spawn(
        ["redis-cli", "-p", String(redisPort), "HGET", "v3:service", "service_instance_id"],
        { stdout: "pipe" },
      );
      const serviceId = (await new Response(identity.stdout).text()).trim();
      expect(await identity.exited).toBe(0);
      const tunnel = spawn(
        [
          "cloudflared",
          "tunnel",
          "--url",
          `http://127.0.0.1:${dataPort}`,
          "--no-autoupdate",
          "--protocol",
          "http2",
        ],
        "tunnel",
      );
      let publicUrl: string | undefined;
      for (let n = 0; n < 120; n++) {
        if (tunnel.exitCode !== null) throw new Error("Acceptance tunnel process exited.");
        publicUrl = (await Bun.file(join(directory, "tunnel.log")).text()).match(
          /https:\/\/(?!api\.)[a-z-]+\.trycloudflare\.com\b/,
        )?.[0];
        if (publicUrl) break;
        await Bun.sleep(250);
      }
      if (!publicUrl) throw new Error("Acceptance tunnel did not become ready.");
      let publicHealthy = false;
      let publicStatus = "no response";
      for (let n = 0; n < 40; n++) {
        try {
          const response = await fetch(`${publicUrl}/health`, {
            signal: AbortSignal.timeout(1500),
          });
          publicStatus = String(response.status);
          publicHealthy = response.ok;
        } catch (error) {
          publicStatus = error instanceof Error ? error.message : "connection failed";
        }
        if (publicHealthy) break;
        await Bun.sleep(250);
      }
      if (!publicHealthy)
        throw new Error(`Public acceptance tunnel is unavailable (${publicStatus}).`);
      const herald = createWorkflowHeraldManagementService({
        db,
        localHostId: "acceptance-host",
        resolveCredential: () => consumerToken,
        credentialReferenceAvailable: () => true,
        assertLocalWritable: () => undefined,
      });
      const queue = {
        serviceInstanceId: serviceId,
        customerId: `cus_${randomUUID().replaceAll("-", "")}`,
        endpointName: endpoint,
        incarnation: `inc_${randomUUID().replaceAll("-", "")}`,
      };
      const source = herald.bootstrap({
        integrationId: `github-${randomUUID()}`,
        queue,
        repositoryId: String((await github(`https://api.github.com/repos/${repository}`)).id),
        dataUrl: publicUrl,
        credentialRefSelector: "acceptance-consumer",
        pinnedServiceInstanceId: serviceId,
        pinnedAudience: endpoint,
        pinnedRingRevision: Number(keyResult.ring_revision),
        pinnedAssertionKeys: keys.data.map(
          (key: { kid: string; key_version: string; public_key: string }) => ({
            kid: key.kid,
            keyVersion: Number(key.key_version),
            publicKey: key.public_key,
          }),
        ),
      }).source;
      callback = `${publicUrl}/v3/ingest/${queue.customerId}/${endpoint}/${queue.incarnation}`;
      const setup: WorkflowTriggerSetup = {
        sourceId: source.id,
        policy: fixture.policy,
        inputs: fixture.manifest.extract.map((field) => ({
          claimId: field.claim_id,
          inputId: field.input_id,
          type: field.type as WorkflowTriggerSetup["inputs"][number]["type"],
        })),
        identity: {
          parts: fixture.manifest.semantic_identity.parts,
          constraints: fixture.manifest.semantic_identity.constraints
            .all as WorkflowTriggerSetup["identity"]["constraints"],
        },
        registration: {
          bindingId: "acceptance",
          collectionUrl: collection,
          callbackPointer: "/config/url",
          secretPointer: "/config/secret",
          idPointer: "/id",
          enabledPointer: "/active",
          body: {
            name: "web",
            active: true,
            events: ["issues"],
            config: { url: callback, content_type: "json", insecure_ssl: "0" },
          },
        },
      };
      const document: WorkflowExecutableDocumentV5 = {
        documentSchemaVersion: 5,
        title: "Transport preparation acceptance",
        inputs: [],
        outputs: [],
        steps: [],
        dataBindings: [],
        policies: { failureMode: "fail_fast" },
        triggers: [
          {
            kind: "external_event",
            id: "issue",
            integrationId: source.integrationId,
            eventContract: { capabilityId: "github.issue.opened", version: 1 },
            predicates: [],
            inputBindings: [],
            runtimePolicy: {
              profile: { id: "unused", version: 1 },
              context: { kind: "fixed", contextId: "unused" },
            },
            correlation: { kind: "event" },
            lateDelivery: { maxAgeMs: 60_000 },
          },
        ],
        primitives: {
          state: [],
          schedules: [],
          events: [
            {
              type: "issue",
              schema: {
                type: "object",
                properties: Object.fromEntries(
                  setup.inputs.map((field) => [
                    field.inputId,
                    { type: field.type === "boolean" ? "boolean" : "string" },
                  ]),
                ),
                required: setup.inputs.map((field) => field.inputId),
              },
            },
          ],
          webhooks: [{ triggerId: "issue", eventType: "issue", setup }],
          admission: { kind: "start_or_signal", maxPendingEvents: 10 },
        },
      };
      const generic = createGenericWebhookTriggerService({ db, lifecycleSecret });
      const preparation = createWorkflowPreparation({
        db,
        hostId: "acceptance-host",
        contexts: () => [],
        providers: () => [],
        herald,
        webhooks: generic,
        signingSecret: lifecycleSecret,
        controlConnection: {
          url: controlUrl,
          credentialRef: "acceptance-control",
          ingressUrl: publicUrl,
        },
        credentialAvailable: () => true,
        resolveCredential: async (reference) =>
          reference === "acceptance-control" ? controlToken : consumerToken,
        authorizeRegistration: async () => ({ urlPrefix: collection, token }),
      });
      expect(
        (await preparation.prepareTrigger("acceptance-workflow", document, "issue", setup)).status,
      ).toBe("ready");
      const version: WorkflowVersion = {
        workflowId: "acceptance-workflow",
        version: 1,
        digest: workflowExecutableDigest(document),
        sourceDraftRevision: 0,
        executable: document,
        executableSnapshot: canonicalWorkflowJson(document),
        activatedBy: { kind: "human", id: "acceptance" },
        activatedAt: new Date().toISOString(),
      };
      await preparation.activateTriggers(version);
      preparation.enableTriggers(document);
      expect(herald.read(source.id).source.connection).toBe("passed");
      expect(herald.read(source.id).source.status).toBe("active");
      await preparation.activateTriggers(version);
      preparation.disableTriggers(document);
      await preparation.activateTriggers({
        ...version,
        version: 2,
        activatedAt: new Date().toISOString(),
      });
      preparation.enableTriggers(document);
      expect(herald.read(source.id).source.connection).toBe("passed");
      expect(generic.store.listReleases()).toHaveLength(2);
    } finally {
      try {
        if (callback)
          for (const hook of await github(collection))
            if (hook.config.url === callback) await github(`${collection}/${hook.id}`, "DELETE");
      } finally {
        for (const child of children.reverse()) child.kill();
        await Promise.allSettled(children.map((child) => child.exited));
        db.close();
        await rm(directory, { recursive: true, force: true });
      }
    }
  },
  120_000,
);
