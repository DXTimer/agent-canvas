import { expect, test } from "bun:test";
import { createServer } from "node:http";
import { handleWorkflowExtractionHttpRoute } from "./extraction-http-routes";

test("workflow extraction control routes derive the requester and start durable authoring", async () => {
  const calls: unknown[] = [];
  const extraction = {
    id: "workflow-extraction-1",
    state: "reserved",
    generation: 0,
  };
  const actions = {
    list: (query: unknown) => {
      calls.push({ operation: "list", query });
      return { extractions: [extraction] };
    },
    reserve: (body: unknown, actor: unknown) => {
      calls.push({ operation: "reserve", body, actor });
      return { extraction };
    },
    get: (extractionId: string) => ({ extraction: { ...extraction, id: extractionId } }),
  };
  const authoring = {
    start: (extractionId: string, body: unknown) => {
      calls.push({ operation: "start", extractionId, body });
      return {
        extraction: { ...extraction, id: extractionId },
        launch: { id: "launch-1", phase: "queued" },
        authoringState: "launching",
      };
    },
  };
  const server = createServer((request, response) => {
    const url = new URL(request.url ?? "/", `http://${request.headers.host}`);
    void handleWorkflowExtractionHttpRoute({
      request,
      response,
      url,
      actions: actions as never,
      authoring: authoring as never,
    })
      .then((handled) => {
        if (!handled && !response.headersSent) {
          response.writeHead(404).end();
        }
      })
      .catch((error: unknown) => {
        const status =
          error && typeof error === "object" && "status" in error ? Number(error.status) : 500;
        response.writeHead(status).end();
      });
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("HTTP server did not bind.");
  const origin = `http://127.0.0.1:${address.port}`;
  try {
    const listed = await fetch(
      `${origin}/api/workflow-extractions?authoringContextId=context-1&limit=25`,
    );
    expect(listed.status).toBe(200);
    expect(await listed.json()).toEqual({ extractions: [extraction] });

    const reservationBody = {
      idempotencyKey: "reserve-1",
      targetWorkflowId: "extracted-workflow",
      authoringContextId: "context-1",
      sourcePlan: {
        included: [{ kind: "session", sessionId: "source-session" }],
        excluded: [{ kind: "session", sessionId: "excluded-session" }],
      },
      directives: { retain: [], omit: [] },
    };
    const reserved = await fetch(`${origin}/api/workflow-extractions`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-agent-canvas-actor-id": "human-1" },
      body: JSON.stringify(reservationBody),
    });
    expect(reserved.status).toBe(201);
    expect(await reserved.json()).toEqual({ extraction });

    const started = await fetch(
      `${origin}/api/workflow-extractions/workflow-extraction-1/authoring`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ expectedGeneration: 0, runtimeAdapter: "codex-cli" }),
      },
    );
    expect(started.status).toBe(202);
    expect(calls).toEqual([
      {
        operation: "list",
        query: { authoringContextId: "context-1", limit: 25 },
      },
      { operation: "reserve", body: reservationBody, actor: { kind: "human", id: "human-1" } },
      {
        operation: "start",
        extractionId: "workflow-extraction-1",
        body: { expectedGeneration: 0, runtimeAdapter: "codex-cli" },
      },
    ]);

    const forged = await fetch(`${origin}/api/workflow-extractions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ ...reservationBody, actor: { kind: "system", id: "forged" } }),
    });
    expect(forged.status).toBe(400);

    expect((await fetch(`${origin}/api/workflow-extractions?limit=0`)).status).toBe(400);
    expect((await fetch(`${origin}/api/workflow-extractions?limit=1&limit=2`)).status).toBe(400);
    expect((await fetch(`${origin}/api/workflow-extractions?unexpected=true`)).status).toBe(400);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
