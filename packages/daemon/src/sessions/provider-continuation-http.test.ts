import { expect, test } from "bun:test";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import type {
  ProviderInstanceRecord,
  ProviderSessionBinding,
  SessionRecord,
} from "@agent-canvas/shared";
import type { ProviderService } from "./provider-runtime/provider-service";
import {
  assertContinuationIdentity,
  providerContinuationReason,
} from "./provider-runtime/provider-continuation";
import { createProviderContinuationHttpHandler } from "./provider-continuation-http";
import { ProviderContinuationError } from "./provider-runtime/claude/claude-profile-continuation";

test("actual continuation HTTP preserves expected native identity, explains incompatibility and forwards remote owner", async () => {
  const record = {
    id: "s",
    hostId: "local",
    runtimeAdapter: "codex-cli",
    adapterSessionId: "native",
    contextId: "c",
  } as SessionRecord;
  const source = {
    id: "source",
    label: "Source",
    kind: "codex-cli",
    hostId: "local",
    transport: "codex-app-server",
    enabled: true,
    config: { homePath: "/tmp/continuation-http-shared" },
    createdAt: "2026-09-20T00:00:00Z",
    updatedAt: "2026-09-20T00:00:00Z",
  } as ProviderInstanceRecord;
  const target = {
    ...source,
    id: "target",
    label: "Target",
    config: { ...source.config, shadowHomePath: "/tmp/continuation-http-private" },
  };
  const disabled = { ...target, id: "disabled", enabled: false };
  let binding: ProviderSessionBinding = {
    sessionId: "s",
    providerInstanceId: "source",
    adapterSessionId: "native",
    status: "running",
  };
  let resumes = 0,
    forwarded = 0;
  const handler = createProviderContinuationHttpHandler({
    getSession: (id) => (id === "s" ? record : undefined),
    getContext: () => ({ id: "c", path: "/tmp" }) as never,
    listInstances: () => [source, target, disabled],
    providers: () =>
      ({
        getBinding: () => binding,
        providerFor: () => ({
          instance: binding.providerInstanceId === "source" ? source : target,
        }),
        continuationReason: (
          _session: SessionRecord,
          _context: unknown,
          selected: ProviderInstanceRecord,
        ) =>
          providerContinuationReason(
            binding.providerInstanceId === "source" ? source : target,
            selected,
            binding,
          ),
        continueProfile: async (
          _session: SessionRecord,
          _context: unknown,
          request: {
            providerInstanceId: string;
            expectedProviderInstanceId: string;
            expectedAdapterSessionId: string;
          },
        ) => {
          try {
            assertContinuationIdentity(record, binding, request);
          } catch {
            throw new ProviderContinuationError("identity_changed", "The native identity changed.");
          }
          const id = request.providerInstanceId;
          resumes++;
          binding = { ...binding, providerInstanceId: id! };
          return binding;
        },
      }) as unknown as ProviderService,
    assertWritable: () => {},
    remoteHostForSession: async () =>
      ({
        id: "remote",
        address: "http://remote",
        capabilities: [
          { id: "coding.conversation.v1", available: true, label: "Conversation", values: ["1"] },
        ],
      }) as never,
    assertHostWritable: () => {},
    fetchRemote: async () => {
      forwarded++;
      return Response.json({ protocolVersion: 1, available: false });
    },
  });
  const server = createServer((request, response) => {
    void handler(request, response, new URL(request.url!, "http://localhost")).catch((error) => {
      response.statusCode = (error as { status?: number }).status ?? 500;
      response.end(JSON.stringify({ error: error.message }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/sessions/s/provider-continuation`;
  const post = (body: unknown) =>
    fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
  try {
    const listed = (await (await fetch(url)).json()) as {
      protocolVersion: number;
      targets: Array<{ id: string; compatible: boolean; reason?: string }>;
    };
    expect(listed.protocolVersion).toBe(1);
    expect(listed.targets.find((row) => row.id === "disabled")).toMatchObject({
      compatible: false,
      reason: "Provider profile is disabled.",
    });
    expect(
      (
        await post({
          providerInstanceId: "target",
          expectedProviderInstanceId: "source",
          expectedAdapterSessionId: "wrong",
        })
      ).status,
    ).toBe(409);
    expect(resumes).toBe(0);
    expect(
      (
        await post({
          providerInstanceId: "target",
          expectedProviderInstanceId: "source",
          expectedAdapterSessionId: "native",
          extra: true,
        })
      ).status,
    ).toBe(400);
    const success = await post({
      providerInstanceId: "target",
      expectedProviderInstanceId: "source",
      expectedAdapterSessionId: "native",
    });
    expect(success.status).toBe(200);
    expect(
      ((await success.json()) as { binding: ProviderSessionBinding }).binding.providerInstanceId,
    ).toBe("target");
    expect(
      (
        await post({
          providerInstanceId: "target",
          expectedProviderInstanceId: "source",
          expectedAdapterSessionId: "native",
        })
      ).status,
    ).toBe(409);
    expect(resumes).toBe(1);
    expect((await fetch(url.replace("/s/", "/remote-session/"))).status).toBe(200);
    expect(forwarded).toBe(1);
    record.externalClaudeBackground = {
      backgroundId: "native-background",
      configDir: "/tmp/claude",
    };
    expect(await (await fetch(url)).json()).toMatchObject({ available: false });
    expect(
      (
        await post({
          providerInstanceId: "target",
          expectedProviderInstanceId: "target",
          expectedAdapterSessionId: "native",
        })
      ).status,
    ).toBe(409);
    expect(resumes).toBe(1);
  } finally {
    await new Promise<void>((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve())),
    );
  }
});
