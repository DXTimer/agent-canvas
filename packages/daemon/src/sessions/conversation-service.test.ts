import { Database } from "bun:sqlite";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "bun:test";
import { ProviderTurnNotSentError } from "@agent-canvas/shared";
import type {
  FilesystemContextRecord,
  ProviderRuntime,
  RuntimeEvent,
  SessionRecord,
} from "@agent-canvas/shared";
import { createLoopbackDbClient } from "../db/worker/db-client";
import { migrateConversation } from "../db/conversation-migration";
import { migrateConversationAnswers } from "../db/conversation-answers-migration";
import { createConversationService } from "./conversation-service";
import { createSessionFollowUpActions } from "./follow-up-actions";
import {
  listConversationSubmissions,
  projectConversationEvent,
  saveConversationSubmission,
} from "./conversation-store";
import type { ProviderService } from "./provider-runtime/provider-service";
import { conversationOperations } from "./conversation-operations";
import { conversationAnswer, enrichConversationAnswerResolution } from "./conversation-answers";
import { saveConversationAttachment } from "./conversation-store";

const base = {
  sessionId: "s",
  providerInstanceId: "codex",
  providerKind: "codex-cli" as const,
  timestamp: "2026-09-20T00:00:00Z",
  threadId: "root",
};
const tick = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

test("workspace search runs actual bundled ripgrep without a system PATH", async () => {
  const workspace = mkdtempSync(join(tmpdir(), "canvas-bundled-search-"));
  const previousPath = process.env.PATH;
  const previousBinary = process.env.AGENT_CANVAS_RIPGREP_EXECUTABLE;
  const context: FilesystemContextRecord = {
    id: "workspace",
    hostId: "local",
    path: workspace,
    type: "arbitrary_directory",
    label: "Search acceptance",
    createdAt: base.timestamp,
    lastUsedAt: base.timestamp,
  };
  const f = fixture(async () => {}, undefined, {
    getContext: (id) => (id === context.id ? context : undefined),
  });
  try {
    for (const directory of ["src", ".git", "node_modules", "ignored"])
      mkdirSync(join(workspace, directory), { recursive: true });
    writeFileSync(join(workspace, "src/app.ts"), "export const app = true;\n");
    writeFileSync(join(workspace, ".hidden"), "hidden\n");
    writeFileSync(join(workspace, ".git/config"), "excluded\n");
    writeFileSync(join(workspace, "node_modules/library.ts"), "excluded\n");
    writeFileSync(join(workspace, "ignored/secret.ts"), "excluded\n");
    writeFileSync(join(workspace, ".ignore"), "ignored/\n");
    process.env.PATH = "";
    delete process.env.AGENT_CANVAS_RIPGREP_EXECUTABLE;
    const { contexts } = await f.service.workspacePaths(context.id, "");
    expect(contexts.map((item) => item.path)).toEqual(["src/", ".hidden", ".ignore", "src/app.ts"]);
    expect((await f.service.workspacePaths(context.id, "APP.TS")).contexts).toHaveLength(1);
    expect((await f.service.workspacePaths(context.id, "no-match")).contexts).toEqual([]);
    rmSync(join(workspace, "src"), { recursive: true });
    rmSync(join(workspace, "ignored"), { recursive: true });
    rmSync(join(workspace, ".hidden"));
    rmSync(join(workspace, ".ignore"));
    // rg uses exit code 1 for an empty file enumeration; it is a successful empty search.
    expect((await f.service.workspacePaths(context.id, "")).contexts).toEqual([]);
  } finally {
    if (previousPath === undefined) delete process.env.PATH;
    else process.env.PATH = previousPath;
    if (previousBinary === undefined) delete process.env.AGENT_CANVAS_RIPGREP_EXECUTABLE;
    else process.env.AGENT_CANVAS_RIPGREP_EXECUTABLE = previousBinary;
    f.db.close();
    rmSync(workspace, { recursive: true, force: true });
  }
});
function fixture(
  send: NonNullable<ProviderRuntime["sendStructuredTurn"]>,
  beforeTurn?: () => Promise<void | boolean>,
  policy: Partial<Parameters<typeof createConversationService>[0]> = {},
) {
  const db = new Database(":memory:");
  db.exec(
    "CREATE TABLE runtime_events(session_id TEXT, seq INTEGER, event_json TEXT); CREATE TABLE session_approvals(session_id TEXT, record_json TEXT)",
  );
  migrateConversation(db);
  migrateConversationAnswers(db);
  db.exec(
    "CREATE TABLE conversation_hidden_turns(session_id TEXT, thread_id TEXT, turn_id TEXT, hidden_at TEXT, PRIMARY KEY(session_id,thread_id,turn_id))",
  );
  db.exec(
    "CREATE TABLE conversation_operations(session_id TEXT, operation_id TEXT, record_json TEXT, PRIMARY KEY(session_id,operation_id))",
  );
  const provider: Partial<ProviderRuntime> = {
    instance: { id: "codex", kind: "codex-cli" } as ProviderRuntime["instance"],
    sendStructuredTurn: send,
    discoverCatalog: async () => ({
      models: [],
      skills: [],
      commands: [],
      configOptions: [],
      capabilities: { structuredInput: true },
    }),
  };
  const emitted: RuntimeEvent[] = [];
  const record = { id: "s" } as SessionRecord;
  const binding = { sessionId: "s", providerInstanceId: "codex" };
  let sequence = 0;
  const service = createConversationService({
    db,
    dataDir: "/tmp/conversation-contract-test",
    getSession: () => record,
    getContext: () => undefined,
    client: createLoopbackDbClient(db),
    providers: () =>
      ({
        getBinding: () => binding,
        providerFor: () => provider,
      }) as unknown as ProviderService,
    assertWritable: () => {},
    assertInputAllowed: () => {},
    emit: async (event) => {
      emitted.push(event);
      projectConversationEvent(db, event, ++sequence);
    },
    beforeTurn,
    ...policy,
  });
  return {
    db,
    provider,
    binding,
    record,
    service,
    emitted,
    async event(event: RuntimeEvent) {
      projectConversationEvent(db, event, ++sequence);
      await service.observe(event);
      await tick();
    },
  };
}

test("restart recovery ingests exact native terminal evidence with an authoritative empty final snapshot", async () => {
  const f = fixture(async () => {});
  try {
    await f.event({ ...base, type: "turn_started", turnId: "interrupted" });
    await f.event({
      ...base,
      type: "message_chunk",
      role: "assistant",
      text: "provisional",
      turnId: "interrupted",
    });
    await f.service.recover();
    f.provider.reconcileNativeTurn = async () => ({
      state: "interrupted",
      threadId: "root",
      turnId: "interrupted",
      assistantTextSnapshot: "",
      events: [
        {
          ...base,
          type: "message_chunk",
          role: "assistant",
          text: "foreign child",
          parentThreadId: "root",
          threadId: "child",
          turnId: "interrupted",
        },
        { ...base, type: "notice", text: "authoritative activity", turnId: "interrupted" },
      ],
    });
    expect((await f.service.state("s")).activeTurnId).toBeUndefined();
    expect(f.emitted).toHaveLength(2);
    expect(f.emitted.at(-1)).toMatchObject({
      type: "turn_finished",
      turnId: "interrupted",
      stopReason: "interrupted",
      assistantTextSnapshot: "",
    });
    expect((await f.service.state("s")).recovery).toBeUndefined();
    expect(f.emitted).toHaveLength(2);
  } finally {
    f.db.close();
  }
});

test("uncertain restart recovery coalesces native reads and never resends or clears the active turn", async () => {
  let sends = 0;
  const f = fixture(async () => {
    sends++;
  });
  let release!: () => void;
  const pending = new Promise<void>((resolve) => {
    release = resolve;
  });
  let reads = 0;
  try {
    await f.event({ ...base, type: "turn_started", turnId: "uncertain" });
    await f.service.recover();
    f.provider.reconcileNativeTurn = async () => {
      reads++;
      await pending;
      return { state: "unknown" };
    };
    const first = f.service.state("s");
    const second = f.service.state("s");
    release();
    const states = await Promise.all([first, second]);
    expect(reads).toBe(1);
    expect(states[0].recovery).toMatchObject({ state: "unknown", turnId: "uncertain" });
    expect(states[1].activeTurnId).toBe("uncertain");
    await f.service.submit("s", "queued", { text: "wait safely" });
    await tick();
    expect(sends).toBe(0);
    expect(f.emitted).toHaveLength(0);
    expect((await f.service.state("s")).activeTurnId).toBe("uncertain");
    expect(reads).toBe(1);
  } finally {
    f.db.close();
  }
});

test("Maestro explicit recovery stop preserves accepted input without resending the uncertain turn", async () => {
  let sends = 0;
  const f = fixture(
    async () => {
      sends++;
    },
    undefined,
    { preserveQueuedOnInterrupt: () => true },
  );
  try {
    await f.event({ ...base, type: "turn_started", turnId: "unconfirmed" });
    await f.service.recover();
    await f.service.submit("s", "accepted-next", { text: "Continue only after explicit recovery" });
    expect((await f.service.state("s")).recovery?.state).toBe("unknown");
    await f.event({ ...base, type: "session_status", status: "stopped" });
    const state = await f.service.state("s");
    expect(state.activeTurnId).toBeUndefined();
    expect(state.recovery).toBeUndefined();
    expect(state.submissions).toMatchObject([{ id: "accepted-next", state: "queued" }]);
    expect(sends).toBe(0);
  } finally {
    f.db.close();
  }
});

test("a Maestro stop during preparation returns unsent accepted input to its queue", async () => {
  let sends = 0;
  let f: ReturnType<typeof fixture>;
  f = fixture(
    async () => {
      sends++;
    },
    async () => {
      f.record.status = "stopping";
      throw Object.assign(new Error("Stop owns input admission"), { status: 409 });
    },
    { preserveQueuedOnInterrupt: () => true },
  );
  try {
    await f.service.submit("s", "accepted", { text: "Keep this input through the stop" });
    await tick();
    expect(listConversationSubmissions(f.db, "s")).toMatchObject([
      { id: "accepted", state: "queued" },
    ]);
    expect(sends).toBe(0);
  } finally {
    f.db.close();
  }
});

test("explicit session stop ends unknown recovery and returns queued work without inventing native completion", async () => {
  let sends = 0;
  const f = fixture(async () => {
    sends++;
  });
  try {
    await f.event({ ...base, type: "turn_started", turnId: "unconfirmed" });
    await f.service.recover();
    await f.service.submit("s", "keep-draft", { text: "Never automatically send this" });
    expect((await f.service.state("s")).recovery?.state).toBe("unknown");
    for (const turnId of [undefined, ""]) {
      await f.event({ ...base, turnId, type: "turn_finished", stopReason: "end_turn" });
      const unchanged = await f.service.state("s");
      expect(unchanged.activeTurnId).toBe("unconfirmed");
      expect(unchanged.recovery?.state).toBe("unknown");
      expect(unchanged.submissions[0]?.state).toBe("queued");
      expect(sends).toBe(0);
    }
    await f.event({ ...base, type: "session_status", status: "stopped" });
    const state = await f.service.state("s");
    expect(state.activeTurnId).toBeUndefined();
    expect(state.recovery).toBeUndefined();
    expect(state.submissions).toMatchObject([
      {
        id: "keep-draft",
        state: "cancelled",
        input: { text: "Never automatically send this" },
      },
    ]);
    expect(sends).toBe(0);
    expect(f.emitted.some((event) => event.type === "turn_finished")).toBe(false);
    await f.service.recover();
    expect((await f.service.state("s")).recovery).toBeUndefined();
    expect(sends).toBe(0);
  } finally {
    f.db.close();
  }
});

test("late native recovery does not finish a newer root turn", async () => {
  const f = fixture(async () => {});
  let release!: () => void;
  const pending = new Promise<void>((resolve) => {
    release = resolve;
  });
  try {
    await f.event({ ...base, type: "turn_started", turnId: "old" });
    await f.service.recover();
    f.provider.reconcileNativeTurn = async () => {
      await pending;
      return {
        state: "completed",
        threadId: "root",
        turnId: "old",
        assistantTextSnapshot: "old final",
        events: [],
      };
    };
    const state = f.service.state("s");
    await f.event({ ...base, type: "turn_started", turnId: "new" });
    release();
    expect((await state).activeTurnId).toBe("new");
    expect(f.emitted).toHaveLength(0);
  } finally {
    f.db.close();
  }
});

test("active native turn remains authoritative when its start is outside the newest history page", async () => {
  const f = fixture(async () => {});
  try {
    await f.event({ ...base, type: "turn_started", turnId: "long-root" });
    for (let index = 0; index < 105; index++)
      projectConversationEvent(
        f.db,
        {
          ...base,
          type: "notice",
          level: "warning",
          text: `activity ${index}`,
          eventId: `notice:${index}`,
        },
        index + 2,
      );
    const page = await f.service.history("s", undefined, 100);
    expect(page.hasMore).toBe(true);
    expect(page.events.some((item) => item.event.type === "turn_started")).toBe(false);
    expect((await f.service.state("s")).activeTurnId).toBe("long-root");
  } finally {
    f.db.close();
  }
});

test("question answer intent is durable before early native resolution and excludes secrets and local paths", async () => {
  const f = fixture(async () => {});
  const attachmentId = "3ea4c23e-ac40-4ca7-a63b-177245b2962e";
  f.provider.discoverCatalog = async () => ({
    models: [],
    skills: [],
    commands: [],
    configOptions: [],
    capabilities: { questionAttachments: true },
  });
  saveConversationAttachment(f.db, "s", {
    id: attachmentId,
    type: "resource",
    name: "answer.txt",
    path: "/private/provider/answer.txt",
    uri: "file:///private/provider/answer.txt",
  });
  let delivered: Record<string, string[]> | undefined;
  f.provider.respondToStructuredUserInput = async (_binding, requestId, answers) => {
    delivered = answers;
    const receipt = conversationAnswer(f.db, "s", requestId);
    expect(receipt?.questions[0]?.answers).toEqual(["Custom answer"]);
    const early = enrichConversationAnswerResolution(f.db, {
      ...base,
      type: "user_input_resolved",
      requestId,
    });
    expect(early.type === "user_input_resolved" && early.response).toEqual(receipt);
  };
  try {
    await f.event({
      ...base,
      type: "user_input_request",
      requestId: "question",
      prompt: "Choose settings",
      questions: [
        { id: "choice", header: "Choice", question: "Which option?", isOther: true },
        { id: "private", header: "Private", question: "Private value?", isSecret: true },
      ],
    });
    await f.service.answers(
      "s",
      "question",
      { choice: ["Custom answer"], private: ["SECRET_VALUE"] },
      { choice: [attachmentId] },
    );
    const receipt = f.service.answerReceipt("s", "question").response;
    expect(JSON.stringify(receipt)).not.toContain("/private/");
    expect(JSON.stringify(receipt)).not.toContain("SECRET_VALUE");
    expect(receipt.questions[0]?.attachments?.[0]?.url).toBe(
      `/api/sessions/s/conversation/attachments/${attachmentId}`,
    );
    expect(receipt.questions[1]).toMatchObject({ isSecret: true, answers: [] });
    expect(delivered?.choice?.[1]).toContain("/private/provider/answer.txt");
    expect(f.emitted.at(-1)).toMatchObject({
      type: "user_input_resolved",
      requestId: "question",
      response: receipt,
    });
  } finally {
    f.db.close();
  }
});

test("queue waits across dispatch acknowledgement until actual turn start and finish", async () => {
  const calls: string[] = [];
  const f = fixture(async (_binding, input) => {
    calls.push(input.text);
  });
  try {
    await f.service.submit("s", "one", { text: "first" });
    await tick();
    await f.service.submit("s", "two", { text: "second" });
    await tick();
    expect(calls).toEqual(["first"]);
    await f.event({ ...base, type: "turn_started", turnId: "one" });
    expect(calls).toEqual(["first"]);
    await f.event({ ...base, type: "turn_finished", stopReason: "completed", turnId: "one" });
    expect(calls).toEqual(["first", "second"]);
  } finally {
    f.db.close();
  }
});

test("a provider whose send resolves at completion still drains queued work", async () => {
  let release!: () => void;
  const completion = new Promise<void>((resolve) => {
    release = resolve;
  });
  const calls: string[] = [];
  const f = fixture(async (_binding, input) => {
    calls.push(input.text);
    if (calls.length === 1) await completion;
  });
  try {
    await f.service.submit("s", "one", { text: "first" });
    await tick();
    await f.event({ ...base, type: "turn_started", turnId: "one" });
    await f.service.submit("s", "two", { text: "second" });
    await f.event({ ...base, type: "turn_finished", stopReason: "completed", turnId: "one" });
    expect(calls).toEqual(["first"]);
    release();
    await tick();
    await tick();
    expect(calls).toEqual(["first", "second"]);
  } finally {
    release();
    f.db.close();
  }
});

test("reserved messages cannot be cancelled during checkpoint capture; cancelled queued messages never dispatch", async () => {
  let release!: () => void;
  const checkpoint = new Promise<void>((resolve) => {
    release = resolve;
  });
  const calls: string[] = [];
  const f = fixture(
    async (_binding, input) => {
      calls.push(input.text);
    },
    () => checkpoint,
  );
  try {
    await f.service.submit("s", "one", { text: "first" });
    await tick();
    await expect(f.service.cancel("s", "one")).rejects.toThrow("may already be running");
    await f.service.submit("s", "two", { text: "second" });
    await f.service.cancel("s", "two");
    release();
    await tick();
    await f.event({ ...base, type: "turn_started", turnId: "one" });
    await f.event({ ...base, type: "turn_finished", stopReason: "completed", turnId: "one" });
    expect(calls).toEqual(["first"]);
  } finally {
    release();
    f.db.close();
  }
});

test("uncertain dispatch is durable and fences both retries and subsequent queued prompts", async () => {
  let calls = 0;
  const f = fixture(async () => {
    calls++;
    throw new Error("connection lost after write");
  });
  try {
    await f.service.submit("s", "one", { text: "first" });
    await tick();
    await f.service.submit("s", "one", { text: "first" });
    await f.service.submit("s", "two", { text: "second" });
    await tick();
    await f.event({ ...base, type: "turn_finished", stopReason: "completed", turnId: "one" });
    expect(calls).toBe(1);
    expect(listConversationSubmissions(f.db, "s").map((s) => s.state)).toEqual([
      "delivery_unknown",
      "queued",
    ]);
    await expect(f.service.send("s", "one")).rejects.toThrow("reconciled");
  } finally {
    f.db.close();
  }
});

test("pending questions block send-now and restart never silently retries dispatching", async () => {
  let calls = 0;
  const f = fixture(async () => {
    calls++;
  });
  try {
    await f.event({ ...base, type: "user_input_request", requestId: "q", prompt: "choose" });
    await f.service.submit("s", "one", { text: "first" });
    await tick();
    await f.service.send("s", "one");
    await tick();
    expect(calls).toBe(0);
    const queued = listConversationSubmissions(f.db, "s")[0]!;
    saveConversationSubmission(f.db, { ...queued, state: "dispatching" });
    await f.service.recover();
    expect(listConversationSubmissions(f.db, "s")[0]!.state).toBe("delivery_unknown");
    expect(calls).toBe(0);
  } finally {
    f.db.close();
  }
});

test("state exposes pending interactions beyond the live history window and clears only after resolution", async () => {
  const f = fixture(async () => {});
  try {
    expect((await f.service.state("s")).interactionsPending).toBe(false);
    projectConversationEvent(
      f.db,
      { ...base, type: "user_input_request", requestId: "older-question", prompt: "Choose" },
      1,
    );
    for (let sequence = 2; sequence <= 2102; sequence++) {
      projectConversationEvent(
        f.db,
        {
          ...base,
          type: "message_chunk",
          role: "assistant",
          itemId: `item-${sequence}`,
          text: "Later activity",
        },
        sequence,
      );
    }
    expect((await f.service.state("s")).interactionsPending).toBe(true);
    projectConversationEvent(
      f.db,
      { ...base, type: "user_input_resolved", requestId: "older-question" },
      2103,
    );
    expect((await f.service.state("s")).interactionsPending).toBe(false);
  } finally {
    f.db.close();
  }
});

test("only exact adapter submission correlation reconciles a late uncertain acceptance", async () => {
  const calls: string[] = [];
  const f = fixture(async (_binding, input) => {
    calls.push(input.submissionId!);
    if (calls.length === 1) throw new Error("connection lost");
  });
  try {
    await f.service.submit("s", "one", { text: "first" });
    await tick();
    await f.service.submit("s", "two", { text: "second" });
    await tick();
    await f.event({ ...base, type: "turn_started", turnId: "native-one" });
    expect(listConversationSubmissions(f.db, "s")[0]!.state).toBe("delivery_unknown");
    await f.event({
      ...base,
      type: "message_chunk",
      role: "user",
      text: "first",
      turnId: "native-one",
      submissionId: "one",
      itemId: "user-one",
      contentMode: "snapshot",
    });
    expect(listConversationSubmissions(f.db, "s")[0]!.providerTurnId).toBe("native-one");
    await f.event({
      ...base,
      type: "turn_finished",
      turnId: "native-one",
      stopReason: "completed",
    });
    expect(calls).toEqual(["one", "two"]);
  } finally {
    f.db.close();
  }
});

test("compaction serializes with submissions and cannot skip an existing queue", async () => {
  let release!: () => void;
  const pending = new Promise<void>((resolve) => {
    release = resolve;
  });
  const calls: string[] = [];
  const f = fixture(async (_binding, input) => {
    calls.push(input.text);
  });
  f.provider.compact = async () => pending;
  f.provider.discoverCatalog = async () => ({
    models: [],
    skills: [],
    commands: [],
    configOptions: [],
    capabilities: { structuredInput: true, compaction: true },
  });
  try {
    const compact = f.service.compact("s");
    await tick();
    const submit = f.service.submit("s", "one", { text: "first" });
    await tick();
    expect(calls).toEqual([]);
    release();
    await compact;
    await submit;
    await tick();
    expect(calls).toEqual(["first"]);
    await expect(f.service.compact("s")).rejects.toThrow("pending messages");
  } finally {
    release();
    f.db.close();
  }
});

test("uncertain rewind is reconciled by native IDs without repeating the mutation", async () => {
  const f = fixture(async () => {});
  let rewinds = 0,
    nativeIds = ["native-one", "native-two"];
  f.provider.discoverCatalog = async () => ({
    models: [],
    skills: [],
    commands: [],
    configOptions: [],
    capabilities: { structuredInput: true, rewind: true },
  });
  f.provider.readNativeTurnIds = async () => nativeIds;
  f.provider.rewind = async () => {
    rewinds++;
    nativeIds = ["native-one"];
    throw new Error("response lost");
  };
  try {
    await f.event({ ...base, type: "turn_started", turnId: "native-one" });
    await f.event({
      ...base,
      type: "turn_finished",
      turnId: "native-one",
      stopReason: "completed",
    });
    await f.event({ ...base, type: "turn_started", turnId: "native-two" });
    await f.event({
      ...base,
      type: "turn_finished",
      turnId: "native-two",
      stopReason: "completed",
    });
    await expect(f.service.rewind("s", 1, "native-two")).rejects.toThrow("uncertain");
    expect(conversationOperations(f.db, "s")[0]!.state).toBe("delivery_unknown");
    await f.service.recover();
    expect((await f.service.state("s")).operations[0]!.state).toBe("confirmed");
    await f.service.rewind("s", 1, "native-two");
    expect(rewinds).toBe(1);
    expect(
      (await f.service.history("s")).events.every((item) => item.event.turnId !== "native-two"),
    ).toBe(true);
  } finally {
    f.db.close();
  }
});

test("provider continuation admission fences pending questions, queued work and uncertain operations", async () => {
  const f = fixture(async () => {});
  let calls = 0;
  try {
    await f.service.withIdleSession("s", async () => {
      calls++;
    });
    await f.event({
      ...base,
      type: "user_input_request",
      requestId: "pending",
      prompt: "Choose",
      responseMode: "message",
    });
    await expect(
      f.service.withIdleSession("s", async () => {
        calls++;
      }),
    ).rejects.toThrow("pending messages");
    f.db.exec("DELETE FROM conversation_items");
    saveConversationSubmission(f.db, {
      id: "queued",
      sessionId: "s",
      createdAt: base.timestamp,
      updatedAt: base.timestamp,
      state: "queued",
      input: { text: "wait" },
    });
    await expect(
      f.service.withIdleSession("s", async () => {
        calls++;
      }),
    ).rejects.toThrow("pending messages");
    f.db.exec("DELETE FROM conversation_submissions");
    f.db
      .prepare("INSERT INTO conversation_operations VALUES(?,?,?)")
      .run("s", "uncertain", JSON.stringify({ id: "uncertain", state: "delivery_unknown" }));
    await expect(
      f.service.withIdleSession("s", async () => {
        calls++;
      }),
    ).rejects.toThrow("uncertain operations");
    expect(calls).toBe(1);
  } finally {
    f.db.close();
  }
});
test("a profile switch holds conversation admission until native readiness", async () => {
  const calls: string[] = [];
  const f = fixture(async (_binding, input) => {
    calls.push(input.text);
  });
  let release!: () => void;
  const ready = new Promise<void>((resolve) => {
    release = resolve;
  });
  try {
    const switching = f.service.withIdleSession("s", async () => {
      calls.push("switch");
      await ready;
      calls.push("ready");
    });
    await tick();
    const submit = f.service.submit("s", "after", { text: "message" });
    await tick();
    expect(calls).toEqual(["switch"]);
    release();
    await switching;
    await submit;
    await tick();
    expect(calls).toEqual(["switch", "ready", "message"]);
  } finally {
    release();
    f.db.close();
  }
});

test("native interruption pins the active turn, cancels the queue and waits for native completion", async () => {
  const calls: string[] = [];
  const f = fixture(async (_binding, input) => {
    calls.push(input.text);
  });
  f.provider.capabilities = () => ({
    interrupt: true,
    structuredApprovals: true,
    modelSelection: true,
    threadRead: true,
    threadRollback: true,
    nativeResume: true,
    terminalSurface: false,
  });
  f.provider.interruptTurn = (_binding, expected) => {
    calls.push(`interrupt:${expected}`);
  };
  try {
    await f.service.submit("s", "first", { text: "first" });
    await tick();
    await f.event({ ...base, type: "turn_started", turnId: "native-first" });
    await f.service.submit("s", "queued", { text: "queued" });
    await tick();
    await expect(f.service.interrupt("s", "stale")).rejects.toThrow("active turn changed");
    expect(listConversationSubmissions(f.db, "s").find((row) => row.id === "queued")?.state).toBe(
      "queued",
    );
    const result = await f.service.interrupt("s", "native-first");
    expect(result.cancelledSubmissions.map((row) => row.id)).toEqual(["queued"]);
    await f.service.submit("s", "after", { text: "after" });
    await tick();
    expect(calls).toEqual(["first", "interrupt:native-first"]);
    await f.event({
      ...base,
      type: "turn_finished",
      turnId: "native-first",
      stopReason: "interrupted",
    });
    expect(calls).toEqual(["first", "interrupt:native-first", "after"]);
  } finally {
    f.db.close();
  }
});

test("limits never present cached or persisted account values after native failure or profile switch", async () => {
  const f = fixture(async () => {});
  const catalog = {
    models: [],
    skills: [],
    commands: [],
    configOptions: [],
    metadata: { account: { email: "old@example.test" }, rateLimits: { usedPercent: 10 } },
  };
  try {
    f.provider.discoverCatalog = async () => catalog;
    await f.event({ ...base, type: "provider_catalog", catalog });
    const live = await f.service.limits("s");
    expect(live).toMatchObject({
      unavailable: false,
      account: catalog.metadata.account,
      providerInstanceId: "codex",
    });
    expect(live.observedAt).toBeString();
    f.provider.discoverCatalog = async () => {
      throw new Error("Native connection closed");
    };
    // A limits read must bypass the 15-second catalog cache.
    expect(await f.service.limits("s")).toMatchObject({
      unavailable: true,
      account: null,
      limits: null,
      observedAt: null,
      reason: "Native connection closed",
    });
    f.binding.providerInstanceId = "new-profile";
    expect(await f.service.limits("s")).toMatchObject({
      unavailable: true,
      account: null,
      limits: null,
      providerInstanceId: "new-profile",
    });
    const offline = await f.service.state("s");
    expect(offline.catalog.metadata).toMatchObject({
      account: null,
      rateLimits: null,
      catalogUnavailable: "Native connection closed",
    });
    f.provider.discoverCatalog = async () => ({
      ...catalog,
      metadata: { account: { email: "new@example.test" }, rateLimits: { usedPercent: 20 } },
    });
    expect(await f.service.limits("s")).toMatchObject({
      unavailable: false,
      account: { email: "new@example.test" },
      limits: { usedPercent: 20 },
    });
    f.provider.discoverCatalog = async () => ({
      ...catalog,
      metadata: {
        account: catalog.metadata.account,
        accountUsageUnavailable: "Usage limits: native RPC timed out",
      },
    });
    expect(await f.service.limits("s")).toMatchObject({
      unavailable: true,
      account: null,
      limits: null,
      reason: "Usage limits: native RPC timed out",
    });
  } finally {
    f.db.close();
  }
});

test("late discovery from the previous profile cannot publish its account as the new profile", async () => {
  const f = fixture(async () => {});
  let resolve!: (
    catalog: Awaited<ReturnType<NonNullable<ProviderRuntime["discoverCatalog"]>>>,
  ) => void;
  try {
    f.provider.discoverCatalog = () =>
      new Promise((done) => {
        resolve = done;
      });
    const pending = f.service.limits("s");
    f.binding.providerInstanceId = "new-profile";
    resolve({
      models: [],
      skills: [],
      commands: [],
      configOptions: [],
      metadata: { account: { email: "old@example.test" }, rateLimits: { usedPercent: 10 } },
    });
    expect(await pending).toMatchObject({
      unavailable: true,
      account: null,
      limits: null,
      observedAt: null,
      providerInstanceId: "new-profile",
    });
  } finally {
    f.db.close();
  }
});

test("switching provider instance invalidates the previous native catalog immediately", async () => {
  const f = fixture(async () => {});
  try {
    f.provider.discoverCatalog = async () => ({
      models: [{ id: f.binding.providerInstanceId, name: f.binding.providerInstanceId }],
      skills: [],
      commands: [],
      configOptions: [],
    });
    expect((await f.service.state("s")).catalog.models[0]?.id).toBe("codex");
    f.binding.providerInstanceId = "another-account";
    expect((await f.service.state("s")).catalog.models[0]?.id).toBe("another-account");
  } finally {
    f.db.close();
  }
});

test("child process failure cannot cancel a root queue or replace its catalog", async () => {
  const f = fixture(async () => {});
  try {
    await f.event({ ...base, type: "turn_started", turnId: "active-root" });
    await f.service.submit("s", "queued-after-root", { text: "later" });
    await tick();
    await f.event({
      ...base,
      threadId: "child",
      parentThreadId: "root",
      type: "session_status",
      status: "failed",
    });
    await f.event({
      ...base,
      threadId: "child",
      parentThreadId: "root",
      type: "provider_catalog",
      catalog: {
        models: [{ id: "child-only", name: "child" }],
        skills: [],
        commands: [],
        configOptions: [],
      },
    });
    const state = await f.service.state("s");
    expect(state.submissions[0]?.state).toBe("queued");
    expect(state.activeTurnId).toBe("active-root");
    expect(state.catalog.models).toEqual([]);
  } finally {
    f.db.close();
  }
});

test("invalid persisted Library settings stay readable but cannot dispatch structured work", async () => {
  const f = fixture(async () => {
    throw new Error("must not dispatch");
  });
  try {
    f.record.launchOptions = { libraryOverlayError: "Invalid saved Library settings" };
    expect((await f.service.history("s")).events).toEqual([]);
    await expect(f.service.submit("s", "invalid-overlay", { text: "work" })).rejects.toThrow(
      "Invalid saved Library settings",
    );
    expect(listConversationSubmissions(f.db, "s")).toEqual([]);
  } finally {
    f.db.close();
  }
});

test("old submission idempotency and exact result recovery survive the bounded state window", async () => {
  let sends = 0;
  const f = fixture(async () => {
    sends++;
  });
  try {
    for (let i = 0; i < 100; i++) {
      const timestamp = new Date(1_700_000_000_000 + i).toISOString();
      saveConversationSubmission(f.db, {
        id: `old-${i}`,
        sessionId: "s",
        input: { text: `prompt-${i}`, attachments: [] },
        state: "sent",
        providerTurnId: `turn-${i}`,
        createdAt: timestamp,
        updatedAt: timestamp,
      });
    }
    expect((await f.service.state("s")).submissions).toHaveLength(20);
    expect(f.service.submission("s", "old-0").submission.providerTurnId).toBe("turn-0");
    expect((await f.service.submit("s", "old-0", { text: "prompt-0" })).submission.id).toBe(
      "old-0",
    );
    await tick();
    expect(sends).toBe(0);
    await expect(f.service.submit("s", "old-0", { text: "changed" })).rejects.toThrow(
      "already used",
    );
  } finally {
    f.db.close();
  }
});

test("classic follow-up shares structured admission and preserves the terminal-only fallback", async () => {
  let nativeSends = 0,
    terminalSends = 0,
    command = 0;
  const statusChanges = 0,
    clearAttention = 0;
  const f = fixture(async () => {
    nativeSends++;
  });
  const actions = createSessionFollowUpActions({
    getSession: () => f.record,
    remoteHostForSession: async () => null,
    fetchSignedJson: async () => {
      throw new Error("unexpected remote call");
    },
    assertLocalWritable: () => {},
    assertHostWritable: () => {},

    recordEvent: async () => undefined,
    followUpRuntime: () => {
      terminalSends++;
    },
    structuredFollowUp: async (session, text) => {
      if (!f.provider.sendStructuredTurn) return undefined;
      await f.service.submit(session.id, `classic-${command++}`, { text });
      return { session, event: undefined! };
    },
  });
  try {
    await f.event({
      ...base,
      type: "user_input_request",
      requestId: "question",
      prompt: "Waiting for answer",
    });
    await actions.addLocalFollowUp("s", { text: "Classic input while question pending" });
    await tick();
    expect(nativeSends).toBe(0);
    expect((await f.service.state("s")).submissions[0]?.state).toBe("queued");
    f.db.exec("DELETE FROM conversation_items");
    f.db
      .prepare("INSERT INTO conversation_operations VALUES(?,?,?)")
      .run(
        "s",
        "uncertain-rewind",
        JSON.stringify({ id: "uncertain-rewind", kind: "rewind", state: "delivery_unknown" }),
      );
    await actions.addLocalFollowUp("s", { text: "Classic input during uncertain rewind" });
    await tick();
    expect(nativeSends).toBe(0);
    f.db.exec("DELETE FROM conversation_operations");
    const timestamp = new Date().toISOString();
    saveConversationSubmission(f.db, {
      id: "uncertain",
      sessionId: "s",
      state: "delivery_unknown",
      input: { text: "uncertain" },
      createdAt: timestamp,
      updatedAt: timestamp,
    });
    await actions.addLocalFollowUp("s", { text: "Classic input after uncertain delivery" });
    await tick();
    expect(nativeSends).toBe(0);
    expect(terminalSends).toBe(0);
    expect(statusChanges).toBe(0);
    expect(clearAttention).toBe(0);
    delete f.provider.sendStructuredTurn;
    await actions.addLocalFollowUp("s", { text: "Terminal input" });
    expect(terminalSends).toBe(1);
    expect(statusChanges).toBe(0);
    expect(clearAttention).toBe(0);
  } finally {
    f.db.close();
  }
});

test("live exact completion during native recovery releases the queued turn exactly once", async () => {
  let sends = 0;
  const f = fixture(async () => {
    sends++;
  });
  let release!: () => void;
  const pending = new Promise<void>((resolve) => {
    release = resolve;
  });
  try {
    await f.event({ ...base, type: "turn_started", turnId: "recovering" });
    await f.service.recover();
    f.provider.reconcileNativeTurn = async () => {
      await pending;
      return { state: "unknown" };
    };
    const checking = f.service.state("s");
    await f.service.submit("s", "queued-after-recovery", { text: "next turn" });
    await tick();
    expect(sends).toBe(0);
    await f.event({
      ...base,
      type: "turn_finished",
      turnId: "recovering",
      stopReason: "completed",
    });
    release();
    await checking;
    await tick();
    expect(sends).toBe(1);
    expect((await f.service.state("s")).recovery).toBeUndefined();
    expect(f.service.submission("s", "queued-after-recovery").submission.state).toBe("sent");
  } finally {
    release();
    f.db.close();
  }
});

test("a final safety gate can defer a reserved submission and later deliver the same key once", async () => {
  let permitted = false;
  const sent: string[] = [];
  const f = fixture(
    async (_binding, input) => {
      sent.push(input.text);
    },
    async () => permitted,
  );
  try {
    await f.service.submit("s", "safe-point", { text: "Wait for the human" });
    await tick();
    await tick();
    expect(sent).toEqual([]);
    expect(f.service.submission("s", "safe-point").submission.state).toBe("queued");
    permitted = true;
    await f.service.submit("s", "safe-point", { text: "Wait for the human" });
    await tick();
    await tick();
    expect(sent).toEqual(["Wait for the human"]);
  } finally {
    f.db.close();
  }
});

test("a task instruction reserved before a later message keeps native queue progress during its checkpoint", async () => {
  let release!: () => void;
  const checkpoint = new Promise<void>((resolve) => {
    release = resolve;
  });
  const sent: string[] = [];
  let checking = false;
  const f = fixture(
    async (_binding, input) => {
      sent.push(input.text);
    },
    async () => {
      if (checking) return true;
      checking = true;
      await checkpoint;
      return true;
    },
  );
  try {
    await f.service.submit("s", "instruction-a", { text: "First instruction" });
    await tick();
    await f.service.submit("s", "message-b", { text: "Later Sessions message" });
    release();
    await tick();
    await tick();
    expect(sent).toEqual(["First instruction"]);
    await f.event({ ...base, type: "turn_started", turnId: "first-turn" });
    await f.event({ ...base, type: "turn_finished", turnId: "first-turn", stopReason: "end_turn" });
    await tick();
    expect(sent).toEqual(["First instruction", "Later Sessions message"]);
  } finally {
    release();
    f.db.close();
  }
});

test("Maestro interruption fences native tools first and preserves accepted human queue ordering", async () => {
  const calls: string[] = [];
  const f = fixture(
    async (_binding, input) => {
      calls.push(input.text);
    },
    undefined,
    {
      orderedAdmission: () => true,
      preserveQueuedOnInterrupt: () => true,
      defaultProvenance: () => ({ kind: "human_text" }),
      beforeInterrupt: async () => {
        calls.push("epoch-revoked");
      },
    },
  );
  f.provider.capabilities = () => ({
    interrupt: true,
    structuredApprovals: true,
    modelSelection: true,
    threadRead: true,
    threadRollback: true,
    nativeResume: true,
    terminalSurface: false,
  });
  f.provider.interruptTurn = () => {
    calls.push("native-interrupt");
  };
  try {
    await f.service.submit("s", "first", { text: "first" });
    await tick();
    await f.event({ ...base, type: "turn_started", turnId: "native-first" });
    await expect(
      f.service.submit("s", "spoofed", {
        text: "second",
        provenance: { kind: "worker_event", objectiveId: "spoofed" },
      }),
    ).rejects.toThrow("provenance");
    await f.service.submit("s", "second", { text: "second" });
    await f.service.submit("s", "third", { text: "third" });
    await tick();
    expect((await f.service.interrupt("s", "native-first")).cancelledSubmissions).toEqual([]);
    expect(calls).toEqual(["first", "epoch-revoked", "native-interrupt"]);
    expect(
      listConversationSubmissions(f.db, "s").find((s) => s.id === "second")!.input.provenance,
    ).toEqual({ kind: "human_text" });
    await f.event({
      ...base,
      type: "turn_finished",
      turnId: "native-first",
      stopReason: "interrupted",
    });
    expect(calls.at(-1)).toBe("second");
    await f.event({ ...base, type: "turn_started", turnId: "native-second" });
    await f.event({
      ...base,
      type: "turn_finished",
      turnId: "native-second",
      stopReason: "completed",
    });
    expect(calls.at(-1)).toBe("third");
  } finally {
    f.db.close();
  }
});

test("Maestro automatic admission yields to waiting human input and can retire paused events", async () => {
  const calls: string[] = [];
  const f = fixture(
    async (_binding, input) => {
      calls.push(input.text);
    },
    undefined,
    {
      orderedAdmission: () => true,
      preferHumanAdmission: () => true,
      beforeTurn: async (_s, submission) =>
        submission.input.provenance?.kind === "worker_event" ? "cancel" : undefined,
    },
  );
  try {
    await f.event({ ...base, type: "turn_started", turnId: "busy" });
    saveConversationSubmission(f.db, {
      id: "event",
      sessionId: "s",
      input: { text: "automatic", provenance: { kind: "worker_event" } },
      state: "queued",
      createdAt: "2026-09-20T00:00:01Z",
      updatedAt: "2026-09-20T00:00:01Z",
    });
    await f.service.submit("s", "human", { text: "human" });
    await tick();
    await f.event({ ...base, type: "turn_finished", turnId: "busy", stopReason: "completed" });
    expect(calls).toEqual(["human"]);
    await f.event({ ...base, type: "turn_started", turnId: "native-human" });
    await f.event({
      ...base,
      type: "turn_finished",
      turnId: "native-human",
      stopReason: "completed",
    });
    await tick();
    expect(listConversationSubmissions(f.db, "s").find((s) => s.id === "event")!.state).toBe(
      "cancelled",
    );
    expect(calls).toEqual(["human"]);
  } finally {
    f.db.close();
  }
});

test("a failed provider handshake is definitely unsent and does not leave an uncertain admission fence", async () => {
  let fail = true;
  let calls = 0;
  const f = fixture(async () => {
    calls++;
    if (fail) throw new ProviderTurnNotSentError(new Error("no rollout found"));
  });
  try {
    await f.service.submit("s", "failed-handshake", { text: "First input" });
    await tick();
    expect(listConversationSubmissions(f.db, "s")[0]?.state).toBe("failed");
    fail = false;
    await f.service.submit("s", "next", { text: "Next input" });
    await tick();
    expect(calls).toBe(2);
    expect(listConversationSubmissions(f.db, "s").map((s) => s.state)).toEqual(["failed", "sent"]);
  } finally {
    f.db.close();
  }
});

test("runtime preparation runs after durable reservation and its failure remains unsent", async () => {
  const f = fixture(
    async () => {
      throw new Error("should never send");
    },
    undefined,
    {
      beforeDispatch: async () => {
        expect(listConversationSubmissions(f.db, "s")[0]?.state).toBe("dispatching");
        throw new Error("runtime preparation failed");
      },
    },
  );
  try {
    await f.service.submit("s", "one", { text: "Prepare first native runtime" });
    await tick();
    expect(listConversationSubmissions(f.db, "s")[0]?.state).toBe("failed");
  } finally {
    f.db.close();
  }
});
