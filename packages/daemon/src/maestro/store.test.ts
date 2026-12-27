import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { initializeDaemonDatabase } from "../db/schema";
import { MAESTRO_DB_OPS, authenticateMaestro, readMaestro } from "./store";
import type {
  MaestroConversation,
  MaestroObjective,
  MaestroOperation,
  SessionRecord,
  RuntimeEvent,
} from "@agent-canvas/shared";
import { insertProviderInstance } from "../sessions/store";
import { persistContext } from "../contexts/store";
import { createMaestroService } from "./service";
import { createMaestroMcp } from "./http";
import { createWorkInspectionActions } from "../work/inspection";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createLoopbackDbClient } from "../db/worker/db-client";
import { getSession } from "../sessions/store";
import {
  saveConversationSubmission,
  projectConversationEvent,
  listPendingConversationSubmissions,
} from "../sessions/conversation-store";

function fixture() {
  const db = new Database(":memory:");
  initializeDaemonDatabase(db);
  const timestamp = new Date().toISOString();
  const session: SessionRecord = {
    id: "maestro",
    hostId: "host",
    contextId: "ctx",
    runtimeAdapter: "codex-cli",
    status: "running",
    title: "Maestro",
    prompt: "",
    createdAt: timestamp,
    updatedAt: timestamp,
  };
  const conversation: MaestroConversation = {
    sessionId: session.id,
    hostId: "host",
    ownerId: "local",
    state: "active",
    epoch: 0,
    automaticTurns: 0,
    configuration: { providerInstanceId: "codex-app-server", model: "test" },
    createdAt: timestamp,
  };
  MAESTRO_DB_OPS.maestro_create(db, {
    conversation,
    session,
    context: {
      id: "ctx",
      hostId: "host",
      path: "/tmp/maestro-contract",
      type: "controlled_workspace",
      label: "Maestro",
      createdAt: timestamp,
      lastUsedAt: timestamp,
    },
  });
  persistContext(db, {
    id: "workctx",
    hostId: "host",
    path: "/tmp/worker-contract",
    type: "arbitrary_directory",
    label: "Work",
    createdAt: timestamp,
    lastUsedAt: timestamp,
  });
  insertProviderInstance(db, {
    id: "worker-provider",
    hostId: "host",
    kind: "codex-cli",
    label: "Worker",
    transport: "codex-app-server",
    config: {},
    enabled: true,
    createdAt: timestamp,
    updatedAt: timestamp,
  });
  const target = { contextPath: "/tmp/worker-contract", providerTransport: "codex-app-server" };
  const issued = MAESTRO_DB_OPS.maestro_issue(db, { session, timestamp });
  const actor = { hostId: "host", token: issued.token, timestamp };
  MAESTRO_DB_OPS.maestro_admit(db, {
    sessionId: session.id,
    submissionId: "human",
    text: "Run two workers",
    timestamp,
    automatic: false,
    controlSessionIds: [],
  });
  const current = readMaestro<MaestroConversation>(db, "maestro_conversations", session.id)!;
  const operation = (id: string): MaestroOperation => ({
    id,
    sessionId: session.id,
    objectiveId: current.currentObjectiveId!,
    epoch: current.epoch,
    kind: "launch",
    payload: {
      prompt: id,
      contextId: "workctx",
      providerInstanceId: "worker-provider",
      runtimeAdapter: "codex-cli",
      hostId: "host",
    },
    state: "prepared",
    createdAt: timestamp,
  });
  return { db, target, timestamp, session, conversation, current, actor, operation };
}
describe("Maestro durable authority and admission (contract coverage)", () => {
  test("multiple actions per input have independent receipts; retries reject payload changes", () => {
    const f = fixture();
    try {
      for (const id of ["one", "two"]) {
        const op = MAESTRO_DB_OPS.maestro_prepare_operation(f.db, {
          ...f.actor,
          operation: f.operation(id),
        });
        expect(op.id).toBe(id);
        MAESTRO_DB_OPS.maestro_accept_operation(f.db, {
          ...f.actor,
          operationId: id,
          target: f.target,
        });
        MAESTRO_DB_OPS.maestro_record_receipt(f.db, {
          operationId: id,
          receipt: { sessionId: id },
          workerSessionId: id,
        });
      }
      expect(
        readMaestro<MaestroObjective>(f.db, "maestro_objectives", f.current.currentObjectiveId!)!
          .workSessionIds,
      ).toEqual(["one", "two"]);
      expect(
        MAESTRO_DB_OPS.maestro_accept_operation(f.db, {
          ...f.actor,
          operationId: "one",
          target: f.target,
        }).state,
      ).toBe("applied");
      expect(() =>
        MAESTRO_DB_OPS.maestro_prepare_operation(f.db, {
          ...f.actor,
          operation: { ...f.operation("one"), payload: { prompt: "changed" } },
        }),
      ).toThrow("different input");
    } finally {
      f.db.close();
    }
  });
  test("inspection does not grant control, and epoch revocation fences late acceptance", () => {
    const f = fixture();
    try {
      MAESTRO_DB_OPS.maestro_prepare_operation(f.db, {
        ...f.actor,
        operation: { ...f.operation("stop"), kind: "stop", payload: { sessionId: "unselected" } },
      });
      expect(() =>
        MAESTRO_DB_OPS.maestro_accept_operation(f.db, { ...f.actor, operationId: "stop" }),
      ).toThrow("not granted");
      MAESTRO_DB_OPS.maestro_prepare_operation(f.db, {
        ...f.actor,
        operation: f.operation("launch"),
      });
      MAESTRO_DB_OPS.maestro_revoke(f.db, { sessionId: f.session.id, timestamp: f.timestamp });
      expect(() => authenticateMaestro(f.db, f.actor.hostId, f.actor.token, f.timestamp)).toThrow();
      expect(() =>
        MAESTRO_DB_OPS.maestro_accept_operation(f.db, { ...f.actor, operationId: "launch" }),
      ).toThrow();
    } finally {
      f.db.close();
    }
  });
  test("worker events reserve a single durable submission atomically", () => {
    const f = fixture();
    try {
      const event = {
        sessionId: "worker",
        providerInstanceId: "codex",
        providerKind: "codex-cli" as const,
        timestamp: f.timestamp,
        type: "turn_finished" as const,
        turnId: "turn",
        stopReason: "end_turn",
      };
      const input = {
        id: "event",
        objectiveId: f.current.currentObjectiveId!,
        event,
        timestamp: f.timestamp,
      };
      MAESTRO_DB_OPS.maestro_enqueue_event(f.db, input);
      MAESTRO_DB_OPS.maestro_enqueue_event(f.db, input);
      const payload = {
        sessionId: f.session.id,
        objectiveId: f.current.currentObjectiveId!,
        timestamp: f.timestamp,
      };
      expect(MAESTRO_DB_OPS.maestro_reserve_events(f.db, payload)).toBeTruthy();
      expect(MAESTRO_DB_OPS.maestro_reserve_events(f.db, payload)).toBeUndefined();
      const pending = listPendingConversationSubmissions(f.db, f.session.id);
      expect(pending).toHaveLength(1);
      expect(pending[0]!.input.provenance?.kind).toBe("worker_event");
    } finally {
      f.db.close();
    }
  });
  test("fresh chat preserves the draining actor and routes objective observations to its successor", () => {
    const f = fixture();
    try {
      MAESTRO_DB_OPS.maestro_create(f.db, {
        conversation: { ...f.conversation, sessionId: "next" },
        session: { ...f.session, id: "next" },
        context: {
          id: "ctx2",
          hostId: "host",
          path: "/tmp/next",
          type: "controlled_workspace",
          label: "Next",
          createdAt: f.timestamp,
          lastUsedAt: f.timestamp,
        },
      });
      expect(authenticateMaestro(f.db, "host", f.actor.token, f.timestamp).state).toBe("draining");
      expect(
        readMaestro<MaestroObjective>(f.db, "maestro_objectives", f.current.currentObjectiveId!)!
          .sessionId,
      ).toBe("next");
      expect(
        MAESTRO_DB_OPS.maestro_admit(f.db, {
          sessionId: f.session.id,
          submissionId: "queued",
          text: "Already accepted human input",
          timestamp: f.timestamp,
          automatic: false,
          controlSessionIds: [],
        }),
      ).toBe(true);
      expect(
        readMaestro<MaestroObjective>(f.db, "maestro_objectives", "maestro_queued")!.sessionId,
      ).toBe("next");
    } finally {
      f.db.close();
    }
  });
  test("Fresh Chat reroutes a queued automatic observation without replaying accepted human input", () => {
    const f = fixture();
    try {
      MAESTRO_DB_OPS.maestro_enqueue_event(f.db, {
        id: "material",
        objectiveId: f.current.currentObjectiveId!,
        event: {
          sessionId: "worker",
          providerInstanceId: "worker-provider",
          providerKind: "codex-cli",
          timestamp: f.timestamp,
          type: "turn_finished",
          turnId: "one",
          stopReason: "end_turn",
        },
        timestamp: f.timestamp,
      });
      const oldSubmission = MAESTRO_DB_OPS.maestro_reserve_events(f.db, {
        sessionId: f.session.id,
        objectiveId: f.current.currentObjectiveId!,
        timestamp: f.timestamp,
      });
      expect(oldSubmission).toBeTruthy();
      MAESTRO_DB_OPS.maestro_create(f.db, {
        conversation: { ...f.conversation, sessionId: "next" },
        session: { ...f.session, id: "next" },
        context: {
          id: "ctx2",
          hostId: "host",
          path: "/tmp/next",
          type: "controlled_workspace",
          label: "Next",
          createdAt: f.timestamp,
          lastUsedAt: f.timestamp,
        },
      });
      expect(listPendingConversationSubmissions(f.db, f.session.id)).toHaveLength(0);
      const successorSubmission = MAESTRO_DB_OPS.maestro_reserve_events(f.db, {
        sessionId: "next",
        objectiveId: f.current.currentObjectiveId!,
        timestamp: f.timestamp,
      });
      expect(successorSubmission).toBeTruthy();
      expect(successorSubmission).not.toBe(oldSubmission);
      expect(
        listPendingConversationSubmissions(f.db, "next")[0]!.input.provenance?.eventIds,
      ).toEqual(["material"]);
    } finally {
      f.db.close();
    }
  });
  test("automatic continuation pauses at its bound and a human admission resets it", () => {
    const f = fixture();
    try {
      for (let i = 0; i < 20; i++)
        expect(
          MAESTRO_DB_OPS.maestro_admit(f.db, {
            sessionId: f.session.id,
            submissionId: `auto-${i}`,
            objectiveId: f.current.currentObjectiveId!,
            text: "Worker update",
            controlSessionIds: [],
            automatic: true,
            timestamp: f.timestamp,
          }),
        ).toBe(true);
      expect(
        MAESTRO_DB_OPS.maestro_admit(f.db, {
          sessionId: f.session.id,
          submissionId: "auto-21",
          objectiveId: f.current.currentObjectiveId!,
          text: "Worker update",
          controlSessionIds: [],
          automatic: true,
          timestamp: f.timestamp,
        }),
      ).toBe(false);
      expect(
        readMaestro<MaestroObjective>(f.db, "maestro_objectives", f.current.currentObjectiveId!)!
          .state,
      ).toBe("paused");
      MAESTRO_DB_OPS.maestro_admit(f.db, {
        sessionId: f.session.id,
        submissionId: "human-resume",
        text: "Continue",
        controlSessionIds: [],
        automatic: false,
        timestamp: f.timestamp,
      });
      expect(
        readMaestro<MaestroConversation>(f.db, "maestro_conversations", f.session.id)!
          .automaticTurns,
      ).toBe(0);
      expect(
        readMaestro<MaestroObjective>(f.db, "maestro_objectives", f.current.currentObjectiveId!)!
          .state,
      ).toBe("active");
    } finally {
      f.db.close();
    }
  });
  test("new human input does not resume an explicitly paused objective", () => {
    const f = fixture();
    try {
      MAESTRO_DB_OPS.maestro_objective_state(f.db, {
        ...f.actor,
        objectiveId: f.current.currentObjectiveId!,
        state: "paused",
        note: "Wait for my decision",
      });
      MAESTRO_DB_OPS.maestro_admit(f.db, {
        sessionId: f.session.id,
        submissionId: "unrelated",
        text: "Explain the architecture",
        controlSessionIds: [],
        automatic: false,
        timestamp: f.timestamp,
      });
      const original = readMaestro<MaestroObjective>(
        f.db,
        "maestro_objectives",
        f.current.currentObjectiveId!,
      )!;
      expect(original.state).toBe("paused");
      expect(original.note).toBe("Wait for my decision");
      expect(
        readMaestro<MaestroConversation>(f.db, "maestro_conversations", f.session.id)!
          .currentObjectiveId,
      ).not.toBe(original.id);
    } finally {
      f.db.close();
    }
  });
  test("an accepted operation returns its receipt after a later human turn without revalidating an obsolete target", () => {
    const f = fixture();
    try {
      MAESTRO_DB_OPS.maestro_prepare_operation(f.db, {
        ...f.actor,
        operation: f.operation("accepted"),
      });
      MAESTRO_DB_OPS.maestro_accept_operation(f.db, {
        ...f.actor,
        operationId: "accepted",
        target: f.target,
      });
      MAESTRO_DB_OPS.maestro_record_receipt(f.db, {
        operationId: "accepted",
        receipt: { sessionId: "worker" },
      });
      MAESTRO_DB_OPS.maestro_admit(f.db, {
        sessionId: f.session.id,
        submissionId: "later",
        text: "Retry the accepted operation",
        timestamp: f.timestamp,
        controlSessionIds: [],
        automatic: false,
      });
      expect(
        MAESTRO_DB_OPS.maestro_accept_operation(f.db, { ...f.actor, operationId: "accepted" })
          .receipt,
      ).toEqual({ sessionId: "worker" });
    } finally {
      f.db.close();
    }
  });
});

test("human refinement retains the original receipts and grants without allowing worker observations to refine", () => {
  const f = fixture();
  try {
    const admit = (id: string, automatic = false) => {
      saveConversationSubmission(f.db, {
        id,
        sessionId: f.session.id,
        state: "sent",
        input: {
          text: "Narrow the investigation",
          provenance: { kind: automatic ? "worker_event" : "human_text" },
        },
        createdAt: f.timestamp,
        updatedAt: f.timestamp,
      });
      MAESTRO_DB_OPS.maestro_admit(f.db, {
        sessionId: f.session.id,
        submissionId: id,
        text: "Narrow the investigation",
        timestamp: f.timestamp,
        automatic: false,
        controlSessionIds: ["selected"],
      });
      return readMaestro<MaestroConversation>(f.db, "maestro_conversations", f.session.id)!;
    };
    MAESTRO_DB_OPS.maestro_prepare_operation(f.db, {
      ...f.actor,
      operation: f.operation("launch"),
    });
    MAESTRO_DB_OPS.maestro_accept_operation(f.db, {
      ...f.actor,
      operationId: "launch",
      target: f.target,
    });
    MAESTRO_DB_OPS.maestro_record_receipt(f.db, {
      operationId: "launch",
      receipt: { id: "receipt" },
      workerSessionId: "worker",
    });
    const next = admit("refinement");
    const result = MAESTRO_DB_OPS.maestro_objective_state(f.db, {
      ...f.actor,
      objectiveId: next.currentObjectiveId!,
      continueObjectiveId: f.current.currentObjectiveId,
      state: "active",
    });
    expect(result.objectiveId).toBe(f.current.currentObjectiveId!);
    const objective = readMaestro<MaestroObjective>(
      f.db,
      "maestro_objectives",
      result.objectiveId,
    )!;
    expect(objective.workSessionIds).toEqual(["worker"]);
    expect(objective.controlSessionIds).toEqual(["selected"]);
    expect(objective.refinements?.map((r) => r.submissionId)).toEqual(["refinement"]);
    expect(
      readMaestro<MaestroObjective>(f.db, "maestro_objectives", next.currentObjectiveId!)
        ?.continuedInto,
    ).toBe(objective.id);
    expect(readMaestro<MaestroOperation>(f.db, "maestro_operations", "launch")?.receipt).toEqual({
      id: "receipt",
    });
    const automatic = admit("observation", true);
    expect(() =>
      MAESTRO_DB_OPS.maestro_objective_state(f.db, {
        ...f.actor,
        objectiveId: automatic.currentObjectiveId!,
        continueObjectiveId: objective.id,
        state: "active",
      }),
    ).toThrow("human input");
  } finally {
    f.db.close();
  }
});

test("only the exact resolved worker interaction resumes a paused objective and reserves one wake", () => {
  const f = fixture();
  try {
    MAESTRO_DB_OPS.maestro_prepare_operation(f.db, {
      ...f.actor,
      operation: f.operation("launch"),
    });
    MAESTRO_DB_OPS.maestro_accept_operation(f.db, {
      ...f.actor,
      operationId: "launch",
      target: f.target,
    });
    MAESTRO_DB_OPS.maestro_record_receipt(f.db, {
      operationId: "launch",
      receipt: {},
      workerSessionId: "worker",
    });
    const pause = () =>
      MAESTRO_DB_OPS.maestro_objective_state(f.db, {
        ...f.actor,
        objectiveId: f.current.currentObjectiveId!,
        state: "paused",
        waitingFor: { sessionId: "worker", requestIds: ["epoch:question:question"] },
      });
    pause();
    const enqueue = (id: string, generation: string) =>
      MAESTRO_DB_OPS.maestro_enqueue_event(f.db, {
        id,
        objectiveId: f.current.currentObjectiveId!,
        timestamp: f.timestamp,
        event: {
          sessionId: "worker",
          providerKind: "codex-cli",
          providerInstanceId: "worker-provider",
          runtimeGenerationId: generation,
          timestamp: f.timestamp,
          type: "user_input_resolved",
          requestId: "question",
        },
      });
    enqueue("stale", "old-epoch");
    expect(
      readMaestro<MaestroObjective>(f.db, "maestro_objectives", f.current.currentObjectiveId!)
        ?.state,
    ).toBe("paused");
    enqueue("resolved", "epoch");
    enqueue("resolved", "epoch");
    expect(
      readMaestro<MaestroObjective>(f.db, "maestro_objectives", f.current.currentObjectiveId!)
        ?.state,
    ).toBe("active");
    expect(
      f.db.prepare("SELECT COUNT(*) AS n FROM maestro_inbox WHERE id = 'resolved'").get(),
    ).toEqual({ n: 1 });
    const reserved = MAESTRO_DB_OPS.maestro_reserve_events(f.db, {
      sessionId: f.session.id,
      objectiveId: f.current.currentObjectiveId!,
      timestamp: f.timestamp,
    });
    expect(reserved).toBeTruthy();
    expect(
      MAESTRO_DB_OPS.maestro_reserve_events(f.db, {
        sessionId: f.session.id,
        objectiveId: f.current.currentObjectiveId!,
        timestamp: f.timestamp,
      }),
    ).toBeUndefined();
    MAESTRO_DB_OPS.maestro_objective_state(f.db, {
      ...f.actor,
      objectiveId: f.current.currentObjectiveId!,
      state: "paused",
    });
    enqueue("another-resolution", "epoch");
    expect(
      readMaestro<MaestroObjective>(f.db, "maestro_objectives", f.current.currentObjectiveId!)
        ?.pauseReason,
    ).toBe("human_input");
  } finally {
    f.db.close();
  }
});

test("answered discussion closes without closing accepted worker work or explicit clarification", () => {
  const f = fixture();
  try {
    saveConversationSubmission(f.db, {
      id: "human",
      sessionId: f.session.id,
      state: "sent",
      providerTurnId: "turn",
      input: { text: "Brainstorm" },
      createdAt: f.timestamp,
      updatedAt: f.timestamp,
    });
    MAESTRO_DB_OPS.maestro_finish_discussion(f.db, {
      sessionId: f.session.id,
      turnId: "unrelated",
      timestamp: f.timestamp,
    });
    expect(
      readMaestro<MaestroObjective>(f.db, "maestro_objectives", f.current.currentObjectiveId!)
        ?.state,
    ).toBe("active");
    MAESTRO_DB_OPS.maestro_objective_state(f.db, {
      ...f.actor,
      objectiveId: f.current.currentObjectiveId!,
      state: "paused",
      note: "Which repository?",
    });
    MAESTRO_DB_OPS.maestro_finish_discussion(f.db, {
      sessionId: f.session.id,
      turnId: "turn",
      timestamp: f.timestamp,
    });
    expect(
      readMaestro<MaestroObjective>(f.db, "maestro_objectives", f.current.currentObjectiveId!)
        ?.state,
    ).toBe("paused");
    MAESTRO_DB_OPS.maestro_objective_state(f.db, {
      ...f.actor,
      objectiveId: f.current.currentObjectiveId!,
      state: "active",
    });
    MAESTRO_DB_OPS.maestro_finish_discussion(f.db, {
      sessionId: f.session.id,
      turnId: "turn",
      timestamp: f.timestamp,
    });
    expect(
      readMaestro<MaestroObjective>(f.db, "maestro_objectives", f.current.currentObjectiveId!)
        ?.state,
    ).toBe("completed");
  } finally {
    f.db.close();
  }
});

test("a failed preflight attempt remains unfinished even without an operation receipt", () => {
  const f = fixture();
  try {
    saveConversationSubmission(f.db, {
      id: "human",
      sessionId: f.session.id,
      state: "sent",
      providerTurnId: "turn",
      input: { text: "Investigate the source" },
      createdAt: f.timestamp,
      updatedAt: f.timestamp,
    });
    const event: RuntimeEvent = {
      sessionId: f.session.id,
      providerKind: "codex-cli",
      providerInstanceId: "codex-app-server",
      timestamp: f.timestamp,
      turnId: "turn",
      type: "tool_call",
      toolCallId: "failed-preflight",
      name: "mcp__maestro__preflight_task",
      status: "failed",
    };
    f.db
      .prepare(
        "INSERT INTO runtime_events(session_id, seq, event_json, timestamp) VALUES (?, ?, ?, ?)",
      )
      .run(f.session.id, 1, JSON.stringify(event), f.timestamp);
    projectConversationEvent(f.db, event, 1);
    MAESTRO_DB_OPS.maestro_finish_discussion(f.db, {
      sessionId: f.session.id,
      turnId: "turn",
      timestamp: f.timestamp,
    });
    expect(
      readMaestro<MaestroObjective>(f.db, "maestro_objectives", f.current.currentObjectiveId!)
        ?.state,
    ).toBe("active");
  } finally {
    f.db.close();
  }
});

test("a reused native approval request ID cannot resolve a different approval occurrence", () => {
  const f = fixture();
  try {
    MAESTRO_DB_OPS.maestro_prepare_operation(f.db, {
      ...f.actor,
      operation: f.operation("launch"),
    });
    MAESTRO_DB_OPS.maestro_accept_operation(f.db, {
      ...f.actor,
      operationId: "launch",
      target: f.target,
    });
    MAESTRO_DB_OPS.maestro_record_receipt(f.db, {
      operationId: "launch",
      receipt: {},
      workerSessionId: "worker",
    });
    MAESTRO_DB_OPS.maestro_objective_state(f.db, {
      ...f.actor,
      objectiveId: f.current.currentObjectiveId!,
      state: "paused",
      waitingFor: { sessionId: "worker", requestIds: ["epoch:approval:current-occurrence"] },
    });
    const enqueue = (approvalId: string) =>
      MAESTRO_DB_OPS.maestro_enqueue_event(f.db, {
        id: approvalId,
        objectiveId: f.current.currentObjectiveId!,
        timestamp: f.timestamp,
        event: {
          type: "approval_resolved",
          sessionId: "worker",
          providerKind: "codex-cli",
          providerInstanceId: "worker-provider",
          timestamp: f.timestamp,
          runtimeGenerationId: "event-envelope-epoch",
          approval: {
            approvalId,
            bindingId: "binding",
            runtimeGenerationId: "epoch",
            sessionId: "worker",
            providerKind: "codex-cli",
            providerInstanceId: "worker-provider",
            requestId: "reused-request-id",
            tool: "shell",
            sequence: 1,
            requestedAt: f.timestamp,
            resolvedAt: f.timestamp,
            state: "resolved",
            decision: "allow",
          },
        },
      });
    enqueue("prior-occurrence");
    expect(
      readMaestro<MaestroObjective>(f.db, "maestro_objectives", f.current.currentObjectiveId!)
        ?.state,
    ).toBe("paused");
    enqueue("current-occurrence");
    expect(
      readMaestro<MaestroObjective>(f.db, "maestro_objectives", f.current.currentObjectiveId!)
        ?.state,
    ).toBe("active");
  } finally {
    f.db.close();
  }
});

test("preflight accepts exact paths and long stable keys, inherits permissions, and rejects ambiguous or mismatched targets", async () => {
  const f = fixture();
  try {
    const contexts = [
      {
        id: "workctx",
        hostId: "host",
        path: "/tmp/worker-contract",
        type: "arbitrary_directory",
        label: "Work",
        createdAt: f.timestamp,
        lastUsedAt: f.timestamp,
      },
    ] as const;
    const service = createMaestroService({
      db: f.db,
      client: createLoopbackDbClient(f.db),
      hostId: "host",
      contexts: () => [...contexts],
      instances: () => [
        {
          id: "worker-provider",
          hostId: "host",
          kind: "codex-cli",
          transport: "codex-app-server",
          enabled: true,
          label: "Worker",
          config: { approvalPolicy: "on-request", sandbox: "workspace-write" },
          createdAt: f.timestamp,
          updatedAt: f.timestamp,
        },
      ],
      canAccessContext: () => true,
      isPathApproved: () => true,
      assertWorkerRuntimeAllowed: () => {},
      session: (id: string) => getSession(f.db, id),
      dataDir: "/tmp/maestro-preflight-contract",
      daemonUrl: "http://127.0.0.1:4000",
    } as unknown as Parameters<typeof createMaestroService>[0]);
    const input = {
      contextPath: "/tmp/worker-contract",
      providerInstanceId: "worker-provider",
      prompt: "Inspect the source",
      actionKey: "Investigate_source_and_audit_the_exceptions_with_one_worker",
    };
    const first = await service.preflight(f.actor.token, input);
    expect((await service.preflight(f.actor.token, input)).id).toBe(first.id);
    expect(`maestro-${first.id}`.length).toBeLessThanOrEqual(128);
    expect(first.payload.contextId).toBe("workctx");
    expect(first.payload.launchOptions).not.toHaveProperty("runtimeMode");
    await expect(
      service.preflight(f.actor.token, { ...input, prompt: "Changed prompt" }),
    ).rejects.toThrow("different input");
    await expect(service.preflight(f.actor.token, { ...input, contextId: "typo" })).rejects.toThrow(
      "exact contextId",
    );
    await expect(
      service.preflight(f.actor.token, { ...input, contextId: "workctx", contextPath: "/wrong" }),
    ).rejects.toThrow("exact contextId");
  } finally {
    f.db.close();
  }
});

test("a worker resolution committed before pause is reconciled without waiting for another event", () => {
  const f = fixture();
  try {
    MAESTRO_DB_OPS.maestro_prepare_operation(f.db, {
      ...f.actor,
      operation: f.operation("launch"),
    });
    MAESTRO_DB_OPS.maestro_accept_operation(f.db, {
      ...f.actor,
      operationId: "launch",
      target: f.target,
    });
    MAESTRO_DB_OPS.maestro_record_receipt(f.db, {
      operationId: "launch",
      receipt: {},
      workerSessionId: "worker",
    });
    const resolved: RuntimeEvent = {
      sessionId: "worker",
      providerInstanceId: "worker-provider",
      providerKind: "codex-cli",
      timestamp: f.timestamp,
      runtimeGenerationId: "epoch",
      type: "user_input_resolved",
      requestId: "question",
    };
    f.db
      .prepare(
        "INSERT INTO runtime_events(session_id, seq, event_json, timestamp) VALUES (?, ?, ?, ?)",
      )
      .run("worker", 1, JSON.stringify(resolved), f.timestamp);
    projectConversationEvent(f.db, resolved, 1);
    const result = MAESTRO_DB_OPS.maestro_objective_state(f.db, {
      ...f.actor,
      objectiveId: f.current.currentObjectiveId!,
      state: "paused",
      waitingFor: { sessionId: "worker", requestIds: ["epoch:question:question"] },
    });
    expect(result.state).toBe("active");
    expect(
      readMaestro<MaestroObjective>(f.db, "maestro_objectives", f.current.currentObjectiveId!)
        ?.waitingFor,
    ).toBeUndefined();
  } finally {
    f.db.close();
  }
});

test("Maestro MCP pages stored reports without granting control and fences every read after epoch revocation", async () => {
  const f = fixture();
  const contexts = [
    {
      id: "workctx",
      hostId: "host",
      path: "/tmp/worker-contract",
      type: "arbitrary_directory",
      label: "Work",
      createdAt: f.timestamp,
      lastUsedAt: f.timestamp,
    },
  ] as const;
  const actions = createWorkInspectionActions({
    db: f.db,
    localHostId: "host",
    isPathApproved: () => true,
  });
  f.db
    .prepare(
      "INSERT INTO sessions(id,host_id,context_id,runtime_adapter,status,title,prompt,created_at,updated_at) VALUES ('worker','host','workctx','codex-cli','finished','Worker','','now','now')",
    )
    .run();
  f.db.prepare("INSERT INTO conversation_items VALUES (?,?,?,?,?)").run(
    "worker",
    "report",
    1,
    1,
    JSON.stringify({
      type: "turn_finished",
      sessionId: "worker",
      eventId: "report-id",
      turnId: "turn",
      timestamp: f.timestamp,
      assistantTextSnapshot: "a".repeat(1500) + "CITATION",
    }),
  );
  const service = createMaestroService({
    db: f.db,
    client: createLoopbackDbClient(f.db),
    hostId: "host",
    contexts: () => [...contexts],
    isPathApproved: () => true,
    canAccessSession: (_owner: string, _id: string, control: boolean) => !control,
    session: (id: string) => getSession(f.db, id),
    inspectWork: actions.inspectStored,
    assertControlAllowed: () => {},
  } as unknown as Parameters<typeof createMaestroService>[0]);
  const server = createMaestroMcp(service, f.actor.token);
  const client = new Client({ name: "maestro-report-contract", version: "1.0.0" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  try {
    await Promise.all([server.connect(b), client.connect(a)]);
    const result = await client.callTool({
      name: "inspect_work",
      arguments: { id: "worker", reportId: "report-id", reportOffset: 1500, reportLimit: 64 },
    });
    const value = JSON.parse((result.content as { text: string }[])[0]!.text);
    expect(value.report).toMatchObject({ id: "report-id", text: "CITATION", nextOffset: null });
    expect(value.verification.status).toBe("not_recorded");
    expect(value.latestReport).toBeUndefined();
    expect(
      (
        await client.callTool({
          name: "inspect_work",
          arguments: { id: "worker", reportOffset: 0 },
        })
      ).isError,
    ).toBe(true);
    expect(f.db.prepare("SELECT count(*) AS count FROM maestro_operations").get()).toEqual({
      count: 0,
    });
    await expect(
      service.stopWork(f.actor.token, { actionKey: "unauthorized-stop", sessionId: "worker" }),
    ).rejects.toThrow("authorized local scope");
    expect(
      readMaestro<MaestroObjective>(f.db, "maestro_objectives", f.current.currentObjectiveId!)!
        .controlSessionIds,
    ).toEqual([]);
    expect(
      f.db
        .prepare("SELECT count(*) AS count FROM maestro_operations WHERE state != 'prepared'")
        .get(),
    ).toEqual({
      count: 0,
    });
    MAESTRO_DB_OPS.maestro_revoke(f.db, {
      sessionId: f.session.id,
      timestamp: new Date().toISOString(),
    });
    expect(
      (
        await client.callTool({
          name: "inspect_work",
          arguments: { id: "worker", reportId: "report-id" },
        })
      ).isError,
    ).toBe(true);
  } finally {
    await Promise.all([client.close(), server.close()]);
    f.db.close();
  }
});
