import { test, expect } from "bun:test";
import type { RuntimeEvent, StartSessionInput } from "@agent-canvas/shared";
import { createOpenCodeProvider } from "./opencode-provider";

/** Contract peer at the actual generated SDK HTTP/SSE boundary; not provider acceptance. */
test("OpenCode SDK boundary streams snapshots, fences requests, and resumes after idle", async () => {
  const requests: Array<{ path: string; method: string; body?: unknown }> = [];
  let stream: ReadableStreamDefaultController<Uint8Array> | undefined;
  let revertMessage: string | undefined;
  let recoveryMessages: unknown[] | undefined;
  let recoveryStatus: "idle" | "busy" = "idle";
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch: async (request) => {
      const path = new URL(request.url).pathname;
      const body = request.method === "POST" ? await request.json() : undefined;
      requests.push({ path, method: request.method, body });
      if (path === "/provider")
        return Response.json({
          connected: ["test"],
          all: [
            {
              id: "test",
              models: { model: { id: "model", name: "Native model", variants: { focused: {} } } },
            },
          ],
        });
      if (path === "/agent")
        return Response.json([
          { name: "build", mode: "primary" },
          { name: "review", mode: "all" },
          { name: "internal", mode: "subagent" },
        ]);
      if (["/command", "/skill"].includes(path)) return Response.json([]);
      if (path === "/session/reconnected-child")
        return Response.json({ id: "reconnected-child", parentID: "ses_contract" });
      if (path === "/global/health") return Response.json({ healthy: true, version: "1.14.19" });
      if (path === "/event")
        return new Response(
          new ReadableStream({
            start(controller) {
              stream = controller;
              controller.enqueue(new TextEncoder().encode(": ready\n\n"));
            },
          }),
          { headers: { "content-type": "text/event-stream" } },
        );
      if (path === "/session" && request.method === "POST")
        return Response.json({ id: "ses_contract" });
      if (path === "/session/ses_contract/revert") {
        revertMessage = (body as { messageID: string }).messageID;
        return Response.json({ id: "ses_contract", revert: { messageID: revertMessage } });
      }
      if (path === "/session/status")
        return Response.json({ ses_contract: { type: recoveryStatus } });
      if (path === "/session/ses_contract/message" && recoveryMessages)
        return Response.json(recoveryMessages);
      if (path === "/session/ses_contract/message")
        return Response.json(
          requests
            .filter((r) => r.path.endsWith("/prompt_async"))
            .map((r) => ({
              info: { id: (r.body as { messageID: string }).messageID, role: "user" },
              parts: [],
            })),
        );
      if (path === "/session/ses_contract")
        return Response.json({
          id: "ses_contract",
          ...(revertMessage ? { revert: { messageID: revertMessage } } : {}),
        });
      if (path.endsWith("/prompt_async")) return new Response(null, { status: 204 });
      return Response.json(true);
    },
  });
  const timestamp = new Date().toISOString();
  const input: StartSessionInput = {
    context: {
      id: "ctx",
      hostId: "local",
      path: "/tmp",
      label: "contract",
      type: "repo_worktree",
      createdAt: timestamp,
      lastUsedAt: timestamp,
    },
    session: {
      id: "sdk-test",
      hostId: "local",
      contextId: "ctx",
      runtimeAdapter: "opencode",
      title: "Contract",
      prompt: "",
      status: "created",
      createdAt: timestamp,
      updatedAt: timestamp,
    },
    request: { runtimeAdapter: "opencode", prompt: "" },
  };
  const provider = createOpenCodeProvider({
    instance: {
      id: "opencode",
      kind: "opencode",
      transport: "opencode-sdk",
      config: { baseUrl: server.url.href },
      enabled: true,
      label: "SDK contract",
      hostId: "local",
      createdAt: timestamp,
      updatedAt: timestamp,
    },
    lookupSession: () => input.session,
  });
  const events: RuntimeEvent[] = [];
  provider.onEvent((event) => events.push(event));
  const binding = provider.startSession(input);
  const push = async (type: string, properties: unknown) => {
    stream!.enqueue(new TextEncoder().encode(`data: ${JSON.stringify({ type, properties })}\n\n`));
    await Bun.sleep(5);
  };
  try {
    await provider.sendStructuredTurn(binding, {
      text: "hello",
      model: "test/model",
      mode: "plan",
      reasoningEffort: "high",
    });
    const resumed = provider.resumeSession({
      session: { ...input.session, adapterSessionId: "ses_contract", status: "running" },
      context: input.context,
    });
    expect(resumed.adapterSessionId).toBe("ses_contract");
    expect(() => provider.startSession(input)).toThrow("already has an owned native connection");
    expect(() =>
      provider.resumeSession({
        session: { ...input.session, adapterSessionId: "other" },
        context: input.context,
      }),
    ).toThrow("differs from the owned connection");
    const request = requests.find((request) => request.path.endsWith("/prompt_async"));
    expect(request?.body).toMatchObject({
      model: { providerID: "test", modelID: "model" },
      agent: "plan",
      variant: "high",
      parts: [{ type: "text", text: "hello" }],
    });
    await expect(provider.sendStructuredTurn(binding, { text: "concurrent" })).rejects.toThrow(
      "already active",
    );
    await push("message.updated", {
      sessionID: "ses_contract",
      info: { id: "assistant", role: "assistant" },
    });
    await push("message.part.updated", {
      part: {
        id: "part",
        sessionID: "ses_contract",
        messageID: "assistant",
        type: "text",
        text: "",
      },
    });
    await push("message.part.delta", {
      sessionID: "ses_contract",
      messageID: "assistant",
      partID: "part",
      field: "text",
      delta: "hello",
    });
    await push("message.part.updated", {
      part: {
        id: "part",
        sessionID: "ses_contract",
        messageID: "assistant",
        type: "text",
        text: "hello",
      },
    });
    expect(
      events
        .filter((event) => event.type === "message_chunk" && event.role === "assistant")
        .map((event) => (event.type === "message_chunk" ? event.contentMode : undefined)),
    ).toEqual(["snapshot", "delta", "snapshot"]);
    await push("permission.asked", {
      sessionID: "ses_contract",
      id: "permission",
      permission: "bash",
      patterns: ["echo hello"],
      metadata: {},
      always: [],
    });
    expect(
      await provider.respondToApproval(binding, "permission", "allow", undefined, {
        approvalId: "stale",
        bindingId: "stale",
      }),
    ).toEqual({ status: "stale" });
    expect(await provider.respondToApproval(binding, "permission", "deny")).toEqual({
      status: "accepted",
    });
    expect(
      requests.find((request) => request.path === "/permission/permission/reply")?.body,
    ).toEqual({ reply: "reject" });
    await push("question.asked", {
      sessionID: "ses_contract",
      id: "question",
      questions: [
        { header: "Pick", question: "Choose", options: [{ label: "A", description: "First" }] },
      ],
    });
    const question = events.find((e) => e.type === "user_input_request");
    if (question?.type !== "user_input_request") throw new Error("Missing question");
    expect(question.requestId).not.toBe("question");
    await provider.respondToStructuredUserInput(binding, question.requestId, { "0": ["A"] });
    expect(requests.find((request) => request.path === "/question/question/reply")?.body).toEqual({
      answers: [["A"]],
    });
    await push("message.part.updated", {
      part: {
        id: "reconnected-part",
        sessionID: "reconnected-child",
        messageID: "reconnected-message",
        type: "text",
        text: "reconnected native child",
      },
    });
    expect(
      events.find(
        (event) => event.type === "message_chunk" && event.text === "reconnected native child",
      ),
    ).toMatchObject({ threadId: "reconnected-child", parentThreadId: "ses_contract" });
    await push("session.created", { info: { id: "child-session", parentID: "ses_contract" } });
    await push("message.updated", {
      info: {
        id: "child-msg",
        sessionID: "child-session",
        role: "assistant",
        parentID: "child-user",
      },
    });
    await push("message.part.updated", {
      part: {
        id: "child-part",
        sessionID: "child-session",
        messageID: "child-msg",
        type: "text",
        text: "child output",
      },
    });
    await push("session.idle", { sessionID: "child-session" });
    expect(
      events.find((event) => event.type === "message_chunk" && event.text === "child output"),
    ).toMatchObject({
      threadId: "child-session",
      parentThreadId: "ses_contract",
      turnId: "child-user",
    });
    expect(events.some((event) => event.type === "turn_finished")).toBe(false);
    await expect(provider.sendStructuredTurn(binding, { text: "blocked by root" })).rejects.toThrow(
      "active",
    );
    await push("session.idle", { sessionID: "ses_contract" });
    const catalog = await provider.discoverCatalog(binding);
    expect(catalog.models[0]?.reasoningEfforts).toEqual(["focused"]);
    expect(
      catalog.configOptions
        .find((option) => option.id === "agent")
        ?.options?.map((option) => option.value),
    ).toEqual(["build", "review"]);
    await provider.sendStructuredTurn(binding, {
      text: "second",
      config: { agent: "review", variant: "focused" },
    });
    expect(
      requests.filter((request) => request.path.endsWith("/prompt_async")).at(-1)?.body,
    ).toMatchObject({ agent: "review", variant: "focused" });
    provider.interruptTurn(binding, "stale-turn");
    await Bun.sleep(5);
    expect(requests.some((request) => request.path.endsWith("/abort"))).toBe(false);
    expect(
      events.filter((event) => event.type === "message_chunk" && event.role === "user"),
    ).toHaveLength(2);
    expect(events.filter((event) => event.type === "turn_started")).toHaveLength(2);
    expect(events.every((event) => !!event.eventId)).toBe(true);
    await expect(provider.rewind(binding, 1)).rejects.toThrow("active");
    await push("session.idle", { sessionID: "ses_contract" });
    const ids = await provider.readNativeTurnIds(binding);
    expect(ids).toHaveLength(2);
    expect(await provider.rewind(binding, 1)).toEqual({ retainedTurnIds: [ids[0]!] });
    expect(await provider.readNativeTurnIds(binding)).toEqual([ids[0]!]);
    revertMessage = undefined;
    recoveryMessages = [{ info: { id: "recover-user", role: "user" }, parts: [] }];
    expect((await provider.reconcileNativeTurn(binding, "recover-user")).state).toBe("unknown");
    recoveryStatus = "busy";
    expect((await provider.reconcileNativeTurn(binding, "recover-user")).state).toBe("active");
    recoveryStatus = "idle";
    recoveryMessages.push({
      info: {
        id: "recover-answer",
        parentID: "recover-user",
        role: "assistant",
        time: { created: 1, completed: 2 },
        finish: "stop",
      },
      parts: [
        {
          id: "recover-part",
          messageID: "recover-answer",
          sessionID: "ses_contract",
          type: "text",
          text: "native final answer",
        },
      ],
    });
    const recovered = await provider.reconcileNativeTurn(binding, "recover-user");
    expect(recovered).toMatchObject({
      state: "completed",
      turnId: "recover-user",
      assistantTextSnapshot: "native final answer",
    });
    expect((await provider.reconcileNativeTurn(binding, "missing-user")).state).toBe("unknown");
  } finally {
    void provider.stopSession(binding);
    await server.stop(true);
  }
});

test("OpenCode rejects old native server versions at its actual SDK health boundary", async () => {
  const { createOpencodeClient } = await import("@opencode-ai/sdk/v2");
  const { verifyOpenCodeVersion } = await import("./opencode-provider");
  let version = "1.3.2";
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch: () => Response.json({ healthy: true, version }),
  });
  try {
    const client = createOpencodeClient({ baseUrl: server.url.href });
    await expect(verifyOpenCodeVersion(client)).rejects.toThrow("Upgrade to 1.14.19");
    version = "1.14.19";
    expect(await verifyOpenCodeVersion(client)).toBe(version);
    version = "not-semver";
    await expect(verifyOpenCodeVersion(client)).rejects.toThrow("invalid health");
  } finally {
    await server.stop(true);
  }
});
