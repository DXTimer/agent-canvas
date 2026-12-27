import { expect, test } from "bun:test";
import apiRoutesFixture from "../../../../docs/contracts/generic-webhook-trigger-v3/fixtures/api.routes@1.json";
import livePollFixture from "../../../../docs/contracts/generic-webhook-trigger-v3/fixtures/herald.live.poll.omitted-projection@1.json";
import {
  HeraldConsumerClient,
  HeraldConsumerClientError,
  validateHeraldAssertionKeySet,
} from "./herald-consumer-client";

const queue = {
  serviceInstanceId: "service-1",
  customerId: "customer-1",
  endpointName: "issues",
  incarnation: "incarnation-1",
};
const key = { kid: `hak_${"a".repeat(64)}`, keyVersion: 1, publicKey: "A".repeat(43) };
const rotatedKey = { kid: `hak_${"b".repeat(64)}`, keyVersion: 2, publicKey: "B".repeat(43) };

// Mirrors herald-fenced-core/herald-server/src/routes/v2.rs::capabilities().
const heraldV2Capabilities = {
  inspect: true,
  poll: true,
  ack: true,
  nack: true,
  heartbeat: true,
  batch_ack: true,
  dlq_inspect: true,
  dlq_replay: false,
  dlq_purge: false,
  activation: false,
  cli: false,
  mcp: false,
  ws: false,
};

const sourceHeraldV3PollResponse = (() => {
  const response = apiRoutesFixture.valid.find((item) => item.route_id === "poll")?.response;
  if (!response) throw new Error("The Herald v3 poll fixture is missing.");
  const normalized = structuredClone(response) as {
    data: Array<Record<string, unknown>>;
  };
  for (const item of normalized.data) {
    const workflowDigest = "fnv1a64:75ee6e03a4952203";
    (item.consumer_context as Record<string, unknown>).workflow_digest = workflowDigest;
    const assertion = item.assertion as Record<string, unknown>;
    const payload = assertion.payload as Record<string, unknown>;
    (payload.consumer_context as Record<string, unknown>).workflow_digest = workflowDigest;
  }
  return normalized;
})();

function pollClient(response: unknown): HeraldConsumerClient {
  return new HeraldConsumerClient({
    dataUrl: "https://herald.example",
    endpointName: queue.endpointName,
    credentialRef: "broker-ref",
    resolveCredential: () => "consumer-secret",
    fetchImpl: (async () =>
      new Response(JSON.stringify(response), { status: 200 })) as unknown as typeof fetch,
  });
}

test("Herald consumer configuration is HTTPS-origin scoped and credential-ref only", () => {
  expect(
    () =>
      new HeraldConsumerClient({
        dataUrl: "http://herald.example",
        endpointName: "issues",
        credentialRef: "broker-ref",
        resolveCredential: () => "secret",
      }),
  ).toThrow(HeraldConsumerClientError);
  expect(
    () =>
      new HeraldConsumerClient({
        dataUrl: "https://herald.example/?token=secret",
        endpointName: "issues",
        credentialRef: "broker-ref",
        resolveCredential: () => "secret",
      }),
  ).toThrow(HeraldConsumerClientError);
});

test("credential resolution is bounded before any Herald request is sent", async () => {
  let requests = 0;
  const client = new HeraldConsumerClient({
    dataUrl: "https://herald.example",
    endpointName: queue.endpointName,
    credentialRef: "broker-ref",
    timeoutMs: 250,
    resolveCredential: () => new Promise<string>(() => undefined),
    fetchImpl: (async () => {
      requests += 1;
      return new Response("{}", { status: 200 });
    }) as unknown as typeof fetch,
  });
  await expect(client.inspect()).rejects.toThrow("credential resolution timed out");
  expect(requests).toBe(0);
});

test("poll is one-message, bounded, and sends only the broker-resolved bearer credential", async () => {
  const calls: Array<{ url: string; authorization: string }> = [];
  const client = new HeraldConsumerClient({
    dataUrl: "https://herald.example",
    endpointName: queue.endpointName,
    credentialRef: "broker-ref",
    resolveCredential: (ref) => {
      expect(ref).toBe("broker-ref");
      return "consumer-secret";
    },
    fetchImpl: (async (input, init) => {
      calls.push({
        url: String(input),
        authorization: String(new Headers(init?.headers).get("authorization")),
      });
      return new Response(
        JSON.stringify({
          object: "list",
          version: "v2",
          status: "ready",
          incarnation: queue.incarnation,
          capabilities: heraldV2Capabilities,
          data: [
            {
              message_id: `msg_${"a".repeat(64)}`,
              fingerprint: `fp_${"b".repeat(64)}`,
              body: "AA==",
              headers: null,
              received_at: 1,
              deliver_count: 1,
              encryption: "none",
              key_version: 0,
              receipt_handle: "r".repeat(64),
              lease_expires_at_ms: 120001,
              incarnation: queue.incarnation,
              provenance: null,
              assertion: "{}",
            },
          ],
          queue_depth: 0,
          dlq_depth: 0,
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }) as typeof fetch,
  });
  const result = await client.poll(queue);
  expect(result.status).toBe("ready");
  expect(calls).toHaveLength(1);
  expect(calls[0]?.url).toBe(
    "https://herald.example/v2/endpoints/issues/messages?limit=1&visibility_timeout=120",
  );
  expect(calls[0]?.authorization).toBe("Bearer consumer-secret");
});

test("Herald v2 capability responses require the source boolean-object contract", async () => {
  const client = new HeraldConsumerClient({
    dataUrl: "https://herald.example",
    endpointName: queue.endpointName,
    credentialRef: "broker-ref",
    resolveCredential: () => "consumer-secret",
    fetchImpl: (async () =>
      new Response(
        JSON.stringify({
          object: "v2_endpoint",
          version: "v2",
          mode: "v2",
          incarnation: queue.incarnation,
          customer_id: queue.customerId,
          endpoint_name: queue.endpointName,
          lifecycle: "active",
          revision: 1,
          security_revision: 1,
          capabilities: ["poll", "ack"],
          queue_depth: 0,
          dlq_depth: 0,
        }),
        { status: 200 },
      )) as unknown as typeof fetch,
  });
  await expect(client.inspect()).rejects.toThrow("capabilities is invalid");
});

test("assertion-key rotation retains verify_only history and fences unpinned current keys", () => {
  const historical = {
    kid: `hak_${"a".repeat(64)}`,
    keyVersion: 1,
    publicKey: "A".repeat(43),
    state: "verify_only",
    ringRevision: 1,
    serviceInstanceId: "service-1",
  };
  const current = {
    kid: `hak_${"b".repeat(64)}`,
    keyVersion: 2,
    publicKey: "B".repeat(43),
    state: "active",
    ringRevision: 2,
    serviceInstanceId: "service-1",
  };
  const response = {
    serviceInstanceId: "service-1",
    audience: "issues",
    ringRevision: 2,
    keys: [historical, current],
  };
  const pins = {
    pinnedServiceInstanceId: "service-1",
    pinnedAudience: "issues",
    pinnedRingRevision: 2,
    pinnedAssertionKeys: [historical, current].map(({ kid, keyVersion, publicKey }) => ({
      kid,
      keyVersion,
      publicKey,
    })),
  };
  expect(validateHeraldAssertionKeySet(response, pins)).toEqual([historical, current]);
  expect(() =>
    validateHeraldAssertionKeySet(response, {
      ...pins,
      pinnedAssertionKeys: [...pins.pinnedAssertionKeys, pins.pinnedAssertionKeys[0]!],
    }),
  ).toThrow("repeat a key");
  expect(() =>
    validateHeraldAssertionKeySet(
      {
        ...response,
        keys: [historical, current, { ...current, kid: `hak_${"c".repeat(64)}` }],
      },
      pins,
    ),
  ).toThrow("unpinned key");
  expect(() =>
    validateHeraldAssertionKeySet(response, {
      ...pins,
      pinnedAssertionKeys: [pins.pinnedAssertionKeys[0]!],
    }),
  ).toThrow("unpinned key");
  expect(() =>
    validateHeraldAssertionKeySet(
      { ...response, keys: [{ ...historical, state: "revoked" }, current] },
      pins,
    ),
  ).toThrow("revoked");
  expect(() => validateHeraldAssertionKeySet({ ...response, keys: [current] }, pins)).toThrow(
    "missing or mismatched",
  );
  expect(() => validateHeraldAssertionKeySet({ ...response, ringRevision: 1 }, pins)).toThrow(
    "rolled back",
  );
  expect(() => validateHeraldAssertionKeySet({ ...response, ringRevision: 3 }, pins)).toThrow(
    "advanced",
  );
  expect(() =>
    validateHeraldAssertionKeySet(
      { ...response, keys: [{ ...historical, state: "unknown" }, current] },
      pins,
    ),
  ).toThrow("unknown key state");
});

test("assertion-key responses reject an omitted key status", async () => {
  const client = new HeraldConsumerClient({
    dataUrl: "https://herald.example",
    endpointName: queue.endpointName,
    credentialRef: "broker-ref",
    resolveCredential: () => "consumer-secret",
    fetchImpl: (async () =>
      new Response(
        JSON.stringify({
          object: "assertion_key_list",
          version: "v1",
          service_instance_id: "service-1",
          audience: "issues",
          ring_revision: 2,
          data: [
            {
              object: "assertion_key",
              version: "v1",
              kid: `hak_${"a".repeat(64)}`,
              key_version: 1,
              public_key: "A".repeat(43),
              ring_revision: 1,
              service_instance_id: "service-1",
              created_at: "1",
              revoked_at: null,
              revocation_reason: null,
            },
          ],
        }),
        { status: 200 },
      )) as unknown as typeof fetch,
  });
  await expect(client.assertionKeys()).rejects.toThrow("state is invalid");
});

test("Herald v3 client uses exact poll, lease, heartbeat, and settlement shapes", async () => {
  const requests: Array<{
    url: string;
    method: string;
    body?: Record<string, unknown>;
    idempotency?: string | null;
  }> = [];
  const sourcePollItem = sourceHeraldV3PollResponse.data?.[0];
  if (!sourcePollItem) throw new Error("The Herald v3 poll fixture item is missing.");
  const serializedPollItem = JSON.parse(JSON.stringify(sourcePollItem)) as Record<string, unknown>;
  const messageId = String(serializedPollItem.message_id);
  const lease = { lease_id: `lease_${"b".repeat(32)}`, lease_epoch: "7", leased_until: 100 };
  let heartbeatCount = 0;
  const client = new HeraldConsumerClient({
    dataUrl: "https://herald.example",
    endpointName: queue.endpointName,
    credentialRef: "broker-ref",
    resolveCredential: () => "consumer-secret",
    fetchImpl: (async (input, init) => {
      const raw = init?.body ? String(init.body) : undefined;
      requests.push({
        url: String(input),
        method: init?.method ?? "GET",
        idempotency: new Headers(init?.headers).get("Idempotency-Key"),
        ...(raw ? { body: JSON.parse(raw) } : {}),
      });
      if (String(input).endsWith("/messages"))
        return new Response(
          JSON.stringify({
            object: "herald_poll",
            data: [serializedPollItem],
            has_more: false,
            queue_depth: 1,
            lease_epoch: "7",
          }),
          { status: 200 },
        );
      if (String(input).endsWith("/lease"))
        return new Response(JSON.stringify({ object: "herald_lease", ...lease }), { status: 200 });
      if (String(input).endsWith("/heartbeat"))
        return new Response(
          JSON.stringify({
            object: "herald_heartbeat",
            ...lease,
            leased_until: 100 + ++heartbeatCount * 60,
          }),
          { status: 200 },
        );
      return new Response(
        JSON.stringify({
          object: "herald_settlement",
          message_id: messageId,
          outcome: "ack",
          durable: true,
        }),
        { status: 200 },
      );
    }) as typeof fetch,
  });
  const polled = await client.pollV3();
  expect(polled.items[0]?.body).toBe(String(serializedPollItem.body));
  const leased = await client.leaseV3(messageId, "consumer_host");
  const heartbeated = await client.heartbeatV3(messageId, leased, 60);
  const heartbeatedAgain = await client.heartbeatV3(messageId, heartbeated, 60);
  await client.settleV3(messageId, heartbeatedAgain, "ack");
  expect(requests.map((request) => [request.method, request.url])).toEqual([
    ["GET", "https://herald.example/v3/endpoints/issues/messages"],
    ["POST", `https://herald.example/v3/messages/${messageId}/lease`],
    ["POST", `https://herald.example/v3/messages/${messageId}/heartbeat`],
    ["POST", `https://herald.example/v3/messages/${messageId}/heartbeat`],
    ["POST", `https://herald.example/v3/messages/${messageId}/settle`],
  ]);
  expect(requests[1]?.body).toMatchObject({
    message_id: messageId,
    consumer_id: "consumer_host",
  });
  expect(requests[1]?.idempotency).toMatch(
    /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u,
  );
  expect(requests[1]?.body?.idempotency_key).toMatch(
    /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u,
  );
  expect(requests[2]?.idempotency).not.toBe(requests[1]?.idempotency);
  expect(requests[3]?.idempotency).not.toBe(requests[2]?.idempotency);
  expect(requests[4]?.idempotency).not.toBe(requests[3]?.idempotency);
  expect(requests[2]?.body).toMatchObject({
    message_id: messageId,
    lease_id: lease.lease_id,
    lease_epoch: "7",
    extend_seconds: 60,
  });
  expect(requests[4]?.body).toMatchObject({
    message_id: messageId,
    lease_id: lease.lease_id,
    lease_epoch: "7",
    outcome: "ack",
  });
});

test("Herald v3 transport errors retain bounded status and provider code", async () => {
  const messageId = `msg_${"a".repeat(64)}`;
  const client = new HeraldConsumerClient({
    dataUrl: "https://herald.example",
    endpointName: queue.endpointName,
    credentialRef: "broker-ref",
    resolveCredential: () => "consumer-secret",
    fetchImpl: (async () =>
      new Response(JSON.stringify({ error: { code: "lease_fence" } }), {
        status: 409,
      })) as unknown as typeof fetch,
  });
  await expect(
    client.settleV3(
      messageId,
      { leaseId: "lease_a", leaseEpoch: "2", leasedUntil: 100 },
      "quarantine",
    ),
  ).rejects.toMatchObject({
    message: "Herald rejected the configured queue state (HTTP 409, lease_fence).",
    status: 409,
    providerCode: "lease_fence",
  });
});

test("Herald v3 poll accepts the serialized source response policy digest and rejects malformed values", async () => {
  const response = JSON.parse(JSON.stringify(sourceHeraldV3PollResponse)) as {
    data: Array<Record<string, unknown>>;
  };
  const item = response.data[0];
  expect(item?.policy_digest).toBe(
    "sha256:33ee130a5d8b34756e2da93789d7226fe86325d95a0474e098c314d69d12925b",
  );
  expect((await pollClient(response).pollV3()).items[0]?.policyDigest).toBe(
    String(item?.policy_digest),
  );

  for (const malformed of ["sha256:" + "g".repeat(64), "SHA256:" + "0".repeat(64), 42]) {
    const candidate = JSON.parse(JSON.stringify(response)) as typeof response;
    candidate.data[0]!.policy_digest = malformed;
    await expect(pollClient(candidate).pollV3()).rejects.toThrow("policy_digest is invalid");
  }

  const unknownMember = JSON.parse(JSON.stringify(response)) as typeof response;
  unknownMember.data[0]!.unexpected = true;
  await expect(pollClient(unknownMember).pollV3()).rejects.toThrow("unexpected members");

  const malformedBodyLength = JSON.parse(JSON.stringify(response)) as typeof response;
  malformedBodyLength.data[0]!.body_length = 0;
  await expect(pollClient(malformedBodyLength).pollV3()).rejects.toThrow("body_length is invalid");

  const mismatchedFingerprint = JSON.parse(JSON.stringify(response)) as typeof response;
  mismatchedFingerprint.data[0]!.fingerprint = `fp_${"0".repeat(64)}`;
  await expect(pollClient(mismatchedFingerprint).pollV3()).rejects.toThrow(
    "fingerprint is invalid",
  );

  const mismatchedRelease = JSON.parse(JSON.stringify(response)) as typeof response;
  mismatchedRelease.data[0]!.release_id = "rel_other";
  await expect(pollClient(mismatchedRelease).pollV3()).rejects.toThrow("release identity");

  const malformedLease = JSON.parse(JSON.stringify(response)) as typeof response;
  (malformedLease.data[0]!.lease as Record<string, unknown>).unexpected = true;
  await expect(pollClient(malformedLease).pollV3()).rejects.toThrow("unexpected members");
});

test("Herald v3 accepts the live projection when optional fields are omitted", async () => {
  const response = JSON.parse(JSON.stringify(livePollFixture.response)) as {
    data: Array<Record<string, unknown>>;
  };
  const item = response.data[0]!;

  const parsed = (await pollClient(response).pollV3()).items[0]!;
  const context = item.consumer_context as Record<string, unknown>;
  const assertion = item.assertion as Record<string, unknown>;
  const payload = assertion.payload as Record<string, unknown>;
  const signedQ = payload.q as Record<string, unknown>;
  const signedTimes = payload.times as Record<string, unknown>;
  const signedPolicy = payload.policy as Record<string, unknown>;
  expect(parsed.q.endpointName).toBe(String(signedQ.endpoint_id));
  expect(parsed.releaseId).toBe(String(context.release_id));
  expect(parsed.fingerprint).toBe(`fp_${parsed.bodySha256.slice("sha256:".length)}`);
  expect(parsed.receivedAt).toBe(Number(signedTimes.received_at));
  expect(parsed.receivedAtNs).toBe(`${parsed.receivedAt}000000000`);
  expect(parsed.policyDigest).toBe(String(signedPolicy.digest));
  expect(parsed.lease).toEqual({ leaseId: "lease_pending", leaseEpoch: "0", leasedUntil: 0 });

  const present = JSON.parse(JSON.stringify(sourceHeraldV3PollResponse)) as typeof response;
  expect((await pollClient(present).pollV3()).items[0]?.releaseId).toBe(
    String((present.data[0]!.consumer_context as Record<string, unknown>).release_id),
  );

  const malformed = JSON.parse(JSON.stringify(response)) as typeof response;
  malformed.data[0]!.release_id = 42;
  await expect(pollClient(malformed).pollV3()).rejects.toThrow("release_id is invalid");

  const mismatch = JSON.parse(JSON.stringify(sourceHeraldV3PollResponse)) as typeof response;
  mismatch.data[0]!.release_id = "rel_other";
  await expect(pollClient(mismatch).pollV3()).rejects.toThrow("release identity");

  const mismatchedQ = JSON.parse(JSON.stringify(sourceHeraldV3PollResponse)) as typeof response;
  (mismatchedQ.data[0]!.q as Record<string, unknown>).endpoint_id = "end_other";
  await expect(pollClient(mismatchedQ).pollV3()).rejects.toThrow("queue identity");

  const mismatchedPolicy = JSON.parse(
    JSON.stringify(sourceHeraldV3PollResponse),
  ) as typeof response;
  mismatchedPolicy.data[0]!.policy_digest = `sha256:${"0".repeat(64)}`;
  await expect(pollClient(mismatchedPolicy).pollV3()).rejects.toThrow("policy digest");

  const mismatchedReceivedAt = JSON.parse(
    JSON.stringify(sourceHeraldV3PollResponse),
  ) as typeof response;
  mismatchedReceivedAt.data[0]!.received_at = 1735689601;
  await expect(pollClient(mismatchedReceivedAt).pollV3()).rejects.toThrow("timestamps");
});

test("Herald v3 accepts the complete Canvas workflow digest envelope and keeps digest contracts distinct", async () => {
  const response = JSON.parse(JSON.stringify(sourceHeraldV3PollResponse)) as {
    data: Array<Record<string, unknown>>;
  };
  const item = response.data[0]!;
  const context = item.consumer_context as Record<string, unknown>;
  expect(context.workflow_digest).toBe("fnv1a64:75ee6e03a4952203");
  expect((await pollClient(response).pollV3()).items[0]?.consumerContext.workflow_digest).toBe(
    "fnv1a64:75ee6e03a4952203",
  );

  for (const malformed of [
    "sha256:" + "0".repeat(64),
    "fnv1a64:" + "0".repeat(15),
    "FNV1A64:75ee6e03a4952203",
  ]) {
    const candidate = JSON.parse(JSON.stringify(response)) as typeof response;
    (candidate.data[0]!.consumer_context as Record<string, unknown>).workflow_digest = malformed;
    await expect(pollClient(candidate).pollV3()).rejects.toThrow(
      "consumer_context.workflow_digest is invalid",
    );
  }

  const signedContextMismatch = JSON.parse(JSON.stringify(response)) as typeof response;
  (
    (signedContextMismatch.data[0]!.assertion as Record<string, unknown>).payload as Record<
      string,
      unknown
    >
  ).consumer_context = {
    ...(signedContextMismatch.data[0]!.consumer_context as Record<string, unknown>),
    workflow_digest: "fnv1a64:0000000000000000",
  };
  await expect(pollClient(signedContextMismatch).pollV3()).rejects.toThrow(
    "signed evidence differs",
  );

  for (const field of [
    "release_digest",
    "output_contract_digest",
    "semantic_definition_digest",
  ] as const) {
    const candidate = JSON.parse(JSON.stringify(response)) as typeof response;
    (candidate.data[0]!.consumer_context as Record<string, unknown>)[field] =
      "fnv1a64:75ee6e03a4952203";
    await expect(pollClient(candidate).pollV3()).rejects.toThrow(
      `consumer_context.${field} is invalid`,
    );
  }
});

test("Herald v3 rejects invalid consumer identities and shortened heartbeat deadlines", async () => {
  const client = new HeraldConsumerClient({
    dataUrl: "https://herald.example",
    endpointName: queue.endpointName,
    credentialRef: "broker-ref",
    resolveCredential: () => "consumer-secret",
    fetchImpl: (async (input) => {
      if (String(input).endsWith("/heartbeat"))
        return new Response(
          JSON.stringify({
            object: "herald_heartbeat",
            lease_id: "lease_a",
            lease_epoch: "7",
            leased_until: 99,
          }),
          { status: 200 },
        );
      return new Response(
        JSON.stringify({
          object: "herald_lease",
          lease_id: "lease_a",
          lease_epoch: "7",
          leased_until: 100,
        }),
        { status: 200 },
      );
    }) as typeof fetch,
  });
  await expect(client.leaseV3(`msg_${"a".repeat(64)}`, "canvas-host")).rejects.toThrow(
    "consumer identity",
  );
  const lease = await client.leaseV3(`msg_${"a".repeat(64)}`, "consumer_host");
  await expect(client.heartbeatV3(`msg_${"a".repeat(64)}`, lease, 60)).rejects.toThrow("shortened");
});

test("Herald v3 discovers the consumer key ring without touching a v2 route", async () => {
  const calls: string[] = [];
  const client = new HeraldConsumerClient({
    dataUrl: "https://herald.v3.test",
    endpointName: "issues",
    credentialRef: "keychain:herald",
    resolveCredential: () => "opaque-token",
    fetchImpl: (async (input: URL | RequestInfo, init?: RequestInit) => {
      const url = new URL(String(input));
      calls.push(url.pathname);
      expect(url.pathname).toBe("/v3/endpoints/issues/assertion-keys");
      expect(new Headers(init?.headers).get("authorization")).toBe("Bearer opaque-token");
      return new Response(
        JSON.stringify({
          object: "herald_assertion_keys",
          service_instance_id: "a".repeat(64),
          ring_revision: "2",
          data: [
            {
              object: "herald_assertion_key",
              kid: key.kid,
              public_key: key.publicKey,
              key_version: "1",
              ring_revision: "1",
              state: "retiring",
            },
            {
              object: "herald_assertion_key",
              kid: rotatedKey.kid,
              public_key: rotatedKey.publicKey,
              key_version: "2",
              ring_revision: "2",
              state: "active",
            },
          ],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }) as unknown as typeof fetch,
  });
  const discovered = await client.assertionKeysV3();
  expect(discovered).toMatchObject({
    ringRevision: 2,
    serviceInstanceId: "a".repeat(64),
  });
  expect(discovered.keys.map((item) => item.state)).toEqual(["retiring", "active"]);
  expect(calls).toEqual(["/v3/endpoints/issues/assertion-keys"]);
});

test("Herald v3 readiness fences revoked, mismatched, and rolled-back key rings", () => {
  const pins = {
    pinnedServiceInstanceId: queue.serviceInstanceId,
    pinnedAudience: queue.endpointName,
    pinnedRingRevision: 2,
    pinnedAssertionKeys: [key, rotatedKey],
  };
  const current = {
    serviceInstanceId: queue.serviceInstanceId,
    keys: [
      { ...key, state: "retiring", ringRevision: 1, serviceInstanceId: "v3" },
      { ...rotatedKey, state: "active", ringRevision: 2, serviceInstanceId: "v3" },
    ],
    ringRevision: 2,
  } as const;
  expect(validateHeraldAssertionKeySet(current, pins)).toHaveLength(2);
  expect(() => validateHeraldAssertionKeySet({ ...current, ringRevision: 1 }, pins)).toThrow(
    "rolled back",
  );
  expect(() =>
    validateHeraldAssertionKeySet(
      {
        ...current,
        keys: current.keys.map((item) =>
          item.kid === rotatedKey.kid ? { ...item, state: "revoked" } : item,
        ),
      },
      pins,
    ),
  ).toThrow("revoked");
  expect(() =>
    validateHeraldAssertionKeySet(
      {
        ...current,
        keys: current.keys.map((item) =>
          item.kid === rotatedKey.kid ? { ...item, publicKey: "C".repeat(43) } : item,
        ),
      },
      pins,
    ),
  ).toThrow("missing or mismatched");
});
