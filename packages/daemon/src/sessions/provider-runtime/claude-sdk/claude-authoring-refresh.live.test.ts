import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { createServer } from "node:http";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { RuntimeEvent, SessionRecord, WorkflowAuthoringProposal } from "@agent-canvas/shared";
import { initializeDaemonDatabase } from "../../../db/schema";
import { createLoopbackDbClient } from "../../../db/worker/db-client";
import { createAgentSessionOrchestrationCapabilities } from "../../agent-session-orchestration-capabilities";
import { insertSession } from "../../store";
import type { SessionLibraryOverlayRuntime } from "../../session-library-overlay";
import { handleWorkflowAuthoringMcpHttpRoute } from "../../../workflow/authoring-mcp-http-route";
import { createClaudeSdkProvider } from "./claude-sdk-provider";

const live = process.env.AGENT_CANVAS_LIVE_CLAUDE_AUTHORING_REFRESH === "1" ? test : test.skip;

live(
  "real Claude reconnects the complete scoped MCP while a human question is pending",
  async () => {
    const directory = await mkdtemp(join(tmpdir(), "canvas-authoring-refresh-"));
    const db = new Database(":memory:");
    initializeDaemonDatabase(db);
    let timestamp = new Date().toISOString();
    const session: SessionRecord = {
      id: crypto.randomUUID(),
      hostId: "refresh-proof",
      contextId: "refresh-proof",
      runtimeAdapter: "claude-code",
      status: "running",
      title: "Disposable authoring credential proof",
      prompt: "",
      createdAt: timestamp,
      updatedAt: timestamp,
    };
    insertSession(db, session);
    const capabilities = createAgentSessionOrchestrationCapabilities({
      db,
      client: createLoopbackDbClient(db),
      hostId: session.hostId,
      now: () => timestamp,
    });
    const issue = () =>
      capabilities.issue(session, {
        operations: ["workflow.authoring.read", "workflow.authoring.update"],
      });
    let credential = issue();
    const authorized: Array<{ operation: string; capabilityId: string }> = [];
    const proposal: WorkflowAuthoringProposal = {
      id: crypto.randomUUID(),
      goal: "Disposable credential refresh proof",
      hostId: session.hostId,
      runtimeAdapter: "claude-code",
      providerInstanceId: "claude-refresh-proof",
      revision: 0,
      mutations: [],
      issues: [],
      createdAt: timestamp,
      updatedAt: timestamp,
    };
    // Production HTTP/authentication boundary; proposal storage is a fixture.
    // This test proves the real SDK reconnect, not production script publication.
    let expectedHost = "";
    const server = createServer((request, response) => {
      void handleWorkflowAuthoringMcpHttpRoute({
        request,
        response,
        url: new URL(request.url!, `http://${expectedHost}`),
        expectedHost,
        authenticate: capabilities.authenticate,
        authorize: (token, operation) => {
          const result = capabilities.authorize(token, operation);
          authorized.push({ operation, capabilityId: result.capabilityId });
          return result;
        },
        binding: () => ({ proposalId: proposal.id, ownerHostId: session.hostId }),
        get: async () => proposal,
        update: async () => proposal,
        primitives: async () => ({ proof: "authoring discovery succeeded" }),
        projects: async () => ({ hostId: session.hostId, projects: [], total: 0, next: null }),
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    expectedHost = `127.0.0.1:${(server.address() as { port: number }).port}`;
    const overlay = (): SessionLibraryOverlayRuntime => ({
      root: directory,
      harness: "claude",
      claudeMcpServers: {
        "agent-canvas": {
          type: "http",
          url: `http://${expectedHost}/mcp/workflow-authoring`,
          headers: { Authorization: `Bearer ${credential.token}` },
        },
      },
    });
    let refreshes = 0;
    const events: RuntimeEvent[] = [];
    const provider = createClaudeSdkProvider({
      instance: {
        id: proposal.providerInstanceId,
        hostId: session.hostId,
        kind: "claude-code",
        transport: "claude-sdk",
        label: "Real Claude refresh proof",
        config: { settings: { disableAllHooks: true } },
        enabled: true,
        createdAt: timestamp,
        updatedAt: timestamp,
      },
      lookupSession: () => session,
      libraryOverlayFor: overlay,
      refreshAuthoringOverlay: async () => {
        refreshes++;
        credential = issue();
        return overlay();
      },
    });
    provider.onEvent((event) => events.push(event));
    const binding = provider.startSession({
      session,
      context: {
        id: session.contextId,
        hostId: session.hostId,
        type: "arbitrary_directory",
        label: "Disposable authoring credential proof",
        path: directory,
        createdAt: timestamp,
        lastUsedAt: timestamp,
      },
      request: {
        runtimeAdapter: "claude-code",
        workflowAuthoring: { proposalId: proposal.id, ownerHostId: session.hostId },
        prompt:
          "This is a disposable tool reconnection check. First call AskUserQuestion with one question: 'Continue the connection check?' and options 'Continue' and 'Cancel'. Wait for its answer. After Continue, call get_workflow_proposal and discover_workflow_primitives once each, then finish with CONNECTION_CHECK_OK. Do not publish or stage anything.",
      },
    });
    const wait = async (predicate: () => boolean, label: string) => {
      const deadline = Date.now() + 90_000;
      while (Date.now() < deadline) {
        const error = events.find((event) => event.type === "error" && event.fatal);
        if (error?.type === "error") throw new Error(error.message);
        if (predicate()) return;
        await Bun.sleep(100);
      }
      throw new Error(
        `Real Claude refresh timed out: ${label}; events ${events
          .slice(-12)
          .map((event) => event.type)
          .join(", ")}`,
      );
    };
    try {
      await wait(() => events.some((event) => event.type === "user_input_request"), "question");
      const request = events.find((event) => event.type === "user_input_request");
      if (request?.type !== "user_input_request") throw new Error("Missing question");
      const expired = credential;
      timestamp = new Date(Date.parse(timestamp) + 9 * 60 * 60 * 1000).toISOString();
      expect(() => capabilities.authenticate(expired.token)).toThrow("expired");
      const before = authorized.length;
      await provider.respondToStructuredUserInput(binding, request.requestId, {
        [request.questions![0]!.id]: ["Continue"],
      });
      await wait(() => events.some((event) => event.type === "turn_finished"), "completion");
      expect(refreshes).toBe(1);
      expect(credential.capability.id).not.toBe(expired.capability.id);
      expect(
        authorized.slice(before).filter((entry) => entry.capabilityId === credential.capability.id)
          .length,
      ).toBeGreaterThanOrEqual(2);
      expect(events.some((event) => event.type === "approval_request")).toBe(false);
      console.log(
        JSON.stringify({
          harness: "real Claude Agent SDK",
          sessionId: session.id,
          expiredCapabilityId: expired.capability.id,
          renewedCapabilityId: credential.capability.id,
          authorizedCallsAfterAnswer: authorized.slice(before).length,
          refreshes,
        }),
      );
    } finally {
      await provider.stopSession(binding);
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      db.close();
      await rm(directory, { recursive: true, force: true });
    }
  },
  210_000,
);
