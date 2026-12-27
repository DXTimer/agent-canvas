import { createHash, randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import type {
  MaestroConfiguration,
  MaestroConversation,
  MaestroObjective,
  MaestroOperation,
  MaestroSnapshot,
  SessionRecord,
  FilesystemContextRecord,
  ProviderInstanceRecord,
  StartSessionRequest,
  ConversationSubmission,
  RuntimeEvent,
  WorkInspectQuery,
  WorkReportQuery,
  WorkItem,
} from "@agent-canvas/shared";
import { maestroConfigurationSchema } from "@agent-canvas/shared";
import type { SchemaDatabase } from "../db/migrations";
import type { DbClient } from "../db/worker/db-client";
import type { ConversationService } from "../sessions/conversation-service";
import type { ProviderService } from "../sessions/provider-runtime/provider-service";
import type { createSessionLaunchManager } from "../sessions/launch-queue";
import {
  conversationEventFromRow,
  CONVERSATION_EVENT_COLUMNS,
  CONVERSATION_REPLY_JOIN,
} from "../sessions/conversation-history-policy";
import {
  conversationActiveTurn,
  listPendingConversationSubmissions,
} from "../sessions/conversation-store";
import { materializeSessionLibraryOverlay } from "../sessions/session-library-overlay";
import { httpError } from "../http";
import {
  authenticateMaestro,
  maestroConversations,
  maestroObjectives,
  maestroOperations,
  readMaestro,
  workerInteractionId,
} from "./store";
import { createMaestroVoice } from "./voice";
import { humanControlTargets } from "./human-grants";

export function createMaestroService(options: {
  db: SchemaDatabase;
  client: DbClient;
  hostId: string;
  dataDir: string;
  daemonUrl: string;
  conversation: ConversationService;
  providers: ProviderService;
  launches: ReturnType<typeof createSessionLaunchManager>;
  contexts: () => FilesystemContextRecord[];
  instances: () => ProviderInstanceRecord[];
  session: (id: string) => SessionRecord | undefined;
  isPathApproved: (path: string) => boolean;
  canAccessSession: (ownerId: string, id: string, control: boolean) => boolean;
  canAccessContext: (ownerId: string, id: string) => boolean;
  runtimeInputAllowed: (sessionId: string) => boolean;
  assertWorkerRuntimeAllowed: (provider: ProviderInstanceRecord) => void;
  assertControlAllowed: () => void;
  claimSession: (session: SessionRecord, ownerId: string) => Promise<void>;
  authorizeLaunch: (
    ownerId: string,
    operationId: string,
    request: StartSessionRequest,
  ) => Promise<StartSessionRequest>;
  stop: (id: string) => Promise<unknown>;
  inspectWork: (query: WorkInspectQuery) => WorkItem;
  terminalFollowUp: (id: string, text: string) => Promise<unknown>;
  emitSpeech: (utterance: import("@agent-canvas/shared").MaestroUtterance) => Promise<void>;
  changed: () => void;
}) {
  const { db, client, hostId } = options;
  const now = () => new Date().toISOString();
  const warm = new Set<string>();
  const needsRotation = new Set<string>();
  const starting = new Map<string, Promise<void>>();
  const executions = new Map<string, Promise<unknown>>();
  const creations = new Map<string, Promise<MaestroConversation>>();
  const transitions = new Map<string, Promise<void>>();
  let waking = false;
  let wakeRequested = false;
  const voice = createMaestroVoice({
    onUtterance: async (item) => {
      await options.emitSpeech(item);
      options.changed();
    },
  });
  function conversation(id: string) {
    return readMaestro<MaestroConversation>(db, "maestro_conversations", id);
  }
  function active(ownerId: string) {
    return maestroConversations(db, hostId, ownerId).find((c) => c.state === "active");
  }
  function instance(configuration: MaestroConfiguration) {
    const selected = options
      .instances()
      .find((p) => p.id === configuration.providerInstanceId && p.enabled && p.hostId === hostId);
    if (!selected || !["codex-app-server", "claude-sdk"].includes(selected.transport))
      throw httpError(
        409,
        "Maestro requires a local Codex app-server or Claude Agent SDK provider.",
      );
    options.assertWorkerRuntimeAllowed(selected);
    return selected;
  }
  async function ensureRuntime(id: string) {
    if (!options.runtimeInputAllowed(id))
      throw httpError(409, "Maestro stop is still being committed.");
    if (warm.has(id)) {
      const c = conversation(id);
      const cap =
        c?.capabilityId &&
        (db
          .prepare(
            "SELECT expires_at, state FROM agent_session_orchestration_capabilities WHERE id = ?",
          )
          .get(c.capabilityId) as { expires_at: string; state: string } | undefined);
      if (cap && cap.state === "active" && Date.parse(cap.expires_at) > Date.now()) return;
      warm.delete(id);
      needsRotation.add(id);
    }
    const existing = starting.get(id);
    if (existing) return existing;
    const action = (async () => {
      const record = conversation(id);
      const session = options.session(id);
      if (!record || !session || record.state === "archived")
        throw httpError(409, "Maestro conversation is unavailable.");
      if (needsRotation.delete(id)) await options.providers.stop(session);
      const selected = instance(record.configuration);
      const context = options.contexts().find((c) => c.id === session.contextId)!;
      const issued = await client.call("maestro_issue", { session, timestamp: now() });
      await materializeSessionLibraryOverlay({
        db,
        dataDir: options.dataDir,
        session,
        transport: selected.transport,
        wtPath: "",
        additionalMcps: [
          {
            name: "maestro",
            config: {
              url: `${options.daemonUrl}/mcp/maestro`,
              headers: { Authorization: `Bearer ${issued.token}` },
            },
          },
        ],
      });
      if (!options.runtimeInputAllowed(id))
        throw httpError(409, "Maestro was stopped while its runtime was being prepared.");
      if (options.providers.getBinding(id))
        await options.providers.resume({ ...session, role: "maestro" }, context, selected.id);
      else
        options.providers.start({ ...session, role: "maestro" }, context, {
          runtimeAdapter: selected.kind,
          providerInstanceId: selected.id,
          prompt: "",
          title: "Maestro",
          launchOptions: session.launchOptions,
        });
      warm.add(id);
    })().finally(() => starting.delete(id));
    starting.set(id, action);
    return action;
  }
  async function create(ownerId: string, configuration: MaestroConfiguration) {
    const prior = creations.get(ownerId);
    const creation = (async () => {
      if (prior) await prior.catch(() => {});
      return createOnce(ownerId, configuration);
    })();
    creations.set(ownerId, creation);
    try {
      return await creation;
    } finally {
      if (creations.get(ownerId) === creation) creations.delete(ownerId);
    }
  }
  async function createOnce(ownerId: string, configuration: MaestroConfiguration) {
    configuration = maestroConfigurationSchema.parse(configuration);
    const selected = instance(configuration);
    const previous = active(ownerId);
    const id = randomUUID();
    const timestamp = now();
    const context: FilesystemContextRecord = {
      id: `maestro-${id}`,
      hostId,
      path: join(options.dataDir, "runtime", "maestro", id),
      type: "controlled_workspace",
      label: "Maestro workspace",
      managedBy: "agent-canvas",
      createdAt: timestamp,
      lastUsedAt: timestamp,
    };
    mkdirSync(context.path, { recursive: true, mode: 0o700 });
    const session: SessionRecord = {
      id,
      hostId,
      role: "maestro",
      contextId: context.id,
      runtimeAdapter: selected.kind,
      transport: selected.transport,
      title: "Maestro",
      prompt: "",
      status: "created",
      disposition: "open",
      createdAt: timestamp,
      updatedAt: timestamp,
      launchOptions: {
        model: configuration.model,
        runtimeMode: "approval-required",
        libraryOverlay: { items: [] },
      },
    };
    const record: MaestroConversation = {
      sessionId: id,
      hostId,
      ownerId,
      state: "active",
      epoch: 0,
      automaticTurns: 0,
      configuration,
      providerKind: selected.kind,
      createdAt: timestamp,
    };
    await options.claimSession(session, ownerId);
    let finishTransition!: () => void;
    const transition = new Promise<void>((resolve) => {
      finishTransition = resolve;
    });
    transitions.set(ownerId, transition);
    try {
      await client.call("maestro_create", { conversation: record, session, context });
      options.providers.persistRuntimeBinding({
        sessionId: id,
        providerInstanceId: selected.id,
        status: session.status,
      });
      if (previous) voice.transfer(previous.sessionId, id);
    } finally {
      if (transitions.get(ownerId) === transition) transitions.delete(ownerId);
      finishTransition();
    }
    await wake();
    options.changed();
    return record;
  }
  function visible(ownerId: string, id: string, control = false) {
    if (control) options.assertControlAllowed();
    const session = options.session(id);
    const context = session && options.contexts().find((c) => c.id === session.contextId);
    if (
      !session ||
      session.hostId !== hostId ||
      !context ||
      !options.isPathApproved(context.path) ||
      !options.canAccessSession(ownerId, id, control) ||
      conversation(id)
    )
      throw httpError(403, "Work is outside the authorized local scope.");
    return session;
  }
  function work(ownerId: string) {
    const ids = db
      .prepare("SELECT id FROM sessions WHERE host_id = ? ORDER BY updated_at DESC LIMIT 200")
      .all(hostId) as { id: string }[];
    return ids.flatMap(({ id }) => {
      try {
        const s = visible(ownerId, id);
        return [
          {
            id: `session:${id}`,
            sessionId: id,
            title: s.title,
            status: s.status,
            nativeSessionId: s.adapterSessionId,
            completion: s.status === "finished" ? "worker_reported" : undefined,
          },
        ];
      } catch {
        return [];
      }
    });
  }
  async function beforeTurn(session: SessionRecord, submission: ConversationSubmission) {
    if (!options.runtimeInputAllowed(session.id)) return false;
    const record = conversation(session.id);
    if (!record) return;
    const provenance = submission.input.provenance;
    if (provenance?.kind === "worker_event") {
      if (record.state !== "active") return "cancel" as const;
      if (
        listPendingConversationSubmissions(db, session.id).some(
          (s) => s.id !== submission.id && s.input.provenance?.kind !== "worker_event",
        )
      )
        return false;
    }
    // Only an exact, uniquely named visible worker or its authoritative ID establishes a text grant.
    const candidates = work(record.ownerId);
    let named: string[] = [];
    if (provenance?.kind !== "worker_event") {
      const references = [
        ...submission.input.text.matchAll(
          /\bsession:([a-zA-Z0-9_-]{1,200})\b|\b([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})\b/gi,
        ),
      ].map((match) => match[1] ?? match[2]);
      for (const id of new Set(references)) {
        if (candidates.some((c) => c.sessionId === id)) continue;
        try {
          const target = visible(record.ownerId, id);
          candidates.push({
            id: `session:${id}`,
            sessionId: id,
            title: target.title,
            status: target.status,
            nativeSessionId: target.adapterSessionId,
            completion: target.status === "finished" ? "worker_reported" : undefined,
          });
        } catch {
          /* Invisible names cannot establish a grant. */
        }
      }
      // A bounded discovery page cannot prove that a title is unique. Count all
      // local titles conservatively; exact authorized IDs still work off-page.
      const titleCounts = new Map<string, number>();
      for (const row of db
        .prepare("SELECT title FROM sessions WHERE host_id = ? AND COALESCE(role, '') <> 'maestro'")
        .all(hostId) as { title: string }[]) {
        const title = row.title.toLocaleLowerCase();
        titleCounts.set(title, (titleCounts.get(title) ?? 0) + 1);
      }
      named = humanControlTargets(submission.input.text, candidates, titleCounts);
    }
    const admitted = await client.call("maestro_admit", {
      sessionId: session.id,
      submissionId: submission.id,
      text: submission.input.text,
      timestamp: now(),
      objectiveId: provenance?.objectiveId,
      controlSessionIds:
        provenance?.kind === "worker_event"
          ? []
          : named.filter((id) => options.canAccessSession(record.ownerId, id, true)),
      automatic: provenance?.kind === "worker_event",
    });
    if (!admitted) return "cancel" as const;
    try {
      await ensureRuntime(session.id);
    } catch (error) {
      if (!options.runtimeInputAllowed(session.id)) return false;
      throw error;
    }
    const current = conversation(session.id)!;
    const refs = maestroObjectives(db, record.ownerId)
      .filter(
        (o) =>
          o.state !== "completed" &&
          (o.id === current.currentObjectiveId || o.workSessionIds.length || o.state === "paused"),
      )
      .slice(0, 100)
      .map((o) => ({
        id: o.id,
        text: o.text.slice(0, 800),
        refinements: o.refinements?.slice(-5).map((r) => ({ ...r, text: r.text.slice(0, 800) })),
        state: o.state,
        pauseReason: o.pauseReason,
        note: o.note?.slice(0, 800),
        workSessionIds: o.workSessionIds,
      }));
    return {
      ...submission.input,
      text:
        submission.input.text +
        `\n\n[Daemon turn context: objectiveId=${current.currentObjectiveId}; voice=${voice.lease(session.id) ? "active" : "inactive"}; unfinished objective references=${JSON.stringify(refs)}]`,
    };
  }
  async function execute(operation: MaestroOperation) {
    const existing = executions.get(operation.id);
    if (existing) return existing;
    const execution = executeOnce(operation).finally(() => executions.delete(operation.id));
    executions.set(operation.id, execution);
    return execution;
  }
  async function executeOnce(operation: MaestroOperation) {
    if (operation.state === "applied" || operation.state === "delivery_unknown")
      return operation.receipt;
    const objective = readMaestro<MaestroObjective>(
      db,
      "maestro_objectives",
      operation.objectiveId,
    )!;
    try {
      let receipt: unknown;
      let workerSessionId: string | undefined;
      if (operation.kind === "launch") {
        const acceptedLaunch = db
          .prepare("SELECT id FROM session_launch_operations WHERE idempotency_key = ?")
          .get(`maestro-${operation.id}`);
        const caller = conversation(operation.sessionId)!;
        if (!acceptedLaunch) validateLaunch(caller, operation.payload);
        const request = await options.authorizeLaunch(
          objective.ownerId,
          operation.id,
          operation.payload as StartSessionRequest,
        );
        if (!acceptedLaunch) validateLaunch(caller, request as Record<string, unknown>);
        const result = options.launches.enqueue(`maestro-${operation.id}`, request);
        workerSessionId = result.reservedSessionId;
        receipt = result;
      } else {
        const id = String(operation.payload.sessionId);
        const target = visible(objective.ownerId, id, true);
        if (operation.kind === "follow_up") {
          workerSessionId = id;
          if (["claude-sdk", "codex-app-server", "opencode-sdk"].includes(target.transport ?? ""))
            receipt = await options.conversation.submit(target.id, `maestro-${operation.id}`, {
              text: String(operation.payload.text),
            });
          else {
            await client.call("maestro_begin_delivery", { operationId: operation.id });
            receipt = await options.terminalFollowUp(id, String(operation.payload.text));
          }
        } else receipt = await options.stop(id);
      }
      await client.call("maestro_record_receipt", {
        operationId: operation.id,
        receipt,
        workerSessionId,
      });
      options.changed();
      return receipt;
    } catch (error) {
      await client.call("maestro_record_receipt", {
        operationId: operation.id,
        receipt: { error: String(error) },
        unknown: true,
      });
      throw error;
    }
  }
  function authenticate(token: string) {
    try {
      return authenticateMaestro(db, hostId, token, now());
    } catch {
      throw httpError(
        403,
        "Maestro capability is expired, revoked, or outside this runtime epoch.",
      );
    }
  }
  function actor(token: string) {
    const c = authenticate(token);
    if (!c.currentObjectiveId) throw httpError(409, "No admitted objective.");
    return c;
  }
  async function prepare(
    token: string,
    kind: MaestroOperation["kind"],
    actionKey: string,
    payload: Record<string, unknown>,
  ) {
    const c = actor(token);
    const operation: MaestroOperation = {
      id: `${c.currentObjectiveId}_${actionKey.length <= 30 ? actionKey : `hashed_${createHash("sha256").update(actionKey).digest("hex").slice(0, 32)}`}`,
      sessionId: c.sessionId,
      objectiveId: c.currentObjectiveId!,
      epoch: c.epoch,
      kind,
      payload,
      state: "prepared",
      createdAt: now(),
    };
    if (operation.id.length > 180) throw httpError(400, "Action key is too long.");
    return client.call("maestro_prepare_operation", { hostId, token, timestamp: now(), operation });
  }
  async function delegate(token: string, operationId: string) {
    const operation = readMaestro<MaestroOperation>(db, "maestro_operations", operationId);
    const target =
      operation?.state === "prepared" && operation.kind === "launch"
        ? validateLaunch(actor(token), operation.payload)
        : undefined;
    if (operation?.state === "prepared" && operation.kind !== "launch")
      visible(actor(token).ownerId, String(operation.payload.sessionId), true);
    const accepted = await client.call("maestro_accept_operation", {
      hostId,
      token,
      timestamp: now(),
      operationId,
      target,
    });
    return execute(accepted);
  }
  function validateLaunch(c: MaestroConversation, payload: Record<string, unknown>) {
    const context = options
      .contexts()
      .find(
        (ctx) =>
          ctx.id === payload.contextId &&
          ctx.hostId === hostId &&
          ctx.type !== "controlled_workspace",
      );
    const provider = options
      .instances()
      .find((p) => p.id === payload.providerInstanceId && p.hostId === hostId && p.enabled);
    if (
      !context ||
      !options.isPathApproved(context.path) ||
      !options.canAccessContext(c.ownerId, context.id) ||
      !provider
    )
      throw httpError(403, "Target or provider is unavailable or unauthorized.");
    if (payload.runtimeAdapter !== provider.kind || payload.hostId !== hostId)
      throw httpError(409, "Worker provider or host changed since preflight.");
    options.assertWorkerRuntimeAllowed(provider);
    return { contextPath: context.path, providerTransport: provider.transport };
  }
  async function observe(event: RuntimeEvent, sequence?: number) {
    if (event.parentThreadId || (event.type === "message_chunk" && event.parentToolUseId)) return;
    if (conversation(event.sessionId)) {
      if (
        (event.type === "error" && event.fatal) ||
        (event.type === "session_status" && event.status === "failed")
      ) {
        warm.delete(event.sessionId);
        needsRotation.add(event.sessionId);
      }
      if (event.type === "turn_finished") {
        if (!/interrupt|cancel|error|fail/iu.test(event.stopReason ?? ""))
          await client.call("maestro_finish_discussion", {
            sessionId: event.sessionId,
            turnId: event.turnId,
            timestamp: event.timestamp,
          });
        options.changed();
        scheduleWake();
      }
      return;
    }
    if (
      !(
        event.type === "turn_finished" ||
        event.type === "user_input_request" ||
        event.type === "approval_request" ||
        event.type === "approval_resolved" ||
        event.type === "user_input_resolved" ||
        (event.type === "session_status" && event.status === "failed") ||
        (event.type === "error" && event.fatal)
      )
    )
      return;
    const rows = db
      .prepare(
        "SELECT record_json FROM maestro_objectives WHERE state <> 'completed' AND (EXISTS (SELECT 1 FROM json_each(record_json, '$.workSessionIds') WHERE value = ?) OR EXISTS (SELECT 1 FROM json_each(record_json, '$.controlSessionIds') WHERE value = ?)) ORDER BY rowid DESC LIMIT 100",
      )
      .all(event.sessionId, event.sessionId) as { record_json: string }[];
    const owners = new Set<string>();
    for (const row of rows) {
      const o = JSON.parse(row.record_json) as MaestroObjective;
      if (
        owners.has(o.ownerId) ||
        Date.parse(event.timestamp) < Date.parse(o.createdAt) ||
        !options.canAccessSession(o.ownerId, event.sessionId, false)
      )
        continue;
      owners.add(o.ownerId);
      const nativeId =
        workerInteractionId(event) ??
        ("requestId" in event
          ? event.requestId
          : event.type === "session_status"
            ? event.status
            : (event.turnId ?? event.timestamp));
      await client.call("maestro_enqueue_event", {
        id: `${o.ownerId}:${event.sessionId}:${event.runtimeGenerationId ?? "legacy"}:${event.type}:${nativeId}`,
        objectiveId: o.id,
        event,
        timestamp: now(),
        sequence,
      });
    }
    scheduleWake();
  }
  function scheduleWake() {
    void wake().catch((error) => {
      console.error("Maestro continuation deferred; its durable inbox is retained.", String(error));
    });
  }
  async function reconcileLaunchFailures() {
    // Provisioning may fail before a worker session exists. The committed launch
    // receipt is then the canonical failure source, including across restart.
    const failures = db
      .prepare(
        `
      SELECT op.record_json, l.id AS launch_id, l.phase, l.error, l.reserved_session_id, l.attempt, l.updated_at
      FROM maestro_operations op
      JOIN session_launch_operations l ON l.id = json_extract(op.record_json, '$.receipt.id')
      JOIN maestro_objectives objective ON objective.id = op.objective_id
      JOIN maestro_conversations c ON c.session_id = objective.session_id
      WHERE c.host_id = ? AND c.state IN ('active', 'draining') AND objective.state <> 'completed'
        AND op.state = 'applied'
        AND json_extract(op.record_json, '$.kind') = 'launch' AND l.phase IN ('failed', 'canceled')
        AND NOT EXISTS (SELECT 1 FROM maestro_inbox i WHERE i.id = 'launch:' || op.id || ':' || l.attempt || ':' || l.phase)
      ORDER BY l.updated_at LIMIT 100
    `,
      )
      .all(hostId) as {
      record_json: string;
      launch_id: string;
      phase: string;
      error: string | null;
      reserved_session_id: string;
      attempt: number;
      updated_at: string;
    }[];
    for (const failure of failures) {
      const operation = JSON.parse(failure.record_json) as MaestroOperation;
      const id = `launch:${operation.id}:${failure.attempt}:${failure.phase}`;
      const event: RuntimeEvent = {
        eventId: id,
        runtimeGenerationId: `launch:${failure.launch_id}:${failure.attempt}`,
        sessionId: failure.reserved_session_id,
        providerInstanceId: String(operation.payload.providerInstanceId),
        providerKind: operation.payload.runtimeAdapter as StartSessionRequest["runtimeAdapter"],
        timestamp: failure.updated_at,
        type: "error",
        fatal: true,
        message: `Worker launch ${failure.phase}: ${failure.error ?? failure.launch_id}`,
      };
      await client.call("maestro_enqueue_event", {
        id,
        objectiveId: operation.objectiveId,
        event,
        timestamp: now(),
      });
    }
  }
  async function wake() {
    if (waking) {
      wakeRequested = true;
      return;
    }
    waking = true;
    try {
      await reconcileLaunchFailures();
      const rows = db
        .prepare(
          "SELECT i.* FROM maestro_inbox i JOIN maestro_objectives o ON o.id = i.objective_id JOIN maestro_conversations c ON c.session_id = o.session_id WHERE i.submission_id IS NULL AND o.state = 'active' AND c.state = 'active' AND c.host_id = ? ORDER BY i.created_at, i.id LIMIT 100",
        )
        .all(hostId) as { id: string; objective_id: string; event_json: string }[];
      const groups = new Map<string, typeof rows>();
      for (const row of rows) {
        const group = groups.get(row.objective_id) ?? [];
        group.push(row);
        groups.set(row.objective_id, group);
      }
      for (const [id] of groups) {
        const o = readMaestro<MaestroObjective>(db, "maestro_objectives", id);
        if (!o || o.state !== "active") continue;
        const c = active(o.ownerId);
        if (
          !c ||
          !options.runtimeInputAllowed(c.sessionId) ||
          ["stopping", "stopped", "failed"].includes(
            options.session(c.sessionId)?.status ?? "stopped",
          ) ||
          conversationActiveTurn(db, c.sessionId) ||
          listPendingConversationSubmissions(db, c.sessionId).length
        )
          continue;
        await ensureRuntime(c.sessionId);
        const submissionId = await client.call("maestro_reserve_events", {
          sessionId: c.sessionId,
          objectiveId: o.id,
          timestamp: now(),
        });
        if (submissionId) options.conversation.drain(c.sessionId);
      }
      const draining = db
        .prepare(
          "SELECT session_id FROM maestro_conversations WHERE host_id = ? AND state = 'draining' LIMIT 100",
        )
        .all(hostId) as { session_id: string }[];
      for (const { session_id: id } of draining) {
        const state = await options.conversation.state(id);
        if (
          !state.activeTurnId &&
          !state.interactionsPending &&
          !state.recovery &&
          !listPendingConversationSubmissions(db, id).length
        ) {
          await client.call("maestro_revoke", { sessionId: id, timestamp: now(), archive: true });
          warm.delete(id);
          await options.providers.stop(options.session(id)!);
          options.changed();
        }
      }
    } finally {
      waking = false;
      if (wakeRequested) {
        wakeRequested = false;
        queueMicrotask(() => {
          scheduleWake();
        });
      }
    }
  }
  async function recover() {
    const conversations = db
      .prepare(
        "SELECT session_id FROM maestro_conversations WHERE host_id = ? AND state <> 'archived' LIMIT 100",
      )
      .all(hostId) as { session_id: string }[];
    for (const { session_id: id } of conversations) {
      // Empty chats need no process or native identity until their first input.
      const session = options.session(id);
      if (session && !session.adapterSessionId && session.status === "created") {
        const configured = instance(conversation(id)!.configuration);
        options.providers.persistRuntimeBinding({
          sessionId: id,
          providerInstanceId: configured.id,
          status: session.status,
        });
      }
      if (session?.adapterSessionId || listPendingConversationSubmissions(db, id).length)
        await ensureRuntime(id);
      await options.conversation.state(id);
      options.conversation.drain(id);
    }
    const rows = db
      .prepare("SELECT record_json FROM maestro_operations WHERE state = 'accepted' LIMIT 100")
      .all() as { record_json: string }[];
    for (const row of rows) await execute(JSON.parse(row.record_json));
    // Rebuild any inbox acceptance lost between canonical event commit and its
    // publication callback. Durable per-worker cursors bound each replay.
    const objectives = db
      .prepare(
        "SELECT record_json FROM maestro_objectives WHERE state <> 'completed' ORDER BY rowid DESC",
      )
      .all() as { record_json: string }[];
    for (const row of objectives) {
      const objective = JSON.parse(row.record_json) as MaestroObjective;
      if (
        !conversation(objective.sessionId) ||
        conversation(objective.sessionId)!.hostId !== hostId
      )
        continue;
      for (const worker of new Set([...objective.workSessionIds, ...objective.controlSessionIds])) {
        let cursor = objective.eventSequences?.[worker] ?? 0;
        for (;;) {
          const events = db
            .prepare(
              `SELECT item.last_sequence AS seq, ${CONVERSATION_EVENT_COLUMNS}
              FROM conversation_items item ${CONVERSATION_REPLY_JOIN}
              WHERE item.session_id = ? AND item.last_sequence > ? AND json_extract(item.event_json, '$.timestamp') >= ?
              AND (json_extract(item.event_json, '$.type') IN ('turn_finished', 'user_input_request', 'approval_request', 'user_input_resolved', 'approval_resolved', 'error')
                OR (json_extract(item.event_json, '$.type') = 'session_status' AND json_extract(item.event_json, '$.status') = 'failed'))
              ORDER BY item.last_sequence LIMIT 100`,
            )
            .all(worker, cursor, objective.createdAt) as { seq: number; event_json: string }[];
          for (const item of events) {
            await observe(conversationEventFromRow(item), item.seq);
            cursor = item.seq;
          }
          if (events.length < 100) break;
        }
      }
    }
    await wake();
  }
  return {
    active,
    async waitForTransition(ownerId: string) {
      await transitions.get(ownerId);
    },
    create,
    ensureRuntime,
    beforeTurn,
    observe,
    recover,
    wake,
    voice,
    authenticate,
    snapshot(ownerId: string): MaestroSnapshot {
      const c = active(ownerId);
      return {
        conversation: c ?? null,
        archives: maestroConversations(db, hostId, ownerId).filter((c) => c.state !== "active"),
        objectives: maestroObjectives(db, ownerId),
        operations: c ? maestroOperations(db, c.sessionId) : [],
        voiceLease: c ? voice.lease(c.sessionId) : undefined,
        utterances: c ? voice.utterances(c.sessionId) : [],
      };
    },
    owned(ownerId: string, id: string) {
      const c = conversation(id);
      if (!c || c.ownerId !== ownerId)
        throw httpError(403, "This Maestro conversation belongs to another owner.");
      return c;
    },
    async interrupt(id: string) {
      await client.call("maestro_revoke", { sessionId: id, timestamp: now() });
      warm.delete(id);
      needsRotation.add(id);
      voice.cancel(id);
    },
    async rotateAfterInterrupt(id: string) {
      const session = options.session(id);
      if (session) await options.providers.stop(session);
      warm.delete(id);
    },
    targets(token: string) {
      const c = authenticate(token);
      return {
        contexts: options
          .contexts()
          .filter(
            (ctx) =>
              ctx.hostId === hostId &&
              ctx.type !== "controlled_workspace" &&
              options.isPathApproved(ctx.path) &&
              options.canAccessContext(c.ownerId, ctx.id),
          )
          .map(({ id, path, label, type }) => ({ id, path, label, type })),
        providers: options
          .instances()
          .filter((p) => {
            if (p.hostId !== hostId || !p.enabled) return false;
            try {
              options.assertWorkerRuntimeAllowed(p);
              return true;
            } catch {
              return false;
            }
          })
          .map((p) => ({ id: p.id, kind: p.kind, transport: p.transport, model: p.config.model })),
        defaults: c.configuration,
      };
    },
    listWork(token: string) {
      const c = authenticate(token);
      return {
        work: work(c.ownerId),
        objectives: maestroObjectives(db, c.ownerId),
        operations: maestroOperations(db, c.sessionId),
      };
    },
    inspect(token: string, id: string, report: WorkReportQuery = {}) {
      const c = authenticate(token);
      const native = id.replace(/^session:/, "");
      visible(c.ownerId, native);
      const item = options.inspectWork({ ...report, id: `session:${native}` });
      // A continuation page does not need all the status and clipped summaries
      // again. Keep each MCP result bounded by the requested report page.
      return report.reportId
        ? {
            id: item.id,
            session: item.session,
            report: item.report,
            verification: item.evidence?.verification,
          }
        : item;
    },
    async preflight(
      token: string,
      input: {
        actionKey: string;
        contextId?: string;
        contextPath?: string;
        providerInstanceId?: string;
        model?: string;
        prompt: string;
        title?: string;
        worktree?: boolean;
      },
    ) {
      const c = actor(token);
      const contexts = options
        .contexts()
        .filter(
          (ctx) =>
            ctx.hostId === hostId &&
            ctx.type !== "controlled_workspace" &&
            options.isPathApproved(ctx.path) &&
            options.canAccessContext(c.ownerId, ctx.id) &&
            (input.contextId ? ctx.id === input.contextId : ctx.path === input.contextPath) &&
            (!input.contextPath || ctx.path === input.contextPath),
        );
      if (contexts.length !== 1)
        throw httpError(
          409,
          "Select one exact contextId or contextPath returned by list_targets. Refresh targets after an unavailable or ambiguous selection.",
        );
      const providerId =
        input.providerInstanceId ??
        c.configuration.workerProviderInstanceId ??
        c.configuration.providerInstanceId;
      const p = options.instances().find((p) => p.id === providerId);
      const request: StartSessionRequest = {
        hostId,
        mode: "real",
        contextId: contexts[0].id,
        providerInstanceId: providerId,
        runtimeAdapter: p?.kind ?? "codex-cli",
        prompt:
          input.prompt +
          "\n\n[Maestro worker guidance: Use existing discovery evidence. When checking an integration, filter list_integration_catalog by definitionId once known; do not repeat an unchanged catalog read. Report missing access or required human decisions precisely. A queued follow-up does not resolve a pending native approval.]",
        title: input.title,
        worktree: { create: input.worktree ?? true },
        launchOptions: {
          ...(c.configuration.workerRuntimeMode
            ? { runtimeMode: c.configuration.workerRuntimeMode }
            : {}),
          model:
            input.model ??
            c.configuration.workerModel ??
            (providerId === c.configuration.providerInstanceId
              ? c.configuration.model
              : typeof p?.config.model === "string"
                ? p.config.model
                : undefined),
        },
      };
      validateLaunch(c, request as Record<string, unknown>);
      return prepare(token, "launch", input.actionKey, request as Record<string, unknown>);
    },
    delegate,
    async followUp(token: string, input: { actionKey: string; sessionId: string; text: string }) {
      const op = await prepare(token, "follow_up", input.actionKey, {
        sessionId: input.sessionId.replace(/^session:/, ""),
        text: input.text,
      });
      return delegate(token, op.id);
    },
    async stopWork(token: string, input: { actionKey: string; sessionId: string }) {
      const op = await prepare(token, "stop", input.actionKey, {
        sessionId: input.sessionId.replace(/^session:/, ""),
      });
      return delegate(token, op.id);
    },
    async objectiveState(
      token: string,
      state: MaestroObjective["state"],
      note?: string,
      details?: { continueObjectiveId?: string; waitingForSessionId?: string },
    ) {
      const c = actor(token);
      const worker =
        details?.waitingForSessionId && visible(c.ownerId, details.waitingForSessionId);
      const requestIds = worker
        ? options.providers
            .listPendingHumanRequests(worker)
            .map((request) => workerInteractionId(request.event))
            .filter((id): id is string => !!id)
        : [];
      if (worker && (state !== "paused" || !requestIds.length))
        throw httpError(
          409,
          "Waiting for a worker requires a current native human request and paused state.",
        );
      const result = await client.call("maestro_objective_state", {
        hostId,
        token,
        timestamp: now(),
        objectiveId: c.currentObjectiveId!,
        state,
        note,
        continueObjectiveId: details?.continueObjectiveId,
        waitingFor: worker ? { sessionId: worker.id, requestIds } : undefined,
      });
      options.changed();
      return result;
    },
    async speak(token: string, text: string, signal?: AbortSignal) {
      const c = actor(token);
      return voice.speak(c.sessionId, c.epoch, text, signal);
    },
  };
}
export type MaestroService = ReturnType<typeof createMaestroService>;
