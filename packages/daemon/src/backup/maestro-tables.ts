import type {
  BackupRow,
  MaestroConversation,
  MaestroObjective,
  MaestroOperation,
} from "@agent-canvas/shared";
import { maestroConfigurationSchema } from "@agent-canvas/shared";
import { httpError } from "../http";

export const MAESTRO_BACKUP_TABLES = [
  {
    name: "maestro_conversations",
    columns: ["session_id", "host_id", "owner_id", "state", "record_json"],
    keyColumns: ["session_id"],
  },
  {
    name: "maestro_objectives",
    columns: ["id", "session_id", "owner_id", "state", "record_json"],
    keyColumns: ["id"],
  },
  {
    name: "maestro_operations",
    columns: ["id", "session_id", "objective_id", "state", "record_json"],
    keyColumns: ["id"],
  },
  {
    name: "maestro_inbox",
    columns: [
      "id",
      "objective_id",
      "source_session_id",
      "event_json",
      "submission_id",
      "created_at",
    ],
    keyColumns: ["id"],
  },
] as const;

export function validateMaestroBackup(tables: Record<string, unknown>) {
  const conversations = new Set(
    (tables.maestro_conversations as BackupRow[]).map((row) => row.session_id),
  );
  const objectives = new Set((tables.maestro_objectives as BackupRow[]).map((row) => row.id));
  const conversationOwners = new Map(
    (tables.maestro_conversations as BackupRow[]).map((row) => [
      row.session_id,
      { ownerId: row.owner_id, hostId: row.host_id },
    ]),
  );
  const objectiveOwners = new Map(
    (tables.maestro_objectives as BackupRow[]).map((row) => [
      row.id,
      conversationOwners.get(row.session_id),
    ]),
  );
  try {
    for (const row of tables.maestro_conversations as BackupRow[]) {
      const c = JSON.parse(String(row.record_json)) as MaestroConversation;
      maestroConfigurationSchema.parse(c.configuration);
      if (
        c.sessionId !== row.session_id ||
        c.hostId !== row.host_id ||
        c.ownerId !== row.owner_id ||
        c.state !== row.state ||
        !["active", "draining", "archived"].includes(c.state) ||
        !Number.isInteger(c.epoch) ||
        c.epoch < 0 ||
        !Number.isInteger(c.automaticTurns) ||
        c.automaticTurns < 0 ||
        !Number.isFinite(Date.parse(c.createdAt))
      )
        throw new Error("Invalid conversation");
    }
    for (const row of tables.maestro_objectives as BackupRow[]) {
      const o = JSON.parse(String(row.record_json)) as MaestroObjective;
      if (
        !conversations.has(o.sessionId) ||
        conversationOwners.get(o.sessionId)?.ownerId !== o.ownerId ||
        o.id !== row.id ||
        o.sessionId !== row.session_id ||
        o.ownerId !== row.owner_id ||
        o.state !== row.state ||
        !["active", "paused", "completed"].includes(o.state) ||
        typeof o.text !== "string" ||
        (o.pauseReason !== undefined &&
          !["automatic_limit", "human_input", "worker_input"].includes(o.pauseReason)) ||
        (o.waitingFor !== undefined &&
          (typeof o.waitingFor.sessionId !== "string" ||
            !Array.isArray(o.waitingFor.requestIds) ||
            !o.waitingFor.requestIds.every((id) => typeof id === "string"))) ||
        (o.refinements !== undefined &&
          (!Array.isArray(o.refinements) ||
            !o.refinements.every(
              (r) =>
                typeof r.submissionId === "string" &&
                typeof r.text === "string" &&
                Number.isFinite(Date.parse(r.timestamp)),
            ))) ||
        !Array.isArray(o.workSessionIds) ||
        !Array.isArray(o.controlSessionIds) ||
        ![...o.workSessionIds, ...o.controlSessionIds].every((id) => typeof id === "string")
      )
        throw new Error("Invalid objective");
    }
    for (const row of tables.maestro_operations as BackupRow[]) {
      const o = JSON.parse(String(row.record_json)) as MaestroOperation;
      if (
        !conversations.has(o.sessionId) ||
        !objectives.has(o.objectiveId) ||
        conversationOwners.get(o.sessionId)?.ownerId !==
          objectiveOwners.get(o.objectiveId)?.ownerId ||
        conversationOwners.get(o.sessionId)?.hostId !==
          objectiveOwners.get(o.objectiveId)?.hostId ||
        o.id !== row.id ||
        o.sessionId !== row.session_id ||
        o.objectiveId !== row.objective_id ||
        o.state !== row.state ||
        !["launch", "follow_up", "stop"].includes(o.kind) ||
        !["prepared", "accepted", "applied", "delivery_unknown"].includes(o.state) ||
        !o.payload ||
        typeof o.payload !== "object"
      )
        throw new Error("Invalid operation");
    }
    for (const row of tables.maestro_inbox as BackupRow[])
      if (
        !objectives.has(row.objective_id) ||
        JSON.parse(String(row.event_json)).sessionId !== row.source_session_id
      )
        throw new Error("Invalid worker event");
  } catch (error) {
    throw httpError(400, `Invalid Maestro backup: ${String(error)}`);
  }
}

/** Native identities and work receipts survive as history; authority does not. */
export function importMaestroRow(
  name: string,
  row: BackupRow,
  sourceHostId: string,
  localHostId: string,
) {
  if (name === "maestro_conversations") {
    const value = JSON.parse(String(row.record_json)) as MaestroConversation;
    if (value.hostId === sourceHostId) value.hostId = localHostId;
    value.state = "archived";
    value.epoch = 0;
    delete value.capabilityId;
    delete value.currentObjectiveId;
    delete value.lastSubmissionId;
    row.host_id = value.hostId;
    row.state = value.state;
    row.record_json = JSON.stringify(value);
  } else if (name === "maestro_objectives") {
    const value = JSON.parse(String(row.record_json)) as MaestroObjective;
    if (value.state !== "completed") {
      value.state = "paused";
      value.pauseReason = undefined;
      value.note =
        "Restored as history. Select work explicitly and reconcile its native state before continuing.";
    }
    value.controlSessionIds = [];
    delete value.waitingFor;
    row.state = value.state;
    row.record_json = JSON.stringify(value);
  } else if (name === "maestro_operations") {
    const value = JSON.parse(String(row.record_json)) as MaestroOperation;
    if (["prepared", "accepted"].includes(value.state)) {
      value.state = "delivery_unknown";
      value.receipt = {
        state: "restored_history",
        message: "Restored intent is never replayed automatically.",
      };
    }
    row.state = value.state;
    row.record_json = JSON.stringify(value);
  } else if (name === "maestro_inbox" && row.submission_id === null)
    row.submission_id = `restored:${row.id}`;
}
