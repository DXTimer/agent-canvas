import { expect, test } from "bun:test";
import { runIntegrationSetupCli } from "./setup-cli";

test("setup CLI forces its surface and never sends credentials", async () => {
  const requests: Array<{ url: string; init?: RequestInit }> = [];
  const output: string[] = [];
  const errors: string[] = [];
  const fetchImpl = (async (input: URL | RequestInfo, init?: RequestInit) => {
    requests.push({ url: String(input), init });
    return new Response(JSON.stringify({ id: "plan-1" }), {
      status: 201,
      headers: { "content-type": "application/json" },
    });
  }) as typeof fetch;
  const io = {
    stdout: (value: string) => output.push(value),
    stderr: (value: string) => errors.push(value),
    readStdin: async () => "",
  };

  expect(
    await runIntegrationSetupCli({
      argv: [
        "integrations",
        "propose",
        "--host",
        "connector-host",
        "--json",
        JSON.stringify({
          objective: "Read logs",
          definitionId: "better-stack",
          instanceLabel: "Incident logs",
          capabilityProfileIds: ["read-logs"],
          config: { teamId: "team-1" },
          requestSurface: "control_form",
        }),
      ],
      fetchImpl,
      io,
    }),
  ).toBe(0);
  expect(requests[0].url).toBe("http://127.0.0.1:43187/api/integration-setup-plans");
  expect(JSON.parse(String(requests[0].init?.body))).toMatchObject({
    hostId: "connector-host",
    requestSurface: "human_cli",
  });
  expect(errors).toEqual([]);
  expect(output.join("")).toContain("plan-1");

  expect(
    await runIntegrationSetupCli({
      argv: [
        "integrations",
        "propose",
        "--json",
        JSON.stringify({ config: { apiToken: "must-not-leave-process" } }),
      ],
      fetchImpl,
      io,
    }),
  ).toBe(1);
  expect(requests).toHaveLength(1);
  expect(errors.at(-1)).not.toContain("must-not-leave-process");
});

test("obsolete Herald management bootstrap is no longer a CLI route", async () => {
  const requests: Array<{ url: string; init?: RequestInit }> = [];
  const output: string[] = [];
  const errors: string[] = [];
  const fetchImpl = (async (input: URL | RequestInfo, init?: RequestInit) => {
    requests.push({ url: String(input), init });
    return Response.json({
      source: {
        id: "herald-source-1",
        status: "disabled",
        config: { dataUrl: "https://herald.example" },
      },
    });
  }) as typeof fetch;
  const io = {
    stdout: (value: string) => output.push(value),
    stderr: (value: string) => errors.push(value),
    readStdin: async () => "",
  };
  expect(
    await runIntegrationSetupCli({
      argv: ["workflow", "herald", "bootstrap"],
      fetchImpl,
      io,
    }),
  ).toBe(1);
  expect(requests).toHaveLength(0);
  expect(output).toEqual([]);
  expect(errors.join("")).toContain("Usage:");
});

test("setup CLI targets remote hosts through the local daemon and renders safe errors", async () => {
  const urls: string[] = [];
  const errors: string[] = [];
  const code = await runIntegrationSetupCli({
    argv: ["integrations", "status", "--request", "request-1", "--host", "old-host"],
    fetchImpl: (async (input: URL | RequestInfo) => {
      urls.push(String(input));
      return new Response(
        JSON.stringify({
          error: "Host old-host does not support fleet integration orchestration.",
        }),
        { status: 400 },
      );
    }) as typeof fetch,
    io: {
      stdout: () => undefined,
      stderr: (value) => errors.push(value),
      readStdin: async () => "",
    },
  });

  expect(code).toBe(1);
  expect(urls[0]).toBe(
    "http://127.0.0.1:43187/api/integration-authorization-requests/request-1?hostId=old-host",
  );
  expect(errors).toEqual(["Host old-host does not support fleet integration orchestration.\n"]);
});

test("setup CLI can request and inspect installation but has no approval command", async () => {
  const requests: Array<{ url: string; init?: RequestInit }> = [];
  const io = { stdout: () => undefined, stderr: () => undefined, readStdin: async () => "" };
  const fetchImpl = (async (input: URL | RequestInfo, init?: RequestInit) => {
    requests.push({ url: String(input), init });
    return new Response(JSON.stringify({ id: "installation-1", state: "awaiting_user" }));
  }) as typeof fetch;

  expect(
    await runIntegrationSetupCli({
      argv: ["integrations", "install-request", "--plan", "plan-1"],
      fetchImpl,
      io,
    }),
  ).toBe(0);
  expect(
    await runIntegrationSetupCli({
      argv: ["integrations", "install-status", "--request", "installation-1"],
      fetchImpl,
      io,
    }),
  ).toBe(0);
  expect(requests).toEqual([
    {
      url: "http://127.0.0.1:43187/api/integration-managed-cli-installations",
      init: {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ setupPlanId: "plan-1" }),
      },
    },
    {
      url: "http://127.0.0.1:43187/api/integration-managed-cli-installations/installation-1/review",
      init: undefined,
    },
  ]);
  const errors: string[] = [];
  expect(
    await runIntegrationSetupCli({
      argv: ["integrations", "install-approve", "--request", "installation-1"],
      fetchImpl,
      io: { ...io, stderr: (value) => errors.push(value) },
    }),
  ).toBe(1);
  expect(requests).toHaveLength(2);
  expect(errors[0]).toContain("Usage:");
});

test("setup CLI rejects daemon URLs containing credentials before fetch", async () => {
  let fetched = false;
  const errors: string[] = [];
  const code = await runIntegrationSetupCli({
    argv: [
      "integrations",
      "catalog",
      "--daemon",
      "http://agent:must-not-leave-process@127.0.0.1:43187",
    ],
    fetchImpl: (async () => {
      fetched = true;
      return new Response("{}");
    }) as unknown as typeof fetch,
    io: {
      stdout: () => undefined,
      stderr: (value) => errors.push(value),
      readStdin: async () => "",
    },
  });

  expect(code).toBe(1);
  expect(fetched).toBe(false);
  expect(errors.join("")).not.toContain("must-not-leave-process");
});

test("generic trigger CLI forwards exact check and preview requests with authorization scope ids", async () => {
  const requests: Array<{ url: string; body: unknown }> = [];
  const io = { stdout: () => undefined, stderr: () => undefined, readStdin: async () => "" };
  const fetchImpl = (async (input: URL | RequestInfo, init?: RequestInit) => {
    requests.push({ url: String(input), body: JSON.parse(String(init?.body)) });
    return Response.json({
      object: String(input).endsWith("/check") ? "canvas_trigger_check" : "canvas_trigger_preview",
    });
  }) as typeof fetch;
  const manifest = { authorization_scope_id: "scope_fixture" };

  expect(
    await runIntegrationSetupCli({
      argv: [
        "triggers",
        "check",
        "--json",
        JSON.stringify({ manifest, output_contract: {}, semantic_definition: {} }),
      ],
      fetchImpl,
      io,
    }),
  ).toBe(0);
  expect(
    await runIntegrationSetupCli({
      argv: [
        "triggers",
        "preview",
        "--json",
        JSON.stringify({ manifest, sample_body: "e30", sample_headers: {} }),
      ],
      fetchImpl,
      io,
    }),
  ).toBe(0);
  expect(requests).toEqual([
    {
      url: "http://127.0.0.1:43187/v3/canvas/triggers/check",
      body: { manifest, output_contract: {}, semantic_definition: {} },
    },
    {
      url: "http://127.0.0.1:43187/v3/canvas/triggers/preview",
      body: { manifest, sample_body: "e30", sample_headers: {} },
    },
  ]);
});

test("unified CLI inspects definitions and lists authorization requests", async () => {
  const urls: string[] = [];
  const output: string[] = [];
  const fetchImpl = (async (input: URL | RequestInfo) => {
    const url = String(input);
    urls.push(url);
    if (url.includes("/api/integrations")) {
      return Response.json({
        hostId: "host-1",
        definitions: [{ id: "postgresql", label: "PostgreSQL" }],
        instances: [{ id: "reports-db", definitionId: "postgresql", hostId: "host-1" }],
        setupPlans: [
          {
            id: "plan-1",
            definitionId: "postgresql",
            hostId: "host-1",
            instanceLabel: "Reports",
          },
        ],
      });
    }
    return Response.json([{ id: "request-1", state: "awaiting_user" }]);
  }) as typeof fetch;
  const io = {
    stdout: (value: string) => output.push(value),
    stderr: () => undefined,
    readStdin: async () => "",
  };

  expect(
    await runIntegrationSetupCli({
      argv: ["integrations", "inspect", "postgresql", "--host", "host-1"],
      fetchImpl,
      io,
    }),
  ).toBe(0);
  expect(JSON.parse(output.pop()!)).toMatchObject({
    hostId: "host-1",
    matchedAs: ["definition"],
    definition: { id: "postgresql" },
  });
  expect(
    await runIntegrationSetupCli({
      argv: ["auth", "requests", "list", "--host", "host-1"],
      fetchImpl,
      io,
    }),
  ).toBe(0);
  expect(urls).toEqual([
    "http://127.0.0.1:43187/api/integrations?hostId=host-1",
    "http://127.0.0.1:43187/api/integration-authorization-requests?hostId=host-1",
  ]);
});

test("CLI request returns an ownership handle that alone can cancel its pending request", async () => {
  const requests: Array<{ url: string; body?: Record<string, unknown> }> = [];
  const output: string[] = [];
  const fetchImpl = (async (input: URL | RequestInfo, init?: RequestInit) => {
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    requests.push({ url: String(input), body });
    if (String(input).endsWith("/cancel")) {
      return Response.json({ id: "request-1", state: "cancelled" });
    }
    return Response.json({
      request: { id: "request-1", state: "awaiting_user" },
      requirements: [],
      cancelHandleAccepted: true,
    });
  }) as typeof fetch;
  const io = {
    stdout: (value: string) => output.push(value),
    stderr: () => undefined,
    readStdin: async () => "",
  };

  expect(
    await runIntegrationSetupCli({
      argv: ["integrations", "request", "--plan", "plan-1"],
      fetchImpl,
      io,
    }),
  ).toBe(0);
  const created = JSON.parse(output.pop()!) as { cancelHandle: string };
  expect(created.cancelHandle).toMatch(/^[A-Za-z0-9_-]{43}$/);
  expect(requests[0].body?.cancelHandleDigest).toMatch(/^[a-f0-9]{64}$/);
  expect(requests[0].body).not.toHaveProperty("cancelHandle");

  expect(
    await runIntegrationSetupCli({
      argv: [
        "auth",
        "requests",
        "cancel",
        "--request",
        "request-1",
        "--cancel-handle",
        created.cancelHandle,
      ],
      fetchImpl,
      io,
    }),
  ).toBe(0);
  expect(requests[1]).toEqual({
    url: "http://127.0.0.1:43187/api/integration-authorization-requests/request-1/cancel",
    body: { cancelHandle: created.cancelHandle },
  });
});

test("auth fulfill delegates the exact request to a loopback human-control handoff", async () => {
  const output: string[] = [];
  const code = await runIntegrationSetupCli({
    argv: ["auth", "fulfill", "request-1"],
    env: { AGENT_CANVAS_CONTROL_URL: "http://localhost:5173" },
    fetchImpl: (async () =>
      Response.json({ id: "request-1", state: "awaiting_user" })) as unknown as typeof fetch,
    io: {
      stdout: (value) => output.push(value),
      stderr: () => undefined,
      readStdin: async () => "",
    },
  });

  expect(code).toBe(0);
  expect(JSON.parse(output.join(""))).toEqual({
    authorization: { id: "request-1", state: "awaiting_user" },
    handoffUrl: "http://localhost:5173/?view=sources&authorizationRequestId=request-1",
  });
});

test("unified CLI maps source capture and refresh without accepting credential fields", async () => {
  const calls: Array<{ token: string; name: string; args: Record<string, unknown> }> = [];
  const errors: string[] = [];
  const io = {
    stdout: () => undefined,
    stderr: (value: string) => errors.push(value),
    readStdin: async () => "",
  };

  expect(
    await runIntegrationSetupCli({
      argv: [
        "sources",
        "capture",
        "postgresql",
        "--json",
        JSON.stringify({
          integrationInstanceId: "reports-db",
          capabilityProfileId: "read-query",
          title: "Report",
          query: "SELECT 1",
        }),
      ],
      env: { AGENT_CANVAS_SESSION_CAPABILITY: "s".repeat(32) },
      callAgentTool: async (_url, token, name, args) => {
        calls.push({ token, name, args });
        return { ok: true };
      },
      io,
    }),
  ).toBe(0);
  expect(
    await runIntegrationSetupCli({
      argv: [
        "sources",
        "capture",
        "file",
        "--json",
        JSON.stringify({
          integrationInstanceId: "project-files",
          capabilityProfileId: "capture",
          path: "/approved/report.txt",
          mode: "managed_copy",
        }),
      ],
      env: { AGENT_CANVAS_SESSION_CAPABILITY: "s".repeat(32) },
      callAgentTool: async (_url, token, name, args) => {
        calls.push({ token, name, args });
        return { ok: true };
      },
      io,
    }),
  ).toBe(0);
  expect(
    await runIntegrationSetupCli({
      argv: ["sources", "refresh", "--source", "source-1", "--profile", "read-query"],
      env: { AGENT_CANVAS_SESSION_CAPABILITY: "s".repeat(32) },
      callAgentTool: async (_url, token, name, args) => {
        calls.push({ token, name, args });
        return { ok: true };
      },
      io,
    }),
  ).toBe(0);
  expect(
    await runIntegrationSetupCli({
      argv: [
        "sources",
        "request-write",
        "--instance",
        "reports-db",
        "--profile",
        "read-query",
        "--capability",
        "row.update",
        "--resource-scope",
        "table:public.review_queue",
        "--idempotency-key",
        "review-queue-update",
        "--ttl-seconds",
        "600",
      ],
      env: { AGENT_CANVAS_SESSION_CAPABILITY: "s".repeat(32) },
      callAgentTool: async (_url, token, name, args) => {
        calls.push({ token, name, args });
        return { ok: true };
      },
      io,
    }),
  ).toBe(0);
  expect(calls).toEqual([
    {
      token: "s".repeat(32),
      name: "capture_postgresql_context",
      args: {
        integrationInstanceId: "reports-db",
        capabilityProfileId: "read-query",
        title: "Report",
        query: "SELECT 1",
      },
    },
    {
      token: "s".repeat(32),
      name: "capture_local_file_context",
      args: {
        integrationInstanceId: "project-files",
        capabilityProfileId: "capture",
        path: "/approved/report.txt",
        mode: "managed_copy",
      },
    },
    {
      token: "s".repeat(32),
      name: "refresh_context_source",
      args: { sourceItemId: "source-1", capabilityProfileId: "read-query" },
    },
    {
      token: "s".repeat(32),
      name: "request_provider_write_access",
      args: {
        integrationInstanceId: "reports-db",
        capabilityProfileId: "read-query",
        capability: "row.update",
        resourceScope: "table:public.review_queue",
        idempotencyKey: "review-queue-update",
        ttlSeconds: 600,
      },
    },
  ]);

  expect(
    await runIntegrationSetupCli({
      argv: [
        "sources",
        "capture",
        "postgresql",
        "--json",
        JSON.stringify({ integrationInstanceId: "reports-db", apiToken: "must-not-print" }),
      ],
      env: { AGENT_CANVAS_SESSION_CAPABILITY: "s".repeat(32) },
      callAgentTool: async () => {
        throw new Error("must not call");
      },
      io,
    }),
  ).toBe(1);
  expect(calls).toHaveLength(4);
  expect(errors.at(-1)).not.toContain("must-not-print");
});

test("unified CLI maps start, continue, rerun, and reproduce to work provenance APIs", async () => {
  const calls: Array<{ name: string; args: Record<string, unknown> }> = [];
  const io = { stdout: () => undefined, stderr: () => undefined, readStdin: async () => "" };
  const commands = [
    ["work", "start", "--json", JSON.stringify({ objective: "Review incident" })],
    [
      "work",
      "continue",
      "--run",
      "run-1",
      "--json",
      JSON.stringify({ text: "Use the refreshed context" }),
    ],
    ["work", "rerun", "--run", "run-1", "--json", JSON.stringify({ contextMode: "live" })],
    ["work", "reproduce", "--run", "run-1"],
  ];
  for (const argv of commands) {
    expect(
      await runIntegrationSetupCli({
        argv,
        env: { AGENT_CANVAS_SESSION_CAPABILITY: "s".repeat(32) },
        callAgentTool: async (_url, _token, name, args) => {
          calls.push({ name, args });
          return { id: "run-result" };
        },
        io,
      }),
    ).toBe(0);
  }

  expect(calls).toEqual([
    { name: "start_context_work", args: { objective: "Review incident" } },
    {
      name: "continue_context_work",
      args: { runId: "run-1", text: "Use the refreshed context" },
    },
    { name: "rerun_context_work", args: { runId: "run-1", contextMode: "live" } },
    { name: "reproduce_context_work", args: { runId: "run-1" } },
  ]);
});
