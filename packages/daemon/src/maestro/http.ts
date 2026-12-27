import type { IncomingMessage, ServerResponse } from "node:http";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { z } from "zod";
import { MAESTRO_TOOLS, maestroConfigurationSchema } from "@agent-canvas/shared";
import { workReportQueryShape } from "@agent-canvas/shared/schemas/work";
import { isLoopbackRequest } from "../auth/signed-mutations";
import { requireProtectedControlRequest } from "../auth/human-control-http-routes";
import { httpError, readValidatedJson, sendJson } from "../http";
import type { MaestroService } from "./service";
import type { ConversationService } from "../sessions/conversation-service";

const actionKey = z
  .string()
  .min(1)
  .max(128)
  .regex(/^[a-zA-Z0-9_-]+$/);
const identity = z.string().min(1).max(200);
const text = z.string().min(1).max(120_000);
export function createMaestroMcp(service: MaestroService, token: string) {
  const server = new McpServer({ name: "maestro", version: "1.0.0" });
  const definitions = {
    list_targets: {
      description: "Discover approved local targets and worker profiles.",
      shape: {},
      run: () => service.targets(token),
    },
    list_work: {
      description:
        "Read compact live work, objective and operation receipts. Reading does not grant control.",
      shape: {},
      run: () => service.listWork(token),
    },
    inspect_work: {
      description:
        "Inspect one authorized worker with durable evidence. If latestReport.truncated, call again with its reportId to retrieve the full report in bounded pages (reportLimit: 64–8000 characters, default 4000). Continue with the same reportId and returned report.nextOffset until null; do not ask the worker to rewrite an existing report. Pages are stored worker claims, not independent verification.",
      shape: { id: identity, ...workReportQueryShape },
      run: (input: { id: string } & Parameters<MaestroService["inspect"]>[2]) =>
        service.inspect(token, input.id, input),
    },
    preflight_task: {
      description:
        "Prepare an idempotent direct worker launch. Use a stable actionKey per logical action.",
      shape: {
        actionKey,
        contextId: identity.optional(),
        contextPath: z.string().min(1).max(4096).optional(),
        providerInstanceId: identity.optional(),
        model: identity.optional(),
        prompt: text,
        title: z.string().max(300).optional(),
        worktree: z.boolean().optional(),
      },
      run: (input: Parameters<MaestroService["preflight"]>[1]) => service.preflight(token, input),
    },
    delegate_task: {
      description:
        "Accept and enqueue the operation returned by preflight_task. Retry its same operationId.",
      shape: { operationId: identity },
      run: (input: { operationId: string }) => service.delegate(token, input.operationId),
    },
    follow_up_work: {
      description: "Queue a follow-up for owned or explicitly selected work.",
      shape: { actionKey, sessionId: identity, text },
      run: (input: Parameters<MaestroService["followUp"]>[1]) => service.followUp(token, input),
    },
    stop_work: {
      description: "Stop an authorized direct worker, preserving its worktree.",
      shape: { actionKey, sessionId: identity },
      run: (input: Parameters<MaestroService["stopWork"]>[1]) => service.stopWork(token, input),
    },
    ask_clarification: {
      description:
        "Persist a necessary question and pause this objective. End this turn after asking.",
      shape: { question: z.string().min(1).max(4000) },
      run: async (input: { question: string }) => {
        await service.objectiveState(token, "paused", input.question);
        return { question: input.question, state: "awaiting_human" };
      },
    },
    set_objective_state: {
      description:
        "Mark this objective active, paused or completed. On a related human follow-up, use continueObjectiveId before accepting actions to refine that existing objective. When blocked by a worker's native question or approval, pause with waitingForSessionId; the daemon resumes after the human resolves it.",
      shape: {
        state: z.enum(["active", "paused", "completed"]),
        note: z.string().max(4000).optional(),
        continueObjectiveId: identity.optional(),
        waitingForSessionId: identity.optional(),
      },
      run: (input: {
        state: "active" | "paused" | "completed";
        note?: string;
        continueObjectiveId?: string;
        waitingForSessionId?: string;
      }) => service.objectiveState(token, input.state, input.note, input),
    },
    speak: {
      description:
        "Speak through the active voice owner. Waits for actual playback, interruption or error.",
      shape: { text: z.string().min(1).max(4000) },
      run: (input: { text: string }, signal?: AbortSignal) =>
        service.speak(token, input.text, signal),
    },
  };
  for (const name of MAESTRO_TOOLS) {
    const definition = definitions[name];
    // Each manifest entry validates against its own typed schema before dispatch.
    server.registerTool(
      name,
      { description: definition.description, inputSchema: definition.shape },
      async (raw: Record<string, unknown>, extra: { signal: AbortSignal }) => {
        service.authenticate(token);
        const parsed = z.object(definition.shape).strict().parse(raw);
        const run = definition.run as (input: typeof parsed, signal?: AbortSignal) => unknown;
        try {
          const result = await run(parsed, extra.signal);
          return { content: [{ type: "text" as const, text: JSON.stringify(result) }] };
        } catch (error) {
          return {
            isError: true,
            content: [
              {
                type: "text" as const,
                text: error instanceof Error ? error.message : String(error),
              },
            ],
          };
        }
      },
    );
  }
  return server;
}
export async function handleMaestroHttp(
  request: IncomingMessage,
  response: ServerResponse,
  url: URL,
  service: MaestroService,
  conversation: ConversationService,
  allowedOrigins: string[],
  ownerId = "local",
) {
  if (url.pathname === "/mcp/maestro") {
    if (
      !isLoopbackRequest(request) ||
      request.headers.host !== `127.0.0.1:${request.socket.localPort}`
    )
      throw httpError(403, "Maestro MCP requires its exact local endpoint.");
    const token = String(request.headers.authorization ?? "").replace(/^Bearer /, "");
    service.authenticate(token);
    if (request.method !== "POST") throw httpError(405, "Maestro MCP requires POST.");
    const server = createMaestroMcp(service, token);
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
    response.once("close", () => {
      void transport.close();
      void server.close();
    });
    await server.connect(transport);
    await transport.handleRequest(request, response);
    return true;
  }
  if (!url.pathname.startsWith("/api/maestro")) return false;
  requireProtectedControlRequest(request, allowedOrigins);
  if (request.headers.authorization)
    throw httpError(403, "Agent credentials cannot act as human Maestro input.");
  const route = url.pathname.slice("/api/maestro".length);
  const method = request.method ?? "GET";
  // Publish foreground and voice ownership together across the worker DB commit.
  if (route === "" || route.startsWith("/voice")) await service.waitForTransition(ownerId);
  if (route === "/voice/state" && method === "GET") {
    const c = service.active(ownerId);
    sendJson(response, {
      sessionId: c?.sessionId,
      lease: c ? service.voice.lease(c.sessionId) : undefined,
      utterances: c ? service.voice.utterances(c.sessionId) : [],
    });
  } else if (route === "" && method === "GET") sendJson(response, service.snapshot(ownerId));
  else if ((route === "/chat" || route === "/configuration") && method === "POST") {
    const body = await readValidatedJson(
      request,
      z.object({ configuration: maestroConfigurationSchema.optional() }).strict(),
    );
    const configuration = body.configuration ?? service.active(ownerId)?.configuration;
    if (!configuration) throw httpError(409, "Select a Maestro provider and model first.");
    sendJson(response, await service.create(ownerId, configuration), 201);
  } else if (route === "/voice" && method === "POST") {
    const body = await readValidatedJson(
      request,
      z
        .object({ sessionId: identity, clientId: identity, takeover: z.boolean().optional() })
        .strict(),
    );
    service.owned(ownerId, body.sessionId);
    if (service.active(ownerId)?.sessionId !== body.sessionId)
      throw httpError(409, "Voice must attach to the active Maestro chat.");
    sendJson(response, service.voice.start(body.sessionId, body.clientId, body.takeover));
  } else if (
    ["/voice/heartbeat", "/voice/end", "/voice/ack"].includes(route) &&
    method === "POST"
  ) {
    const body = await readValidatedJson(
      request,
      z
        .object({
          sessionId: identity,
          leaseId: identity,
          clientId: identity,
          utteranceId: identity.optional(),
          state: z.enum(["started", "completed", "interrupted", "error"]).optional(),
          error: z.string().max(2000).optional(),
        })
        .strict(),
    );
    service.owned(ownerId, body.sessionId);
    if (route === "/voice/heartbeat")
      sendJson(response, service.voice.heartbeat(body.sessionId, body.leaseId, body.clientId));
    else if (route === "/voice/end") {
      service.voice.end(body.sessionId, body.leaseId, body.clientId);
      sendJson(response, { ok: true });
    } else {
      if (!body.utteranceId || !body.state)
        throw httpError(400, "An utterance and playback state are required.");
      sendJson(
        response,
        service.voice.acknowledge(
          body.sessionId,
          body.leaseId,
          body.clientId,
          body.utteranceId,
          body.state,
          body.error,
          service.owned(ownerId, body.sessionId).epoch,
        ),
      );
    }
  } else if (route === "/voice/transcript" && method === "POST") {
    const body = await readValidatedJson(
      request,
      z
        .object({
          sessionId: identity,
          clientId: identity,
          leaseId: identity,
          utteranceId: z.string().uuid(),
          text,
        })
        .strict(),
    );
    service.owned(ownerId, body.sessionId);
    service.voice.heartbeat(body.sessionId, body.leaseId, body.clientId);
    await service.ensureRuntime(body.sessionId);
    sendJson(
      response,
      await conversation.submit(
        body.sessionId,
        body.utteranceId,
        { text: body.text },
        "queue",
        undefined,
        { kind: "human_speech" },
      ),
      201,
    );
  } else if (route === "/wake" && method === "POST") {
    await service.wake();
    sendJson(response, { ok: true });
  } else throw httpError(404, "Unknown Maestro operation.");
  return true;
}
